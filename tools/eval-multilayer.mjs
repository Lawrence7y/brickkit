#!/usr/bin/env node
/**
 * @fileoverview Phase 19-D —— 多层级（cross-layer）候选与 Phase 18 原单层候选的离线对照 CLI。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 19-A/B/C 新增了多层级候选链：`buildMultilayerIndex` / `generateMultilayerCandidates` /
 * `selectMultilayer`。本工具**不重新实现任何一层算法**，只在完全相同的离线条线上把两臂并排跑：
 *  · **原臂（old）**：`tools/candidate-replay.mjs` 的 `replayCandidates` + 既有 `search` 选择，
 *    以及生产 `searchStructure` 单步候选的原顺序；
 *  · **proposed（多层级）**：同一 `model` / `grid` / `catalog`，索引与候选生成上限同为 256 条
 *    （含物理无效），`selectMultilayer` 决定是否采纳；`selectedId === null` 表示保持基线。
 *
 * 两臂都在**同一无 BOM、无提示、`partAccurate: true`** 的 Visual Hull 基线、同一机位、同一目录上跑，
 * 所有尺寸 / 照片 / 真值路径直接复用 `tools/eval-candidate-reachability.mjs` 的 `SUITE_MODELS`
 * （`selectSpecs` / `diagnoseSample` / `validateVisualHull` / `loadSuiteCatalog`），不做合成补拍。
 *
 * ── 三条诚实性铁律 ──────────────────────────────────────────────────────────
 *  · **冻结与顺序**：基线、候选与决策先冻结；只有在两边生成和决定都完成之后，才读取参考模型并评分。
 *    参考模型、模型名、评分标签与 `out/` 历史都不参与任何选择（本工具从不把它们传给生成 / 选择器）。
 *  · **候选上限 ≠ 实际采纳**：生成上限 256 是「尝试过多少」，算法采纳是 `selectedId`（或保持基线），
 *    报告分开写，绝不把上限当成采纳数。
 *  · **失败非 0，无提升正常**：输入无效、id 不对齐、标 valid 的新方案独立复验不通过、选中不可行等
 *    一律记为样本失败并让 CLI 退出码非 0；结果「无提升 / 负净增」是正常输出，不改退出码。
 *
 * ── 独立评分（口径不同，不能互换）────────────────────────────────────────────
 *  · `tools/local-part-truth.mjs` 的 `compareLocalParts`（F1）：在参考**固定坐标系**下逐件比对新增 / 移除，
 *    给出 `allAddedExact` 与 `netMatches`（精确净增）。
 *  · `tools/eval-gt.mjs` 的 `evaluateAgainstGroundTruth`：统一四指标（`partOnly` / `partColor` /
 *    `connection` / `position`），每个候选**独立做全局刚体对齐**，所以对齐可能随候选变化——本工具逐候选
 *    记录 `alignmentChanged` 并披露，`partOnly` / `partColor` 为多重集、不受对齐影响。
 *  · `tools/reference-seams.mjs` 的 `createSeamReference(...).labelUnit` +
 *    `src/core/convert/choices/boundary-evidence.js` 的 `seamMeasurement.ownership` / `seamDiff`：
 *    对物理可行候选的占据区域算 **x/z 变化缝**一致性（new 要求 `seam`、gone 要求 `solid`、`void` 明确不符，
 *    `unknown` 与「无变化」单列）。只覆盖竖直平面缝，y 向水平分层由 19-E 后续独立对账。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-multilayer.mjs --suite --json out/phase19/report.json --md out/phase19/report.md
 *   node tools/eval-multilayer.mjs --suite --models lantern,mecha --json out/phase19/report.json
 *   node tools/eval-multilayer.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录），不碰其它文件、不联网、不提交。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import { seamMeasurement } from '../src/core/convert/choices/boundary-evidence.js';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample, readJSON,
  stripHeavy, assertNoHeavy, assertBaselineUnchanged, partSignature,
  validateVisualHull, validateReplay,
} from './eval-candidate-reachability.mjs';

export const REPORT_SCHEMA = 'brickkit-phase19-multilayer-eval/1';

/** 多层级候选的固定生成上限（含物理无效）。与「实际采纳」分开。 */
export const MULTILAYER_LIMIT = 256;

/** 缝一致性状态（`unknown` 是参考没给结论，`none` 是本次没有变化缝）。 */
export const SEAM_STATUSES = Object.freeze(['match', 'mismatch', 'unknown', 'none']);

/**
 * 结构 / 接缝 / 重力 / 穿插审计的六个 warning code：`validate(..., {seamAudit, motionAudit})` 开启时
 * 才可能出现，且合法基线里必须为零。标 valid 的新方案必须让这六码全为零。
 */
export const AUDIT_CODES = Object.freeze([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'gravity-topple',
  'stud-intrusion',
  'pin-blocked',
]);

/** 基线允许的既存告警：与 `src/core/convert/choices/local-search.js` 的 `usable` 同口径。 */
const BASELINE_WARNING_CODES = Object.freeze(['format', 'step-order']);

/** 三个必须就位的多层级模块（文件名 → 导出函数 → 用途）。 */
export const MULTILAYER_MODULES = Object.freeze([
  Object.freeze({ file: 'multilayer-catalog.mjs', export: 'buildMultilayerIndex', use: '多层级索引' }),
  Object.freeze({ file: 'multilayer-solver.mjs', export: 'generateMultilayerCandidates', use: '多层级候选生成' }),
  Object.freeze({ file: 'multilayer-evidence.mjs', export: 'selectMultilayer', use: '多层级证据选择' }),
]);

/**
 * 离线口径与局限（JSON 与 Markdown 同源）。只写能说与不能说的边界。
 */
export const LIMITS = Object.freeze([
  '只做离线对照：两臂都用同一无 BOM、无提示、partAccurate 的 Visual Hull 基线、同一机位、同一目录；不做合成补拍。',
  '基线与候选先冻结：原臂重放与 proposed 生成 / 决策全部完成后，才读取参考模型并评分；参考、模型名、评分标签与 out 历史都不参与任何选择。',
  '四指标由 evaluateAgainstGroundTruth 独立计算：partOnly / partColor 是多重集、不受对齐影响；connection / position 依赖全局刚体对齐，逐候选对齐变换可能变化，故逐候选记录 alignmentChanged，不能当作固定坐标系下的位姿比较。',
  '局部零件用 compareLocalParts 在参考固定坐标系下比对（F1），与全局对齐四指标口径不同，不能互相换算。',
  '缝一致性只覆盖 x/z 变化缝（竖直平面）；y 向水平分层不在本工具覆盖，由 19-E 后续独立对账——只命中竖缝不能据此声称水平缝也正确。',
  '候选生成上限 256（含物理无效）与算法实际采纳（selectedId 或保持基线）是两件事；报告把「上限 / 生成数 / 采纳」分开写，不把上限当采纳。',
  '全池探索统计与物理可行子集分开两份：全池含物理无效方案、描述「探索到了什么」；物理可行子集（physicalValid=true）描述「真正可落地的收益」。等预算亦先按相同尝试数截取、再各自过滤，两套分母不混合。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样的真值）；小屋 / 机甲是合成控制照片，真值即生成源——都不能外推为真实照片上的精度。',
]);

