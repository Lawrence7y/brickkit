#!/usr/bin/env node
/**
 * @fileoverview Phase 18-E4 独立 A/B 对照：原 D 决策 vs「三条新缝复核通道」驱动的 E 实验。
 *
 * 复用 `tools/eval-retake-ranking.mjs` 的 `runRankingEval({deps,decision})` 整套流程，只在
 * **函数内**包一层 `deps.selectBySeams`：
 *
 *   1. 先跑原 B3 拿到 `selection`，原样返回给 C 管线（D 的输入不受影响）；
 *   2. 在同一个包装函数里做 E 实验：对**全部原 B3 未通过但物理可行的 split** 各诊断一次
 *      `inspectCandidateSeams({model: replay.baseline, candidate, grid, catalog})`，把同一份
 *      `{model,candidate,grid,catalog,inspection}` 同步交给 E1/E2/E3 三个通道；
 *   3. 仅当 inspection 合法、存在 new 组、E1/E2/E3 都 valid、且候选是物理可行 split，才在
 *      **E 副本行**标 eligible；原 B3 eligible 行沿用 D2/D3 真实分数，不被 E 覆盖；
 *   4. E 用原 `decideRetake` 规则独立选型，`previousId` 按 fixed / recommended 分支隔离，
 *      0 张是两支共同起点，弃权不当作已有选择；
 *   5. 选中后核对物理、单连通、双审计无结构错误与新增告警，不通过即显式失败；
 *   6. 七次选择全部完成后，才由 C 的统一评分 join 真值指标。
 *
 * D2/D3/D4 本身不改：`runRankingEval` 仍原样调用它们（E 复用同一份结果，用 rows 数组
 * 身份做记忆化，不重复计算）。D 对照因此可与历史原样复现。
 *
 * 决策函数只收到当前这一步的 `replay` / `grid` / `catalog` / `rows`（以及 E 的像素复核输入），
 * 永远拿不到真值、标签、分数、目标 id、历史结果或未来照片。参考模型只用于隔离渲染与最后评分。
 *
 * ## 用法
 *
 *   node tools/eval-seam-review.mjs --suite --json out/phase18e/report.json --md out/phase18e/report.md
 *   node tools/eval-seam-review.mjs --suite --models lantern,cottage --json out/phase18e/report.json
 *   node tools/eval-seam-review.mjs --help
 *
 * 只写 `--json` / `--md` 显式指定的文件；报告不含图片、模型、网格或像素。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample, readJSON, assertNoHeavy,
} from './eval-candidate-reachability.mjs';
import {
  BRANCH_OF, loadDecisionModules, validateEvidenceScores, validateDecision,
  createSelectionState, runRankingEval,
} from './eval-retake-ranking.mjs';
import { CONFIG_KEYS, RENDER_SIZE, loadRetakeModules } from './eval-retakes.mjs';
import { loadSeamModules, auditModel } from './eval-seam-selection.mjs';

export const REPORT_SCHEMA = 'brickkit-phase18e-seam-review/1';

/** 目标召回口径的配置键（推荐 3 张）。 */
export const TRACE_CONFIG = 'recommended-3';

/** 必须同时就位的三个 E 复核模块（文件名 → 导出函数名）。 */
export const REVIEW_MODULES = Object.freeze([
  Object.freeze({ file: 'seam-flat-review.mjs', export: 'reviewFlatEvidence', channel: 'flat' }),
  Object.freeze({ file: 'seam-removal-review.mjs', export: 'reviewRemovedSeams', channel: 'removal' }),
  Object.freeze({ file: 'seam-localization.mjs', export: 'reviewNewSeams', channel: 'localization' }),
]);

/**
 * 新增行的组合规则（协调者 E4 联调口径，写进 JSON 与 Markdown，避免两处措辞漂移）：
 * E1 只作硬否决（排除整段失真后 valid=true 是反证可靠性标记，不是正向支持）；
 * 第一评分 = E3.score；第二评分 = 有 gone 组时 E2.score，否则 E3.score。
 * 决定仍由原 `decideRetake` 的 min(calibrated, alternatives) 与阈值完成。
 */
export const REVIEW_RULE = Object.freeze({
  admission: 'inspection 合法 + 存在 new 组 + E1/E2/E3 均 valid + 物理可行 split',
  firstChannel: 'E3.score（reviewNewSeams）',
  secondChannel: '有 gone 组时取 E2.score（reviewRemovedSeams），否则取 E3.score',
  conflictRule: 'E1 只作硬否决：valid=false 必拒；valid=true 不参与分数（消除「失真排除 = 永久封顶」）',
  originalEligible: '原 B3 eligible 行沿用 D2/D3 真实分数，E 不覆盖',
  adoption: '初筛 reviewEligible 不是采纳；采纳由原 decideRetake 硬门槛与滞回决定，选中后仍需双审计',
});

export const OFFLINE_LIMITS = Object.freeze([
  '补拍照片仍是参考模型在新机位的无头渲染（模拟拍照），不是真实补拍；本报告不能外推实拍增益。',
  '灯笼的参考是 v10 重建模型（不是独立采样的真值），小屋 / 机甲为合成控制图；评分只是同一口径下的离线参照。',
  'E1/E2/E3 只看像素与几何证据，不使用真值、标签、分数、目标 id 或历史结果；渲染参考模型只用于模拟场景与最终评分。',
  '几何覆盖只表示 B1 判定的可测性（两个不同机位、非共线），不代表像素支持；是否采纳仍由 B3 行与 E 的三通道证据门槛决定。',
  '初筛（reviewEligible）不是采纳；弃权（selectedId = null）或无提升都是合法输出，只有显式失败才让退出码非 0。',
  '原 B3 eligible 行沿用 D2/D3 真实分数，E 不伪造 B3 或 D 的通过记录；E 的分数只影响 E 副本行。',
]);

