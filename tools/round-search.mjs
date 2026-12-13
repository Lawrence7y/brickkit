#!/usr/bin/env node
/**
 * @fileoverview Phase 21-C：有限预算的混合候选 + 单轮自动选择（圆板替换）。
 *
 * ── 只做编排，不做诊断 ────────────────────────────────────────────────────────
 * 两个候选来源各拿固定额度，互不补借，跑在同一份初始模型上：
 *   · `ordinary`：复用 19-C `generateMultilayerCandidates`（不传 schedule，limit = 128），
 *     再用 19-B `selectMultilayer` 的**原选择**判定旧赢家；
 *   · `repair`：复用 20-D `runProgressiveRepair`（limit = 128、maxSteps = 1），
 *     真实提案与外形打分来自 20-A/20-C/20-B（`repair-shape` / `repair-variants` / `repair-evidence`），
 *     旧外形赢家取该轮 `selectedId`。
 * 圆板的照片证据（21-A）与逐颗颜色（21-B）只由外部注入，本模块不替它们做像素判断。
 *
 * ── 选择优先级（避免跨算法比较分数）─────────────────────────────────────────
 *   1. 旧普通算法（`selectMultilayer`）明确选中的赢家优先；
 *   2. 其次旧外形算法（`runProgressiveRepair` 首轮）明确选中的赢家；
 *   3. 再在有充分证据的圆板里取 21-A 证据分最高者（同分取候选 id 字典序最小）；
 *   4. 都没有就弃权（`selectedId: null`，`selected` 恒等于入参基线）。
 * `variant`（同包络替身）永不自动采纳；选中者必定 `eligible === true`。
 *
 * ── 普通池的证据口径 ────────────────────────────────────────────────────────
 * 19-B 的证据格式是逐组缝的计数，不是 photoId 列表；本模块**不伪造** photoId，
 * 普通行一律 `evidence.supported = false`、`evidence.evidence = []`，但保留 19-B 的理由与分数，
 * 旧赢家仍按原算法结果可选（`eligible = true`）—— 这是题面允许的唯一跨格式例外，
 * 且只标赢家、不把其他普通候选说成可选。
 *
 * ── 圆板采纳门槛（全部满足才 `eligible`）────────────────────────────────────
 *   · 物理有效（未通过物理复验的圆板**不调用** 21-A/21-B）；
 *   · 21-A 声称支持，证据 photoId 全部能在 `grid.colorViews` 里精确对上，且至少两条不同视角
 *     非共线（`|dot| <= 0.9`）；
 *   · 21-B 对每个新增件各给一行，全部 `supported`，建议色是真实目录色号，每颗自己的证据也有
 *     至少两条真实非共线视角，且无强反证（`conflict` 为空）；
 *   · 彩色版本只改新增件 `color`，保留锁、接触、碰撞、`validate` 双审计与「无新增告警」复验通过
 *     （复用 `local-search.js` 的 `protectedIds` / `contacts` / `warningKeys` / `noNewWarnings`）；
 *   · 建议色若落在透明调色板（`alpha < 1` 或名为 `Trans*` / 含「透明」），视为透光风险，不自动采纳。
 * 颜色证据不足时**不补默认色**：`coloredModel` 保持 `null`，候选不得被自动采用。
 * `coloredModel` 允许在形状证据不成立时作为离线诊断给出（common.md 的例外），选择只看 `eligible`。
 *
 * ── 逐视角诊断（21-A/21-B 的 views）────────────────────────────────────────
 * 21-A 的 `views` 数组**原样保留**到 `row.evidence.views`（采纳与拒绝都保留，逐条浅拷贝，不改入参）；
 * 21-B 的逐件 `views` 同样保留。几何与逐件颜色都**独立**核对其中 `state === 'contradicts'`：
 * 顶层 `supported === true` 不能覆盖视角级强反证——自相矛盾的回包一律明示拒绝（并记入 `stats.errors`），
 * 而真实的 `supported === false` + 反证是正常拒绝。视角条目缺字符串 `state`、或 `reason` 以
 * `view-error` 开头（该视角估计抛错）属回包缺陷，同样记入 `stats.errors`，不当普通无证据。
 *
 * ── 预算与失败口径 ──────────────────────────────────────────────────────────
 * 两源各固定 128，`stats.attempted` 恒等于回包里真实候选行数（含物理失败），`ordinary + repair`
 * 必须等于它、且各自不得超过 128（不补借、总数 ≤ 256）。注入的 21-A/21-B 抛错、回包形状不符、
 * 必要的布尔值/色号字段缺失或视角异常，一律记入 `stats.errors` 并把该件视为不可支持，
 * **绝不伪装成弃权**；来源模块抛错同样显式记录；真实行数超预算直接抛错，不截断、不重报。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 * · 同步纯函数、零 I/O：不读 out / 真值 / 参考模型 / 分数，不联网，不改任何入参（模型浅拷后只换新件 id/色）。
 * · 候选 id 原样保留；新增件 id 统一改写成确定性的 `r21-<行号>-<序号>`，因为两源按同一基线生成的
 *   `local-N` 会跨候选撞号（21-D 的回包校验要求逐件 id 全局唯一）。行号固定为「普通先行、修复在后」。
 * · 不按样本、候选编号、颜色或机位名特化；排序与改写全部是确定性函数。
 *
 * @param {object} input
 * @param {object} input.model   基线完整模型（不会被改动）
 * @param {object} input.catalog 合并目录 `{ parts, colors }`
 * @param {object} input.grid    诊断网格（含 `colorViews` / `projectVoxelToView`）
 * @param {object} input.index   `buildMultilayerIndex(catalog)` 的结果
 * @param {Function} input.scoreRoundEvidence 21-A `scoreRoundEvidence`
 * @param {Function} input.estimateRoundColors 21-B `estimateRoundColors`
 * @returns {{baseline:object, selected:object, selectedId:string|null, candidates:Array,
 *   stats:{attempted:number, valid:number, ordinary:number, repair:number, errors:string[]}}}
 */