export const USAGE = `Phase 19-D 多层级候选与原单层候选离线对照 CLI

用法：
  node tools/eval-multilayer.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-multilayer.mjs --help

参数：
  --suite            必选。跑离线对照套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐候选 rows，不含完整模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（无提升 / 负净增也是 0）
  1  跑完但有样本失败（输入无效、id 不对齐、valid 新方案复验不通过、选中不可行等）
  2  参数错误、多层级模块缺失等运行失败

口径：
  - 两臂同一基线 / 机位 / 目录；基线、候选与决策先冻结，之后才读参考模型并独立评分。
  - 原臂 = replayCandidates + 既有 search 选择；原物理可行 split 子集单列，不与全体混合。
  - proposed = 同一 model / grid / catalog，生成上限 256（含物理无效），selectMultilayer 决定采纳或保持基线。
  - 只写 --json / --md 指定的文件。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (isFiniteNumber(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !isFiniteNumber(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const yesNo = (v) => (v === true ? '是' : '否');

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

function countByCode(warnings) {
  const out = new Map();
  for (const w of Array.isArray(warnings) ? warnings : []) {
    const code = w?.code;
    if (typeof code !== 'string') continue;
    out.set(code, (out.get(code) || 0) + 1);
  }
  return out;
}

const foldOrigin = (v) => (Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber) ? v.map(Number) : null);
const sameOrigin = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3
  && a.every((x, i) => Math.abs(Number(x) - Number(b[i])) < 1e-9);

const metricsOfReport = (report, context) => {
  const raw = {
    partOnly: report?.partIdentity?.partOnly?.f1,
    partColor: report?.partIdentity?.strict?.f1,
    connection: report?.connectionGraph?.overall?.f1,
    position: report?.poseAlignment?.positionAccuracy,
  };
  const out = {};
  for (const key of METRIC_KEYS) {
    if (!isFiniteNumber(raw[key])) {
      throw new Error(`${context} 评分缺少有效 ${key}（收到 ${String(raw[key])}），拒绝用假分数继续`);
    }
    out[key] = raw[key];
  }
  return out;
};

/** 全局刚体对齐变换的稳定键：yaw + 两个镜像 + 平移。用于披露「全局对齐可能变化」。 */
const alignmentKeyOf = (report) => {
  const t = report?.poseAlignment?.transform;
  if (!t) throw new Error('评分缺少 poseAlignment.transform（无法披露全局对齐变化）');
  const ty = Array.isArray(t.translationPlatesY) ? t.translationPlatesY : [];
  return JSON.stringify([t.yaw ?? 0, Boolean(t.mirrorX), Boolean(t.mirrorZ), ...ty.map((v) => round4(v))]);
};

/** 局部件简明描述（只留 id/part/at/rot/color，绝不带整模或像素）。 */
function describeParts(ids, model, label) {
  if (!Array.isArray(ids)) throw new Error(`${label} 缺少 id 数组`);
  const byId = new Map((model?.parts || []).map((p) => [p.id, p]));
  return ids.map((id) => {
    const p = byId.get(id);
    if (!p) throw new Error(`${label} 的局部件 ${String(id)} 不在对应模型中（对齐失败）`);
    return {
      id: p.id,
      part: p.part,
      at: Array.isArray(p.at) ? p.at.slice(0, 3) : null,
      rot: p.rot ?? 0,
      color: p.color ?? null,
    };
  });
}

// ── 动态加载多层级模块（函数内 import + 测试注入）──────────────────────────────

/**
 * 在函数内动态加载三个多层级模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 出错或导出名不符原样抛出，绝不伪装成「模块没写」。
 */
export async function loadMultilayerModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of MULTILAYER_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 19 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 19 模块 ${missing.join('、')}（目录 ${dir}）；`
      + '离线对照需要 multilayer-catalog.mjs、multilayer-solver.mjs、multilayer-evidence.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

const dirOf = () => path.dirname(fileURLToPath(import.meta.url));

async function importLocal(name) {
  return import(pathToFileURL(path.join(dirOf(), name)).href);
}

async function defaultDeps() {
  const multilayer = await loadMultilayerModules();
  const { compareLocalParts } = await importLocal('local-part-truth.mjs');
  const { evaluateAgainstGroundTruth } = await importLocal('eval-gt.mjs');
  const { createSeamReference } = await importLocal('reference-seams.mjs');
  const { replayCandidates } = await importLocal('candidate-replay.mjs');
  return {
    diagnoseSample,
    replayCandidates,
    compareLocalParts,
    evaluateAgainstGroundTruth,
    createSeamReference,
    seamStatusOf: defaultSeamStatus,
    readTruth: (spec) => readJSON(spec.truth),
    ...multilayer,
  };
}

// ── 回包校验：只校验形状与对齐，不重写他人实现 ────────────────────────────────