export const USAGE = `Phase 18-E4 离线「原 D vs E 缝复核」A/B 对照 CLI

用法：
  node tools/eval-seam-review.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-seam-review.mjs --help

参数：
  --suite            必选。复用 Phase 18-D 的 runRankingEval 跑七配置（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
  --json <path>      可选。写机读报告（含逐配置 D/E 选择与逐候选 rows，不含图片/模型/像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（无提升 / 有退化 / 弃权也是 0）
  1  跑完但有样本失败（输入无效、判据或对齐异常、E 回包无效、双审计不通过等）
  2  参数错误、Phase 18-B/C/D 或 E 模块缺失等运行失败

口径：
  - 每个样本七次调用同一个 selectBySeams；本工具先跑原 B3，再在包装函数内做 E 实验，
    原选择原样返回给 C 管线。
  - 原 B3 eligible 行沿用 D2/D3 真实分数；新放行行用 E3 作第一评分，有 gone 时用 E2、
    否则用 E3 作第二评分；E1 只作硬否决，不参与分数。
  - 七次选择全部完成后，才由 C 的统一评分 join 真值指标；决策函数看不到标签、分数或未来照片。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');

const metricsOf = (m) => Object.fromEntries(METRIC_KEYS.map((k) => [k, isFiniteNumber(m?.[k]) ? m[k] : null]));

function deltaOf(base, other) {
  return Object.fromEntries(METRIC_KEYS.map((k) => [
    k, isFiniteNumber(base?.[k]) && isFiniteNumber(other?.[k]) ? round4(other[k] - base[k]) : null,
  ]));
}

/** 任一指标严格低于生产基线即记为退化（只用于披露，不做取舍）。 */
function regressedOf(metrics, production) {
  return METRIC_KEYS.filter((k) => isFiniteNumber(metrics?.[k]) && isFiniteNumber(production?.[k])
    && metrics[k] < production[k]);
}

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

// ── 动态加载 E1/E2/E3（函数内 import + 测试注入）──────────────────────────────

/**
 * 在**函数内**动态加载三个 E 复核模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 出错或导出名不符，原样报错，绝不伪装成「模块没写」而静默弃权。
 */
export async function loadReviewModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of REVIEW_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 18-E 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 18-E 复核模块 ${missing.join('、')}（目录 ${dir}）；`
      + 'E4 对照需要 seam-flat-review.mjs、seam-removal-review.mjs、seam-localization.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