import { validate } from '../src/core/core.js';
import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { STRUCTURAL_CODES } from '../src/core/optimize/evaluate.js';
import {
  contacts, noNewWarnings, protectedIds, warningKeys,
} from '../src/core/convert/choices/local-search.js';
import { generateMultilayerCandidates } from './multilayer-solver.mjs';
import { selectMultilayer } from './multilayer-evidence.mjs';
import { runProgressiveRepair } from './progressive-repair.mjs';
import { proposeShapeRepairs } from './repair-shape.mjs';
import { proposeVariantRepairs } from './repair-variants.mjs';
import { scoreShapeRepair } from './repair-evidence.mjs';

// ── 固定预算与阈值（与 21-D 的离线评测口径一致）──────────────────────────────
export const ORDINARY_LIMIT = 128;
export const REPAIR_LIMIT = 128;
export const TOTAL_LIMIT = ORDINARY_LIMIT + REPAIR_LIMIT;

const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });
const STRUCTURAL = new Set(STRUCTURAL_CODES);
const ROUND_KIND = 'round';
const VARIANT_KIND = 'variant';
const NONCOLLINEAR_COS = 0.9;
const ADDED_ID_PREFIX = 'r21-';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFn = (v) => typeof v === 'function';
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function cleanScore(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(clamp01(n) * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const [x, y, z] = dir.map(Number);
  if (![x, y, z].every(Number.isFinite)) return null;
  const n = Math.hypot(x, y, z);
  if (!(n > 1e-9)) return null;
  return [x / n, y / n, z / n];
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** 真实机位表：`photoId → 单位 cam.dir`。只认同时具备非空 photoId 与可归一化 cam.dir 的视角。 */
function viewDirections(grid) {
  const map = new Map();
  for (const view of Array.isArray(grid?.colorViews) ? grid.colorViews : []) {
    const id = typeof view?.photoId === 'string' && view.photoId.trim() ? view.photoId : null;
    const dir = unitDir(view?.cam?.dir);
    if (id && dir && !map.has(id)) map.set(id, dir);
  }
  return map;
}

/** 只保留真实登记的 photoId（去重、保序）；子串/自造 id/重复一律不计。 */
function realPhotoIds(list, views) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry !== 'string') continue;
    if (!views.has(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

/** 至少两条不同真实视角，且存在一对 |dot| <= 0.9；没有机位数据时恒不成立。 */
function independentPairOk(ids, views) {
  if (!views.size || ids.length < 2) return false;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = views.get(ids[i]);
      const b = views.get(ids[j]);
      if (!a || !b) continue;
      if (Math.abs(dot3(a, b)) <= NONCOLLINEAR_COS + 1e-9) return true;
    }
  }
  return false;
}

function hasCatalogColor(catalog, color) {
  return Number.isSafeInteger(color) && color >= 0
    && Object.hasOwn(catalog?.colors ?? {}, String(color));
}

/** 透明/半透明调色板：`alpha < 1`、`Trans*` 命名或中文含「透明」。 */
function transparentColor(catalog, color) {
  const entry = catalog?.colors?.[String(color)];
  if (!isObject(entry)) return false;
  const alpha = Number(entry.alpha);
  if (Number.isFinite(alpha) && alpha < 1) return true;
  const name = typeof entry.name === 'string' ? entry.name : '';
  const zh = typeof entry.zh === 'string' ? entry.zh : '';
  return /^Trans\b/i.test(name) || zh.includes('透明');
}

const sameStringSet = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));

function partIdsOf(model) {
  return new Set(Array.isArray(model?.parts) ? model.parts.map((p) => p?.id) : []);
}

/** 台账：`candidates` 与基线真实差集必须完全一致（错回包直接抛错，不静默吞行）。 */
function assertDelta(baseline, candidate, label) {
  const beforeIds = partIdsOf(baseline);
  const afterIds = partIdsOf(candidate?.model);
  const expectedRemoved = [...beforeIds].filter((id) => !afterIds.has(id)).sort();
  const expectedAdded = [...afterIds].filter((id) => !beforeIds.has(id)).sort();
  const gotRemoved = [...candidate.removedIds].sort();
  const gotAdded = [...candidate.addedIds].sort();
  if (JSON.stringify(gotRemoved) !== JSON.stringify(expectedRemoved)) {
    throw new Error(`${label} 的 removedIds 与真实差集不符（声明 ${JSON.stringify(gotRemoved)}，实际 ${JSON.stringify(expectedRemoved)}）`);
  }
  if (JSON.stringify(gotAdded) !== JSON.stringify(expectedAdded)) {
    throw new Error(`${label} 的 addedIds 与真实差集不符（声明 ${JSON.stringify(gotAdded)}，实际 ${JSON.stringify(expectedAdded)}）`);
  }
}

/** 新增件 id 改写：保留几何/颜色/姿态，只换成全局唯一的确定性 id。 */
function renamedModel(model, addedIds, rowIndex, usedIds) {
  const map = new Map();
  const parts = model.parts.map((part) => {
    if (!addedIds.includes(part.id)) return part;
    const k = map.size + 1;
    let id = `${ADDED_ID_PREFIX}${rowIndex}-${k}`;
    for (let bump = 0; usedIds.has(id); bump++) id = `${ADDED_ID_PREFIX}${rowIndex}-${k}x${bump}`;
    usedIds.add(id);
    map.set(part.id, id);
    return { ...part, id };
  });
  return { model: { ...model, parts }, map };
}