/** 校验 `generateMultilayerCandidates` 的回包：{candidates, stats}，id 唯一，每行结构对齐。 */
export function validateGenerated(generated, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的多层级候选生成无效：${msg}`); };
  if (!isPlainObject(generated)) bad('回包不是对象');
  const { candidates, stats } = generated;
  if (!Array.isArray(candidates)) bad('candidates 不是数组');
  if (candidates.length > MULTILAYER_LIMIT) bad(`候选数 ${candidates.length} 超过上限 ${MULTILAYER_LIMIT}`);
  const seen = new Set();
  candidates.forEach((c, i) => {
    if (!isPlainObject(c)) bad(`candidates[${i}] 不是对象`);
    if (typeof c.id !== 'string' || !c.id) bad(`candidates[${i}].id 必须是非空字符串`);
    if (seen.has(c.id)) bad(`候选 id 重复：${c.id}`);
    seen.add(c.id);
    if (c.kind !== 'multilayer') bad(`candidates[${i}]（${c.id}）.kind 必须是 'multilayer'（收到 ${JSON.stringify(c.kind)}）`);
    if (!isPlainObject(c.model) || !Array.isArray(c.model.parts) || c.model.parts.length === 0) {
      bad(`candidates[${i}]（${c.id}）缺少完整候选模型`);
    }
    if (!Array.isArray(c.removedIds) || !Array.isArray(c.addedIds)) bad(`candidates[${i}]（${c.id}）缺少 removedIds/addedIds`);
    if (!isPlainObject(c.physical) || typeof c.physical.valid !== 'boolean') {
      bad(`candidates[${i}]（${c.id}）.physical.valid 必须是布尔值`);
    }
    if (!Array.isArray(c.physical.reasons)) bad(`candidates[${i}]（${c.id}）.physical.reasons 必须是数组`);
    if (typeof c.crossLayer !== 'boolean') bad(`candidates[${i}]（${c.id}）.crossLayer 必须是布尔值`);
  });
  return {
    count: candidates.length,
    stats: stats === undefined ? null : stripHeavy(stats),
  };
}

/** 校验 `selectMultilayer` 的回包：{selectedId, rows}，rows 的 id 必须都落在候选集合内且唯一。 */
/**
 * 校验 `selectMultilayer` 的回包：`{ selectedId, rows }`。
 *
 * 真实接口契约（缺一即拒绝）：
 *  · **候选 id 全覆盖**：非空池时 `rows` 必须与候选集合**一一对应**，缺行 / 部分行 / 越界 id /
 *    重复 id 一律失败——绝不把外层失败返回的 `rows: []` 当成正常弃权。
 *  · 每条 `eligible` 必须是布尔值；`score` 必须是 `[0,1]` 内的有限数；`reason` 必须是非空字符串。
 *  · **物理无效不可标 eligible**：`eligible === true` 的候选必须 `physical.valid === true`（未声明可行也不行）。
 *  · **选中者必须 eligible**（因而必须物理可行）：`selectedId` 为 `null` 或落在候选集合内，
 *    且其所在行 `eligible === true`。
 *
 * 两种合法「空」：真空池（`candidates` 为空）时 `selectedId === null` 且 `rows === []`；
 * 非空池被全部拒绝时，`selectedId === null` 但**逐条**都有 `eligible:false` 与非空 `reason`。
 *
 * @param {object} decision `selectMultilayer` 的回包。
 * @param {object[]|string[]} candidates 候选集合；元素是候选对象（带 `id` 与 `physical.valid`）或纯 id 字符串。
 */
export function validateDecision(decision, candidates, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的多层级选择无效：${msg}`); };
  if (!isPlainObject(decision)) bad('回包不是对象');
  if (typeof decision.selectedId !== 'string' && decision.selectedId !== null) {
    bad('selectedId 必须是字符串或 null');
  }
  if (!Array.isArray(decision.rows)) bad('rows 必须是数组');

  // 候选集合 → 有序 id 列表 + id→物理可行（纯 id 字符串视为「未声明」）。
  const list = Array.isArray(candidates) ? candidates : [];
  const ids = [];
  const physicalById = new Map();
  for (const [i, entry] of list.entries()) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (typeof id !== 'string' || !id) bad(`候选集合[${i}] 缺少有效 id`);
    if (physicalById.has(id)) bad(`候选集合 id 重复：${id}`);
    ids.push(id);
    physicalById.set(id, typeof entry === 'string' ? undefined : entry?.physical?.valid === true);
  }
  const idSet = new Set(ids);

  // 真空池：只有「不选任何东西」才是合法弃权。
  if (!ids.length) {
    if (decision.rows.length) bad(`空候选池不应带 rows（收到 ${decision.rows.length} 条）`);
    if (decision.selectedId !== null) bad('空候选池不能选中任何候选（selectedId 必须为 null）');
    return decision;
  }

  // 非空池：rows 必须与候选一一对应（全量，不接受缺行 / 部分行 / 越界）。
  if (decision.rows.length !== ids.length) {
    bad(`rows 数量 ${decision.rows.length} 与候选 ${ids.length} 不一致（拒绝缺行 / 部分行）`);
  }
  const seen = new Set();
  for (const [i, row] of decision.rows.entries()) {
    if (!isPlainObject(row)) bad(`rows[${i}] 不是对象`);
    if (typeof row.id !== 'string' || !row.id) bad(`rows[${i}].id 必须是非空字符串`);
    if (seen.has(row.id)) bad(`rows 的 id 重复：${row.id}`);
    seen.add(row.id);
    if (!idSet.has(row.id)) bad(`rows[${i}] 的 id ${row.id} 不在候选集合内（对齐失败）`);
    if (typeof row.eligible !== 'boolean') bad(`rows[${i}]（${row.id}）.eligible 必须是布尔值`);
    if (!isFiniteNumber(row.score) || row.score < 0 || row.score > 1) {
      bad(`rows[${i}]（${row.id}）.score 必须是 [0,1] 内的有限数（收到 ${String(row.score)}）`);
    }
    if (typeof row.reason !== 'string' || !row.reason.trim()) {
      bad(`rows[${i}]（${row.id}）.reason 必须是非空字符串`);
    }
    if (row.eligible === true && physicalById.get(row.id) !== true) {
      bad(`候选 ${row.id} 物理无效或未声明可行，不可标 eligible（物理无效不可标 eligible）`);
    }
  }
  // 全覆盖：rows 的 id 集合必须恰好等于候选集合（数量已等，再核对集合防越界 / 缺行）。
  for (const id of ids) {
    if (!seen.has(id)) bad(`rows 缺少候选 ${id} 的行（拒绝缺行 / 部分行）`);
  }

  if (decision.selectedId !== null) {
    if (!idSet.has(decision.selectedId)) bad(`selectedId ${decision.selectedId} 不在候选集合内（对齐失败）`);
    const chosen = decision.rows.find((r) => r.id === decision.selectedId);
    if (!chosen || chosen.eligible !== true) bad(`选中者 ${decision.selectedId} 不是 eligible（选中必须 eligible 且物理可行）`);
    if (physicalById.get(decision.selectedId) !== true) bad(`选中者 ${decision.selectedId} 不是物理可行（选中必须 eligible 且物理可行）`);
  }
  return decision;
}

