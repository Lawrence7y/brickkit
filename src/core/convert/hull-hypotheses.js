/**
 * @fileoverview 17-H / A —— 多假设（多套完整骨架）的生成、去重、验证、绑定与保守选优。
 *
 * 输入是 vh-diagnose 雕出来的 `attempts`（每档票选/精雕一套完整拟合）与它选中的 `baseline`。本模块：
 *   1. **生成**：复用既有全局雕刻备选（不同网格，不是同一网格重排），再按「层相位/底板」与
 *      「实心/不同壳厚」两类各做一次受限重拟合（`refit` 至多 3 次）；
 *   2. **验证**：真实 `validate(seamAudit, motionAudit)` + 跨度门禁 + 已观测对称性，相对基线不得新增
 *      错误 / 结构告警 / 其他告警 / 轴向截断 / 尺寸门禁退化 / 对称破坏；
 *   3. **绑定**：`hashOf` 把「实际图像字节 + 掩膜 + 姿态 + 尺寸 + 候选几何与颜色」绑成 64 位小写十六进制
 *      摘要，摘要相同即同一方案——整模平移、纯改 id/step/顺序都不产生新方案；
 *   4. **选优**：照片证据（角色 B 的 `scoreHullHypothesis`）打分后按分数稳定顺序逐个过
 *      `compareHullEvidence`，取**首个**明确优胜者（被单视角否决的更高分备选跳过，但不因此放弃后面的合格者），
 *      保留集必含基线与该胜者、最多 3 套；全部备选都不达采纳门槛时保守保留基线。
 *
 * 只读输入：不改基线、不改 `grid`、不改任何 `stats`；`chosen` 要么是原 attempt 对象，要么是 `refit` 新建的。
 */
import { validate } from '../core.js';
import { hashOf, sha256Bytes } from '../diff-provenance.js';
import { compareHullEvidence, scoreHullHypothesis } from './hypothesis-evidence.js';
import { computeModelSpan } from './layer-profile.js';
import { evaluateScaleGate } from './scale-gate.js';

