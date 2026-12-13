#!/usr/bin/env node
/**
 * Phase 18-A / 任务 B —— 「一步局部候选可达性」的离线评分与统计模块。
 *
 * 定位：本模块**只评分、不下结论**。它吃的是 Phase 18-A 重放器（`tools/candidate-replay.mjs`）
 * 已经生成的 `replay`（含基线模型、实际选中模型、原始生产 `search` 统计、以及逐条候选的完整模型），
 * 外加**仅离线可见**的真值模型与目录，用 `tools/eval-gt.mjs` 的 `evaluateAgainstGroundTruth`
 * 对每一份完整模型独立评分，再把差异统计成可直接序列化的对象。
 *
 * 硬约束（与任务书一致）：
 *  · 同步纯函数 `scoreReplay({ replay, truth, catalog })`；不读文件、不联网、不写盘、不改输入。
 *  · 真值只在评分阶段使用，绝不回写进任何模型、也不出现在返回对象里；生产链路拿不到它。
 *  · 每一份模型都用 `evaluateAgainstGroundTruth` 真算，**不用假分数、不用简单差集自造指标**。
 *  · 缺失数据 / 评分失败一律显式抛 `MetricsError`，绝不返回带假分数的结果。
 *  · 只依赖 `tools/eval-gt.mjs`（同源口径），不 import 重放器与 CLI 模块。
 *
 * 指标口径（与 `out/phase17g-verify-My7njd/comparison-final.json` 逐字段同源）：
 *   partOnly   = evaluateAgainstGroundTruth(...).partIdentity.partOnly.f1     // 忽略颜色的零件多重集 F1
 *   partColor  = evaluateAgainstGroundTruth(...).partIdentity.strict.f1       // Part+Color 多重集 F1
 *   connection = evaluateAgainstGroundTruth(...).connectionGraph.overall.f1   // 扣合+转动连接图 F1
 *   position   = evaluateAgainstGroundTruth(...).poseAlignment.positionAccuracy // 全局刚体对齐后 ±1 格命中率
 * 这些值由 eval-gt 内部 `+x.toFixed(4)` 取整；本模块**不再二次取整**，比较/排序也直接使用这组 4 位小数值，
 * 因此「接近舍入边界时」的判定与 eval-gt 完全一致（例如 partOnly 0.75004 与 0.75 在 eval-gt 里都是 0.75，
 * 本模块同样视为「没有严格提升」）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

/** 评分/校验失败的显式错误。`code` 稳定，便于上游与测试断言。 */
export class MetricsError extends Error {
  constructor(message, code, options = undefined) {
    super(message, options);
    this.name = 'MetricsError';
    this.code = code;
  }
}

export const METRICS_FIELDS = Object.freeze(['partOnly', 'partColor', 'connection', 'position']);

/** 指标与计数的定义（同时写进返回对象的 `definitions`，避免下游各自解释）。 */
export const DEFINITIONS = Object.freeze({
  partOnly: 'evaluateAgainstGroundTruth(...).partIdentity.partOnly.f1：忽略颜色的零件多重集 F1（eval-gt 4 位小数）。',
  partColor: 'evaluateAgainstGroundTruth(...).partIdentity.strict.f1：Part+Color 多重集 F1（eval-gt 4 位小数）。',
  connection: 'evaluateAgainstGroundTruth(...).connectionGraph.overall.f1：扣合+转动连接图 F1（eval-gt 4 位小数）。',
  position: 'evaluateAgainstGroundTruth(...).poseAlignment.positionAccuracy：全局刚体对齐后 ±1 格位姿命中率（eval-gt 4 位小数）。',
  improved: '该候选 metrics.partOnly 严格大于 baseline.partOnly（比较 eval-gt 的 4 位小数值，不用原值重算）。',
  validImproved: 'improved 且 physical.valid === true（照片证据之外，重放器独立核验的物理可行性通过）。',
  missed: 'validImproved 且 evidence.supported === false：物理可行、零件 F1 严格提升，却被生产照片证据阶段拒绝的真提升，即「漏选」。物理无效的候选不算漏选。',
  connectionImprovedValid: 'physical.valid === true 且 metrics.connection 严格大于 baseline.connection 的候选数（物理可行的连接 F1 提升）。',
  bothMetricsImproved: 'metrics.partOnly 与 metrics.connection 同时严格大于基线的候选数（不看物理可行性）。',
  bothMetricsImprovedValid: 'bothMetricsImproved 且 physical.valid === true 的候选数。',
  bestCandidate: '全部候选里按 partOnly 降序、connection 降序、id 升序（稳定决胜）取第一条；基线本身不参与候选排名，候选为空时为 null。',
  bestPhysical: '仅在 physical.valid === true 的候选里用同一比较器取第一条；没有物理可行候选时为 null。',
});

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function fail(message, code) {
  throw new MetricsError(message, code);
}