/** 标 valid 的新方案独立复验：零错误、单连通、六审计码为零、无新增告警。 */
export function assertValidCandidate(candidate, baselineReport, catalog, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 候选 ${candidate.id} 标为物理可行但复验失败：${msg}`); };
  const report = validate(candidate.model, catalog, { seamAudit: true, motionAudit: true });
  if (!report.ok) bad('validate 未通过（report.ok !== true）');
  if (report.errors.length) bad(`存在错误：${report.errors.map((e) => e.code).join(', ')}`);
  if (report.stats?.connectedComponents !== 1) bad(`不是单连通（connectedComponents=${report.stats?.connectedComponents}）`);
  const before = countByCode(baselineReport.warnings);
  for (const [code, n] of countByCode(report.warnings)) {
    if (n > (before.get(code) || 0)) bad(`新增告警 ${code}（${n} > 基线 ${before.get(code) || 0}）`);
  }
  for (const code of AUDIT_CODES) {
    if (report.warnings.some((w) => w.code === code)) bad(`六审计码未清零：${code}`);
  }
  return { errors: 0, connected: true, warnings: report.warnings.map((w) => w.code) };
}

// ── 缝一致性（默认实现：seamMeasurement.ownership / seamDiff + 注入的 labelUnit）──

const AXIS_SET = new Set(['x', 'z']);

/**
 * 对候选占据区域算 x/z 变化缝一致性。
 * new 缝要求参考 `seam`、gone 缝要求参考 `solid`；参考 `void` 明确不符（mismatch）；
 * 参考 `unknown`（含 labelUnit 抛错 / 缺网格视图）单列 unknown；没有变化缝单列 none。
 * 只覆盖 x/z（竖直平面）缝——y 向水平分层不在本工具覆盖。
 */
export function defaultSeamStatus({ candidate, baseline, catalog, grid, labelUnit } = {}) {
  if (!isPlainObject(candidate)) throw new TypeError('缝一致性需要候选对象');
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts)) throw new TypeError('缝一致性需要 catalog.parts');
  if (!grid || !isPlainObject(grid)) throw new TypeError('缝一致性需要网格');
  const removedIds = Array.isArray(candidate.removedIds) ? candidate.removedIds : [];
  const addedIds = Array.isArray(candidate.addedIds) ? candidate.addedIds : [];
  const removedParts = (baseline?.parts || []).filter((p) => removedIds.includes(p.id));
  const addedParts = (candidate.model?.parts || []).filter((p) => addedIds.includes(p.id));
  const before = seamMeasurement.ownership(removedParts, catalog, grid);
  const after = seamMeasurement.ownership(addedParts, catalog, grid);
  if (!before || !after) {
    return { status: 'unknown', newUnits: 0, goneUnits: 0, match: 0, mismatch: 0, unknown: 0, reason: 'ownership-null' };
  }
  const { newSeams, goneSeams } = seamMeasurement.seamDiff(before, after);
  let match = 0, mismatch = 0, unknown = 0;
  const tally = (units, expected) => {
    for (const unit of units) {
      if (!AXIS_SET.has(unit?.axis)) { unknown++; continue; }
      let label;
      try {
        label = labelUnit?.({ unit, grid })?.label;
      } catch {
        label = undefined;
      }
      if (label === expected) match++;
      else if (label === 'unknown' || label === undefined) unknown++;
      else mismatch++; // void 或方向不符
    }
  };
  tally(newSeams, 'seam');
  tally(goneSeams, 'solid');
  const total = newSeams.length + goneSeams.length;
  let status;
  if (!total) status = 'none';
  else if (mismatch > 0) status = 'mismatch';
  else if (unknown > 0) status = 'unknown';
  else status = 'match';
  return { status, newUnits: newSeams.length, goneUnits: goneSeams.length, match, mismatch, unknown, reason: null };
}

// ── 汇总（纯函数，供 JSON / Markdown / 测试共用）───────────────────────────────

/**
 * 一臂（或其中一段前缀 / 子集）的统计。分母一律显式给出，绝不用「上限」冒充分母。
 * `netMatches` 来自 F1 的 `compareLocalParts`（精确净增 = 命中新增 − 命中移除）。
 */
export function summarizeRows(rows, baselineMetrics) {
  const list = Array.isArray(rows) ? rows : [];
  const baseConn = isFiniteNumber(baselineMetrics?.connection) ? baselineMetrics.connection : null;
  let valid = 0, crossLayerTotal = 0, crossLayerValid = 0, allAddedExact = 0;
  let netPositive = 0, netZero = 0, netNegative = 0, netUnknown = 0, bestNet = null;
  let netPositiveConnNotDecreased = 0;
  const seam = Object.fromEntries(SEAM_STATUSES.map((s) => [s, 0]));
  for (const row of list) {
    if (row.physicalValid === true) valid++;
    if (row.crossLayer === true) {
      crossLayerTotal++;
      if (row.physicalValid === true) crossLayerValid++;
    }
    if (row.parts?.allAddedExact === true) allAddedExact++;
    const net = row.parts?.netMatches;
    if (!isFiniteNumber(net)) netUnknown++;
    else {
      if (bestNet === null || net > bestNet) bestNet = net;
      if (net > 0) {
        netPositive++;
        if (baseConn === null || (isFiniteNumber(row.metrics?.connection) && row.metrics.connection >= baseConn)) {
          netPositiveConnNotDecreased++;
        }
      } else if (net === 0) netZero++;
      else netNegative++;
    }
    if (SEAM_STATUSES.includes(row.seamStatus)) seam[row.seamStatus]++;
  }
  return {
    total: list.length,
    valid,
    crossLayerTotal,
    crossLayerValid,
    allAddedExact,
    netPositive,
    netZero,
    netNegative,
    netUnknown,
    bestNet,
    netPositiveConnectionNotDecreased: netPositiveConnNotDecreased,
    seam,
  };
}

function verdictOf({ selectedId, selectedMetrics, selectedRow, baselineMetrics }) {
  if (!selectedMetrics) return null;
  const delta = {};
  for (const key of METRIC_KEYS) {
    delta[key] = isFiniteNumber(selectedMetrics[key]) && isFiniteNumber(baselineMetrics?.[key])
      ? round4(selectedMetrics[key] - baselineMetrics[key])
      : null;
  }
  const improved = METRIC_KEYS.filter((k) => isFiniteNumber(selectedMetrics[k]) && isFiniteNumber(baselineMetrics?.[k])
    && selectedMetrics[k] > baselineMetrics[k]);
  const degraded = METRIC_KEYS.filter((k) => isFiniteNumber(selectedMetrics[k]) && isFiniteNumber(baselineMetrics?.[k])
    && selectedMetrics[k] < baselineMetrics[k]);
  return {
    keptBaseline: selectedId === null,
    delta,
    improved,
    degraded,
    netMatches: isFiniteNumber(selectedRow?.parts?.netMatches) ? selectedRow.parts.netMatches : null,
    allAddedExact: selectedRow?.parts?.allAddedExact === true,
    seamStatus: selectedRow?.seamStatus ?? null,
  };
}

const sourceOf = (spec) => ({
  photos: spec.photos,
  dir: spec.dir,
  truth: spec.truth,
  dims: { xStuds: spec.dims.xStuds, zStuds: spec.dims.zStuds, yPlates: spec.dims.yPlates },
  dimsText: `${spec.dims.xStuds}x${spec.dims.zStuds}x${spec.dims.yPlates}`,
  partAccurate: true,
  bom: false,
  priors: false,
  nature: spec.nature,
  truthKind: spec.truthKind,
  note: spec.note,
});

/** 含 id 的模型指纹（判「原臂选择是否唯一命中某个重放候选」，id 不同即不同）。 */
const modelKeyOf = (model) => JSON.stringify((Array.isArray(model?.parts) ? model.parts : []).map((p) => [
  p.id, p.part, p.color ?? null, p.step ?? null, (p.at || [0, 0, 0]).join(','), p.rot || 0, p.up || '+y', p.snot || 0,
]));

/** 从原臂 `search` 的既有选择反推 selectedId：相对基线的差集必须唯一命中一个重放候选。 */
function oldSelectedIdOf(replay, context) {
  if (partSignature(replay.selected) === partSignature(replay.baseline)) return null;
  const target = modelKeyOf(replay.selected);
  const hits = replay.candidates.filter((c) => modelKeyOf(c.model) === target);
  if (hits.length !== 1) {
    throw new Error(`${context} 原臂选择无法唯一对齐到重放候选（命中 ${hits.length} 条）`);
  }
  return hits[0].id;
}

// ── 单样本：诊断 → 两臂生成/决策（不读真值）→ 读真值 → 独立评分 / 缝诊断 ──────────

function buildRows({
  candidates, baseline, catalog, grid, truth, evaluate, labelUnit, seamStatusOf,
  partsById, decisionById, baselineAlignment, context,
}) {
  return candidates.map((cand) => {
    if (typeof cand?.id !== 'string' || !cand.id) throw new Error(`${context} 候选缺少 id（对齐失败）`);
    const partRow = partsById.get(cand.id);
    if (!partRow) throw new Error(`${context} F1 缺少候选 ${cand.id} 的局部零件行（对齐失败）`);
    let metricReport;
    try {
      metricReport = evaluate(cand.model, truth, catalog);
    } catch (err) {
      throw new Error(`${context} 候选 ${cand.id} 评分失败：${String(err?.message ?? err)}`);
    }
    const metrics = metricsOfReport(metricReport, `${context} 候选 ${cand.id}`);
    const seam = seamStatusOf({ candidate: cand, baseline, catalog, grid, labelUnit });
    if (!SEAM_STATUSES.includes(seam?.status)) {
      throw new Error(`${context} 候选 ${cand.id} 的缝状态非法：${String(seam?.status)}`);
    }
    const decisionRow = decisionById ? decisionById.get(cand.id) : null;
    return {
      id: cand.id,
      kind: cand.kind,
      physicalValid: cand.physical?.valid === true,
      crossLayer: cand.crossLayer === true ? true : (cand.crossLayer === false ? false : null),
      parts: partRow,
      metrics,
      seamStatus: seam.status,
      seam: {
        newUnits: Number(seam.newUnits) || 0,
        goneUnits: Number(seam.goneUnits) || 0,
        match: Number(seam.match) || 0,
        mismatch: Number(seam.mismatch) || 0,
        unknown: Number(seam.unknown) || 0,
        reason: typeof seam.reason === 'string' ? seam.reason : null,
      },
      eligible: decisionRow ? decisionRow.eligible === true : null,
      score: decisionRow && isFiniteNumber(decisionRow.score) ? decisionRow.score : null,
      reason: decisionRow && typeof decisionRow.reason === 'string' ? decisionRow.reason : null,
      removedIds: Array.isArray(cand.removedIds) ? cand.removedIds.slice() : [],
      addedIds: Array.isArray(cand.addedIds) ? cand.addedIds.slice() : [],
      removedParts: describeParts(cand.removedIds || [], baseline, `${context} ${cand.id} removedIds`),
      addedParts: describeParts(cand.addedIds || [], cand.model, `${context} ${cand.id} addedIds`),
      alignmentChanged: alignmentKeyOf(metricReport) !== baselineAlignment,
    };
  });
}

async function runSample({ spec, catalog, deps, context }) {
  const d = deps;
  // 1) 诊断：只读照片 + 声明尺寸，绝不读真值。
  const diagnosis = await d.diagnoseSample({ spec, catalog });
  const visualHull = diagnosis?.visualHull;
  const meta = validateVisualHull(visualHull, spec.id);
  const model = visualHull.model;
  const grid = visualHull.grid;
  const baselineReport = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${spec.id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }

  // 2) 原臂：重放生产 searchStructure 候选 + 既有选择。不读真值。
  const oldReplay = d.replayCandidates({ model, catalog, grid });
  validateReplay(oldReplay, spec.id);
  assertBaselineUnchanged(model, oldReplay.baseline, spec.id);
  const oldSelectedId = oldSelectedIdOf(oldReplay, spec.id);

  // 3) proposed：同一 model / grid / catalog；生成上限 256（含物理无效）；由 selectMultilayer 决策。
  const index = d.buildMultilayerIndex(catalog);
  const generated = d.generateMultilayerCandidates({ model, catalog, grid, index, limit: MULTILAYER_LIMIT });
  const genMeta = validateGenerated(generated, spec.id);
  const proposedCandidates = generated.candidates;
  const decision = d.selectMultilayer({ model, catalog, grid, candidates: proposedCandidates });
  validateDecision(decision, proposedCandidates, spec.id);
  const decisionById = new Map(decision.rows.map((r) => [r.id, r]));
  const candidateById = new Map(proposedCandidates.map((c) => [c.id, c]));
  if (decision.selectedId !== null) {
    const chosen = candidateById.get(decision.selectedId);
    const chosenRow = decisionById.get(decision.selectedId);
    if (!chosen) throw new Error(`样本 ${spec.id} 选中者 ${decision.selectedId} 不在候选内（对齐失败）`);
    if (chosen.physical?.valid !== true) throw new Error(`样本 ${spec.id} 选中者 ${decision.selectedId} 不是物理可行`);
    if (!chosenRow || chosenRow.eligible !== true) throw new Error(`样本 ${spec.id} 选中者 ${decision.selectedId} 不是 eligible`);
  }
  // 标 valid 的新方案独立复验（不读真值）。异常直接失败。
  let validatedValid = 0;
  for (const cand of proposedCandidates) {
    if (cand.physical?.valid !== true) continue;
    assertValidCandidate(cand, baselineReport, catalog, spec.id);
    validatedValid++;
  }

  // 4) 两臂生成与决策全部完成之后，才读取参考模型。
  const truth = d.readTruth(spec);
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`样本 ${spec.id} 的参考模型无效：${spec.truth}（生成与决策完成之后读取到的参考缺失或为空）`);
  }

  // 5) F1：两臂全体候选的局部零件比对（参考固定坐标系）。
  const dimensions = spec.dims;
  const oldParts = d.compareLocalParts({ replay: oldReplay, truth, catalog, dims: dimensions });
  const proposedReplay = { baseline: model, candidates: proposedCandidates };
  const proposedParts = d.compareLocalParts({ replay: proposedReplay, truth, catalog, dims: dimensions });
  const reference = d.createSeamReference({ truth, catalog, dims: dimensions });
  const oldOrigin = foldOrigin(oldParts?.origin);
  const newOrigin = foldOrigin(proposedParts?.origin);
  const refOrigin = foldOrigin(reference?.origin);
  if (!sameOrigin(oldOrigin, newOrigin) || !sameOrigin(oldOrigin, refOrigin)) {
    throw new Error(`样本 ${spec.id} 参考原点不对齐：old=${JSON.stringify(oldOrigin)} `
      + `proposed=${JSON.stringify(newOrigin)} seamRef=${JSON.stringify(refOrigin)}`);
  }

  // 6) 统一四指标 + 全局对齐披露（每个候选独立对齐）。
  const baselineGT = d.evaluateAgainstGroundTruth(model, truth, catalog);
  const baselineMetrics = metricsOfReport(baselineGT, `${spec.id} baseline`);
  const baselineAlignment = alignmentKeyOf(baselineGT);
  const oldPartsById = new Map(oldParts.rows.map((r) => [r.id, r]));
  const newPartsById = new Map(proposedParts.rows.map((r) => [r.id, r]));

  const common = {
    baseline: model, catalog, grid, truth, labelUnit: reference.labelUnit,
    evaluate: d.evaluateAgainstGroundTruth, seamStatusOf: d.seamStatusOf, baselineAlignment, context: spec.id,
  };
  const oldRows = buildRows({
    ...common, candidates: oldReplay.candidates, partsById: oldPartsById, decisionById: null,
  });
  const newRows = buildRows({
    ...common, candidates: proposedCandidates, partsById: newPartsById, decisionById,
  });

  const budget = {
    candidateLimit: MULTILAYER_LIMIT,
    oldPool: oldReplay.candidates.length,
    proposedPool: proposedCandidates.length,
    prefix: Math.min(oldReplay.candidates.length, proposedCandidates.length),
  };
  // 物理可行子集：与全池探索统计同分母口径分开（先截相同尝试数，再各自过滤），绝不混算。
  const validSubsetOf = (rows) => summarizeRows(rows.filter((r) => r.physicalValid === true), baselineMetrics);
  const earlyOf = (rows) => rows.slice(0, budget.prefix);

  const oldRowById = new Map(oldRows.map((r) => [r.id, r]));
  const newRowById = new Map(newRows.map((r) => [r.id, r]));
  const oldSelectedRow = oldSelectedId === null ? null : (oldRowById.get(oldSelectedId) ?? null);
  const newSelectedRow = decision.selectedId === null ? null : (newRowById.get(decision.selectedId) ?? null);
  const oldSelectedMetrics = oldSelectedId === null ? baselineMetrics
    : (oldSelectedRow ? oldSelectedRow.metrics : null);
  const newSelectedMetrics = decision.selectedId === null ? baselineMetrics
    : (newSelectedRow ? newSelectedRow.metrics : null);

  return {
    id: spec.id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: meta,
    baseline: baselineMetrics,
    old: {
      selectedId: oldSelectedId,
      selectedMetrics: oldSelectedMetrics,
      selected: verdictOf({ selectedId: oldSelectedId, selectedMetrics: oldSelectedMetrics, selectedRow: oldSelectedRow, baselineMetrics }),
      rows: oldRows,
      summary: summarizeRows(oldRows, baselineMetrics),
      equalBudget: summarizeRows(earlyOf(oldRows), baselineMetrics),
      validSubset: validSubsetOf(oldRows),
      equalBudgetValidSubset: validSubsetOf(earlyOf(oldRows)),
      // 原物理可行 split 子集单列，绝不与全体混合。
      splitSubset: summarizeRows(oldRows.filter((r) => r.kind === 'split' && r.physicalValid === true), baselineMetrics),
      search: stripHeavy(oldReplay.search),
    },
    proposed: {
      selectedId: decision.selectedId,
      selectedMetrics: newSelectedMetrics,
      selected: verdictOf({ selectedId: decision.selectedId, selectedMetrics: newSelectedMetrics, selectedRow: newSelectedRow, baselineMetrics }),
      rows: newRows,
      summary: summarizeRows(newRows, baselineMetrics),
      equalBudget: summarizeRows(earlyOf(newRows), baselineMetrics),
      validSubset: validSubsetOf(newRows),
      equalBudgetValidSubset: validSubsetOf(earlyOf(newRows)),
      generation: { limit: MULTILAYER_LIMIT, generated: proposedCandidates.length, stats: genMeta.stats, auditedValid: validatedValid },
      decision: {
        rows: stripHeavy(decision.rows),
        selectedRow: decision.selectedId === null ? null : stripHeavy(decisionById.get(decision.selectedId) || null),
      },
    },
    budget,
    alignment: {
      oldOrigin,
      proposedOrigin: newOrigin,
      referenceOrigin: refOrigin,
      changedRows: {
        old: oldRows.filter((r) => r.alignmentChanged === true).length,
        proposed: newRows.filter((r) => r.alignmentChanged === true).length,
      },
    },
  };
}

/**
 * 跑整套离线对照。所有外部依赖都可注入（`deps`），便于在多层级模块 / 真实照片尚未就位时做单元测试。
 *
 * 每样本：诊断（不含真值）→ 原臂重放 → proposed 生成 / 决策 →（之后）读真值 → F1 + 四指标 + 缝诊断。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；其余样本继续。参数 / 模块级失败直抛。
 */
export async function runMultilayerEval({
  models = null,
  specs = null,
  catalog = null,
  deps = null,
  now = () => new Date().toISOString(),
  command = null,
} = {}) {
  const chosen = specs ?? selectSpecs(models);
  if (!Array.isArray(chosen) || chosen.length === 0) {
    throw new Error('样本集合为空集：没有任何模型可评估（--models 至少给一个已知 id）');
  }
  const cat = catalog ?? (await importLocal('eval-candidate-reachability.mjs')).loadSuiteCatalog();
  const d = deps ?? await defaultDeps();
  const required = [
    'diagnoseSample', 'replayCandidates', 'compareLocalParts', 'evaluateAgainstGroundTruth',
    'createSeamReference', 'seamStatusOf', 'readTruth',
    'buildMultilayerIndex', 'generateMultilayerCandidates', 'selectMultilayer',
  ];
  for (const key of required) {
    if (typeof d[key] !== 'function') throw new Error(`运行依赖缺少函数 ${key}`);
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await runSample({ spec, catalog: cat, deps: d, context: spec.id });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = { id: spec.id, ok: false, source: sourceOf(spec), error: String(err?.message ?? err) };
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const sum = (arm, key) => okSamples.reduce((acc, s) => acc + (Number(s?.[arm]?.summary?.[key]) || 0), 0);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      candidateLimit: MULTILAYER_LIMIT,
      oldPool: sum('old', 'total'),
      proposedPool: sum('proposed', 'total'),
      oldValid: sum('old', 'valid'),
      proposedValid: sum('proposed', 'valid'),
      proposedCrossLayer: sum('proposed', 'crossLayerTotal'),
      proposedCrossLayerValid: sum('proposed', 'crossLayerValid'),
      proposedSelected: okSamples.filter((s) => s.proposed?.selectedId !== null).map((s) => s.id),
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）────────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runMultilayerEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const ARM_LABEL = Object.freeze({
  old: '原臂（Phase 18 单层）',
  proposed: 'proposed（多层级）',
});

const pointer = (id) => (id === null || id === undefined ? '（保持基线）' : `\`${escapeCell(id)}\``);