/** 与 vh-diagnose / part-accurate-fitter 同一份结构审计码。 */
const STRUCTURAL_CODES = new Set([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);
/** 全局上限：参与评分的方案数（含基线）/ 保留的方案数（含基线）/ 额外重拟合次数。 */
const MAX_SCORED = 8, MAX_KEPT = 3, MAX_REFITS = 3;
/** 既有雕刻备选最多考察 4 档：名额从评分预算里扣掉基线与本轮重拟合，票选档不能把 refit 挤掉。 */
const MAX_ATTEMPT_ALTERNATIVES = MAX_SCORED - 1 - MAX_REFITS;
/** preview 的像素上限：超过就不出内部对照图（宁可不回图，也不在这条路径上吃几十 MB）。 */
const MAX_PREVIEW_PIXELS = 1_600_000;
/** 单轴跨度允许的相对收缩（铺砖取整噪声），超过即视为「引入轴向截断」。 */
const SPAN_SLACK = 0.02;
const AXES = ['xStuds', 'yPlates', 'zStuds'];

const numOr = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const round = (v) => Math.round(v * 1e4) / 1e4;
const finiteOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** typed array 的有效区间（byteOffset..byteLength）摘要：不 hash 底层共享 buffer 的多余字节。 */
const bytesDigest = (bytes) => (bytes && ArrayBuffer.isView(bytes) ? sha256Bytes(bytes) : null);

/** 视角证据摘要：逐视角的图片字节、掩膜、姿态与像素尺寸，顺序无关。 */
function viewDigest(views, dims) {
  const rows = (Array.isArray(views) ? views : []).map((view) => JSON.stringify({
    photoId: view?.photoId == null ? null : String(view.photoId),
    az: finiteOrNull(view?.az), el: finiteOrNull(view?.el), roll: finiteOrNull(view?.roll),
    w: finiteOrNull(view?.w), h: finiteOrNull(view?.h),
    mask: bytesDigest(view?.mask), image: bytesDigest(view?.colorImg),
  }));
  rows.sort();
  return hashOf({
    dims: { xStuds: finiteOrNull(dims?.xStuds), yPlates: finiteOrNull(dims?.yPlates), zStuds: finiteOrNull(dims?.zStuds) },
    views: rows,
  });
}

/**
 * 整模平移归一后的零件多重集：id、step、坐标小数写法、数组顺序都不参与，只留几何与颜色。
 * 「格内坐标平移」「纯改 ID/step」因此不会留下第二套方案。
 */
function geometryRows(model) {
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const origin = [Infinity, Infinity, Infinity];
  const coordinates = parts.map((p) => [0, 1, 2].map((axis) => numOr(p?.at?.[axis], 0)));
  for (const at of coordinates) for (let axis = 0; axis < 3; axis++) origin[axis] = Math.min(origin[axis], at[axis]);
  return parts.map((p, i) => JSON.stringify([
    String(p?.part), numOr(p?.color, -1),
    ...coordinates[i].map((v, axis) => round(v - (origin[axis] === Infinity ? 0 : origin[axis]))),
    numOr(p?.rot, 0), String(p?.up ?? '+y'), numOr(p?.snot, 0), p?.pose ?? null,
  ])).sort();
}

/** 内容摘要 = 视角证据 + 候选几何与颜色。 */
const hypothesisId = (model, digest) => hashOf({ evidence: digest, parts: geometryRows(model) });

/** 同上，供独立核对绑定规则（纯函数，不读盘、不评分）。 */
export function hullHypothesisId({ model = null, dims = null, views = [] } = {}) {
  return hypothesisId(model, viewDigest(views, dims));
}

/**
 * 重拟合计划：至多 3 次，覆盖「层相位/底板」与「实心/不同壳厚」两类，尽量落在不同网格上。
 * `options` 只允许 `{shellThickness: 0|1|2, thicknessMode: 1, forcePlateLayers: number[]}`，
 * 每次只有一个意图，不做组合爆炸。
 */
export function planHullRefits({ baseline = null, grids = [] } = {}) {
  const partAccurate = baseline?.fitResult?.stats?.partAccurate ?? {};
  const shell = Number.isFinite(Number(partAccurate.shellThickness)) ? Number(partAccurate.shellThickness) : null;
  const phase = Number.isFinite(Number(partAccurate.phaseOffset)) ? Number(partAccurate.phaseOffset) : null;
  // 与基线壳厚不同的两档，实心(0) 优先：这一档正是「实心 vs 剥壳」的对照。
  const shells = [0, 2, 1].filter((thickness) => thickness !== shell);
  const grid = (index) => grids[index] ?? grids[grids.length - 1] ?? baseline?.grid ?? null;
  return [
    { label: shells[0] === 0 ? 'solid' : 'shell-thickness', grid: baseline?.grid ?? grid(0), options: { shellThickness: shells[0] } },
    { label: 'layer-phase', grid: grid(0), options: phase === 1 ? { forcePlateLayers: [0] } : { thicknessMode: 1 } },
    { label: 'shell-thickness', grid: grid(1), options: { shellThickness: shells[1] } },
  ].slice(0, MAX_REFITS);
}

/** 成品实测：物理校验、连通分量、跨度门禁与接地，口径与 vh-diagnose 的成品复核一致。 */
function auditOf(model, catalog, dims) {
  const report = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const structural = report.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
  const span = computeModelSpan(model, catalog);
  const gate = evaluateScaleGate({ label: 'hypothesis-span', reconstructed: span, expected: dims });
  const connected = report.stats?.connectedComponents;
  return {
    errors: report.errors.length,
    connected: Number.isSafeInteger(connected) ? connected : null,
    structural,
    other: report.warnings.length - structural,
    gate,
    grounded: !(span.minY > 1e-9),
  };
}

/** 基线「可用」的口径：有件、零错误、**零结构审计告警**、单连通、接地。
 *  `step-order` / `format` / `version` 这类普通警告不影响搭建合法性，照旧容忍（它们不是结构问题）。
 */
function baselineProblem(audit) {
  if (audit.errors) return `基线成品未通过物理校验（${audit.errors} 条 error）`;
  if (audit.structural) return `基线成品有 ${audit.structural} 条结构审计告警，不能作为合法输出`;
  if (audit.connected !== 1) return `基线成品不是单一连通刚体（${audit.connected ?? '未知'} 个连通块）`;
  if (!audit.grounded) return '基线成品未接地（minY > 0）';
  return null;
}

/** 某轴相对基线收缩超过取整噪声，或出现基线没有的截断轴。 */
function addsTruncation(audit, base) {
  const before = new Set(base.gate.truncatedAxes ?? []);
  if ((audit.gate.truncatedAxes ?? []).some((axis) => !before.has(axis))) return true;
  return AXES.some((axis) => {
    const next = audit.gate.axisSpanRatios?.[axis], prev = base.gate.axisSpanRatios?.[axis];
    return Number.isFinite(next) && Number.isFinite(prev) && next < prev - SPAN_SLACK;
  });
}

/**
 * 已观测的对称破坏：**按 photoId 逐个、按类型分开**比，新增一条就否决。
 * 不能先加总再比：基线在 A 视角越界、候选在 B 视角越界时总数相同，两处破坏会互相抵消掉；
 * `violations`（整体轮廓对称）与 `axisViolations`（平视左右轴）也不得混在一起相加。
 * 没有观测图就没有证据，不据此否决。
 */
function breaksSymmetry(symmetry, baseSymmetry) {
  if (!symmetry || !baseSymmetry) return false;
  const photoIds = (list) => new Set((Array.isArray(list) ? list : []).map((photoId) => String(photoId)));
  return [['violations'], ['axisViolations']].some(([key]) => {
    const before = photoIds(baseSymmetry[key]);
    return [...photoIds(symmetry[key])].some((photoId) => !before.has(photoId));
  });
}

/** 合规门槛：错误 / 连通 / 接地 / 结构告警 / 其余告警 / 尺寸门禁 / 轴向截断 / 对称性，全部相对基线。 */
function gateProblem(audit, base, symmetry, baseSymmetry) {
  if (audit.errors) return 'validate-errors';
  if (audit.connected !== 1) return 'disconnected';
  if (!audit.grounded) return 'ungrounded';
  if (audit.structural) return 'structural-warning';
  if (audit.other > base.other) return 'warning-regression';
  if (base.gate.ok && !audit.gate.ok) return 'scale-regression';
  if (addsTruncation(audit, base)) return 'axis-truncation';
  if (breaksSymmetry(symmetry, baseSymmetry)) return 'symmetry-regression';
  return null;
}

/** 既有雕刻备选：按「结构告警少 → 跨度误差小 → 原档序」排序，跳过基线本身。 */
function orderedAttempts(attempts, baseline) {
  const list = (Array.isArray(attempts) ? attempts : [])
    .filter((attempt) => attempt && attempt !== baseline
      && Array.isArray(attempt.fitResult?.model?.parts) && attempt.fitResult.model.parts.length > 0);
  const index = new Map(list.map((attempt, i) => [attempt, i]));
  return list.sort((a, b) => (numOr(a.validation?.structuralTotal, 0) - numOr(b.validation?.structuralTotal, 0))
    || (numOr(a.spanError, Infinity) - numOr(b.spanError, Infinity))
    || (numOr(a.order, index.get(a)) - numOr(b.order, index.get(b))))
    .slice(0, MAX_ATTEMPT_ALTERNATIVES);
}

/** 候选网格必须与基线同尺寸：不同尺寸的网格用基线的相机映射投影是错的。 */
function gridMismatch(grid, baseGrid) {
  if (!grid || !baseGrid) return false;
  return AXES.some((axis) => numOr(grid[axis], -1) !== numOr(baseGrid[axis], -2));
}

/** 证据回包的展示字段：非有限 / 越界的视角条目直接丢掉，不补零、不猜。 */
function sanitizeViews(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const view of raw) {
    if (!view || typeof view !== 'object') continue;
    const photoId = String(view.photoId ?? '');
    const [iou, edge, score] = [view.iou, view.edge, view.score].map(Number);
    if (!photoId || ![iou, edge, score].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) continue;
    out.push({ photoId, iou: round(iou), edge: round(edge), score: round(score) });
  }
  return out;
}