/**
 * 校验「完整模型」的最小契约：`parts` 为非空数组，每个元素至少带非空字符串 `part`。
 * 元素属性读取包在 try/catch 里：getter 抛错也算输入缺失，而不是让它冒成无关的 TypeError。
 */
function assertModel(model, label) {
  if (!isPlainObject(model)) fail(`${label} 缺失或不是对象（需要完整模型 { parts: [...] }）`, 'E_INPUT');
  let parts;
  try { parts = model.parts; } catch (err) {
    fail(`${label}.parts 读取失败：${err?.message || err}`, 'E_INPUT');
  }
  if (!Array.isArray(parts)) fail(`${label}.parts 不是数组（需要完整模型 { parts: [...] }）`, 'E_INPUT');
  if (parts.length === 0) {
    fail(`${label}.parts 是空数组：完整模型（基线 / 选中 / 候选 / 参考）至少要有 1 件；空候选池请用 replay.candidates: []`, 'E_INPUT');
  }
  for (let i = 0; i < parts.length; i++) {
    let partId;
    try { partId = parts[i]?.part; } catch (err) {
      fail(`${label}.parts[${i}].part 读取失败：${err?.message || err}`, 'E_INPUT');
    }
    if (typeof partId !== 'string' || !partId) {
      fail(`${label}.parts[${i}] 缺少字符串件号 part`, 'E_INPUT');
    }
  }
}

function assertStringArray(value, label) {
  if (!Array.isArray(value)) fail(`${label} 不是字符串数组`, 'E_INPUT');
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') fail(`${label}[${i}] 不是字符串`, 'E_INPUT');
  }
}

function assertCandidate(candidate, index) {
  const label = `replay.candidates[${index}]`;
  if (!isPlainObject(candidate)) fail(`${label} 缺失或不是对象`, 'E_INPUT');
  if (typeof candidate.id !== 'string' || !candidate.id) fail(`${label}.id 不是非空字符串`, 'E_INPUT');
  if (typeof candidate.kind !== 'string') fail(`${label}.kind 不是字符串`, 'E_INPUT');
  assertModel(candidate.model, `${label}.model`);
  assertStringArray(candidate.removedIds, `${label}.removedIds`);
  assertStringArray(candidate.addedIds, `${label}.addedIds`);

  const ev = candidate.evidence;
  if (!isPlainObject(ev)) fail(`${label}.evidence 缺失或不是对象`, 'E_INPUT');
  if (typeof ev.supported !== 'boolean') fail(`${label}.evidence.supported 不是布尔值`, 'E_INPUT');
  if (typeof ev.reason !== 'string') fail(`${label}.evidence.reason 不是字符串`, 'E_INPUT');
  if (ev.score !== null && !(typeof ev.score === 'number' && Number.isFinite(ev.score))) {
    fail(`${label}.evidence.score 必须是有限数或 null`, 'E_INPUT');
  }

  const phys = candidate.physical;
  if (!isPlainObject(phys)) fail(`${label}.physical 缺失或不是对象`, 'E_INPUT');
  if (typeof phys.valid !== 'boolean') fail(`${label}.physical.valid 不是布尔值`, 'E_INPUT');
  assertStringArray(phys.reasons, `${label}.physical.reasons`);
}