function seamText(seam) {
  if (!seam) return '—';
  return `match ${seam.match ?? 0} / mismatch ${seam.mismatch ?? 0} / unknown ${seam.unknown ?? 0} / none ${seam.none ?? 0}`;
}

function summaryTableRow(sampleId, scope, s) {
  return `| \`${escapeCell(sampleId)}\` | ${scope} | ${fmt(s.total, 0)} | ${fmt(s.valid, 0)} | `
    + `${fmt(s.crossLayerTotal, 0)} / ${fmt(s.crossLayerValid, 0)} | ${fmt(s.allAddedExact, 0)} | `
    + `${fmt(s.netPositive, 0)} / ${fmt(s.netZero, 0)} / ${fmt(s.netNegative, 0)} | ${fmt(s.bestNet, 0)} | `
    + `${fmt(s.netPositiveConnectionNotDecreased, 0)} | ${escapeCell(seamText(s.seam))} |`;
}

function verdictText(v) {
  if (!v) return '—';
  const delta = METRIC_KEYS.map((k) => `${k} ${v.delta?.[k] === null || v.delta?.[k] === undefined ? '—' : (v.delta[k] >= 0 ? '+' : '') + fmt(v.delta[k])}`).join('，');
  const gains = v.improved.length ? `提升：${v.improved.join('/')}` : '无指标提升';
  const drops = v.degraded.length ? `退化：${v.degraded.join('/')}` : '无指标退化';
  return `${v.keptBaseline ? '保持基线；' : ''}${gains}；${drops}；净增 ${v.netMatches === null ? '—' : v.netMatches}；缝 ${v.seamStatus ?? '—'}（Δ ${delta}）`;
}