const byScoreThenId = (a, b) => (b.result.score - a.result.score)
  || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** 两份投影掩膜的差异占比（同一 photoId、同一尺寸才算）。 */
function projectionDifference(a, b) {
  const index = new Map((b.result?.projections ?? []).map((p) => [String(p?.photoId ?? ''), p]));
  let best = 0;
  for (const pa of a.result?.projections ?? []) {
    const pb = index.get(String(pa?.photoId ?? ''));
    if (!pa?.mask || !pb?.mask || pa.mask.length !== pb.mask.length || !pa.mask.length) continue;
    let differing = 0;
    for (let i = 0; i < pa.mask.length; i++) if ((pa.mask[i] ? 1 : 0) !== (pb.mask[i] ? 1 : 0)) differing++;
    best = Math.max(best, differing / pa.mask.length);
  }
  return best;
}

const spreadFrom = (record, kept) => kept.reduce((max, other) => (other === record
  ? max : Math.max(max, projectionDifference(record, other))), 0);

/**
 * 保留至多 3 套（含基线）：基线与证据胜者必占两个名额，第三个给「与已保留方案差异最明显」的一套，
 * 不足时按分数补满。
 */
function pickKept(ranked, baselineRecord, winner) {
  const kept = [baselineRecord];
  const alternatives = ranked.filter((record) => record !== baselineRecord);
  const primary = winner && winner !== baselineRecord ? winner : alternatives[0];
  if (primary && kept.length < MAX_KEPT) kept.push(primary);
  const rest = alternatives.filter((record) => !kept.includes(record));
  if (rest.length && kept.length < MAX_KEPT) {
    const mostDifferent = rest.reduce((best, record) => (spreadFrom(record, kept) > spreadFrom(best, kept) ? record : best), rest[0]);
    kept.push(spreadFrom(mostDifferent, kept) > 0 ? mostDifferent : rest[0]);
  }
  for (const record of ranked) {
    if (kept.length >= MAX_KEPT) break;
    if (!kept.includes(record)) kept.push(record);
  }
  // 展示顺序 = 分数降序、同分按摘要升序：只由证据决定，与输入顺序、来源、是否选中无关。
  return kept.sort(byScoreThenId);
}