/** 按要求校验 E 回包：对象、布尔 valid、0..1 有限 score、字符串 reason（details 可省）。 */
export function validateReviewResult(value, label, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的 ${label} 回包无效：${msg}`); };
  if (!isPlainObject(value)) bad('不是对象');
  if (typeof value.then === 'function') bad('返回了 Promise（三通道必须是同步纯函数）');
  const { valid, score, reason, details } = value;
  if (typeof valid !== 'boolean') bad(`valid 不是布尔值（收到 ${JSON.stringify(valid)}）`);
  if (!isFiniteNumber(score) || score < 0 || score > 1) bad(`score 不在 0..1：${String(score)}`);
  if (typeof reason !== 'string') bad('reason 不是字符串');
  if (details !== undefined && !isPlainObject(details)) bad('details 不是对象');
  return { valid, score, reason };
}

function callReview(fn, input, label, context) {
  let out;
  try {
    out = fn(input);
  } catch (err) {
    throw new Error(`${context} 的 ${label} 抛错：${String(err?.message ?? err)}`);
  }
  return validateReviewResult(out, label, context);
}

function callInspection(fn, input, context) {
  let out;
  try {
    out = fn(input);
  } catch (err) {
    throw new Error(`${context} 的 inspectCandidateSeams 抛错：${String(err?.message ?? err)}`);
  }
  if (!isPlainObject(out) || typeof out.reason !== 'string' || !Array.isArray(out.groups)) {
    throw new Error(`${context} 的 inspectCandidateSeams 回包无效（需要 {reason, groups}）`);
  }
  return out;
}

// ── D2/D3 记忆化：E 与 D 共用同一份真实分数，不重复计算 ─────────────────────

/**
 * `calibrateSeamEvidence` / `assessSeamAlternatives` 是同步纯函数；E 需要原 eligible 行的
 * D2/D3 真实分数，D 也需要同一份。按 `rows` 数组身份记忆化，D 的调用原样命中缓存。
 */
export function memoizeDecision(decision) {
  if (!isPlainObject(decision)) throw new Error('memoizeDecision 需要 D2/D3/D4 模块对象');
  for (const key of ['calibrateSeamEvidence', 'assessSeamAlternatives', 'decideRetake']) {
    if (typeof decision[key] !== 'function') throw new Error(`缺少决策函数 ${key}`);
  }
  const calibrated = new WeakMap();
  const alternatives = new WeakMap();
  return {
    calibrateSeamEvidence: (args) => {
      const cached = isPlainObject(args) && Array.isArray(args.rows) ? calibrated.get(args.rows) : undefined;
      if (cached !== undefined) return cached;
      const out = decision.calibrateSeamEvidence(args);
      if (isPlainObject(args) && Array.isArray(args.rows)) calibrated.set(args.rows, out);
      return out;
    },
    assessSeamAlternatives: (args) => {
      const cached = isPlainObject(args) && Array.isArray(args.rows) ? alternatives.get(args.rows) : undefined;
      if (cached !== undefined) return cached;
      const out = decision.assessSeamAlternatives(args);
      if (isPlainObject(args) && Array.isArray(args.rows)) alternatives.set(args.rows, out);
      return out;
    },
    decideRetake: decision.decideRetake,
  };
}

// ── 单配置实验：原 B3 → E 诊断/三通道 → E 副本行 → 原 decideRetake → 双审计 ─────

function channelBadReasons(entry) {
  const out = [];
  if (entry.inspectionReason !== 'ok') out.push(`inspection:${entry.inspectionReason}`);
  if (entry.inspectionReason === 'ok' && !entry.newGroups) out.push('inspection:no-new-seam');
  if (!entry.flat?.valid) out.push(`flat:${entry.flat?.reason ?? 'missing'}`);
  if (!entry.removal?.valid) out.push(`removal:${entry.removal?.reason ?? 'missing'}`);
  if (!entry.localization?.valid) out.push(`localization:${entry.localization?.reason ?? 'missing'}`);
  return out;
}

/**
 * 在一个配置的 `selectBySeams` 包装内做 E 实验。只使用当前这一步的
 * `replay` / `grid` / `catalog` / `rows` 与像素复核；不接触真值、指标或历史。
 */
export function evaluateReviewConfiguration({ bucket, payload, selection, review, decision, inspect }) {
  const sampleId = bucket.sampleId;
  const index = bucket.configs.length;
  if (index >= CONFIG_KEYS.length) {
    throw new Error(`样本 ${sampleId} 的选择调用超过 ${CONFIG_KEYS.length} 次（配置与调用数不符）`);
  }
  const key = CONFIG_KEYS[index];
  const branch = BRANCH_OF[key];
  const context = `样本 ${sampleId} 配置 ${key}`;
  const rows = selection?.rows;
  if (!Array.isArray(rows)) throw new Error(`${context} 的原 B3 回包缺少 rows 数组（无法对齐 E 实验）`);

  const replay = payload?.replay;
  const grid = payload?.grid;
  const catalog = payload?.catalog;
  const candidates = Array.isArray(replay?.candidates) ? replay.candidates : [];
  const candidatesById = new Map(candidates.map((c) => [c.id, c]));

  // D2/D3 与 D 共用（记忆化）；这里先算，D 的调用随后命中缓存。
  const calibratedRaw = decision.calibrateSeamEvidence({ rows });
  const alternativesRaw = decision.assessSeamAlternatives({ replay, grid, catalog, rows });
  const calibrated = validateEvidenceScores(calibratedRaw, rows, 'calibrateSeamEvidence(D2)', `${sampleId}/${key}`);
  const alternatives = validateEvidenceScores(alternativesRaw, rows, 'assessSeamAlternatives(D3)', `${sampleId}/${key}`);

  const inspectFn = typeof payload?.inspectCandidateSeams === 'function'
    ? payload.inspectCandidateSeams : inspect;
  if (typeof inspectFn !== 'function') throw new Error(`${context} 缺少 inspectCandidateSeams（E 诊断无从进行）`);

  // 对全部「原 B3 未通过但物理可行 split」诊断一次；同一份 inspection 同步交给三通道。
  const reviews = new Map();
  for (const row of rows) {
    if (row.eligible === true) continue;
    const candidate = candidatesById.get(row.id);
    if (!candidate || candidate.kind !== 'split' || candidate.physical?.valid !== true) continue;
    const inspection = callInspection(inspectFn, {
      model: replay.baseline, candidate, grid, catalog,
    }, `${context} 候选 ${row.id}`);
    const input = { model: replay.baseline, candidate, grid, catalog, inspection };
    const flat = callReview(review.reviewFlatEvidence, input, 'reviewFlatEvidence(E1)', `${context} 候选 ${row.id}`);
    const removal = callReview(review.reviewRemovedSeams, input, 'reviewRemovedSeams(E2)', `${context} 候选 ${row.id}`);
    const localization = callReview(review.reviewNewSeams, input, 'reviewNewSeams(E3)', `${context} 候选 ${row.id}`);
    const newGroups = inspection.reason === 'ok'
      && inspection.groups.some((g) => g && g.change === 'new');
    const hasGone = inspection.reason === 'ok'
      && inspection.groups.some((g) => g && g.change === 'gone');
    const reviewEligible = inspection.reason === 'ok' && newGroups
      && flat.valid && removal.valid && localization.valid;
    reviews.set(row.id, {
      inspectionReason: inspection.reason,
      newGroups: Boolean(newGroups),
      hasGone: Boolean(hasGone),
      reviewEligible,
      flat, removal, localization,
      rejectionReasons: [],
    });
  }
  for (const entry of reviews.values()) {
    entry.rejectionReasons = entry.reviewEligible ? [] : channelBadReasons(entry);
  }

  // E 副本行：原 eligible 保留；新放行行仅在 E 副本里标 eligible。
  const eRows = rows.map((row) => {
    const admitted = reviews.get(row.id)?.reviewEligible === true;
    return { ...row, eligible: row.eligible === true || admitted };
  });
  const calibratedForE = [];
  const alternativesForE = [];
  for (const row of rows) {
    const entry = reviews.get(row.id);
    if (row.eligible === true) {
      const d2 = calibrated.get(row.id);
      const d3 = alternatives.get(row.id);
      calibratedForE.push({ id: row.id, valid: d2.valid, score: d2.score, reason: `D2:${d2.reason}` });
      alternativesForE.push({ id: row.id, valid: d3.valid, score: d3.score, reason: `D3:${d3.reason}` });
    } else if (entry?.reviewEligible) {
      // E1 只作硬否决，不参与分数；第二通道有 gone 时取 E2，否则取 E3。
      const second = entry.hasGone ? entry.removal : entry.localization;
      calibratedForE.push({ id: row.id, valid: true, score: entry.localization.score, reason: `E3:${entry.localization.reason}` });
      alternativesForE.push({
        id: row.id,
        valid: true,
        score: second.score,
        reason: entry.hasGone ? `E2:${second.reason}` : `E3:${second.reason}`,
      });
    } else {
      const reason = entry ? entry.rejectionReasons.join(' | ') : 'not-inspected';
      calibratedForE.push({ id: row.id, valid: false, score: 0, reason });
      alternativesForE.push({ id: row.id, valid: false, score: 0, reason });
    }
  }

  const previousId = branch === 'original' ? null : bucket.ePrev[branch];
  const rawDecision = decision.decideRetake({
    replay, rows: eRows, calibrated: calibratedForE, alternatives: alternativesForE, previousId,
  });
  const eDecision = validateDecision(rawDecision, eRows, `${sampleId}/${key}`, 'E.decideRetake');

  let audit = null;
  if (eDecision.selectedId !== null) {
    const row = eRows.find((r) => r.id === eDecision.selectedId);
    if (!row || row.eligible !== true) {
      throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 不在 E 可放行行里`);
    }
    const candidate = candidatesById.get(eDecision.selectedId);
    if (!candidate) throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 不在重放候选里`);
    if (candidate.physical?.valid !== true) throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 物理不可行`);
    if (candidate.kind !== 'split') throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 不是 split`);
    const first = calibratedForE.find((x) => x.id === eDecision.selectedId);
    const second = alternativesForE.find((x) => x.id === eDecision.selectedId);
    if (!first?.valid || !second?.valid) throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 通道评分未通过`);
    if (bucket.baselineWarnings === null) {
      bucket.baselineWarnings = auditModel({ model: replay.baseline, catalog }).warnings;
    }
    const checked = auditModel({
      model: candidate.model, catalog, baselineWarnings: bucket.baselineWarnings,
      sampleId: `${sampleId}/${key}/E`,
    });
    if (!checked.ok) {
      throw new Error(`${context} 的 E 决策 ${eDecision.selectedId} 双审计未通过：${checked.reasons.join('; ')}`);
    }
    audit = {
      ok: checked.ok,
      errors: checked.errors,
      connectedComponents: checked.connectedComponents,
      newWarningCodes: checked.newWarningCodes,
    };
  }

  if (branch === 'original') {
    bucket.ePrev.fixed = eDecision.selectedId;
    bucket.ePrev.recommended = eDecision.selectedId;
  } else {
    bucket.ePrev[branch] = eDecision.selectedId;
  }

  return {
    key,
    branch,
    previousId,
    selectedId: eDecision.selectedId,
    reason: eDecision.reason,
    ranking: eDecision.ranking,
    audit,
    reviews,
  };
}