function normalizeEvidence(raw) {
  if (!isObject(raw)) return null;
  const supported = raw.supported === true;
  const score = Number(raw.score);
  const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason : 'unsupported';
  const list = Array.isArray(raw.evidence) ? raw.evidence : null;
  if (!Number.isFinite(score) || score < 0 || score > 1 || !list) return null;
  return { supported, score: cleanScore(score), reason, evidence: list };
}

/** 来源自带的普通/外形证据：只保留真实 photoId；声称支持但凑不出非共线双视角就显式降级并记账。 */
function sanitizeSourceEvidence(raw, views, label, errors) {
  const normalized = normalizeEvidence(raw);
  if (!normalized) {
    errors.push(`${label} 的证据回包形状不符（需要 {supported,score∈[0,1],reason,evidence:[]}）`);
    return { supported: false, score: 0, reason: 'evidence-malformed（已记入 stats.errors）', evidence: [] };
  }
  const ids = realPhotoIds(normalized.evidence, views);
  if (!normalized.supported) {
    return { supported: false, score: normalized.score, reason: normalized.reason, evidence: ids };
  }
  if (!(normalized.score > 0)) {
    errors.push(`${label} 声称受照片支持但分数为 ${normalized.score}（支持必须落在 (0,1]）`);
    return {
      supported: false,
      score: 0,
      reason: `${normalized.reason}（声称支持但分数不在 (0,1]，拒作支持）`,
      evidence: ids,
    };
  }
  if (!independentPairOk(ids, views)) {
    errors.push(`${label} 声称受照片支持，但真实机位证据凑不出两条非共线 photoId（${ids.length} 条真实、${views.size} 台机位）`);
    return {
      supported: false,
      score: normalized.score,
      reason: `${normalized.reason}（证据 photoId 未通过真实机位非共线核验，拒作支持）`,
      evidence: ids,
    };
  }
  return { supported: true, score: normalized.score, reason: normalized.reason, evidence: ids };
}

const VIEW_ERROR_PREFIX = 'view-error';

/**
 * 21-A/21-B 的 `views`：**原样保留**（逐条浅拷贝，不复制、不改写、不借用其中像素），
 * 同时独立核对视角判据——顶层 `supported` 不能覆盖视角级的强反证：
 *   · `state === 'contradicts'` 逐视角计数，供几何/逐件颜色分别否决；
 *   · `reason` 以 `view-error` 开头（该视角估计抛错）或缺少字符串 `state` 属回包缺陷，
 *     不是「普通无证据」，一律记入 `stats.errors`。
 * 返回的条目是拷贝，调用方后续任何改写都不会污染 21-A/21-B 的入参回包。
 */
function preserveViews(raw, label, errors) {
  if (raw === undefined) return { present: false, views: null, contradicts: 0 };
  if (!Array.isArray(raw)) {
    errors.push(`${label} 的 views 不是数组（回包字段非法，已记入 stats.errors）`);
    return { present: true, views: null, contradicts: 0 };
  }
  const views = [];
  let contradicts = 0;
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isObject(entry)) {
      errors.push(`${label} 的 views[${i}] 不是对象（回包字段非法，已记入 stats.errors）`);
      views.push(entry);
      continue;
    }
    if (typeof entry.state !== 'string') {
      errors.push(`${label} 的 views[${i}] 缺少字符串 state（回包字段非法，已记入 stats.errors）`);
    }
    if (entry.state === 'contradicts') contradicts++;
    if (typeof entry.reason === 'string' && entry.reason.startsWith(VIEW_ERROR_PREFIX)) {
      errors.push(`${label} 的 views[${i}]（${String(entry.photoId ?? '?')}）视角异常：${entry.reason}`);
    }
    views.push({ ...entry });
  }
  return { present: true, views, contradicts };
}

/** 21-A 回包：字段缺失/形状不符记入 errors；声称支持但证据或视角反证不过同样显式降级。 */
function roundEvidenceOf(raw, views, label, errors) {
  if (!isObject(raw)) {
    errors.push(`${label} 的 scoreRoundEvidence 回包不是对象（已显式记录，不伪装成弃权）`);
    return { supported: false, score: 0, reason: 'round-evidence-malformed（已记入 stats.errors）', evidence: [] };
  }
  const viewInfo = preserveViews(raw.views, `${label} 的 21-A`, errors);
  const withViews = (evidence) => (viewInfo.views ? { ...evidence, views: viewInfo.views } : evidence);

  const invalid = [];
  if (typeof raw.supported !== 'boolean') invalid.push('supported 必须是布尔值');
  const score = Number(raw.score);
  if (!Number.isFinite(score) || score < 0 || score > 1) invalid.push('score 必须是 [0,1] 内的有限数');
  if (typeof raw.reason !== 'string' || !raw.reason.trim()) invalid.push('reason 必须是非空字符串');
  if (!Array.isArray(raw.evidence)) invalid.push('evidence 必须是数组');
  if (invalid.length) {
    errors.push(`${label} 的 scoreRoundEvidence 回包字段非法：${invalid.join('；')}`);
    return withViews({
      supported: false,
      score: 0,
      reason: `round-evidence-malformed：${invalid.join('；')}（已记入 stats.errors）`,
      evidence: [],
    });
  }

  const base = sanitizeSourceEvidence(
    { supported: raw.supported, score, reason: raw.reason, evidence: raw.evidence },
    views, label, errors,
  );
  if (viewInfo.contradicts > 0) {
    if (base.supported) {
      errors.push(`${label} 的回包自相矛盾：supported=true 却有 ${viewInfo.contradicts} 个视角 state=contradicts`);
      base.supported = false;
      base.score = 0;
      base.reason = `${base.reason}（回包自相矛盾：顶层 supported=true 却有视角 state=contradicts，拒作支持）`;
    } else if (!base.reason.includes('contradicts')) {
      base.reason = `${base.reason}（几何反证：${viewInfo.contradicts} 个视角 state=contradicts）`;
    }
  }
  return withViews(base);
}