/**
 * 一视角上的「可见差异」：掩膜或砖缝在候选之间并非全都一致的像素数（与对照图渲染器同一套判据）。
 * 用像素数而不是比例挑视角：对照图的裁剪框就是围绕这些像素取的，数多的那一视角才画得出来。
 */
function visibleDifference(cells) {
  const { length } = cells[0].mask;
  let differing = 0;
  for (let i = 0; i < length; i++) {
    const mask0 = cells[0].mask[i] ? 1 : 0, edge0 = cells[0].edges[i] ? 1 : 0;
    if (cells.every((cell) => (cell.mask[i] ? 1 : 0) === mask0 && (cell.edges[i] ? 1 : 0) === edge0)) continue;
    differing++;
  }
  return differing;
}

const copyChannel = (source, length) => {
  const out = new Uint8Array(length);
  out.set(source.subarray ? source.subarray(0, length) : Array.from(source).slice(0, length));
  return out;
};

/**
 * 内部二维对照数据：只挑「候选之间几何差异最明显」的一视角，原图直接用该视角已有的 4 通道像素，
 * 不重读盘、不重算几何。仅供内部渲染，绝不进 JSON；没有可见差异或超出像素上限时返回 null。
 */
function buildPreview(views, kept) {
  if (kept.length < 2) return null;
  const tables = kept.map((record) => new Map(
    (record.result?.projections ?? []).map((projection) => [String(projection?.photoId ?? ''), projection])));
  let best = null;
  for (const view of views) {
    const photoId = String(view?.photoId ?? '');
    const w = Number(view?.w), h = Number(view?.h);
    if (!photoId || !Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0) continue;
    if (w * h > MAX_PREVIEW_PIXELS) continue;
    const cells = tables.map((table) => table.get(photoId));
    const usable = cells.every((cell) => cell && Number(cell.w) === w && Number(cell.h) === h
      && cell.mask?.length === w * h && cell.edges?.length === w * h);
    if (!usable) continue;
    const difference = visibleDifference(cells);
    if (difference > 0 && (!best || difference > best.difference)) best = { view, photoId, cells, difference };
  }
  if (!best) return null;
  const { w, h } = best.view;
  const rgba = best.view.colorImg;
  if (!rgba || rgba.length !== w * h * 4) return null;
  return {
    photoId: best.photoId,
    w,
    h,
    rgba,
    options: kept.map((record, i) => ({
      id: record.id,
      mask: copyChannel(best.cells[i].mask, w * h),
      edges: copyChannel(best.cells[i].edges, w * h),
    })),
  };
}