// ── 包装层：样本归属（replay 对象）+ E 实验；原选择原样返回 ────────────────────

/**
 * 包 `base.selectBySeams`：先跑原 B3 并原样返回，再在包装函数内做 E 实验并捕获各步结果。
 * 只额外包 `diagnoseSample` / `replayCandidates` 用于把选择调用按 replay 对象对齐到样本。
 */
export function wrapReviewDeps(base, { state, review, decision } = {}) {
  if (!isPlainObject(base)) throw new Error('wrapReviewDeps 需要基础依赖对象');
  for (const key of ['diagnoseSample', 'replayCandidates', 'selectBySeams']) {
    if (typeof base[key] !== 'function') throw new Error(`包装层缺少依赖函数 ${key}`);
  }
  for (const { export: name } of REVIEW_MODULES) {
    if (typeof review?.[name] !== 'function') throw new Error(`包装层缺少 E 复核函数 ${name}`);
  }
  if (!isPlainObject(decision) || typeof decision.decideRetake !== 'function') {
    throw new Error('包装层缺少决策函数 decideRetake');
  }
  return {
    ...base,
    diagnoseSample: async (args) => {
      const out = await base.diagnoseSample(args);
      state.beginSample(args?.spec?.id);
      return out;
    },
    replayCandidates: (args) => {
      const replay = base.replayCandidates(args);
      state.onReplay(replay);
      return replay;
    },
    selectBySeams: (payload) => {
      const bucket = state.bucketOf(payload?.replay);
      bucket.ePrev ??= { fixed: null, recommended: null };
      const selection = base.selectBySeams(payload);
      const entry = evaluateReviewConfiguration({
        bucket, payload, selection, review, decision, inspect: base.inspectCandidateSeams,
      });
      bucket.configs.push(entry);
      return selection;
    },
  };
}

// ── 事后 join：D 原样、E 并列、逐候选 rows 附三通道精简分数 ──────────────────

function reviewOfRow(entry, id) {
  const rev = entry?.reviews?.get(id);
  if (!rev) return { reviewEligible: false, inspectionReason: null, flat: null, removal: null, localization: null, reviewReason: 'not-inspected' };
  return {
    reviewEligible: rev.reviewEligible === true,
    inspectionReason: rev.inspectionReason,
    flat: rev.flat,
    removal: rev.removal,
    localization: rev.localization,
    reviewReason: rev.reviewEligible ? 'admitted' : rev.rejectionReasons.join(' | '),
    reviewReasons: rev.reviewEligible ? [] : [...rev.rejectionReasons],
  };
}

/**
 * 把 E 实验按 id 对到 `runRankingEval` 的报告上。`original` 就是原 D（不经改写）；
 * `proposed` 是 E，指标仍来自 C 的统一评分（严格事后字段）。
 */