function entrySupported(entry, catalog, views) {
  if (!isObject(entry)) return false;
  if (entry.supported !== true) return false;
  if (entry.color === null || !hasCatalogColor(catalog, entry.color)) return false;
  if (entry.conflict !== null && entry.conflict !== undefined) return false; // 强反证：不背书
  if (entry.transparentAmbiguity === true) return false; // 透光性歧义：掩膜证明不了实体外形
  const ids = realPhotoIds(entry.evidence, views);
  if (!independentPairOk(ids, views)) return false;
  return true;
}

/** 21-B 回包 → 每颗新增件一行；形状/编号不符显式记错并返回 null（不补默认色）。 */
function colorsOf(raw, addedIds, catalog, views, label, errors, fallbackReason = null) {
  if (fallbackReason) {
    return {
      parts: addedIds.map((id) => ({
        id, color: null, confidence: 0, supported: false,
        reason: `${fallbackReason}（不补默认色）`, evidence: [],
      })),
    };
  }
  if (!isObject(raw) || !Array.isArray(raw.parts)) {
    errors.push(`${label} 的 estimateRoundColors 回包形状不符（缺少 parts 数组，已显式记录）`);
    return null;
  }
  const byId = new Map();
  for (const entry of raw.parts) {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id) {
      errors.push(`${label} 的 estimateRoundColors 回包含非法行（id 缺失）`);
      return null;
    }
    if (byId.has(entry.id)) {
      errors.push(`${label} 的 estimateRoundColors 回包 parts 内 id 重复：${entry.id}`);
      return null;
    }
    byId.set(entry.id, entry);
  }
  const expected = [...addedIds].sort();
  const got = [...byId.keys()].sort();
  if (JSON.stringify(got) !== JSON.stringify(expected)) {
    errors.push(`${label} 的 estimateRoundColors 必须为每个新增件恰好一行（期望 ${JSON.stringify(expected)}，收到 ${JSON.stringify(got)}）`);
    return null;
  }
  const parts = addedIds.map((id) => {
    const entry = byId.get(id);
    const viewInfo = preserveViews(entry.views, `${label} 新增件 ${id} 的 21-B`, errors);
    let fieldInvalid = false;
    if (typeof entry.supported !== 'boolean') {
      errors.push(`${label} 新增件 ${id} 的 supported 必须是布尔值（回包字段缺失/非法，已记入 stats.errors）`);
      fieldInvalid = true;
    }
    if (!Object.hasOwn(entry, 'color') || entry.color === undefined) {
      errors.push(`${label} 新增件 ${id} 缺少 color 色号字段（回包字段缺失，不补默认）`);
      fieldInvalid = true;
    }
    const confidence = Number(entry.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      errors.push(`${label} 新增件 ${id} 的颜色 confidence 不在 [0,1]（收到 ${String(entry.confidence)}）`);
    }
    if (typeof entry.reason !== 'string') {
      errors.push(`${label} 新增件 ${id} 的颜色 reason 不是字符串`);
    }
    if (!Array.isArray(entry.evidence)) {
      errors.push(`${label} 新增件 ${id} 的颜色 evidence 不是数组`);
    }
    const ids = realPhotoIds(entry.evidence, views);
    const color = entry.color === null || entry.color === undefined ? null : entry.color;
    if (color !== null && !hasCatalogColor(catalog, color)) {
      errors.push(`${label} 新增件 ${id} 的建议色 ${String(color)} 不是真实目录色号（不补默认）`);
    }
    const conflict = entry.conflict !== null && entry.conflict !== undefined;
    const ambiguous = entry.transparentAmbiguity === true;
    let supported = !fieldInvalid && entrySupported(entry, catalog, views);
    let reason = typeof entry.reason === 'string' ? entry.reason : '';
    if (entry.supported === true && !supported && !reason.includes('拒作支持')) {
      reason = `${reason || 'unsupported'}（颜色证据未通过真实非共线双视角/强反证/透光歧义核验，拒作支持）`;
    }
    // 逐件颜色同样独立看自己 supplied views 里的强反证：顶层 supported=true 不能覆盖它。
    if (viewInfo.contradicts > 0) {
      supported = false;
      if (entry.supported === true) {
        errors.push(`${label} 新增件 ${id} 的颜色回包自相矛盾：supported=true 却有 ${viewInfo.contradicts} 个视角 state=contradicts`);
        reason = `${reason || 'unsupported'}（颜色回包自相矛盾：顶层 supported=true 却有视角 state=contradicts，拒作支持）`;
      } else if (!reason.includes('contradicts')) {
        reason = `${reason || 'unsupported'}（颜色反证：${viewInfo.contradicts} 个视角 state=contradicts）`;
      }
    }
    return {
      id,
      color,
      confidence: Number.isFinite(confidence) ? Math.round(clamp01(confidence) * 1e4) / 1e4 : 0,
      supported,
      reason,
      evidence: ids,
      material: typeof entry.material === 'string' ? entry.material : 'unconfirmed',
      transparentAmbiguity: ambiguous,
      weak: entry.weak === true,
      conflict: conflict ? entry.conflict : null,
      ...(viewInfo.views ? { views: viewInfo.views } : {}),
    };
  });
  return { parts };
}