/**
 * 校验 `replay`，并返回按 id 升序、去重检查过的候选副本（不修改入参）。
 * `search` 本身不参与评分，但它是重放契约的一部分：缺了说明上游给的不是完整 replay，直接报错。
 */
function normalizeReplay(replay) {
  if (!isPlainObject(replay)) fail('replay 缺失或不是对象', 'E_INPUT');
  assertModel(replay.baseline, 'replay.baseline');
  assertModel(replay.selected, 'replay.selected');
  if (!isPlainObject(replay.search)) fail('replay.search 缺失或不是对象（需要生产 search 统计对象）', 'E_INPUT');
  if (!Array.isArray(replay.candidates)) fail('replay.candidates 不是数组', 'E_INPUT');

  const seen = new Map();
  const rows = replay.candidates.map((candidate, index) => {
    assertCandidate(candidate, index);
    if (seen.has(candidate.id)) {
      fail(`replay.candidates 里 id 重复：${candidate.id}（出现在下标 ${seen.get(candidate.id)} 与 ${index}）`, 'E_INPUT');
    }
    seen.set(candidate.id, index);
    return {
      id: candidate.id,
      kind: candidate.kind,
      model: candidate.model,
      removedIds: candidate.removedIds.slice(),
      addedIds: candidate.addedIds.slice(),
      evidence: { supported: candidate.evidence.supported, reason: candidate.evidence.reason, score: candidate.evidence.score },
      physical: { valid: candidate.physical.valid, reasons: candidate.physical.reasons.slice() },
    };
  });
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows;
}

function assertCatalog(catalog) {
  if (!isPlainObject(catalog)) fail('catalog 缺失或不是对象', 'E_INPUT');
  let parts;
  try { parts = catalog.parts; } catch (err) {
    fail(`catalog.parts 读取失败：${err?.message || err}`, 'E_CATALOG');
  }
  if (!isPlainObject(parts)) fail('catalog.parts 缺失或不是对象（评分需要件定义目录）', 'E_CATALOG');
}

/** 单份模型的四个指标；任一缺失/非有限数都算评分失败，绝不当 0 用。 */
function metricsOf(model, truth, catalog, label) {
  let report;
  try {
    report = evaluateAgainstGroundTruth(model, truth, catalog);
  } catch (err) {
    fail(`${label} 评分失败（evaluateAgainstGroundTruth 抛错）：${err?.message || err}`, 'E_EVAL');
  }
  const raw = {
    partOnly: report?.partIdentity?.partOnly?.f1,
    partColor: report?.partIdentity?.strict?.f1,
    connection: report?.connectionGraph?.overall?.f1,
    position: report?.poseAlignment?.positionAccuracy,
  };
  const metrics = {};
  for (const key of METRICS_FIELDS) {
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`${label} 评分结果缺少有效的 ${key}（收到 ${String(value)}），拒绝用假分数继续`, 'E_EVAL');
    }
    metrics[key] = value;
  }
  return metrics;
}