export function joinReviewReport(dReport, { state } = {}) {
  if (!isPlainObject(dReport?.samples)) throw new Error('runRankingEval 没有返回 samples');
  const samples = {};
  for (const id of dReport.models ?? Object.keys(dReport.samples)) {
    const s = dReport.samples[id];
    if (!s || s.ok !== true) {
      samples[id] = {
        id, ok: false, source: s?.source ?? null,
        error: String(s?.error ?? '样本缺失'), configurations: [],
      };
      continue;
    }
    const bucket = state?.perSample?.get(id);
    if (!bucket || bucket.configs.length !== CONFIG_KEYS.length) {
      throw new Error(`样本 ${id} 的 E 选择调用数 ${bucket?.configs.length ?? 0} 与 ${CONFIG_KEYS.length} 个配置不符（D/E 对齐异常）`);
    }
    const production = metricsOf(s.production);
    const configurations = s.configurations.map((c, i) => {
      const cap = bucket.configs[i];
      if (c.key !== CONFIG_KEYS[i] || cap.key !== c.key) {
        throw new Error(`样本 ${id} 第 ${i} 个配置不是 ${CONFIG_KEYS[i]}（收到 ${c.key} / ${cap.key}）`);
      }
      const d = c.proposed;
      if (!d) throw new Error(`样本 ${id} 配置 ${c.key} 缺少 D 决策（E4 不生成 trace-only 报告）`);
      const original = { ...d };
      // E 的指标只看 E 自己的 selectedId；D 的指标保持在 original 里，不混用。
      let metrics = production;
      if (cap.selectedId !== null) {
        const row = c.rows.find((r) => r.id === cap.selectedId);
        if (!row) throw new Error(`样本 ${id} 配置 ${c.key} 的 E 选中者 ${cap.selectedId} 不在 rows 里`);
        metrics = metricsOf(row.metrics);
      }
      const proposed = {
        selectedId: cap.selectedId,
        abstained: cap.selectedId === null,
        previousId: cap.previousId,
        metrics,
        delta: deltaOf(production, metrics),
        regressed: regressedOf(metrics, production),
        deltaVsOriginal: deltaOf(metricsOf(d.metrics), metrics),
        reason: cap.reason,
        ranking: (Array.isArray(cap.ranking) ? cap.ranking : []).map((r) => ({ id: r.id, score: r.score })),
        audit: cap.audit,
        reviewAdmitted: [...cap.reviews.entries()].filter(([, r]) => r.reviewEligible).map(([rid]) => rid),
      };
      const rows = c.rows.map((r) => {
        const review = reviewOfRow(cap, r.id);
        if (r.eligible === true && review.reviewEligible === true) {
          throw new Error(`样本 ${id} 配置 ${c.key} 的 ${r.id} 同时标了 B3 eligible 与 E 新放行（两者必须互斥）`);
        }
        return { ...r, ...review };
      });
      return {
        key: c.key,
        kind: c.kind,
        budget: c.budget,
        extraPoses: c.extraPoses,
        views: c.views,
        original,
        proposed,
        rows,
        coverage: c.coverage,
        targets: c.targets,
        coverageTarget: c.coverageTarget,
        seam: c.seam,
        audit: c.audit,
        outcomes: c.outcomes ?? null,
      };
    });
    samples[id] = {
      id,
      ok: true,
      source: s.source,
      counts: s.counts,
      production,
      baseline: metricsOf(s.baseline),
      targets: s.targets,
      dTrace: s.trace ?? null,
      configurations,
    };
  }
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: dReport.generatedAt,
    elapsedMs: dReport.elapsedMs ?? null,
    command: dReport.command ?? null,
    models: [...(dReport.models ?? [])],
    renderSize: dReport.renderSize ?? RENDER_SIZE,
    configKeys: [...CONFIG_KEYS],
    traceConfig: TRACE_CONFIG,
    reviewRule: { ...REVIEW_RULE },
    offlineLimits: [...OFFLINE_LIMITS],
    summary: null,
    samples,
  };
  report.summary = summarizeReview(report);
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── 汇总：目标召回、新放行、最终选中与拒因分布（分母为 0 时写清楚）────────────

const isDoubleUp = (metrics, production) => isFiniteNumber(metrics?.partOnly) && isFiniteNumber(production?.partOnly)
  && isFiniteNumber(metrics?.connection) && isFiniteNumber(production?.connection)
  && metrics.partOnly > production.partOnly && metrics.connection > production.connection;

const isPartConnectionRegression = (metrics, production) => (isFiniteNumber(metrics?.partOnly)
  && isFiniteNumber(production?.partOnly) && metrics.partOnly < production.partOnly)
  || (isFiniteNumber(metrics?.connection) && isFiniteNumber(production?.connection)
    && metrics.connection < production.connection);

const hasAnyMetricDecline = (metrics, production) => METRIC_KEYS.some((k) => isFiniteNumber(metrics?.[k])
  && isFiniteNumber(production?.[k]) && metrics[k] < production[k]);

const admittedScope = () => ({
  total: 0, doubleUp: 0, notDoubleUp: 0, partConnectionDecline: 0, anyMetricDecline: 0,
  notTarget: 0, adoptedRegressed: 0, rows: [],
});