/** 彩色版本：只改新增件的 color，其余零件原样（同一对象引用，逐字段不变）。 */
function buildColored(model, addedIds, colorById) {
  const added = new Set(addedIds);
  return {
    ...model,
    parts: model.parts.map((part) => (added.has(part.id) ? { ...part, color: colorById.get(part.id) } : part)),
  };
}

/**
 * 彩色版本复验：锁、接触、碰撞、`validate` 双审计 + 无新增告警。
 * 颜色本身不改变几何，所以接触/碰撞应与原候选逐键一致；这里按真实接口重算，不复用候选自述。
 */
function coloredReasons({ baseline, baselineReport, catalog, candidate, colored }) {
  const reasons = [];
  const addedSet = new Set(candidate.addedIds);
  const defs = catalog?.parts ?? {};
  const baselineLocks = protectedIds(baseline);
  for (const id of candidate.removedIds) if (baselineLocks.has(id)) reasons.push('locked-removed');
  for (const id of candidate.addedIds) if (baselineLocks.has(id)) reasons.push('locked-added');

  const coloredById = new Map(colored.parts.map((p) => [p.id, p]));
  const addedParts = candidate.model.parts.filter((p) => addedSet.has(p.id));
  const coloredAdded = candidate.addedIds.map((id) => coloredById.get(id)).filter(Boolean);
  if (coloredAdded.length !== addedParts.length) reasons.push('missing-added-part');

  const outsideParts = candidate.model.parts.filter((p) => !addedSet.has(p.id));
  if ([...addedParts, ...outsideParts].some((p) => !defs[p.part])) {
    reasons.push('catalog-missing');
    return [...new Set(reasons)];
  }

  const outsideBoxes = outsideParts.map((p) => ({ id: p.id, boxes: partBoxes(p, defs[p.part]) }));
  for (const part of coloredAdded) {
    const boxes = partBoxes(part, defs[part.part]);
    if (outsideBoxes.some((q) => boxesCollide(boxes, q.boxes))) reasons.push('overlap');
  }

  const outsideConn = outsideParts.map((p) => ({ id: p.id, ...partConnectors(p, defs[p.part]) }));
  const beforeContacts = contacts(addedParts, outsideConn, catalog);
  const afterContacts = contacts(coloredAdded, outsideConn, catalog);
  if (!sameStringSet(beforeContacts, afterContacts)) reasons.push('contacts-changed');

  let report = null;
  try {
    report = validate(colored, catalog, AUDIT);
  } catch (err) {
    reasons.push('validate-threw');
  }
  if (report) {
    if (!report.ok) reasons.push('validate-errors');
    if (report.stats?.connectedComponents !== 1) reasons.push('disconnected');
    for (const warning of report.warnings) if (STRUCTURAL.has(warning.code)) reasons.push(warning.code);
    // 拆合出的新件回映射到它替换的原件，与 20-D 的告警口径一致。
    const back = new Map();
    if (candidate.removedIds.length === 1) {
      for (const id of candidate.addedIds) back.set(id, candidate.removedIds[0]);
    }
    const afterKeys = warningKeys(report, new Map(colored.parts.map((p) => [p.id, p])), back);
    const beforeKeys = warningKeys(baselineReport, new Map(baseline.parts.map((p) => [p.id, p])), new Map());
    if (!noNewWarnings(afterKeys, beforeKeys)) reasons.push('new-warning');
  }
  return [...new Set(reasons)];
}

function assertListOfIds(value, label) {
  if (!Array.isArray(value) || !value.every((id) => typeof id === 'string' && id)) {
    throw new Error(`${label} 必须是 id 字符串数组`);
  }
}

/** 一个来源候选 → 统一行（原 id 保留，新增件 id 全局唯一化，差集核对）。 */
function baseRow(baseline, candidate, source, rowIndex, usedIds) {
  const label = `${source} 候选 #${rowIndex + 1}`;
  if (!isObject(candidate)) throw new Error(`${label} 不是对象`);
  const id = candidate.id;
  if (typeof id !== 'string' || !id) throw new Error(`${label} 缺少非空 id`);
  assertListOfIds(candidate.removedIds, `${label} 的 removedIds`);
  assertListOfIds(candidate.addedIds, `${label} 的 addedIds`);
  if (!isObject(candidate.model) || !Array.isArray(candidate.model.parts) || !candidate.model.parts.length) {
    throw new Error(`${label} 缺少完整候选模型`);
  }
  if (!isObject(candidate.physical) || typeof candidate.physical.valid !== 'boolean'
    || !Array.isArray(candidate.physical.reasons)) {
    throw new Error(`${label} 的 physical 必须是 {valid:boolean, reasons:[]}`);
  }
  if (typeof candidate.kind !== 'string' || !candidate.kind) throw new Error(`${label} 缺少 kind`);
  const renamed = renamedModel(candidate.model, candidate.addedIds, rowIndex, usedIds);
  const addedIds = candidate.addedIds.map((oldId) => renamed.map.get(oldId));
  const row = {
    id,
    kind: candidate.kind,
    model: renamed.model,
    removedIds: candidate.removedIds.slice(),
    addedIds,
    physical: { valid: candidate.physical.valid, reasons: candidate.physical.reasons.slice() },
    source,
    eligible: false,
    evidence: { supported: false, score: 0, reason: 'not-scored', evidence: [] },
    colors: null,
    coloredModel: null,
  };
  assertDelta(baseline, row, label);
  return row;
}