function inputProblem({ baseline, catalog, dims, views, requestedId }) {
  if (!baseline || typeof baseline !== 'object') return '缺少基线假设（baseline）';
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return 'catalog.parts 缺失，无法做物理校验';
  if (!dims || !AXES.every((axis) => Number.isFinite(Number(dims[axis])) && Number(dims[axis]) > 0)) {
    return 'dims 必须是带 xStuds/yPlates/zStuds 的正数对象';
  }
  if (!Array.isArray(views) || views.length === 0) return 'views 为空，没有可比较的照片视角';
  if (views.some((view) => !view || !Number.isSafeInteger(view.w) || !Number.isSafeInteger(view.h) || !view.mask)) {
    return 'views 每项必须有整数 w/h 与 mask';
  }
  if (requestedId != null && (typeof requestedId !== 'string' || !requestedId.trim())) return 'requestedId 必须是非空字符串';
  return null;
}

/**
 * 同步选择一套（或保守地保留基线）完整骨架。
 *
 * @param {object} input
 * @param {object} input.baseline    vh-diagnose 无提示胜出的 attempt（原对象，不复制、不修改）
 * @param {Array}  [input.attempts]  同一轮的全部雕刻 attempt（含基线；跳过基线本身与失败档）
 * @param {object} input.catalog     `{ parts }` 合并目录
 * @param {object} input.dims        `{ xStuds, yPlates, zStuds }` 雕刻目标尺寸
 * @param {Array}  input.views       vh-diagnose 的 viewMasks（含 photoId/mask/w/h/az/el/roll/colorImg）
 * @param {string} [input.requestedId] 显式指定方案 id（必须在本轮保留名单里）
 * @param {Function} [input.refit]   `(grid, options) -> attempt|null`，由调用方复用 fitAttempt 实现
 * @returns {{ok:true, chosen:object, summary:object, preview:object|null}|{ok:false, code:string, error:string}}
 */