export function summarizeReview(report) {
  const ok = Object.values(report.samples).filter((s) => s.ok === true);
  const selection = {
    original: { total: 0, sameUp: 0, regression: 0, abstained: 0, other: 0 },
    proposed: { total: 0, sameUp: 0, regression: 0, abstained: 0, other: 0 },
  };
  const targetRecall = {
    config: TRACE_CONFIG, denominator: 0, eligible: 0, eligibleOrReview: 0,
    originalSelected: 0, proposedSelected: 0,
    rates: { eligible: null, eligibleOrReview: null, originalSelected: null, proposedSelected: null },
  };
  const rejections = new Map();
  const admittedAll = admittedScope();
  const admittedRecommended = admittedScope();
  let notInspected = 0;

  for (const s of ok) {
    for (const c of s.configurations) {
      for (const [branchKey, br] of [['original', c.original], ['proposed', c.proposed]]) {
        const tally = selection[branchKey];
        tally.total++;
        if (br.selectedId === null) tally.abstained++;
        else if (isDoubleUp(br.metrics, s.production)) tally.sameUp++;
        else if (isPartConnectionRegression(br.metrics, s.production)) tally.regression++;
        else tally.other++;
      }
      if (c.key === TRACE_CONFIG) {
        const targetRows = c.rows.filter((r) => r.covered && r.target);
        const targetIds = new Set(targetRows.map((r) => r.id));
        targetRecall.denominator += targetRows.length;
        targetRecall.eligible += targetRows.filter((r) => r.eligible === true).length;
        targetRecall.eligibleOrReview += targetRows.filter((r) => r.eligible === true || r.reviewEligible === true).length;
        if (c.original.selectedId !== null && targetIds.has(c.original.selectedId)) targetRecall.originalSelected++;
        if (c.proposed.selectedId !== null && targetIds.has(c.proposed.selectedId)) targetRecall.proposedSelected++;
      }
      for (const r of c.rows) {
        if (r.reviewEligible) {
          const entry = {
            sample: s.id, key: c.key, id: r.id,
            doubleUp: isDoubleUp(r.metrics, s.production),
            partConnectionDecline: isPartConnectionRegression(r.metrics, s.production),
            anyMetricDecline: hasAnyMetricDecline(r.metrics, s.production),
            notTarget: r.target !== true,
            adopted: c.proposed.selectedId === r.id,
            metrics: metricsOf(r.metrics),
          };
          for (const scope of [admittedAll, admittedRecommended]) {
            if (scope === admittedRecommended && c.key !== TRACE_CONFIG) continue;
            scope.total++;
            if (entry.doubleUp) scope.doubleUp++; else scope.notDoubleUp++;
            if (entry.partConnectionDecline) scope.partConnectionDecline++;
            if (entry.anyMetricDecline) scope.anyMetricDecline++;
            if (entry.notTarget) scope.notTarget++;
            if (entry.adopted && entry.anyMetricDecline) scope.adoptedRegressed++;
            scope.rows.push(entry);
          }
        } else if (r.inspectionReason !== null) {
          const reasons = Array.isArray(r.reviewReasons) && r.reviewReasons.length
            ? r.reviewReasons : String(r.reviewReason ?? '').split(' | ').filter((x) => x && x !== 'admitted');
          for (const reason of reasons) rejections.set(reason, (rejections.get(reason) || 0) + 1);
        } else if (r.eligible !== true) {
          notInspected++;
        }
      }
    }
  }

  const admittedRates = (scope) => ({
    anyMetricDecline: scope.total === 0 ? null : round4(scope.anyMetricDecline / scope.total),
    partConnectionDecline: scope.total === 0 ? null : round4(scope.partConnectionDecline / scope.total),
    adoptedRegressed: scope.total === 0 ? null : round4(scope.adoptedRegressed / scope.total),
  });
  admittedAll.rates = admittedRates(admittedAll);
  admittedRecommended.rates = admittedRates(admittedRecommended);
  const rateOf = (num) => (targetRecall.denominator === 0 ? null : round4(num / targetRecall.denominator));
  targetRecall.rates = {
    eligible: rateOf(targetRecall.eligible),
    eligibleOrReview: rateOf(targetRecall.eligibleOrReview),
    originalSelected: rateOf(targetRecall.originalSelected),
    proposedSelected: rateOf(targetRecall.proposedSelected),
  };
  const reasonDistribution = Object.fromEntries([...rejections.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

  return {
    modelCount: ok.length,
    models: ok.map((s) => s.id),
    samples: Object.keys(report.samples).length,
    scored: ok.length,
    failed: Object.values(report.samples).filter((s) => s.ok !== true).map((s) => s.id),
    configurationsPerModel: CONFIG_KEYS.length,
    configurations: ok.length * CONFIG_KEYS.length,
    targetRecall,
    admitted: {
      ...admittedAll,
      notInspected,
      recommended3: admittedRecommended,
    },
    selection,
    rejectionReasons: reasonDistribution,
  };
}

// ── 顶层：加载 E 模块 → runRankingEval（注入包装）→ join ────────────────────

/** 与 `tools/eval-retake-ranking.mjs` 的私有 defaultDeps 同源组装（B1/B2/B3 + C1/C2/C3 + 重放/评分）。 */
async function defaultDeps() {
  const seam = await loadSeamModules();
  const retake = await loadRetakeModules();
  const { replayCandidates } = await import('./candidate-replay.mjs');
  const { scoreReplay } = await import('./candidate-metrics.mjs');
  return {
    diagnoseSample,
    replayCandidates,
    scoreReplay,
    readTruth: (spec) => readJSON(spec.truth),
    selectBySeams: seam.selectBySeams,
    inspectCandidateSeams: seam.inspectCandidateSeams,
    measureSeamProfile: seam.measureSeamProfile,
    ...retake,
  };
}

/**
 * 跑「原 D vs E」对照套件。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 样本子集
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入 C 管线依赖（诊断/重放/规划/渲染/选择/评分）
 * @param {object|null} [opts.decision=null] 注入 D2/D3/D4（测试用；省略则动态加载）
 * @param {string|null} [opts.decisionDir=null] D 模块加载目录（测试用）
 * @param {object|null} [opts.review=null] 注入 E1/E2/E3（测试用；省略则动态加载）
 * @param {string|null} [opts.reviewDir=null] E 模块加载目录（测试用）
 * @param {number} [opts.renderSize=RENDER_SIZE] 补拍方图后端边长
 * @param {() => string} [opts.now] 生成时间
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runSeamReviewEval({
  models = null, specs = null, catalog = null, deps = null, decision = null, decisionDir = null,
  review = null, reviewDir = null, renderSize = RENDER_SIZE, now = () => new Date().toISOString(), command = null,
} = {}) {
  // 先校验样本子集：拼错模型 id 要报「未知模型」，而不是被误报成模块缺失。
  if (specs === null || specs === undefined) selectSpecs(models);
  const reviewMods = review ?? await loadReviewModules(reviewDir ? { dir: reviewDir } : {});
  for (const { export: name } of REVIEW_MODULES) {
    if (typeof reviewMods?.[name] !== 'function') throw new Error(`E 依赖缺少函数 ${name}`);
  }
  const decisionMods = decision ?? await loadDecisionModules(decisionDir ? { dir: decisionDir } : {});
  const base = deps ?? await defaultDeps();
  const state = createSelectionState();
  const memoized = memoizeDecision(decisionMods);
  const wrapped = wrapReviewDeps(base, {
    state, review: reviewMods, decision: memoized,
  });
  const dReport = await runRankingEval({
    models, specs, catalog, deps: wrapped, decision: memoized,
    renderSize, now, command,
  });
  return joinReviewReport(dReport, { state });
}

// ── Markdown / stdout ───────────────────────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report) || !isPlainObject(report.samples)) throw new Error('report 必须是 runSeamReviewEval 的返回');
  if (Object.keys(report.samples).length === 0) throw new Error('报告样本为空集：没有可渲染的样本结果');
}

const METRIC_LABEL = Object.freeze({ partOnly: '零件F1', connection: '连接F1', partColor: '颜色', position: '位置' });
const TABLE_ORDER = Object.freeze(['partOnly', 'connection', 'partColor', 'position']);
const orderKeys = (four) => TABLE_ORDER.map((k) => fmt(four?.[k]));
const orderDelta = (four) => TABLE_ORDER.map((k) => {
  const v = four?.[k];
  if (!isFiniteNumber(v)) return '—';
  const signed = `${v > 0 ? '+' : ''}${v.toFixed(4)}`;
  return v > 0 ? `**${signed}**` : signed;
});
const selectionText = (branch) => {
  if (!branch) return '—';
  if (branch.abstained) return '弃权（保持生产）';
  return `\`${escapeCell(branch.selectedId)}\``;
};
const ratioText = (num, den) => (den === 0 ? '分母为 0，不适用' : `${num}/${den} = ${(num / den * 100).toFixed(1)}%`);

/** 中文 Markdown：21 组 D/E 并列、目标召回、新放行、最终选中、拒因分布与局限。 */
export function formatReviewMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const summary = report.summary ?? summarizeReview(report);
  const lines = [];
  lines.push(`# Phase 18-E4 离线「原 D vs E 缝复核」A/B 对照（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 模型：${summary.modelCount} 个（按样本去重，${report.models.map((m) => `\`${m}\``).join(' / ')}）；`
    + `配置：${summary.configurations} 组（每模型 ${summary.configurationsPerModel} 组 = 0 张 + 固定/推荐各 1/2/3 张）；`
    + `补拍方图后端 ${report.renderSize}×${report.renderSize}`);
  lines.push(`- 成功：${okSamples.length} / ${samples.length}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：每个配置先用同一个 `selectBySeams` 跑原 B3，再在包装函数内做 E 实验，原选择原样返回 C 管线；');
  lines.push('> 原 B3 eligible 行的 E 评分沿用 D2/D3 真实分数，新放行行用 E3 作第一评分、有 gone 时用 E2、否则用 E3 作第二评分，');
  lines.push('> **E1 只作硬否决（valid=false 必拒），不参与分数**；决定仍由原 `decideRetake` 的 `min(calibrated, alternatives)` 与阈值完成。');
  lines.push('> 初筛 `reviewEligible` 不是采纳；七次选择全部完成后才从 C 报告 join 真值指标，决策函数从未见过分数、目标 id 或未来照片。');
  lines.push('');
  lines.push('## 逐配置：D / E 选择与四指标（Δ 相对无补拍生产基线 `replay.selected`）');
  lines.push('');
  lines.push('| 样本 | 配置 | 分支 | 选择 | 零件F1 | 连接F1 | 颜色 | 位置 | Δ零件F1 | Δ连接F1 | Δ颜色 | Δ位置 | 相较生产基线 |');
  lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — | — | — | — | — | — | — | — |`);
      continue;
    }
    for (const c of s.configurations) {
      for (const [branchKey, label] of [['original', '原(D)'], ['proposed', '新(E)']]) {
        const branch = c[branchKey];
        if (!branch) {
          lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${label} | （缺失） | — | — | — | — | — | — | — | — | — |`);
          continue;
        }
        const verdict = branch.regressed.length
          ? `**退化**：${branch.regressed.map((k) => METRIC_LABEL[k]).join('、')}`
          : (METRIC_KEYS.every((k) => branch.delta?.[k] === 0) ? '持平' : '无退化');
        lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${label} | ${selectionText(branch)} | `
          + `${orderKeys(branch.metrics).join(' | ')} | ${orderDelta(branch.delta).join(' | ')} | ${verdict} |`);
      }
    }
  }
  lines.push('');
  lines.push('- `弃权（保持生产）` = `selectedId: null`，分数按定义等于生产基线、差值为 0，**不是提升**。');
  lines.push('- `退化`：该分支任一指标严格低于无补拍生产基线；D 与 E 都如实披露。');
  lines.push('');

  lines.push(`## ${TRACE_CONFIG}：覆盖且双升的目标召回（初筛 vs 最终采纳）`);
  lines.push('');
  lines.push('| 样本 | 覆盖∩target | 旧初筛 eligible | 新总通过 eligible∨reviewEligible | 旧初筛召回 | 新初筛召回 | D 最终选中 | E 最终选中 | D 最终召回 | E 最终召回 |');
  lines.push('|---|---:|---:|---:|---|---|---:|---:|---|---|');
  for (const s of okSamples) {
    const c = s.configurations.find((x) => x.key === TRACE_CONFIG);
    if (!c) continue;
    const targets = c.rows.filter((r) => r.covered && r.target);
    const ids = new Set(targets.map((r) => r.id));
    const eligible = targets.filter((r) => r.eligible === true).length;
    const eligibleOrReview = targets.filter((r) => r.eligible === true || r.reviewEligible === true).length;
    const dHit = c.original.selectedId !== null && ids.has(c.original.selectedId) ? 1 : 0;
    const eHit = c.proposed.selectedId !== null && ids.has(c.proposed.selectedId) ? 1 : 0;
    const den = targets.length;
    lines.push(`| \`${escapeCell(s.id)}\` | ${den} | ${eligible} | ${eligibleOrReview} | `
      + `${ratioText(eligible, den)} | ${ratioText(eligibleOrReview, den)} | ${dHit} | ${eHit} | `
      + `${ratioText(dHit, den)} | ${ratioText(eHit, den)} |`);
  }
  const recall = summary.targetRecall;
  lines.push(`| **合计** | ${recall.denominator} | ${recall.eligible} | ${recall.eligibleOrReview} | `
    + `${ratioText(recall.eligible, recall.denominator)} | ${ratioText(recall.eligibleOrReview, recall.denominator)} | `
    + `${recall.originalSelected} | ${recall.proposedSelected} | `
    + `${ratioText(recall.originalSelected, recall.denominator)} | ${ratioText(recall.proposedSelected, recall.denominator)} |`);
  lines.push('');
  lines.push('- `target` = C 事后判定的「物理可行 split 且零件F1与连接F1同时严格高于真值基线」；`覆盖∩target` 是统一分母。');
  lines.push('- 旧初筛 = 该集合里 `eligible`（旧 B3）通过数；新总通过 = `eligible || reviewEligible`；');
  lines.push('  `reviewEligible` 只表示复核新增，与 `eligible` 互斥，所以并集不会重复计数。');
  lines.push('- D/E 最终选中 = 该配置 `decideRetake` 实际采纳数（弃权不算选中）；分母为 0 时比例不适用。');
  lines.push('');

  lines.push('## 新放行（E 初筛 `reviewEligible`）与指标');
  lines.push('');
  const admitted = summary.admitted;
  const admittedRec = admitted.recommended3;
  lines.push('| 范围 | 新放行（分母） | 双升 | 非双升 | 任一指标下降 | 比例 | 零件或连接F1下降 | 比例 | 其中非目标 | 最终采纳且退化 |');
  lines.push('|---|---:|---:|---:|---:|---|---:|---|---:|---:|');
  for (const [label, scope] of [[`推荐 3 张（\`${TRACE_CONFIG}\`）`, admittedRec], ['全部 21 组累计', admitted]]) {
    lines.push(`| ${label} | ${scope.total} | ${scope.doubleUp} | ${scope.notDoubleUp} | `
      + `${scope.anyMetricDecline} | ${ratioText(scope.anyMetricDecline, scope.total)} | `
      + `${scope.partConnectionDecline} | ${ratioText(scope.partConnectionDecline, scope.total)} | `
      + `${scope.notTarget} | ${scope.adoptedRegressed} |`);
  }
  lines.push('');
  lines.push('- 分母 = 全部新放行（含非目标、含最终未采纳）；为零时比例不适用，不写数字。');
  lines.push('- 「双升 / 非双升」按零件F1与连接F1是否同时高于生产基线划分；与下面的退化统计分列。');
  lines.push('- 「任一指标下降」= 零件F1 / 连接F1 / 颜色 / 位置四项任一严格低于生产基线；');
  lines.push('  「零件或连接F1下降」是它的子集，单列披露，不与非双升混算。');
  lines.push('- 「最终采纳且退化」= 该新增行正是本配置 E 的 `selectedId`，且四项指标任一低于生产基线。');
  lines.push('- 推荐 3 张是全部 21 组的一个配置切片；全部 21 组按配置累计，不按候选去重。');
  lines.push(`- 未诊断（B3 未通过但非 split 或物理不可行）：${admitted.notInspected} 行，不计入任何分母。`);
  lines.push('- 初筛只是「允许进入 E 选择」；是否被选中还要过原 `decideRetake` 的硬门槛、0.55 采纳线与 0.05 滞回。');
  lines.push('');
  if (admitted.rows.length) {
    lines.push('| 样本 | 配置 | 候选 | 零件F1 | 连接F1 | 颜色 | 位置 | 双升 | 任一指标下降 | 零件/连接F1下降 | 非目标 | 最终采纳 |');
    lines.push('|---|---|---|---:|---:|---:|---:|---|---|---|---|---|');
    for (const r of admitted.rows) {
      lines.push(`| \`${escapeCell(r.sample)}\` | \`${r.key}\` | \`${escapeCell(r.id)}\` | `
        + `${orderKeys(r.metrics).join(' | ')} | ${r.doubleUp ? '是' : '否'} | ${r.anyMetricDecline ? '是' : '否'} | `
        + `${r.partConnectionDecline ? '是' : '否'} | ${r.notTarget ? '是' : '否'} | ${r.adopted ? '是' : '否'} |`);
    }
    lines.push('');
  }

  lines.push('## 最终选中：同升 / 任一零件或连接F1下降 / 弃权');
  lines.push('');
  lines.push('| 分支 | 配置数 | 同升 | 任一零件或连接F1下降 | 弃权 | 其它（持平/仅颜色位置变化） |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  const sel = summary.selection;
  for (const [key, label] of [['original', '原(D)'], ['proposed', '新(E)']]) {
    const t = sel[key];
    lines.push(`| ${label} | ${t.total} | ${t.sameUp} | ${t.regression} | ${t.abstained} | ${t.other} |`);
  }
  lines.push('');
  lines.push('- 同升 = 零件F1 与连接F1 同时严格高于生产基线；「任一零件或连接F1下降」= 两者至少一个严格低于生产基线；');
  lines.push('  两类互斥，弃权单列；`其它` 为其余已选中（持平或只有颜色/位置变化）。');
  lines.push('');

  lines.push('## 新拒因分布（全部原 B3 未通过且物理可行的 split）');
  lines.push('');
  const reasons = summary.rejectionReasons ?? {};
  if (!Object.keys(reasons).length) {
    lines.push('- 没有可诊断的新候选（分母为 0），无拒因可列。');
  } else {
    lines.push('| 拒因（通道:原因） | 行数 |');
    lines.push('|---|---:|');
    for (const [reason, count] of Object.entries(reasons)) lines.push(`| \`${escapeCell(reason)}\` | ${count} |`);
    lines.push('');
    lines.push('- 三通道独立运行、所有拒因都保留；同一条候选可同时贡献多条通道拒因。');
  }
  lines.push('');

  lines.push('## 失败样本');
  lines.push('');
  if (!(summary.failed ?? []).length) lines.push('- 无。');
  else {
    for (const id of summary.failed) {
      lines.push(`- \`${id}\`：${samples.find((s) => s.id === id)?.error ?? '—'}`);
    }
  }
  lines.push('');
  lines.push('## 离线口径与局限');
  lines.push('');
  for (const note of report.offlineLimits ?? OFFLINE_LIMITS) lines.push(`- ${note}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短，明细在 JSON / Markdown）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const summary = report.summary ?? summarizeReview(report);
  const lines = [];
  lines.push(`Phase 18-E4 缝复核 A/B 对照：${(report.models ?? []).join(' / ')}`);
  lines.push(`- 模型 ${summary.modelCount} 个（去重）/ 配置 ${summary.configurations} 组；成功 ${summary.scored} / ${summary.samples}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.join('、')}` : ''));
  const tr = summary.targetRecall;
  lines.push(`- 推荐3张覆盖∩target ${tr.denominator}：旧初筛 ${tr.eligible}，新总通过 ${tr.eligibleOrReview}，`
    + `D 最终选中 ${tr.originalSelected}，E 最终选中 ${tr.proposedSelected}`);
  const ad = summary.admitted;
  lines.push(`- 新放行 ${ad.total}：任一指标下降 ${ad.anyMetricDecline}，其中最终采纳且退化 ${ad.adoptedRegressed}`
    + `（推荐3张切片 ${ad.recommended3.total} / ${ad.recommended3.anyMetricDecline} / ${ad.recommended3.adoptedRegressed}）`);
  return `${lines.join('\n')}\n`;
}

/** 只写显式指定的 json / md（必要时创建父目录），不碰其它文件。 */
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
    fs.writeFileSync(target, formatReviewMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

const commandOf = (args) => {
  const parts = ['node', 'tools/eval-seam-review.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持七配置离线对照模式（见 --help）');
      const report = await runSeamReviewEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-seam-review: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