/**
 * 纯装配 + 选择：测试可直接注入小候选，不依赖 21-A/21-B 落地。
 * 生产路径由 `runRoundSearch` 先跑两源再调用本函数。
 *
 * @param {object} input
 * @param {object} input.model
 * @param {object} input.catalog
 * @param {object} input.grid
 * @param {Array} [input.ordinaryCandidates]
 * @param {{selectedId:string|null, rows:Array}} [input.ordinarySelection]
 * @param {Array} [input.repairCandidates]
 * @param {string|null} [input.repairSelectedId]
 * @param {Function} input.scoreRoundEvidence
 * @param {Function} input.estimateRoundColors
 * @param {string[]} [input.sourceErrors] 两源自身的错误（原样并入 stats.errors）
 * @returns {{baseline:object, selected:object, selectedId:string|null, candidates:Array,
 *   stats:{attempted:number, valid:number, ordinary:number, repair:number, errors:string[]}}}
 */
export function assembleRoundSearch({
  model, catalog, grid,
  ordinaryCandidates = [], ordinarySelection = null,
  repairCandidates = [], repairSelectedId = null,
  scoreRoundEvidence, estimateRoundColors, sourceErrors = [],
} = {}) {
  if (!isObject(model) || !Array.isArray(model.parts) || !model.parts.length) {
    throw new Error('round-search: 缺少有效基线模型（{parts:[]}）');
  }
  if (!isObject(catalog) || !isObject(catalog.parts)) throw new Error('round-search: 缺少合并目录 {parts}');
  if (!isObject(grid)) throw new Error('round-search: 缺少诊断网格');
  if (!isFn(scoreRoundEvidence) || !isFn(estimateRoundColors)) {
    throw new Error('round-search: 必须注入 scoreRoundEvidence 与 estimateRoundColors（外部只注入 21-A/21-B）');
  }
  if (!Array.isArray(ordinaryCandidates) || !Array.isArray(repairCandidates)) {
    throw new Error('round-search: 两源候选必须是数组');
  }
  const errors = [...(Array.isArray(sourceErrors) ? sourceErrors.filter((m) => typeof m === 'string') : [])];
  const stats = {
    attempted: 0, valid: 0, ordinary: 0, repair: 0, errors,
  };
  if (ordinaryCandidates.length > ORDINARY_LIMIT) {
    throw new Error(`round-search: 普通池真实行数 ${ordinaryCandidates.length} 超过固定上限 ${ORDINARY_LIMIT}（不补借）`);
  }
  if (repairCandidates.length > REPAIR_LIMIT) {
    throw new Error(`round-search: 修复池真实行数 ${repairCandidates.length} 超过固定上限 ${REPAIR_LIMIT}（不补借）`);
  }
  if (ordinaryCandidates.length + repairCandidates.length > TOTAL_LIMIT) {
    throw new Error('round-search: 总尝试超过 256（不截断、不重报）');
  }
  if (repairSelectedId !== null && repairSelectedId !== undefined && typeof repairSelectedId !== 'string') {
    throw new Error('round-search: repairSelectedId 必须是非空字符串或 null');
  }
  const ordinaryWinnerId = isObject(ordinarySelection) && typeof ordinarySelection.selectedId === 'string'
    ? ordinarySelection.selectedId : null;

  const views = viewDirections(grid);
  let baselineReport = null;
  try {
    baselineReport = validate(model, catalog, AUDIT);
  } catch (err) {
    errors.push(`基线 validate 抛错，彩色版本将无法复验：${err?.message ?? err}`);
  }

  const usedIds = new Set(partIdsOf(model));
  for (const candidate of [...ordinaryCandidates, ...repairCandidates]) {
    if (isObject(candidate) && Array.isArray(candidate.model?.parts)) {
      for (const part of candidate.model.parts) if (typeof part?.id === 'string') usedIds.add(part.id);
    }
  }
  const rows = [];
  const rowIds = new Set();
  const push = (candidate, source) => {
    const row = baseRow(model, candidate, source, rows.length, usedIds);
    if (rowIds.has(row.id)) throw new Error(`round-search: 候选 id 重复：${row.id}（两源必须各自保住原 id）`);
    rowIds.add(row.id);
    rows.push(row);
    return row;
  };

  // 顺序固定：普通在前、修复在后；行号即两源真实尝试顺序。
  const ordinaryRowById = new Map();
  if (isObject(ordinarySelection) && Array.isArray(ordinarySelection.rows)) {
    for (const entry of ordinarySelection.rows) {
      if (isObject(entry) && typeof entry.id === 'string') ordinaryRowById.set(entry.id, entry);
    }
  } else if (ordinaryCandidates.length) {
    errors.push('selectMultilayer 回包缺少 rows 数组，普通池无法保留原算法判定');
  }
  if (ordinaryWinnerId && !ordinaryCandidates.some((c) => c?.id === ordinaryWinnerId)) {
    errors.push(`selectMultilayer 选中的 ${ordinaryWinnerId} 不在普通候选内（非法选择，已显式记录）`);
  }

  {
    for (const candidate of ordinaryCandidates) {
      const row = push(candidate, 'ordinary');
      const selRow = ordinaryRowById.get(row.id) ?? null;
      const isWinner = ordinaryWinnerId === row.id;
      const original = selRow && typeof selRow.reason === 'string' && selRow.reason.trim()
        ? selRow.reason : '无 selectMultilayer 判定行';
      const declaredEligible = Boolean(selRow && selRow.eligible === true);
      if (isWinner && !declaredEligible) {
        errors.push(`selectMultilayer 选中 ${row.id} 却未标记 eligible（原算法回包自相矛盾）`);
      }
      row.evidence = {
        supported: false,
        score: selRow ? cleanScore(selRow.score) : 0,
        reason: `${isWinner ? '旧普通算法（selectMultilayer）选中赢家' : '旧普通算法未选中'}：${original}`
          + '（普通池证据是逐缝计数而不是 photoId 列表，不伪造照片支持；旧赢家按原算法结果保留，不跨算法比较分数）',
        evidence: [],
      };
      row.eligible = Boolean(isWinner && declaredEligible && row.physical.valid);
      if (isWinner && !row.physical.valid) {
        row.evidence.reason += `；物理复验不通过（${row.physical.reasons.join(', ') || 'unknown'}），不可选`;
      }
    }

    for (const candidate of repairCandidates) {
      const row = push(candidate, 'repair');
      const isWinner = typeof repairSelectedId === 'string' && repairSelectedId === row.id;
      row.evidence = sanitizeSourceEvidence(candidate.evidence, views, `修复池候选 ${row.id}`, errors);
      if (row.kind === VARIANT_KIND) {
        row.eligible = false;
        if (row.evidence.supported) {
          row.evidence.reason = `${row.evidence.reason}；variant 恒不自动采纳`;
        }
      } else if (row.kind === ROUND_KIND) {
        row.eligible = false; // 由 21-A/21-B 决定
      } else {
        row.eligible = Boolean(isWinner && row.physical.valid && row.evidence.supported);
        if (isWinner && !row.evidence.supported) {
          row.evidence.reason = `${row.evidence.reason}；旧外形算法选中但照片证据未受支持，不自动采纳`;
        }
        if (isWinner && !row.physical.valid) {
          row.evidence.reason = `${row.evidence.reason}；旧外形算法选中但物理不通过，不自动采纳`;
        }
      }
      if (isWinner && row.kind === VARIANT_KIND) {
        errors.push(`修复池选中的 ${row.id} 是 variant（恒不自动采纳，已显式记录）`);
      }
    }
  }
  if (repairSelectedId && !repairCandidates.some((c) => c?.id === repairSelectedId)) {
    errors.push(`runProgressiveRepair 选中的 ${repairSelectedId} 不在修复候选内（非法选择，已显式记录）`);
  }

  // ── 物理不合格一律不得计成照片支持（普通/外形/圆板的共同口径）──────────────
  for (const row of rows) {
    if (row.physical.valid || row.kind === ROUND_KIND) continue;
    row.eligible = false;
    row.evidence = {
      supported: false,
      score: 0,
      reason: `${row.evidence.reason}；物理复验不通过（${row.physical.reasons.join(', ') || 'physical.valid=false'}），`
        + '不得计成照片支持',
      evidence: [],
    };
  }

  // ── 圆板：物理有效才调用 21-A/21-B；物理不合格不消耗诊断 ──────────────────
  for (const row of rows) {
    if (row.kind !== ROUND_KIND) continue;
    if (!row.physical.valid) {
      row.evidence = {
        supported: false,
        score: 0,
        reason: `physical-invalid-not-scored：${row.physical.reasons.join(', ') || 'physical.valid=false'}（未调用 21-A/21-B）`,
        evidence: [],
      };
      continue;
    }
    const abCandidate = {
      id: row.id,
      kind: row.kind,
      model: row.model,
      removedIds: row.removedIds,
      addedIds: row.addedIds,
      physical: row.physical,
    };
    let rawA = null;
    try {
      rawA = scoreRoundEvidence({ model, candidate: abCandidate, catalog, grid });
    } catch (err) {
      errors.push(`scoreRoundEvidence 抛错（候选 ${row.id}）：${err?.message ?? err}`);
    }
    row.evidence = roundEvidenceOf(rawA, views, `候选 ${row.id}`, errors);

    let rawB = null;
    let bThrew = null;
    try {
      rawB = estimateRoundColors({ model, candidate: abCandidate, catalog, grid });
    } catch (err) {
      bThrew = String(err?.message ?? err);
      errors.push(`estimateRoundColors 抛错（候选 ${row.id}）：${bThrew}`);
    }
    row.colors = colorsOf(rawB, row.addedIds, catalog, views, `候选 ${row.id}`, errors,
      bThrew === null ? null : `estimateRoundColors 抛错：${bThrew}`);

    const colorsOk = Boolean(row.colors && Array.isArray(row.colors.parts)
      && row.colors.parts.length === row.addedIds.length
      && row.colors.parts.every((entry) => entry.supported === true));
    const danger = colorsOk
      ? row.colors.parts.filter((entry) => transparentColor(catalog, entry.color)
        || entry.transparentAmbiguity === true) : [];
    if (danger.length) {
      row.evidence.reason = `${row.evidence.reason}；透明色风险：建议色 ${danger.map((e) => e.color).join(', ')}`
        + ' 为透明/半透明调色板，1×1 圆板透光不可辨识，不自动采纳';
    }
    if (colorsOk && !danger.length && baselineReport) {
      const colorById = new Map(row.colors.parts.map((entry) => [entry.id, entry.color]));
      const colored = buildColored(row.model, row.addedIds, colorById);
      const reasons = coloredReasons({
        baseline: model, baselineReport, catalog, candidate: abCandidate, colored,
      });
      if (reasons.length) {
        row.evidence.reason = `${row.evidence.reason}；彩色版本复验拒因：${reasons.join(', ')}`;
      } else {
        row.coloredModel = colored;
      }
    }
    row.eligible = Boolean(row.physical.valid && row.evidence.supported && row.evidence.score > 0
      && colorsOk && row.coloredModel !== null);
  }

  // ── 选择：普通旧赢家 → 外形旧赢家 → 有充分证据的圆板（分数降序、id 升序）──────────
  let chosen = null;
  if (ordinaryWinnerId) {
    const row = rows.find((r) => r.id === ordinaryWinnerId && r.source === 'ordinary');
    if (row && row.eligible) chosen = row;
  }
  if (!chosen && typeof repairSelectedId === 'string') {
    const row = rows.find((r) => r.id === repairSelectedId && r.source === 'repair');
    if (row && row.eligible && row.kind !== VARIANT_KIND) chosen = row;
  }
  if (!chosen) {
    const rounds = rows
      .filter((r) => r.source === 'repair' && r.kind === ROUND_KIND && r.eligible === true)
      .sort((a, b) => (b.evidence.score - a.evidence.score) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    chosen = rounds[0] ?? null;
  }

  const selectedId = chosen ? chosen.id : null;
  const selected = chosen ? (chosen.coloredModel ?? chosen.model) : model;
  if (selectedId !== null && !rows.find((r) => r.id === selectedId && r.eligible === true)) {
    throw new Error(`round-search: 选中 ${selectedId} 不是 eligible（非法选择）`);
  }

  stats.attempted = rows.length;
  stats.valid = rows.filter((r) => r.physical.valid).length;
  stats.ordinary = rows.filter((r) => r.source === 'ordinary').length;
  stats.repair = rows.filter((r) => r.source === 'repair').length;
  return { baseline: model, selected, selectedId, candidates: rows, stats };
}

function budgetError(message) {
  const err = new Error(message);
  err.code = 'ROUND_SEARCH_BUDGET';
  return err;
}

/**
 * 单轮混合搜索：两源各固定 128，同一初始模型，总尝试按真实行数含失败 ≤ 256。
 * @param {{model:object, catalog:object, grid:object, index:object,
 *   scoreRoundEvidence:Function, estimateRoundColors:Function}} input
 * @returns {{baseline:object, selected:object, selectedId:string|null, candidates:Array, stats:object}}
 */
export function runRoundSearch({
  model, catalog, grid, index,
  scoreRoundEvidence, estimateRoundColors,
} = {}) {
  if (!isFn(scoreRoundEvidence) || !isFn(estimateRoundColors)) {
    throw new Error('round-search: 必须注入 scoreRoundEvidence 与 estimateRoundColors（外部只注入 21-A/21-B）');
  }
  if (!isObject(index) || !Array.isArray(index.variants) || typeof index.at !== 'function') {
    throw new Error('round-search: index 必须是 buildMultilayerIndex(catalog) 的结果（含 variants 与 at）');
  }
  const sourceErrors = [];
  let ordinaryCandidates = [];
  let ordinarySelection = null;
  try {
    const out = generateMultilayerCandidates({ model, catalog, grid, index, limit: ORDINARY_LIMIT });
    if (!isObject(out) || !Array.isArray(out.candidates)) {
      throw new Error('generateMultilayerCandidates 回包缺少 candidates 数组');
    }
    if (out.candidates.length > ORDINARY_LIMIT) {
      throw budgetError(`普通池真实行数 ${out.candidates.length} 超过固定上限 ${ORDINARY_LIMIT}（不补借）`);
    }
    ordinaryCandidates = out.candidates.slice();
    const selection = selectMultilayer({ model, catalog, grid, candidates: ordinaryCandidates });
    ordinarySelection = isObject(selection) && Array.isArray(selection.rows)
      ? { selectedId: typeof selection.selectedId === 'string' ? selection.selectedId : null, rows: selection.rows }
      : { selectedId: null, rows: [] };
    if (!Array.isArray(selection?.rows)) {
      sourceErrors.push('selectMultilayer 回包缺少 rows 数组');
    }
  } catch (err) {
    if (err?.code === 'ROUND_SEARCH_BUDGET') throw err;
    sourceErrors.push(`普通池（generateMultilayerCandidates/selectMultilayer）：${err?.message ?? err}`);
    ordinaryCandidates = [];
    ordinarySelection = { selectedId: null, rows: [] };
  }

  let repairCandidates = [];
  let repairSelectedId = null;
  try {
    const out = runProgressiveRepair({
      model, catalog, grid, index,
      proposeShapeRepairs, proposeVariantRepairs, scoreShapeRepair,
      limit: REPAIR_LIMIT, maxSteps: 1,
    });
    if (!isObject(out) || !Array.isArray(out.rounds)) {
      throw new Error('runProgressiveRepair 回包缺少 rounds 数组');
    }
    if (Array.isArray(out.stats?.errors)) {
      for (const message of out.stats.errors) sourceErrors.push(`修复池：${String(message)}`);
    }
    if (out.stats?.baselineUsable === false) {
      sourceErrors.push('修复池：runProgressiveRepair 判定基线不可用，未做任何改动');
    }
    const first = out.rounds.find((round) => isObject(round)) ?? null;
    repairCandidates = Array.isArray(first?.candidates) ? first.candidates.slice() : [];
    if (repairCandidates.length > REPAIR_LIMIT) {
      throw budgetError(`修复池真实行数 ${repairCandidates.length} 超过固定上限 ${REPAIR_LIMIT}（不补借）`);
    }
    repairSelectedId = typeof first?.selectedId === 'string' ? first.selectedId : null;
  } catch (err) {
    if (err?.code === 'ROUND_SEARCH_BUDGET') throw err;
    sourceErrors.push(`修复池（runProgressiveRepair）：${err?.message ?? err}`);
    repairCandidates = [];
    repairSelectedId = null;
  }

  return assembleRoundSearch({
    model, catalog, grid,
    ordinaryCandidates, ordinarySelection,
    repairCandidates, repairSelectedId,
    scoreRoundEvidence, estimateRoundColors,
    sourceErrors,
  });
}

export default runRoundSearch;