export function chooseHullHypothesis(input = {}) {
  const { baseline = null, attempts = [], catalog = null, dims = null, views = [], requestedId = null, refit = null } = input ?? {};
  const invalid = inputProblem({ baseline, catalog, dims, views, requestedId });
  if (invalid) return { ok: false, code: 'hypothesis-invalid', error: invalid };

  const baseModel = baseline.fitResult?.model;
  if (!Array.isArray(baseModel?.parts) || baseModel.parts.length === 0) {
    return { ok: false, code: 'hypothesis-unavailable', error: '基线假设没有可用的零件成品（缺 fitResult.model.parts）' };
  }
  const baseAudit = auditOf(baseModel, catalog, dims);
  const broken = baselineProblem(baseAudit);
  if (broken) return { ok: false, code: 'hypothesis-unavailable', error: broken };

  const digest = viewDigest(views, dims);
  const rejected = new Map();
  const reject = (reason) => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
  const baseRecord = {
    id: hypothesisId(baseModel, digest),
    source: 'baseline',
    attempt: baseline,
    model: baseModel,
    symmetry: baseline.builtSilhouettes ?? null,
  };

  // ── 备选生成：既有雕刻备选（不同网格）+ 两类受限重拟合（≤3 次）────────────────
  // `refit` 是调用方的候选生成器（返回 attempt 或 null）；它抛错是一次「这一档没造出来」，
  // 计入 `rejected['refit-failed']` 可查，并不掩盖任何模块级问题（证据模块是静态依赖，不在此列）。
  const alternatives = orderedAttempts(attempts, baseline);
  const work = alternatives.map((attempt) => ({ source: 'attempt', attempt }));
  const plan = planHullRefits({ baseline, grids: alternatives.map((attempt) => attempt.grid) });
  if (typeof refit !== 'function') {
    for (let i = 0; i < plan.length; i++) reject('refit-unavailable');
  } else {
    for (const step of plan) {
      let attempt = null;
      try {
        attempt = refit(step.grid, { ...step.options });
      } catch {
        reject('refit-failed');
        continue;
      }
      if (!attempt) { reject('refit-null'); continue; }
      work.push({ source: 'refit', attempt });
    }
  }

  // ── 合规门槛与去重：只留真实、不重复、物理合法的成品 ──────────────────────────
  const seen = new Set([baseRecord.id]);
  const gated = [];
  for (const item of work) {
    const model = item.attempt?.fitResult?.model;
    if (!Array.isArray(model?.parts) || model.parts.length === 0) { reject('no-fit'); continue; }
    if (gridMismatch(item.attempt.grid, baseline.grid)) { reject('grid-mismatch'); continue; }
    const audit = auditOf(model, catalog, dims);
    const problem = gateProblem(audit, baseAudit, item.attempt.builtSilhouettes ?? null, baseRecord.symmetry);
    if (problem) { reject(problem); continue; }
    const id = hypothesisId(model, digest);
    if (seen.has(id)) { reject('duplicate'); continue; }
    seen.add(id);
    gated.push({ id, source: item.source, attempt: item.attempt, model });
  }

  // ── 照片证据评分（全部候选统一用基线的相机映射）──────────────────────────────
  // 证据模块是静态 ESM 依赖：它不可用属于集成事故，应该当场炸而不是被吞成「不可用」；
  // 只有它自己返回 `ok:false`（候选无实体件 / 无可用视角等）才算这个候选没得分。
  const scoreOne = (record) => {
    const result = scoreHullHypothesis({ model: record.model, catalog, grid: baseline.grid, views });
    if (!result || result.ok !== true) {
      return { ok: false, kind: 'evidence-unsupported', reason: String(result?.reason ?? 'unscored') };
    }
    const score = Number(result.score);
    if (!Number.isFinite(score) || score < 0 || score > 1) {
      return { ok: false, kind: 'evidence-invalid', reason: `score=${result.score}` };
    }
    return {
      ok: true,
      score,
      views: sanitizeViews(result.views),
      projections: Array.isArray(result.projections) ? result.projections : [],
      // 证据模块自己的回包原样留着，只交回给它自己的 `compareHullEvidence`（含它的非公开逐视角字段）；
      // 绝不进 summary / JSON。
      raw: result,
    };
  };

  baseRecord.result = scoreOne(baseRecord);
  if (!baseRecord.result.ok) {
    return { ok: false, code: 'hypothesis-unavailable', error: `基线假设无法用照片证据评分：${baseRecord.result.reason}` };
  }
  const scored = [baseRecord];
  for (const record of gated) {
    if (scored.length >= MAX_SCORED) { reject('budget'); continue; }
    const result = scoreOne(record);
    if (!result.ok) { reject(result.kind); continue; }
    record.result = result;
    scored.push(record);
  }

  // ── 保留与选优：按分数稳定顺序逐个比较证据，取首个「明确优胜且安全」的备选 ──────────
  // 不能只看分数最高的那一个：它可能被某个视角的退化否决，而排名稍低、净提升达标的备选仍合法。
  // 胜者搜索与 requestedId 无关（显式指定只是最后换一下 chosen），否则两条路径的名单会不一致。
  const ranked = [...scored].sort(byScoreThenId);
  let winner = null;
  for (const record of ranked) {
    if (record === baseRecord) continue;
    if (compareHullEvidence(baseRecord.result.raw, record.result.raw)?.preferred === true) { winner = record; break; }
  }
  const kept = pickKept(ranked, baseRecord, winner);
  let chosen = baseRecord;
  let selection = 'baseline';
  if (requestedId != null) {
    const hit = kept.find((record) => record.id === requestedId);
    if (!hit) {
      return {
        ok: false,
        code: 'hypothesis-mismatch',
        error: `指定的假设 ${requestedId} 不在本轮保留的 ${kept.length} 套里（${kept.map((record) => record.id).join(', ')}）`,
      };
    }
    chosen = hit;
    selection = 'explicit';
  } else if (winner) {
    chosen = winner;
    selection = 'auto';
  }

  const summary = {
    baselineId: baseRecord.id,
    selectedId: chosen.id,
    selection,
    tried: scored.length,
    candidates: kept.map((record) => ({
      id: record.id,
      source: record.source,
      parts: record.model.parts.length,
      score: round(record.result.score),
      views: record.result.views,
    })),
    rejected: Object.fromEntries([...rejected.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
  return {
    ok: true,
    chosen: chosen === baseRecord ? baseline : chosen.attempt,
    summary,
    preview: buildPreview(views, kept),
  };
}