/**
 * 中文 Markdown 汇总：每臂全池（含物理无效）与等预算前缀、物理可行子集（完整池 / 等预算）单列、
 * 实跨层、allAddedExact、精确净增分布、缝状态，以及算法选中者的实际收益 / 退化；候选上限与实际采纳分开。
 */
export function formatMultilayerMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const lines = [];
  lines.push(`# Phase 19-D 多层级候选 vs Phase 18 单层候选离线对照（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 候选生成上限：${report.summary?.candidateLimit ?? MULTILAYER_LIMIT}（含物理无效；与「实际采纳」分开）`);
  lines.push('');
  lines.push('> 口径：两臂同一无 BOM、无提示、partAccurate 基线 / 机位 / 目录，不做合成补拍。基线、候选与决策先冻结，');
  lines.push('> 之后才读取参考模型并独立评分；参考、模型名、评分标签与 out 历史都不参与任何选择。');
  lines.push('> 缝一致性只覆盖 x/z 变化缝，y 向水平分层由 19-E 后续独立对账。无提升 / 负净增是正常输出。');
  lines.push('');

  lines.push('## 逐样本基线与被选者');
  lines.push('');
  lines.push('| 样本 | 源 | 基线 Part-only | 原臂选中 | 原臂 Part-only | proposed 选中 | proposed Part-only |');
  lines.push('|---|---|---:|---|---:|---|---:|');
  for (const s of samples) {
    const nature = s.ok === true
      ? (s.source?.nature === 'real-photos' ? '真实照片 / 重建参考' : '合成控制')
      : (s.source?.nature === 'real-photos' ? '真实照片 / 重建参考' : '合成控制');
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | ${nature} | — | — | — | — | — |`);
      continue;
    }
    lines.push(`| \`${escapeCell(s.id)}\` | ${nature} | ${fmt(s.baseline?.partOnly)} | ${pointer(s.old?.selectedId)} | `
      + `${fmt(s.old?.selectedMetrics?.partOnly)} | ${pointer(s.proposed?.selectedId)} | ${fmt(s.proposed?.selectedMetrics?.partOnly)} |`);
  }
  lines.push('');

  lines.push('## 每臂全体（完整池）');
  lines.push('');
  lines.push('| 样本 | 臂 | 候选 | 物理有效 | 实跨层（全体/有效） | allAddedExact | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 缝 match/mismatch/unknown/none |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — | — | — |`);
      continue;
    }
    lines.push(summaryTableRow(s.id, ARM_LABEL.old, s.old.summary));
    lines.push(summaryTableRow(s.id, ARM_LABEL.proposed, s.proposed.summary));
  }
  lines.push('');
  lines.push('- 「实跨层」对原臂恒为 0（单层候选本身不跨层），故原臂一栏只作对照。');
  lines.push('- 「净增 正/零/负」来自 `compareLocalParts` 的精确净增（命中新增 − 命中移除）；「最优净增」为该臂最大值。');
  lines.push('- 「净增>0且连接不降」= 精确净增 > 0 且连接 F1 不低于基线的候选数。');
  lines.push('- 缝列：match / mismatch / unknown / none 分别计数（new 要求 seam、gone 要求 solid、void 判 mismatch、未知与无变化单列）。');
  lines.push('- **本节是「全池探索统计」**（含物理无效方案）；单列的物理可行子集见下一节，两套分母不混算。');
  lines.push('');

  lines.push('## 每臂物理可行子集（完整池中 physicalValid=true，单列）');
  lines.push('');
  lines.push('| 样本 | 臂 | 有效候选 | allAddedExact | 实跨层有效 | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 缝 match/mismatch/unknown/none |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — | — |`);
      continue;
    }
    for (const arm of ['old', 'proposed']) {
      const v = s[arm].validSubset;
      lines.push(`| \`${escapeCell(s.id)}\` | ${ARM_LABEL[arm]} | ${fmt(v.total, 0)} | ${fmt(v.allAddedExact, 0)} | `
        + `${fmt(v.crossLayerValid, 0)} | ${fmt(v.netPositive, 0)} / ${fmt(v.netZero, 0)} / ${fmt(v.netNegative, 0)} | `
        + `${fmt(v.bestNet, 0)} | ${fmt(v.netPositiveConnectionNotDecreased, 0)} | ${escapeCell(seamText(v.seam))} |`);
    }
  }
  lines.push('');
  lines.push('- 物理可行子集只统计 `physicalValid === true` 的方案；未过滤上限（256）与全池探索统计见上一节，两套分母不混合。');
  lines.push('');

  lines.push('## 每臂等预算前缀（前 min(两池) 条，披露真实分母）');
  lines.push('');
  lines.push('| 样本 | 臂 | 前缀/分母 | 物理有效 | 实跨层（全体/有效） | allAddedExact | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 缝 match/mismatch/unknown/none |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — | — | — |`);
      continue;
    }
    const prefix = s.budget?.prefix ?? 0;
    const dOld = `${prefix} / ${s.budget?.oldPool ?? 0}`;
    const dNew = `${prefix} / ${s.budget?.proposedPool ?? 0}`;
    lines.push(summaryTableRow(s.id, `${ARM_LABEL.old}（${dOld}）`, s.old.equalBudget));
    lines.push(summaryTableRow(s.id, `${ARM_LABEL.proposed}（${dNew}）`, s.proposed.equalBudget));
  }
  lines.push('');
  lines.push('- 等预算前缀先按相同尝试数 min(两池) 截取，再看臂各自统计；前缀里含物理无效方案。');
  lines.push('');

  lines.push('## 每臂等预算物理可行子集（前 min(两池) 条中 physicalValid=true，单列）');
  lines.push('');
  lines.push('| 样本 | 臂 | 前缀 | 有效候选 | allAddedExact | 实跨层有效 | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 缝 match/mismatch/unknown/none |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — | — | — |`);
      continue;
    }
    const prefix = s.budget?.prefix ?? 0;
    for (const arm of ['old', 'proposed']) {
      const v = s[arm].equalBudgetValidSubset;
      const den = arm === 'old' ? (s.budget?.oldPool ?? 0) : (s.budget?.proposedPool ?? 0);
      lines.push(`| \`${escapeCell(s.id)}\` | ${ARM_LABEL[arm]} | ${prefix} / ${den} | ${fmt(v.total, 0)} | `
        + `${fmt(v.allAddedExact, 0)} | ${fmt(v.crossLayerValid, 0)} | ${fmt(v.netPositive, 0)} / ${fmt(v.netZero, 0)} / ${fmt(v.netNegative, 0)} | `
        + `${fmt(v.bestNet, 0)} | ${fmt(v.netPositiveConnectionNotDecreased, 0)} | ${escapeCell(seamText(v.seam))} |`);
    }
  }
  lines.push('');

  lines.push('## 原臂物理可行 split 子集（单列，不与全体混合）');
  lines.push('');
  lines.push('| 样本 | 子集 | 候选 | 物理有效 | allAddedExact | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 缝 match/mismatch/unknown/none |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — | — | — |`); continue; }
    const sub = s.old.splitSubset;
    lines.push(`| \`${escapeCell(s.id)}\` | split ∧ physical.valid | ${fmt(sub.total, 0)} | ${fmt(sub.valid, 0)} | `
      + `${fmt(sub.allAddedExact, 0)} | ${fmt(sub.netPositive, 0)} / ${fmt(sub.netZero, 0)} / ${fmt(sub.netNegative, 0)} | `
      + `${fmt(sub.bestNet, 0)} | ${fmt(sub.netPositiveConnectionNotDecreased, 0)} | ${escapeCell(seamText(sub.seam))} |`);
  }
  lines.push('');

  lines.push('## 算法选中者的实际收益与退化');
  lines.push('');
  lines.push('| 样本 | 臂 | 选中 | Part-only | Part+Color | 连接 | 位姿 | 收益/退化 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    for (const arm of ['old', 'proposed']) {
      const sel = s[arm].selected;
      const m = s[arm].selectedMetrics;
      lines.push(`| \`${escapeCell(s.id)}\` | ${ARM_LABEL[arm]} | ${pointer(s[arm].selectedId)} | ${fmt(m?.partOnly)} | `
        + `${fmt(m?.partColor)} | ${fmt(m?.connection)} | ${fmt(m?.position)} | ${escapeCell(verdictText(sel) || '—')} |`);
    }
  }
  lines.push('');

  lines.push('## 候选上限与实际采纳（分开写）');
  lines.push('');
  lines.push('| 样本 | 生成上限 | 实际生成 | 原臂池 | proposed 池 | 等预算前缀 | proposed 选中 |');
  lines.push('|---|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — |`); continue; }
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(s.budget?.candidateLimit, 0)} | ${fmt(s.proposed?.generation?.generated, 0)} | `
      + `${fmt(s.budget?.oldPool, 0)} | ${fmt(s.budget?.proposedPool, 0)} | ${fmt(s.budget?.prefix, 0)} | ${pointer(s.proposed?.selectedId)} |`);
  }
  lines.push('');
  lines.push('- 生成上限是「尝试过多少」，实际采纳是「算法最后选了谁」；两者分开，绝不把上限当成采纳数。');
  lines.push('');

  lines.push('## 逐样本明细');
  lines.push('');
  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const src = s.source || {};
    if (src.photos) lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\``);
    if (src.nature === 'real-photos') {
      lines.push(`- 样本性质：**真实照片**；参考类型 \`${src.truthKind ?? '—'}\`：${src.note ?? ''}`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push('- 样本性质：**合成控制照片**（由真值模型无头渲染）；真值即生成源，不能代表实拍难度。');
    } else if (src.note) {
      lines.push(`- 样本性质：${src.note}`);
    }
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    const dg = s.diagnosis || {};
    lines.push(`- 诊断：Visual Hull 已启用、未降级；产物件数 ${fmt(dg.parts, 0)}；体素 ${fmt(dg.voxelCount, 0)}；尺寸来源 \`${dg.dimsSource ?? '—'}\``);
    lines.push(`- 基线四指标：Part-only ${fmt(s.baseline?.partOnly)}；Part+Color ${fmt(s.baseline?.partColor)}；`
      + `连接 ${fmt(s.baseline?.connection)}；位姿 ${fmt(s.baseline?.position)}`);
    lines.push(`- 全局对齐披露：原臂 ${fmt(s.alignment?.changedRows?.old, 0)} 条候选对齐变换与基线不同；`
      + `proposed ${fmt(s.alignment?.changedRows?.proposed, 0)} 条不同（partOnly/partColor 为多重集不受影响）。`);
    lines.push('');

    for (const arm of ['old', 'proposed']) {
      const a = s[arm];
      lines.push(`#### ${ARM_LABEL[arm]}`);
      lines.push('');
      const gen = arm === 'proposed' && a.generation
        ? `；生成上限 ${a.generation.limit}，实际生成 ${a.generation.generated}` : '';
      lines.push(`- 选中：${pointer(a.selectedId)}${gen}`);
      lines.push(`- 全体：${a.summary.total} 条，物理有效 ${a.summary.valid}，allAddedExact ${a.summary.allAddedExact}，`
        + `精确净增 +${a.summary.netPositive}/0:${a.summary.netZero}/-${a.summary.netNegative}，最优净增 ${a.summary.bestNet ?? '—'}`);
      lines.push('');
      const rows = Array.isArray(a.rows) ? a.rows : [];
      if (!rows.length) {
        lines.push('- 逐候选：**没有候选**（该臂本轮未产出候选）。');
        lines.push('');
        continue;
      }
      lines.push('| 候选 | kind | 物理有效 | 跨层 | eligible | allAddedExact | 净增 | Part-only | 连接 | 缝状态 |');
      lines.push('|---|---|---|---|---|---:|---:|---:|---:|---|');
      for (const r of rows.slice(0, 40)) {
        lines.push(`| \`${escapeCell(r.id)}\` | ${escapeCell(r.kind ?? '—')} | ${yesNo(r.physicalValid)} | `
          + `${r.crossLayer === null ? '—' : yesNo(r.crossLayer)} | ${r.eligible === null ? '—' : yesNo(r.eligible)} | `
          + `${yesNo(r.parts?.allAddedExact)} | ${r.parts?.netMatches ?? '—'} | ${fmt(r.metrics?.partOnly)} | `
          + `${fmt(r.metrics?.connection)} | ${r.seamStatus ?? '—'} |`);
      }
      lines.push('');
      if (rows.length > 40) {
        lines.push(`> 仅列前 40 条候选；完整 ${rows.length} 条逐候选明细见 JSON。`);
        lines.push('');
      }
    }
  }

  lines.push('## 样本与限制');
  lines.push('');
  for (const s of samples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：真实照片；参考为重建模型（\`${src.truthKind ?? '—'}\`），不是独立采样的真值，评分只能作参照。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：合成照片（真值即生成源），不能代表实拍难度。`);
    } else {
      lines.push(`- \`${s.id}\`：${src.note ?? '来源未标注'}`);
    }
  }
  for (const note of report.offlineLimits || LIMITS) lines.push(`- ${note}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短；明细写入 Markdown / JSON）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  const lines = [];
  lines.push(`Phase 19-D 多层级 vs 单层候选离线对照：${report.models.join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const o = s.old.summary;
    const p = s.proposed.summary;
    lines.push(`- ${s.id}：基线 Part-only ${fmt(s.baseline?.partOnly)}；`
      + `原臂 ${o.total} 条（有效 ${o.valid}，净增 +${o.netPositive}/-${o.netNegative}）；`
      + `proposed ${p.total} 条（有效 ${p.valid}，跨层 ${p.crossLayerTotal}，净增 +${p.netPositive}/-${p.netNegative}）；`
      + `proposed 选中 ${s.proposed.selectedId === null ? '（保持基线）' : s.proposed.selectedId}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 只写显式指定的 json / md 文件（必要时创建父目录），不碰任何其它文件。 */
export function writeReportFiles(report, { json = null, md = null, rootDir = ROOT } = {}) {
  const written = [];
  if (json) {
    const target = resolvePath(json, rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    written.push(target);
  }
  if (md) {
    const target = resolvePath(md, rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, formatMultilayerMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

const commandOf = (args) => {
  const parts = ['node', 'tools/eval-multilayer.mjs', '--suite'];
  if (args.models?.length) parts.push('--models', args.models.join(','));
  if (args.json) parts.push('--json', args.json);
  if (args.md) parts.push('--md', args.md);
  return parts.join(' ');
};

const isMain = () => Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(USAGE);
    } else {
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线对照套件模式（见 --help）');
      const report = await runMultilayerEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-multilayer: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