/** 排序比较器：partOnly 降序 → connection 降序 → id 升序（按 UTF-16 码元，与 locale 无关）。 */
function compareCandidates(a, b) {
  if (b.metrics.partOnly !== a.metrics.partOnly) return b.metrics.partOnly - a.metrics.partOnly;
  if (b.metrics.connection !== a.metrics.connection) return b.metrics.connection - a.metrics.connection;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function pickBest(rows) {
  if (!rows.length) return null;
  const best = rows.slice().sort(compareCandidates)[0];
  return { id: best.id, metrics: { ...best.metrics } };
}

/**
 * Phase 18-A 离线评分入口（同步、纯函数）。
 *
 * @param {object} input
 * @param {object} input.replay   重放器输出：`{ baseline, selected, search, candidates }`。
 *   候选契约：
 *   `{ id, kind, model, removedIds, addedIds, evidence: { supported, reason, score }, physical: { valid, reasons } }`。
 * @param {object} input.truth    真值模型（只在本函数内评分使用，不会进入返回值）。
 * @param {object} input.catalog  件定义目录（`{ parts, colors }`）。
 * @returns {object} 可 `JSON.stringify` 的评分结果；字段见本文件顶部 `DEFINITIONS`。
 * @throws {MetricsError} 输入缺失/形状不符（E_INPUT）、目录不可用（E_CATALOG）、评分失败（E_EVAL）。
 */
export function scoreReplay({ replay, truth, catalog } = {}) {
  const rows = normalizeReplay(replay);
  assertModel(truth, 'truth');
  assertCatalog(catalog);

  const baseline = metricsOf(replay.baseline, truth, catalog, 'replay.baseline');
  const selected = metricsOf(replay.selected, truth, catalog, 'replay.selected');

  const candidates = rows.map((row) => {
    const metrics = metricsOf(row.model, truth, catalog, `候选 ${row.id}（kind=${JSON.stringify(row.kind)}）`);
    const supported = row.evidence.supported === true;
    const valid = row.physical.valid === true;
    // improved/validImproved/missed 一律用 eval-gt 已取整的 4 位数值比较（严格大于），不二次取整。
    const improved = metrics.partOnly > baseline.partOnly;
    const validImproved = improved && valid;
    // 漏选 = 物理可行的真提升被照片证据拒绝；物理无效者即使 F1 更高也不算漏选。
    const missed = validImproved && !supported;
    return {
      id: row.id,
      kind: row.kind,
      removedIds: row.removedIds,
      addedIds: row.addedIds,
      evidence: row.evidence,
      physical: row.physical,
      metrics,
      improved,
      validImproved,
      missed,
    };
  });

  const counts = {
    total: candidates.length,
    supported: candidates.filter((c) => c.evidence.supported === true).length,
    valid: candidates.filter((c) => c.physical.valid === true).length,
    improved: candidates.filter((c) => c.improved).length,
    validImproved: candidates.filter((c) => c.validImproved).length,
    missed: candidates.filter((c) => c.missed).length,
  };

  // 照片证据拒绝原因计数：只统计未被照片证据支持的候选；reason 为空串/空白的归入 'unspecified'。
  const rejectionMap = new Map();
  for (const row of candidates) {
    if (row.evidence.supported === true) continue;
    const reason = row.evidence.reason.trim() || 'unspecified';
    rejectionMap.set(reason, (rejectionMap.get(reason) || 0) + 1);
  }
  const rejections = {};
  for (const reason of [...rejectionMap.keys()].sort()) rejections[reason] = rejectionMap.get(reason);

  // 额外分开汇总：物理可行的连接 F1 提升、双指标同升（定义见 DEFINITIONS）。
  const connectionImprovedValid = candidates
    .filter((c) => c.physical.valid === true && c.metrics.connection > baseline.connection).length;
  const bothMetricsImproved = candidates
    .filter((c) => c.metrics.partOnly > baseline.partOnly && c.metrics.connection > baseline.connection).length;
  const bothMetricsImprovedValid = candidates
    .filter((c) => c.physical.valid === true
      && c.metrics.partOnly > baseline.partOnly && c.metrics.connection > baseline.connection).length;

  return {
    ok: true,
    baseline,
    selected,
    bestCandidate: pickBest(candidates),
    bestPhysical: pickBest(candidates.filter((c) => c.physical.valid === true)),
    counts,
    rejections,
    candidates,
    connectionImprovedValid,
    bothMetricsImproved,
    bothMetricsImprovedValid,
    definitions: { ...DEFINITIONS },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  console.error([
    'tools/candidate-metrics.mjs 是库模块，无独立 CLI。',
    '用法：import { scoreReplay } from "./tools/candidate-metrics.mjs";',
    '      const result = scoreReplay({ replay, truth, catalog });',
    '集成入口见 tools/eval-candidate-reachability.mjs（Phase 18-A / 任务 C）。',
  ].join('\n'));
  process.exitCode = 1;
}
