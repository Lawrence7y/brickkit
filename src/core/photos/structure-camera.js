/**
 * Phase 46 B — camera robustness, framing/clipping diagnosis and executable
 * retake guidance for read-only structure review.
 *
 * Contract (called by Phase 46 E from `reviewStructure --extended`):
 *   diagnoseStructureCamera(model, catalog, contexts, hypotheses, ranking)
 *
 * Inputs are the already-validated fresh contexts from
 * `loadFreshCorrectionContext` (`{ frame, registration }[]`), raw hypotheses
 * from `solveStructure` (possibly `[]`) and the raw `rankStructure` result
 * (possibly `null`). The function is synchronous, read-only and independent
 * from the CLI, solver and colour module: it never writes back, never changes
 * the original decision/votes/ranking/registration, and never confirms an
 * identity (`applied:0`, `identityAccepted:false`).
 *
 * What it diagnoses (objective, recomputable):
 *   1. Photo-edge clipping from the registered binary mask (foreground pixels
 *      touching the frame border and the touched sides);
 *   2. Fixed-baseline silhouette residual / off-canvas pixels at the registered
 *      pose and transform (fine LDraw triangles when available, box fallback
 *      disclosed), plus per-candidate *extra* off-canvas pixels for candidates
 *      that add parts. Candidate overflow is explicitly NOT evidence of a
 *      confirmed missing part (it only means the fixed framing cannot contain
 *      the candidate projection);
 *   3. Undeclared-roll fit instability vs measured/declared pose vs normal risk:
 *      for suspicious views a recomputable robustness check re-warps the SAME
 *      fixed baseline raster at the registered pose and small perturbations
 *      (roll ±1/±2°, scale ±2%, dx/dy ±1px), then measures partitioned residual
 *      dominance and boundary support. It never re-registers per candidate and
 *      never replaces an original vote;
 *   4. Multi-solution disambiguation: fixed-grid geometric projection of the
 *      candidate variants (fine triangles, shared baseline framing) scores the
 *      unphotographed directions by silhouette difference, emits a few
 *      deterministic suggestions (concrete az/el, involved candidates,
 *      discriminating pixel difference, operation) and explicitly reports
 *      pairs that remain indistinguishable / below threshold.
 *
 * Bounded computation and sampling coverage are disclosed in `stats`. Output is
 * plain JSON only: no paths, frames, masks, owners, RGBA, raw contexts,
 * timestamps or buffers. Invalid/degenerate inputs fail closed (`ok:false`).
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink as createCorrectionIssueSink,
  isFiniteNum,
  isPlainObject,
  prepareContexts,
  resolveCatalogPartsMap,
} from '../repair/correction-evidence.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../repair/visibility.js';
import {
  createFineGeometryProvider,
  unsupportedPoseReasons,
  FINE_GEOMETRY_LIMITS,
} from './fine-part-geometry.js';
import {
  rasterizeFineView,
  warpFineRaster,
  fineMaskBoundary,
} from './fine-part-raster.js';
import {
  DISAMBIGUATION_VIEW_GRID,
  dedupeDirections,
} from './disambiguation-view-geometry.js';
import {
  BASELINE_VARIANT_ID,
  isNearDirection,
  norm360,
  viewDirection,
} from './disambiguation-view-input.js';
import {
  analyzeResidual,
  angleDiffDeg,
  countMaskDifference,
  countOffCanvasBySide,
  dilateBinary,
  minAngleToDirections,
  perturbTransform,
  photoEdgeMetrics,
  round2,
  round4,
  round6,
  transformFromWarpStep,
  warpMaskWithStep,
  warpStepForTransform,
} from './structure-camera-geometry.js';

export const STRUCTURE_CAMERA_FORMAT = 'brickkit-structure-camera/1';
export const STRUCTURE_CAMERA_VERSION = '1.0';

/** Fixed diagnostic budgets/thresholds; not tunable by callers, disclosed in stats.limits. */
export const STRUCTURE_CAMERA_LIMITS = Object.freeze({
  ...FINE_GEOMETRY_LIMITS,
  maxErrors: 24,
  maxWarnings: 24,
  maxReasons: 24,
  maxHypotheses: 64,
  maxChangesPerHypothesis: 16,
  maxHypothesesProjected: 32,
  maxCandidateViewRasters: 256,
  maxOverflowHypothesesPerView: 8,
  maxRobustnessViews: 8,
  minIndependentViewGroups: 2,
  partitionRows: 3,
  partitionColumns: 3,
  dominanceShareThreshold: 0.6,
  dominanceResidualFloor: 8,
  dominanceResidualRatio: 0.02,
  perturbationImprovementFloor: 6,
  perturbationImprovementRatio: 0.003,
  perturbationRollDegrees: Object.freeze([2, 1, -1, -2]),
  perturbationScaleFactors: Object.freeze([1.02, 0.98]),
  perturbationShiftPixels: Object.freeze([1, -1]),
  rollAdoptToleranceDeg: 0.05,
  warpIdentityScaleTolerance: 0.02,
  warpIdentityShiftPixels: 2,
  lowFitIouThreshold: 0.75,
  clippingEvidenceFloorPixels: 8,
  clippingEvidenceFloorRatio: 0.002,
  maxRetakes: 5,
  maxCameraRetakes: 3,
  maxNewDirectionRetakes: 3,
  maxRetakeCandidates: 4,
  maxPairsPerRetake: 6,
  maxOverflowCandidatesInRetake: 6,
  retakeGridWidth: 64,
  retakeGridHeight: 64,
  retakePads: Object.freeze([0.25, 0.5]),
  minPairDiffPixels: 8,
});

export const STRUCTURE_CAMERA_LIMITATIONS = Object.freeze([
  '固定正交相机、固定基线取景框与已登记配准变换：不重配准、不替换原票、不修改排名/模型/锁/照片，也不确认身份。',
  '照片触边/裁切来自登记二值掩膜；候选越界只表示候选投影超出固定取景框，不推断为确证缺件，需补留白或换机位重拍。',
  '未声明滚转的鲁棒性检查只在同一固定基线的登记姿态与小范围扰动下重算分区残差/边界支持，不针对候选重配准，也不能替代实测滚转。',
  '补拍建议来自固定离散机位网格（不含 ±90° 极点）的真实精细三角面轮廓投影预测；遮挡、内部浮雕、颜色、光照与透视不可见，不是实拍或身份确认。',
  '候选池、机位网格、扰动与建议数量均有固定上限并在 stats 披露抽样覆盖；达到上限时如实标记 truncated 或覆盖计数。',
  '诊断只作客观提示与保守建议，绝不自动修改原判定；原排名/票数/候选始终是唯一判定来源。',
]);

const MODE_DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const HYPHESIS_KINDS = new Set(['add', 'remove', 'rebuild']);
const VALID_ROTS = new Set([0, 90, 180, 270]);
const VALID_UPS = new Set(['+y', '-y', '+z', '-z', '+x', '-x']);

/* ───────────────────────── small issue sink / utils ───────────────────────── */

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function createCameraSink(limits) {
  const errors = [];
  const warnings = [];
  const seenErrors = new Set();
  const seenWarnings = new Set();
  const push = (list, seen, limit, code, msg) => {
    const c = String(code || 'issue');
    const m = String(msg || '');
    const key = `${c}\u0000${m}`;
    if (seen.has(key) || list.length >= limit) return;
    seen.add(key);
    list.push({ code: c, msg: m });
  };
  return {
    errors,
    warnings,
    error(code, msg) { push(errors, seenErrors, limits.maxErrors, code, msg); },
    warn(code, msg) { push(warnings, seenWarnings, limits.maxWarnings, code, msg); },
  };
}

function clip(msg, max = 240) {
  const s = String(msg ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function warning(sink, code, msg) {
  sink.warn(code, clip(msg));
}

/* ───────────────────────── input validation ───────────────────────── */

function normalizeHypotheses(modelIds, catalogMap, hypotheses, limits, sink) {
  const list = [];
  const byId = new Map();
  if (hypotheses === undefined || hypotheses === null) return { list, byId };
  if (!Array.isArray(hypotheses)) {
    sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
    return { list, byId };
  }
  for (let i = 0; i < hypotheses.length; i += 1) {
    if (i >= limits.maxHypotheses) {
      sink.error('hypotheses-budget-exceeded', `hypotheses 数量 ${hypotheses.length} 超出上限 ${limits.maxHypotheses}`);
      break;
    }
    const h = hypotheses[i];
    if (!isPlainObject(h) || typeof h.id !== 'string' || !h.id.trim() || h.id !== h.id.trim()) {
      sink.error('invalid-hypothesis', `hypotheses[${i}] 必须是含合法非空 id 的对象`);
      continue;
    }
    if (byId.has(h.id)) {
      sink.error('hypothesis-duplicate-id', `候选 id 重复：${h.id}`);
      continue;
    }
    if (typeof h.kind !== 'string' || !HYPHESIS_KINDS.has(h.kind)) {
      sink.error('hypothesis-invalid-kind', `候选 ${h.id} 的 kind 必须是 add/remove/rebuild`);
      continue;
    }
    if (!Array.isArray(h.removeIds) || h.removeIds.some((id) => typeof id !== 'string' || !modelIds.has(id))) {
      sink.error('hypothesis-invalid-remove', `候选 ${h.id} 的 removeIds 必须是模型实例 id 数组`);
      continue;
    }
    const removeSet = new Set(h.removeIds);
    if (removeSet.size !== h.removeIds.length) {
      sink.error('hypothesis-duplicate-remove-id', `候选 ${h.id} 的 removeIds 含重复项`);
      continue;
    }
    const addParts = h.addParts === undefined || h.addParts === null ? [] : h.addParts;
    if (!Array.isArray(addParts)) {
      sink.error('hypothesis-invalid-add-parts', `候选 ${h.id} 的 addParts 必须是数组`);
      continue;
    }
    if (h.removeIds.length + addParts.length > limits.maxChangesPerHypothesis) {
      sink.error('hypothesis-too-many-changes', `候选 ${h.id} 的改动数超过上限 ${limits.maxChangesPerHypothesis}`);
      continue;
    }
    if (h.kind === 'add' && (h.removeIds.length !== 0 || addParts.length === 0)) {
      sink.error('hypothesis-kind-mismatch', `候选 ${h.id} 的 kind=add 与增删数量不符`);
      continue;
    }
    if (h.kind === 'remove' && (addParts.length !== 0 || h.removeIds.length === 0)) {
      sink.error('hypothesis-kind-mismatch', `候选 ${h.id} 的 kind=remove 与增删数量不符`);
      continue;
    }
    if (h.kind === 'rebuild' && (addParts.length === 0 || h.removeIds.length === 0)) {
      sink.error('hypothesis-kind-mismatch', `候选 ${h.id} 的 kind=rebuild 与增删数量不符`);
      continue;
    }
    const remainingIds = new Set([...modelIds].filter((id) => !removeSet.has(id)));
    const addIds = new Set();
    let ok = true;
    for (let ai = 0; ai < addParts.length; ai += 1) {
      const ap = addParts[ai];
      if (!isPlainObject(ap) || typeof ap.id !== 'string' || !ap.id.trim() || ap.id !== ap.id.trim()) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] 必须是含合法 id 的完整零件`);
        ok = false; break;
      }
      if (remainingIds.has(ap.id) || addIds.has(ap.id)) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] 实例 id 冲突：${ap.id}`);
        ok = false; break;
      }
      addIds.add(ap.id);
      if (typeof ap.part !== 'string' || !ap.part.trim()) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] 缺少合法件号`);
        ok = false; break;
      }
      const def = catalogMap.get(ap.part);
      if (!def || def.occupies === false) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] 件号不在目录中或不可占据实体`);
        ok = false; break;
      }
      if (!Array.isArray(ap.at) || ap.at.length !== 3 || !ap.at.every(isFiniteNum)) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] 缺少可投影的显式 at 坐标`);
        ok = false; break;
      }
      if (ap.rot !== undefined && ap.rot !== null && !VALID_ROTS.has(ap.rot)) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] rot 非法`);
        ok = false; break;
      }
      if (ap.up !== undefined && ap.up !== null && !VALID_UPS.has(ap.up)) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] up 非法`);
        ok = false; break;
      }
      if (ap.snot !== undefined && ap.snot !== null && (!isFiniteNum(ap.snot) || ap.snot < 0)) {
        sink.error('hypothesis-invalid-add-part', `候选 ${h.id} 的 addParts[${ai}] snot 非法`);
        ok = false; break;
      }
    }
    if (!ok) continue;
    const normalized = { id: h.id, kind: h.kind, removeIds: h.removeIds.slice(), addParts: addParts.slice() };
    list.push(normalized);
    byId.set(normalized.id, normalized);
  }
  return { list, byId };
}

function normalizeRanking(ranking, byId, sink) {
  const info = {
    available: false,
    decision: null,
    bestId: null,
    truncated: false,
    rankedCount: 0,
    partial: false,
    order: [],
    rowsById: new Map(),
  };
  if (ranking === undefined || ranking === null) return info;
  if (!isPlainObject(ranking)) {
    sink.error('invalid-ranking', 'ranking 必须是 rankStructure 原始结果对象或 null');
    return info;
  }
  if (!Array.isArray(ranking.ranked)) {
    sink.error('invalid-ranking', 'ranking.ranked 必须是数组');
    return info;
  }
  if (ranking.decision !== undefined && typeof ranking.decision !== 'string') {
    sink.error('invalid-ranking', 'ranking.decision 必须是字符串');
    return info;
  }
  if (ranking.bestId !== undefined && ranking.bestId !== null && typeof ranking.bestId !== 'string') {
    sink.error('invalid-ranking', 'ranking.bestId 必须是字符串或 null');
    return info;
  }
  const seen = new Set();
  const order = [];
  const rowsById = new Map();
  for (let i = 0; i < ranking.ranked.length; i += 1) {
    const row = ranking.ranked[i];
    if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id.trim()) {
      sink.error('invalid-ranking', `ranking.ranked[${i}] 必须含合法候选 id`);
      return info;
    }
    if (seen.has(row.id)) {
      sink.error('invalid-ranking', `ranking.ranked 含重复候选 id：${row.id}`);
      return info;
    }
    if (!byId.has(row.id)) {
      sink.error('ranking-unknown-hypothesis', `ranking.ranked 引用了未知候选 ${row.id}`);
      return info;
    }
    seen.add(row.id);
    order.push(row.id);
    rowsById.set(row.id, {
      score: isFiniteNum(row.score) ? row.score : null,
      verdict: typeof row.verdict === 'string' ? row.verdict : null,
    });
  }
  if (typeof ranking.bestId === 'string' && !byId.has(ranking.bestId)) {
    sink.error('ranking-unknown-hypothesis', `ranking.bestId 引用了未知候选 ${ranking.bestId}`);
    return info;
  }
  if (ranking.decision !== undefined && !MODE_DECISIONS.has(ranking.decision)) {
    sink.error('invalid-ranking', `ranking.decision 不是已知枚举值：${ranking.decision}`);
    return info;
  }
  info.available = true;
  info.decision = typeof ranking.decision === 'string' ? ranking.decision : null;
  info.bestId = typeof ranking.bestId === 'string' ? ranking.bestId : null;
  info.truncated = ranking.truncated === true || (isPlainObject(ranking.stats) && ranking.stats.truncated === true);
  info.rankedCount = order.length;
  info.partial = byId.size > 0 && order.length < byId.size;
  info.order = order;
  info.rowsById = rowsById;
  return info;
}

/* ───────────────────────── geometry engine selection ───────────────────────── */

function buildFineData(model, catalog, catalogMap, limits) {
  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) return { available: false, reason: 'unsupported-pose', reasons: poseReasons, provider: null, items: [], itemById: new Map() };
  let provider;
  try {
    provider = createFineGeometryProvider(catalog, { limits });
  } catch {
    return { available: false, reason: 'fine-provider-failed', reasons: ['fine-provider-failed'], provider: null, items: [], itemById: new Map() };
  }
  const items = [];
  const itemById = new Map();
  let triangles = 0;
  for (const part of model.parts) {
    const def = catalogMap.get(String(part.part ?? ''));
    if (!def || def.occupies === false) continue;
    let wt;
    try {
      wt = provider.worldTrianglesFor(part);
    } catch {
      wt = null;
    }
    if (!wt || !wt.triangles) {
      const reason = `fine-geometry-${(wt && wt.reason) || 'unavailable'}`;
      return { available: false, reason, reasons: [reason], provider, items: [], itemById: new Map() };
    }
    const tri = wt.triangles;
    triangles += tri.length / 9;
    if (triangles > limits.maxTrianglesPerModel) {
      return { available: false, reason: 'triangles-budget-exceeded', reasons: ['triangles-budget-exceeded'], provider, items: [], itemById: new Map() };
    }
    const item = { id: part.id, triangles: tri };
    items.push(item);
    itemById.set(part.id, item);
  }
  if (!items.length) return { available: false, reason: 'empty-fine-model', reasons: ['empty-fine-model'], provider, items: [], itemById: new Map() };
  return { available: true, reason: null, reasons: [], provider, items, itemById, triangles };
}

function buildBoxViewData(model, catalog, ctx) {
  try {
    const raster = projectVisibleOwnersWithFrame(model, catalog, ctx.baselineFrame, { allowExpand: true });
    if (!raster || raster.degenerate === true) return { ok: false, reason: 'box-projection-degenerate' };
    const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
    return {
      ok: true,
      engine: 'box',
      raster,
      warpedMask: warped.mask,
      inFrameFg: warped.inFrameFg,
      errIn: countMaskDifference(warped.mask, ctx.photoMask),
      off: countOffCanvasBySide(raster, ctx.warpStep, ctx.w, ctx.h),
    };
  } catch {
    return { ok: false, reason: 'box-projection-failed' };
  }
}

function buildFineViewData(items, ctx) {
  try {
    const raster = rasterizeFineView(items, ctx.baselineFrame, { allowExpand: true });
    if (!raster || raster.degenerate === true) return { ok: false, reason: 'fine-raster-degenerate' };
    if (raster.rasterBoundsExceeded === true) return { ok: false, reason: 'fine-raster-clipped' };
    const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
    if (warped.inFrameFg === 0) return { ok: false, reason: 'fine-projection-empty' };
    return {
      ok: true,
      engine: 'fine',
      raster,
      warpedMask: warped.mask,
      inFrameFg: warped.inFrameFg,
      errIn: countMaskDifference(warped.mask, ctx.photoMask),
      off: countOffCanvasBySide(raster, ctx.warpStep, ctx.w, ctx.h),
    };
  } catch {
    return { ok: false, reason: 'fine-raster-failed' };
  }
}

function selectEngine(model, catalog, fineData, usableContexts) {
  const boxByIndex = new Map();
  const fineByIndex = new Map();
  let boxErr = 0;
  let fineErr = 0;
  let fineAllOk = fineData.available === true;
  for (const ctx of usableContexts) {
    const box = buildBoxViewData(model, catalog, ctx);
    boxByIndex.set(ctx.index, box);
    if (box.ok) boxErr += box.errIn + box.off.offPhoto;
    if (fineData.available) {
      const fine = buildFineViewData(fineData.items, ctx);
      fineByIndex.set(ctx.index, fine);
      if (!fine.ok) fineAllOk = false;
      else fineErr += fine.errIn + fine.off.offPhoto;
    }
  }
  let engine = 'box';
  let reason = fineData.available ? 'fine-unavailable' : (fineData.reason || 'fine-unavailable');
  let views = boxByIndex;
  if (fineData.available && fineAllOk && fineErr <= boxErr) {
    engine = 'fine';
    reason = null;
    views = fineByIndex;
  } else if (fineData.available && fineAllOk) {
    engine = 'box';
    reason = 'box-fits-photos-better';
  } else if (fineData.available) {
    engine = 'box';
    reason = 'fine-incomplete';
  }
  return { engine, reason, views, boxByIndex, fineByIndex };
}

/* ───────────────────────── candidate overflow scan ───────────────────────── */

function candidateModelFor(model, hypothesis) {
  const removed = new Set(hypothesis.removeIds);
  return {
    ...model,
    parts: model.parts.filter((p) => !(isPlainObject(p) && removed.has(p.id))).concat(hypothesis.addParts),
  };
}

function buildCandidateFineItems(hypothesis, fineData) {
  if (!fineData.available || !fineData.provider) return { ok: false, reason: 'fine-geometry-unavailable' };
  const removed = new Set(hypothesis.removeIds);
  const items = [];
  for (const item of fineData.items) if (!removed.has(item.id)) items.push(item);
  for (const ap of hypothesis.addParts) {
    let wt;
    try {
      wt = fineData.provider.worldTrianglesFor(ap);
    } catch {
      wt = null;
    }
    if (!wt || !wt.triangles) return { ok: false, reason: `add-part-geometry-${(wt && wt.reason) || 'unavailable'}` };
    items.push({ id: ap.id, triangles: wt.triangles });
  }
  return { ok: true, items };
}

function scanCandidateOverflow({ orderedHypotheses, engineName, engineViews, fineData, model, catalog, usable, limits, sink }) {
  const perView = new Map();
  const counts = {
    attempted: 0,
    projected: 0,
    skippedRemoveOnly: 0,
    skippedAtCap: 0,
    projectionUnavailable: 0,
    rasterCount: 0,
    capped: false,
  };
  const activeViews = [];
  for (const ctx of usable) {
    const view = engineViews.get(ctx.index);
    if (view && view.ok === true) activeViews.push({ ctx, view });
  }
  let rastersUsed = 0;
  let capWarned = false;
  for (const hypothesis of orderedHypotheses) {
    if (hypothesis.kind === 'remove') {
      counts.skippedRemoveOnly += 1;
      continue;
    }
    if (counts.attempted >= limits.maxHypothesesProjected) {
      counts.skippedAtCap += 1;
      counts.capped = true;
      continue;
    }
    if (!activeViews.length) break;
    if (rastersUsed + activeViews.length > limits.maxCandidateViewRasters) {
      counts.skippedAtCap += 1;
      counts.capped = true;
      if (!capWarned) {
        capWarned = true;
        warning(sink, 'camera-diagnostic-cap', `候选越界投影诊断达到上限（候选≤${limits.maxHypothesesProjected}，栅格≤${limits.maxCandidateViewRasters}），部分候选未逐一检查`);
      }
      continue;
    }
    counts.attempted += 1;
    let candidateItems = null;
    let candidateModel = null;
    if (engineName === 'fine') {
      const built = buildCandidateFineItems(hypothesis, fineData);
      if (!built.ok) {
        counts.projectionUnavailable += 1;
        warning(sink, 'hypothesis-geometry-unavailable', `候选 ${hypothesis.id} 的精细几何不可用（${built.reason}），未参与越界诊断`);
        continue;
      }
      candidateItems = built.items;
    } else {
      candidateModel = candidateModelFor(model, hypothesis);
    }
    for (const { ctx, view } of activeViews) {
      let raster = null;
      try {
        if (engineName === 'fine') raster = rasterizeFineView(candidateItems, ctx.baselineFrame, { allowExpand: true });
        else raster = projectVisibleOwnersWithFrame(candidateModel, catalog, ctx.baselineFrame, { allowExpand: true });
      } catch {
        raster = null;
      }
      rastersUsed += 1;
      counts.rasterCount += 1;
      if (!raster || raster.degenerate === true) continue;
      let warped;
      try {
        warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
      } catch {
        continue;
      }
      const off = countOffCanvasBySide(raster, ctx.warpStep, ctx.w, ctx.h);
      const baseOffPhoto = view.off && isFiniteNum(view.off.offPhoto) ? view.off.offPhoto : 0;
      const extra = Math.max(0, off.offPhoto - baseOffPhoto);
      // Per-side disclosure: a rebuild can remove baseline overflow on one side while
      // introducing a different side's overflow with a smaller total. The net-total
      // `extra` alone would hide that new direction, so compare per-side counts too.
      // Corner pixels may contribute to two adjacent sides in the raw per-side counts;
      // those counts are disclosure only and are never summed into `extraOffCanvasPixels`.
      const SIDES = ['top', 'bottom', 'left', 'right'];
      const baseSidesPhoto = view.off && isPlainObject(view.off.sidesPhoto) ? view.off.sidesPhoto : null;
      const baseSidesRaster = view.off && isPlainObject(view.off.sidesRaster) ? view.off.sidesRaster : null;
      const sideDeltaPixels = baseSidesPhoto
        ? Object.fromEntries(SIDES.map((side) => [side, off.sidesPhoto[side] - baseSidesPhoto[side]]))
        : null;
      const newOverflowSides = baseSidesRaster
        ? SIDES.filter((side) => off.sidesRaster[side] > 0 && baseSidesRaster[side] === 0)
        : off.touchedSides.slice();
      const increasedOverflowSides = sideDeltaPixels
        ? SIDES.filter((side) => sideDeltaPixels[side] > 0)
        : [];
      const hasSideGrowth = newOverflowSides.length > 0 || increasedOverflowSides.length > 0;
      if (extra > 0 || raster.rasterBoundsExceeded === true || hasSideGrowth) {
        if (!perView.has(ctx.index)) perView.set(ctx.index, new Map());
        perView.get(ctx.index).set(hypothesis.id, {
          hypothesisId: hypothesis.id,
          extraOffCanvasPixels: extra,
          candidateOffCanvasPixels: off.offPhoto,
          baselineOffCanvasPixels: baseOffPhoto,
          overflowSides: off.touchedSides.slice(),
          newOverflowSides,
          increasedOverflowSides,
          sideDeltaPixels,
          boundsExceeded: raster.rasterBoundsExceeded === true,
          candidateResidualPixels: countMaskDifference(warped.mask, ctx.photoMask),
        });
      }
    }
    counts.projected += 1;
  }
  if (counts.capped && !capWarned) {
    warning(sink, 'camera-diagnostic-cap', `候选越界投影诊断达到上限（候选≤${limits.maxHypothesesProjected}，栅格≤${limits.maxCandidateViewRasters}），部分候选未逐一检查`);
  }
  return { perViewOverflow: perView, counts };
}

/* ───────────────────────── roll / clipping view helpers ───────────────────────── */

const STRENGTH_RANK = { none: 0, weak: 1, moderate: 2, strong: 3 };
const maxStrength = (...values) => values.reduce((best, value) => (STRENGTH_RANK[value] > STRENGTH_RANK[best] ? value : best), 'none');

function rollDiagnosis({ ctx, frame, reg, usable, limits }) {
  const declaredRollRaw = frame && isFiniteNum(frame.roll) ? frame.roll : 0;
  const locked = frame && frame.rollLocked === true;
  const iou = reg && isFiniteNum(reg.iou) ? reg.iou : (reg && reg.diagnostics && reg.diagnostics.fit && isFiniteNum(reg.diagnostics.fit.iou) ? reg.diagnostics.fit.iou : null);
  const initialIoU = reg && isFiniteNum(reg.initialIoU) ? reg.initialIoU : (reg && reg.diagnostics && reg.diagnostics.fit && isFiniteNum(reg.diagnostics.fit.initialIoU) ? reg.diagnostics.fit.initialIoU : null);
  const ambiguityRaw = reg && reg.diagnostics && isPlainObject(reg.diagnostics.ambiguity) ? reg.diagnostics.ambiguity : null;
  const ambiguous = ambiguityRaw ? ambiguityRaw.ambiguous === true : false;
  const competingCount = ambiguityRaw
    ? (Array.isArray(ambiguityRaw.competingModes) ? ambiguityRaw.competingModes.length : 0)
      + (Array.isArray(ambiguityRaw.competingFits) ? ambiguityRaw.competingFits.length : 0)
      + (Array.isArray(ambiguityRaw.competing) ? ambiguityRaw.competing.length : 0)
    : 0;
  const symmetricToDeclared = ambiguityRaw ? ambiguityRaw.symmetricToDeclared === true : false;
  const ambiguityFlagged = ambiguous || competingCount > 0 || symmetricToDeclared;
  const ambiguityReasons = [];
  if (ambiguous) ambiguityReasons.push('ambiguous-in-plane-roll');
  if (competingCount > 0) ambiguityReasons.push('competing-roll-modes');
  if (symmetricToDeclared) ambiguityReasons.push('symmetric-to-declared');
  const base = {
    declaredLocked: locked,
    declaredRollDeg: round2(declaredRollRaw),
    registeredRollDeg: null,
    rollDeltaDeg: null,
    adoptedNonZeroRoll: false,
    ambiguity: { flagged: ambiguityFlagged, ambiguous, competingCount, symmetricToDeclared, reasons: ambiguityReasons },
    mode: 'unusable',
    classification: 'unusable',
    suspicionReasons: [],
    evidenceStrength: 'none',
  };
  if (!usable || !ctx.warpStep) return base;
  const regRoll = ctx.pose.roll;
  const delta = angleDiffDeg(regRoll, declaredRollRaw);
  const adopted = !locked && Math.abs(delta) > limits.rollAdoptToleranceDeg;
  const scale = ctx.warpStep.scale;
  const dx = ctx.warpStep.dx;
  const dy = ctx.warpStep.dy;
  const nonIdentity = Math.abs(scale - 1) > limits.warpIdentityScaleTolerance
    || Math.abs(dx) > limits.warpIdentityShiftPixels
    || Math.abs(dy) > limits.warpIdentityShiftPixels;
  const lowFit = iou !== null && iou < limits.lowFitIouThreshold;
  const suspicionReasons = [];
  if (!locked && adopted) suspicionReasons.push('undeclared-roll-adopted');
  if (ambiguityFlagged) suspicionReasons.push('roll-ambiguity');
  if (!locked && nonIdentity) suspicionReasons.push('non-identity-warp');
  if (lowFit) suspicionReasons.push('low-silhouette-fit');
  let mode = 'undeclared-stable';
  if (locked) mode = 'measured-locked';
  else if (adopted || ambiguityFlagged || nonIdentity) mode = 'undeclared-suspicious';
  const evidenceStrength = locked ? 'strong' : 'moderate';
  return {
    ...base,
    registeredRollDeg: round2(regRoll),
    rollDeltaDeg: round2(delta),
    adoptedNonZeroRoll: adopted,
    transformScale: round6(scale),
    transformShift: { dx: round4(dx), dy: round4(dy) },
    nonIdentityTransform: nonIdentity,
    mode,
    classification: locked ? 'measured-pose' : (mode === 'undeclared-suspicious' ? 'undeclared-roll-pending' : 'normal'),
    suspicionReasons,
    evidenceStrength,
  };
}

function classifyClipping({ photoBorderTouch, baselineOffCanvas, candidateOverflow }) {
  if (!photoBorderTouch && !baselineOffCanvas && !candidateOverflow) return 'none';
  if (photoBorderTouch && baselineOffCanvas && candidateOverflow) return 'photo-edge-baseline-and-candidate';
  if (photoBorderTouch && candidateOverflow) return 'photo-edge-and-candidate';
  if (photoBorderTouch && baselineOffCanvas) return 'photo-edge-and-baseline';
  if (photoBorderTouch) return 'photo-edge-only';
  if (baselineOffCanvas && candidateOverflow) return 'baseline-and-candidate-off-canvas';
  if (baselineOffCanvas) return 'baseline-off-canvas-only';
  return 'candidate-off-canvas-only';
}

function clippingInterpretation(classification) {
  switch (classification) {
    case 'photo-edge-only':
      return '照片前景已接触画幅边界：照片本身存在裁切/取景不足，相关残差不能当作模型错误的确证，应补留白重拍。';
    case 'baseline-off-canvas-only':
      return '基线模型自身投影已超出固定取景框：固定取景不足，候选比较会在画外丢失像素，应补留白重拍。';
    case 'candidate-off-canvas-only':
      return '候选投影超出固定取景框（候选越界）：仅说明该候选在当前取景下无法完整验证，不能推断为确证缺件，应补留白或换机位重拍。';
    case 'photo-edge-and-candidate':
      return '照片触边且候选投影越界：两者都指向固定取景不足；不能把候选越界当作确证缺件，应补留白重拍。';
    case 'photo-edge-and-baseline':
      return '照片触边且基线投影也越界：固定取景与照片本身都裁切，相关视角只能保守复核，应补留白重拍。';
    case 'baseline-and-candidate-off-canvas':
      return '基线与候选投影均超出固定取景框：取景不足，无法据画外像素判定候选好坏，应补留白重拍。';
    case 'photo-edge-baseline-and-candidate':
      return '照片触边、基线越界且候选越界：固定取景明显不足，不能据此推断缺件；应补留白重拍。';
    default:
      return '未检出照片触边、基线越界或候选越界。';
  }
}

function clippingEvidenceStrength({ photoBorderTouch, baselineOffCanvas, candidateOverflow, photoEdges, baselineOffCanvasPixels, maxExtraOffCanvas, photoFg, limits }) {
  const fg = Math.max(1, photoFg || 0);
  const floor = Math.max(limits.clippingEvidenceFloorPixels, Math.ceil(fg * limits.clippingEvidenceFloorRatio));
  const strong = (photoBorderTouch && photoEdges && photoEdges.borderPixels >= floor)
    || (baselineOffCanvas && baselineOffCanvasPixels >= floor)
    || (candidateOverflow && maxExtraOffCanvas >= floor);
  if (strong) return 'strong';
  if (photoBorderTouch || baselineOffCanvas || candidateOverflow) return 'moderate';
  return 'none';
}

/* ───────────────────────── robustness check (recomputable) ───────────────────────── */

function robustnessShell(checked, reason) {
  return {
    checked: checked === true,
    reason: reason ?? null,
    engine: null,
    precision: null,
    verdict: 'not-checked',
    singleRegionDominated: false,
    perturbationSensitive: false,
    dominantRegionTouchesClippedEdge: false,
    evidenceStrength: 'none',
    baseline: null,
    perturbations: [],
    bestPerturbation: null,
    thresholds: null,
    interpretation: null,
  };
}

function describePerturbation(spec) {
  if (spec.kind === 'roll') return `roll${spec.deltaDeg >= 0 ? '+' : ''}${spec.deltaDeg}deg`;
  if (spec.kind === 'scale') return `scale*${spec.factor}`;
  return `${spec.axis === 'x' ? 'dx' : 'dy'}${spec.deltaPx >= 0 ? '+' : ''}${spec.deltaPx}px`;
}

function runRobustnessCheck({ view, ctx, engineName, clippingSides, limits }) {
  const w = ctx.w;
  const h = ctx.h;
  const photoMask = ctx.photoMask;
  const rows = limits.partitionRows;
  const cols = limits.partitionColumns;
  const photoBoundary = ctx.photoBoundaryMask instanceof Uint8Array && ctx.photoBoundaryMask.length === w * h
    ? ctx.photoBoundaryMask
    : fineMaskBoundary(photoMask, w, h);
  const photoBoundaryDilated = dilateBinary(photoBoundary, w, h);
  const baseTransform = transformFromWarpStep(ctx.warpStep);
  const baselineAnalysis = analyzeResidual(view.warpedMask, photoMask, photoBoundaryDilated, w, h, rows, cols);
  const specs = [];
  for (const deltaDeg of limits.perturbationRollDegrees) specs.push({ kind: 'roll', deltaDeg });
  for (const factor of limits.perturbationScaleFactors) specs.push({ kind: 'scale', factor });
  for (const deltaPx of limits.perturbationShiftPixels) specs.push({ kind: 'shift', axis: 'x', deltaPx });
  for (const deltaPx of limits.perturbationShiftPixels) specs.push({ kind: 'shift', axis: 'y', deltaPx });
  const perturbations = [];
  for (const spec of specs) {
    const transform = perturbTransform(baseTransform, spec);
    let analysis;
    try {
      const step = warpStepForTransform(w, h, transform);
      const mask = warpMaskWithStep(view.raster, step, w, h);
      analysis = analyzeResidual(mask, photoMask, photoBoundaryDilated, w, h, rows, cols);
    } catch {
      continue;
    }
    perturbations.push({
      kind: spec.kind,
      delta: describePerturbation(spec),
      scale: round6(transform.scale),
      dx: round4(transform.dx),
      dy: round4(transform.dy),
      roll: round2(transform.roll),
      residualPixels: analysis.residualPixels,
      residualDeltaPixels: analysis.residualPixels - baselineAnalysis.residualPixels,
      dominantCell: analysis.dominantCell,
      dominantShare: analysis.dominantShare,
      boundarySupportRatio: analysis.boundarySupportRatio,
      residualBoundaryShare: analysis.residualBoundaryShare,
    });
  }
  const photoFg = Math.max(1, ctx.photoFgPixels || 0);
  const dominanceFloor = Math.max(limits.dominanceResidualFloor, Math.ceil(photoFg * limits.dominanceResidualRatio));
  const improvementFloor = Math.max(limits.perturbationImprovementFloor, Math.ceil(photoFg * limits.perturbationImprovementRatio));
  let bestPerturbation = null;
  for (const row of perturbations) {
    if (!bestPerturbation || row.residualPixels < bestPerturbation.residualPixels) bestPerturbation = row;
  }
  const improvement = bestPerturbation ? baselineAnalysis.residualPixels - bestPerturbation.residualPixels : 0;
  const dominated = baselineAnalysis.residualPixels >= dominanceFloor
    && baselineAnalysis.dominantShare >= limits.dominanceShareThreshold;
  const sensitive = Boolean(bestPerturbation) && improvement >= improvementFloor
    && bestPerturbation.residualPixels < baselineAnalysis.residualPixels;
  let verdict = 'robust';
  if (dominanceFloor > 0 && baselineAnalysis.residualPixels === 0 && perturbations.every((row) => row.residualPixels === 0)) {
    verdict = 'robust';
  } else if (dominated && sensitive) verdict = 'single-region-dominated-and-perturbation-sensitive';
  else if (dominated) verdict = 'single-region-dominated';
  else if (sensitive) verdict = 'perturbation-sensitive';
  const dRow = Math.floor(baselineAnalysis.dominantCell / cols);
  const dCol = baselineAnalysis.dominantCell % cols;
  let touchesClipped = false;
  for (const side of clippingSides || []) {
    if (side === 'top' && dRow === 0) touchesClipped = true;
    if (side === 'bottom' && dRow === rows - 1) touchesClipped = true;
    if (side === 'left' && dCol === 0) touchesClipped = true;
    if (side === 'right' && dCol === cols - 1) touchesClipped = true;
  }
  let evidenceStrength = 'moderate';
  if (dominated && sensitive) evidenceStrength = 'strong';
  else if (dominated || sensitive) evidenceStrength = 'moderate';
  else if (baselineAnalysis.residualPixels === 0) evidenceStrength = 'strong';
  const interpretation = (dominated || sensitive)
    ? '固定基线在登记姿态与小范围扰动下残差由单一分区主导或扰动可降低残差：拟合可能被局部结构误差/取景裁切带偏，不能仅按角度阈值判断；应补拍/校准并保留原票。'
    : '固定基线在登记姿态与小范围扰动下未出现单一分区主导或可降低残差的小扰动：未发现局部主导拟合不稳定的计算证据。';
  return {
    checked: true,
    reason: null,
    engine: engineName,
    precision: engineName,
    verdict,
    singleRegionDominated: dominated,
    perturbationSensitive: sensitive,
    dominantRegionTouchesClippedEdge: touchesClipped,
    evidenceStrength,
    baseline: {
      residualPixels: baselineAnalysis.residualPixels,
      residualRatio: round6(baselineAnalysis.residualPixels / photoFg),
      dominantCell: baselineAnalysis.dominantCell,
      dominantShare: baselineAnalysis.dominantShare,
      cells: baselineAnalysis.cells,
      boundaryPixels: baselineAnalysis.boundaryPixels,
      boundaryAgreePixels: baselineAnalysis.boundaryAgreePixels,
      boundarySupportRatio: baselineAnalysis.boundarySupportRatio,
      residualBoundaryPixels: baselineAnalysis.residualBoundaryPixels,
      residualBoundaryShare: baselineAnalysis.residualBoundaryShare,
    },
    perturbations,
    bestPerturbation: bestPerturbation ? {
      kind: bestPerturbation.kind,
      delta: bestPerturbation.delta,
      residualPixels: bestPerturbation.residualPixels,
      residualDeltaPixels: bestPerturbation.residualDeltaPixels,
      improvementPixels: improvement,
    } : null,
    thresholds: {
      partitionRows: rows,
      partitionColumns: cols,
      dominanceShareThreshold: limits.dominanceShareThreshold,
      dominanceResidualFloor: dominanceFloor,
      perturbationImprovementFloor: improvementFloor,
      improvementsNeeded: improvementFloor,
    },
    interpretation,
  };
}

/* ───────────────────────── retake planning ───────────────────────── */

function pairKey(a, b) {
  return byString(a, b) <= 0 ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function normalizeHypothesisOrder(hypothesisList, rankingInfo) {
  const byId = new Map(hypothesisList.map((h) => [h.id, h]));
  const ordered = [];
  const seen = new Set();
  if (rankingInfo.available) {
    for (const id of rankingInfo.order) {
      if (byId.has(id) && !seen.has(id)) { ordered.push(byId.get(id)); seen.add(id); }
    }
  }
  for (const h of hypothesisList) {
    if (!seen.has(h.id)) { ordered.push(h); seen.add(h.id); }
  }
  return ordered;
}

function computeFocusPairs(poolIds, baselineId, rankingInfo, rowsById) {
  const focusKeys = new Set();
  if (!poolIds.length) return focusKeys;
  let focusIds = [];
  if (poolIds.length === 1) {
    focusKeys.add(pairKey(baselineId, poolIds[0]));
    return focusKeys;
  }
  if (rankingInfo.available) {
    const improved = poolIds.filter((id) => rowsById.get(id)?.verdict === 'improved');
    if (improved.length >= 2) focusIds = improved.slice(0, 3);
    else focusIds = poolIds.slice(0, 2);
  } else {
    focusIds = poolIds.slice(0, 2);
  }
  for (let i = 0; i < focusIds.length; i += 1) {
    for (let j = i + 1; j < focusIds.length; j += 1) focusKeys.add(pairKey(focusIds[i], focusIds[j]));
  }
  return focusKeys;
}

function planRetakes({
  model, catalog, fineData, prepared, contexts, uses, viewRows, hypotheses, rankingInfo, limits, sink,
}) {
  const retakeCounts = {
    status: 'no-suggestions',
    reported: 0,
    available: 0,
    cameraSuggestions: 0,
    viewSuggestions: 0,
    newDirectionSuggestions: 0,
    coverageSuggestions: 0,
    disambiguationStatus: 'none',
    candidatePoolTotal: 0,
    candidatePoolSelected: 0,
    candidatePoolLimited: false,
    gridDirectionsTotal: DISAMBIGUATION_VIEW_GRID.length,
    gridDirectionsEvaluated: 0,
    gridDirectionsExcludedByRange: 0,
    knownDirectionsExcluded: 0,
    nearDuplicatesExcluded: 0,
    gridDirectionsClipped: 0,
    pairsTotal: 0,
    pairsEvaluated: 0,
    pairsUnmeasured: 0,
    pairsIndistinguishable: 0,
    pairsBelowThreshold: 0,
    focusPairCount: 0,
    focusPairsIndistinguishable: 0,
    focusPairsBelowThreshold: 0,
    indistinguishablePairs: [],
    lowDifferencePairs: [],
    selectionLimited: false,
  };
  const rawSuggestions = [];

  // ── camera corrective suggestions from view diagnosis ──
  const knownDirections = [];
  for (const ctx of prepared) {
    const raw = contexts[ctx.index];
    const frame = raw && raw.frame;
    if (frame && isFiniteNum(frame.az) && isFiniteNum(frame.el)) {
      knownDirections.push(viewDirection(frame.az, frame.el));
    }
    if (ctx.usable && Array.isArray(ctx.direction) && ctx.direction.length === 3) knownDirections.push(ctx.direction);
  }

  for (const view of viewRows) {
    const usable = view.usable === true;
    const clippingNeeded = view.usable
      ? (view.clipping.photoBorderTouch || view.clipping.baselineOffCanvas || view.clipping.candidateOverflow)
      : view.clipping.photoBorderTouch;
    const rollIssue = usable && (view.roll.mode === 'undeclared-unstable' || view.roll.mode === 'undeclared-not-confirmed' || view.roll.mode === 'undeclared-inconclusive');
    if (!clippingNeeded && !rollIssue) continue;
    const az = view.registered ? view.registered.az : view.declared.az;
    const el = view.registered ? view.registered.el : view.declared.el;
    if (!Number.isFinite(az) || !Number.isFinite(el)) continue;
    const operations = [];
    if (rollIssue) operations.push('calibrate-roll');
    if (clippingNeeded) operations.push('add-padding');
    const action = rollIssue ? 'calibrate-roll' : 'add-padding';
    const operation = rollIssue ? '校准滚转' : '补留白';
    const candidates = clippingNeeded ? view.clipping.affectedHypothesisIds.slice(0, limits.maxOverflowCandidatesInRetake) : [];
    let severity = 0;
    if (rollIssue) severity += (view.robustness.evidenceStrength === 'strong' ? 1000 : 500);
    if (clippingNeeded) {
      const maxExtra = view.clipping.candidates.length ? Math.max(...view.clipping.candidates.map((c) => c.extraOffCanvasPixels)) : 0;
      severity += maxExtra + (view.photoEdges ? view.photoEdges.borderPixels : 0) + (view.silhouette && isFiniteNum(view.silhouette.baselineOffCanvasPixels) ? view.silhouette.baselineOffCanvasPixels : 0);
    }
    const parts = [];
    if (rollIssue) parts.push(`未声明滚转（roll Δ=${view.roll.rollDeltaDeg}°；鲁棒性检查=${view.robustness.verdict}；分类=${view.roll.classification}）`);
    if (clippingNeeded) parts.push(`取景裁切/越界（${view.clipping.classification}）`);
    const reason = clip(`相机复核建议：${parts.join('；')}。建议在同一 az=${round2(norm360(az))}°/el=${round2(el)}° 机位${rollIssue ? '校准/实测滚转并按实测值重拍' : '补留白后重拍'}${clippingNeeded ? '以完整纳入模型并保留边距' : ''}；仅为诊断建议，不修改原判定。`);
    rawSuggestions.push({
      kind: 'camera',
      action,
      operation,
      operations,
      az: round2(norm360(az)),
      el: round2(el),
      viewId: view.photoId,
      relatedViews: [view.photoId],
      candidates,
      distinguishing: rollIssue ? 'camera-robustness' : 'framing',
      discriminatingPixels: null,
      pairs: [],
      severity,
      evidence: {
        clippingClassification: view.clipping.classification,
        rollMode: view.roll.mode,
        robustnessVerdict: view.robustness.verdict,
      },
      reason,
    });
  }

  // ── new-direction disambiguation suggestions ──
  let disambiguationStatus = 'none';
  const newDirSuggestions = [];
  if (!hypotheses.length) {
    disambiguationStatus = 'no-hypotheses';
  } else if (rankingInfo.available && rankingInfo.decision === 'review-candidate' && rankingInfo.bestId) {
    disambiguationStatus = 'ranking-unique';
  } else if (!fineData.available) {
    disambiguationStatus = 'fine-geometry-unavailable';
    warning(sink, 'fine-geometry-unavailable', '真实精细几何不可用，不生成几何可分的补拍方向建议');
  } else {
    const ordered = normalizeHypothesisOrder(hypotheses, rankingInfo);
    const orderedIds = ordered.map((h) => h.id);
    const hypothesisById = new Map(ordered.map((h) => [h.id, h]));
    const poolIds = orderedIds.slice(0, limits.maxRetakeCandidates);
    retakeCounts.candidatePoolTotal = orderedIds.length;
    retakeCounts.candidatePoolSelected = poolIds.length;
    retakeCounts.candidatePoolLimited = orderedIds.length > poolIds.length;
    if (retakeCounts.candidatePoolLimited) {
      warning(sink, 'retake-candidate-pool-limited', `候选数 ${orderedIds.length} 超过补拍区分候选池上限 ${poolIds.length}，仅对排序靠前的候选预测区分度`);
    }
    const variants = [{ id: BASELINE_VARIANT_ID, items: fineData.items }];
    for (const id of poolIds) {
      const built = buildCandidateFineItems(hypothesisById.get(id), fineData);
      if (!built.ok) {
        warning(sink, 'hypothesis-geometry-unavailable', `候选 ${id} 的精细几何不可用（${built.reason}），未参与补拍区分度预测`);
        continue;
      }
      variants.push({ id, items: built.items });
    }
    if (variants.length < 2) {
      disambiguationStatus = 'insufficient-variants';
    } else {
      const focusKeys = computeFocusPairs(poolIds, BASELINE_VARIANT_ID, rankingInfo, rankingInfo.rowsById);
      retakeCounts.focusPairCount = focusKeys.size;
      const dedupeStats = {};
      const directions = dedupeDirections(DISAMBIGUATION_VIEW_GRID, knownDirections, dedupeStats);
      retakeCounts.knownDirectionsExcluded = dedupeStats.knownExcluded || 0;
      retakeCounts.nearDuplicatesExcluded = dedupeStats.gridNearExcluded || 0;
      retakeCounts.gridDirectionsEvaluated = directions.length;
      retakeCounts.gridDirectionsExcludedByRange = Math.max(0, DISAMBIGUATION_VIEW_GRID.length - directions.length - retakeCounts.knownDirectionsExcluded - retakeCounts.nearDuplicatesExcluded);
      const pairInfo = new Map();
      for (let i = 0; i < variants.length; i += 1) {
        for (let j = i + 1; j < variants.length; j += 1) {
          const a = variants[i].id;
          const b = variants[j].id;
          const key = pairKey(a, b);
          if (!pairInfo.has(key)) pairInfo.set(key, { a: byString(a, b) <= 0 ? a : b, b: byString(a, b) <= 0 ? b : a });
        }
      }
      const pairMax = new Map();
      const pairMeasured = new Map();
      for (const key of pairInfo.keys()) { pairMax.set(key, 0); pairMeasured.set(key, false); }
      const rows = [];
      let clipped = 0;
      let frameErrors = 0;
      for (const dir of directions) {
        if (!Number.isFinite(dir.az) || !Number.isFinite(dir.el) || Math.abs(dir.el) >= 85) continue;
        let rasters = null;
        let padUsed = limits.retakePads[0];
        for (const pad of limits.retakePads) {
          let frame = null;
          try {
            frame = createBaselineProjectionFrame(model, catalog, {
              az: dir.az, el: dir.el, w: limits.retakeGridWidth, h: limits.retakeGridHeight, pad,
            });
          } catch {
            frame = null;
          }
          if (!frame) { frameErrors += 1; continue; }
          const candidateRasters = [];
          let allOk = true;
          for (const variant of variants) {
            let raster = null;
            try {
              raster = rasterizeFineView(variant.items, frame, { allowExpand: false });
            } catch {
              raster = null;
            }
            if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) { allOk = false; break; }
            candidateRasters.push({ id: variant.id, mask: raster.mask });
          }
          if (allOk) { rasters = candidateRasters; padUsed = pad; break; }
        }
        if (!rasters) { clipped += 1; continue; }
        const pairs = [];
        for (let i = 0; i < rasters.length; i += 1) {
          for (let j = i + 1; j < rasters.length; j += 1) {
            const a = rasters[i];
            const b = rasters[j];
            const key = pairKey(a.id, b.id);
            const ma = a.mask;
            const mb = b.mask;
            let diff = 0;
            for (let p = 0; p < ma.length; p += 1) if (ma[p] !== mb[p]) diff += 1;
            pairMeasured.set(key, true);
            if (diff > (pairMax.get(key) || 0)) pairMax.set(key, diff);
            if (diff >= limits.minPairDiffPixels) {
              const info = pairInfo.get(key);
              pairs.push({
                a: info.a,
                b: info.b,
                key,
                pixels: diff,
                focus: focusKeys.has(key),
              });
            }
          }
        }
        if (!pairs.length) continue;
        pairs.sort((x, y) => {
          if (x.focus !== y.focus) return x.focus ? -1 : 1;
          if (x.pixels !== y.pixels) return y.pixels - x.pixels;
          return byString(x.key, y.key);
        });
        const focusPixels = pairs.filter((p) => p.focus).reduce((sum, p) => sum + p.pixels, 0);
        const otherPixels = pairs.filter((p) => !p.focus).reduce((sum, p) => sum + p.pixels, 0);
        rows.push({
          az: dir.az,
          el: dir.el,
          pad: padUsed,
          needsPadding: padUsed > limits.retakePads[0],
          pairs,
          score: focusPixels * 2 + otherPixels,
        });
      }
      retakeCounts.gridDirectionsClipped = clipped;
      if (frameErrors > 0) warning(sink, 'retake-frame-construction-failed', `补拍网格中有 ${frameErrors} 次取景框构建失败，已跳过对应方向`);
      const indistinguishablePairs = [];
      const lowDifferencePairs = [];
      let pairTotal = 0;
      let pairEvaluated = 0;
      let pairUnmeasured = 0;
      for (const [key, info] of pairInfo) {
        pairTotal += 1;
        if (!pairMeasured.get(key)) { pairUnmeasured += 1; continue; }
        pairEvaluated += 1;
        const max = pairMax.get(key) || 0;
        if (max === 0) indistinguishablePairs.push({ candidates: [info.a, info.b], maxDiffPixels: 0 });
        else if (max < limits.minPairDiffPixels) lowDifferencePairs.push({ candidates: [info.a, info.b], maxDiffPixels: max });
      }
      retakeCounts.pairsTotal = pairTotal;
      retakeCounts.pairsEvaluated = pairEvaluated;
      retakeCounts.pairsUnmeasured = pairUnmeasured;
      retakeCounts.pairsIndistinguishable = indistinguishablePairs.length;
      retakeCounts.pairsBelowThreshold = lowDifferencePairs.length;
      retakeCounts.indistinguishablePairs = indistinguishablePairs;
      retakeCounts.lowDifferencePairs = lowDifferencePairs;
      if (indistinguishablePairs.length) {
        warning(sink, 'candidates-indistinguishable', `候选对 ${indistinguishablePairs.map((p) => `${p.candidates[0]}|${p.candidates[1]}`).join('、')} 在全部抽样机位下轮廓投影完全相同，无法用轮廓照片区分`);
      }
      if (lowDifferencePairs.length) {
        warning(sink, 'candidates-low-difference', `候选对 ${lowDifferencePairs.map((p) => `${p.candidates[0]}|${p.candidates[1]}`).join('、')} 在抽样机位下的最大轮廓差低于门槛 ${limits.minPairDiffPixels} 像素，无法可靠区分`);
      }
      const focusIndist = indistinguishablePairs.filter((p) => focusKeys.has(pairKey(p.candidates[0], p.candidates[1])));
      const focusLow = lowDifferencePairs.filter((p) => focusKeys.has(pairKey(p.candidates[0], p.candidates[1])));
      retakeCounts.focusPairsIndistinguishable = focusIndist.length;
      retakeCounts.focusPairsBelowThreshold = focusLow.length;
      if (focusIndist.length) {
        warning(sink, 'focus-pairs-indistinguishable', `焦点候选对 ${focusIndist.map((p) => `${p.candidates[0]}|${p.candidates[1]}`).join('、')} 在全部抽样机位下轮廓投影完全相同，无法用轮廓照片区分`);
      }
      if (focusLow.length) {
        warning(sink, 'focus-pairs-below-threshold', `焦点候选对 ${focusLow.map((p) => `${p.candidates[0]}|${p.candidates[1]}`).join('、')} 的抽样轮廓差低于门槛 ${limits.minPairDiffPixels} 像素，无法可靠区分`);
      }
      // When leading/focus pairs exist, never let baseline-vs-side pairs masquerade as resolving them.
      const eligibleRows = focusKeys.size > 0 ? rows.filter((row) => row.pairs.some((p) => p.focus)) : rows;
      // greedy deterministic selection: focus coverage first, then any covering pairs, score, az/el.
      const covered = new Set();
      const selectedRows = [];
      for (let step = 0; step < limits.maxNewDirectionRetakes; step += 1) {
        let best = null;
        for (const row of eligibleRows) {
          if (selectedRows.includes(row)) continue;
          const newFocus = row.pairs.filter((p) => p.focus && !covered.has(p.key)).length;
          const newAny = row.pairs.filter((p) => !covered.has(p.key)).length;
          if (newFocus === 0 && newAny === 0) continue;
          const candidate = { row, newFocus, newAny };
          if (!best) best = candidate;
          else if (newFocus > best.newFocus
            || (newFocus === best.newFocus && newAny > best.newAny)
            || (newFocus === best.newFocus && newAny === best.newAny && row.score > best.row.score)
            || (newFocus === best.newFocus && newAny === best.newAny && row.score === best.row.score
              && (row.az < best.row.az || (row.az === best.row.az && row.el < best.row.el)))) {
            best = candidate;
          }
        }
        if (!best) break;
        selectedRows.push(best.row);
        for (const pair of best.row.pairs) covered.add(pair.key);
      }
      for (const row of selectedRows) {
        const pairCandidates = [...new Set(row.pairs.flatMap((p) => [p.a, p.b]))].sort(byString);
        const maxPixels = Math.max(...row.pairs.map((p) => p.pixels));
        const operations = ['shoot-new-direction'];
        if (row.needsPadding) operations.push('add-padding');
        const lead = row.pairs.slice(0, 3).map((p) => `${p.a}↔${p.b} 约 ${p.pixels} 像素`).join('；');
        const focusCount = row.pairs.filter((p) => p.focus).length;
        const reason = clip(`固定基准精细三角面投影预测：az=${row.az}°/el=${row.el}° 下候选对 ${lead} 存在真实轮廓差（最大 ${maxPixels} 像素${focusCount ? `，含 ${focusCount} 个焦点对` : ''}）${row.needsPadding ? '；需在更大留白下拍摄' : ''}。建议补拍该新方向供人工复核；仅为几何预测，不代表实测机位或身份确认。`);
        newDirSuggestions.push({
          kind: 'view',
          action: 'shoot-new-direction',
          operation: '拍不同方向',
          operations,
          az: round2(norm360(row.az)),
          el: round2(row.el),
          viewId: null,
          relatedViews: [],
          candidates: pairCandidates,
          distinguishing: 'predicted-fine-geometry',
          discriminatingPixels: maxPixels,
          pairs: row.pairs.slice(0, limits.maxPairsPerRetake).map((p) => ({ candidates: [p.a, p.b], pixelDifference: p.pixels, focus: p.focus })),
          severity: row.score + maxPixels,
          evidence: {
            pad: row.pad,
            needsPadding: row.needsPadding,
            focusPairs: focusCount,
            pairCount: row.pairs.length,
          },
          reason,
        });
      }
      retakeCounts.newDirectionSuggestions = newDirSuggestions.length;
      if (newDirSuggestions.length) disambiguationStatus = 'planned';
      else if (focusIndist.length > 0 && focusLow.length === 0) disambiguationStatus = 'indistinguishable';
      else if (focusLow.length > 0) disambiguationStatus = 'below-threshold';
      else if (pairEvaluated > 0 && indistinguishablePairs.length > 0 && lowDifferencePairs.length === 0) disambiguationStatus = 'indistinguishable';
      else if (pairEvaluated > 0 && lowDifferencePairs.length > 0) disambiguationStatus = 'below-threshold';
      else disambiguationStatus = 'no-distinguishable-direction';
    }
  }
  retakeCounts.disambiguationStatus = disambiguationStatus;

  // ── coverage-only suggestion when independent view groups are insufficient ──
  let coverageSuggestion = null;
  if (uses.independentGroups < limits.minIndependentViewGroups) {
    const dedupeStats = {};
    const freeDirs = dedupeDirections(DISAMBIGUATION_VIEW_GRID, knownDirections, dedupeStats);
    const chosen = newDirSuggestions.map((s) => viewDirection(s.az, s.el));
    let best = null;
    for (const dir of freeDirs) {
      if (Math.abs(dir.el) >= 85) continue;
      if (chosen.some((vec) => isNearDirection(dir.direction, vec))) continue;
      const minAngle = minAngleToDirections(dir.direction, knownDirections);
      if (!best
        || minAngle > best.minAngle + 1e-9
        || (Math.abs(minAngle - best.minAngle) <= 1e-9 && (dir.az < best.az || (dir.az === best.az && dir.el < best.el)))) {
        best = { az: dir.az, el: dir.el, minAngle };
      }
    }
    if (best) {
      coverageSuggestion = {
        kind: 'view',
        action: 'shoot-new-direction',
        operation: '拍不同方向',
        operations: ['shoot-new-direction', 'new-independent-view'],
        az: round2(norm360(best.az)),
        el: round2(best.el),
        viewId: null,
        relatedViews: [],
        candidates: [],
        distinguishing: 'coverage-only',
        discriminatingPixels: null,
        pairs: [],
        severity: 0,
        evidence: {
          independentGroups: uses.independentGroups,
          duplicateShaViews: uses.duplicateShaViews,
          minAngleDeg: round2(best.minAngle),
        },
        reason: clip(`当前有效独立视角仅 ${uses.independentGroups} 个（重复 SHA 或球面方向 ≤20° 归为同组，单视角回退风险），建议从 az=${best.az}°/el=${best.el}° 补拍一个与已登记机位夹角约 ${round2(best.minAngle)}° 的独立视角；仅为方向建议，不构成可分性预测。`),
      };
    } else {
      warning(sink, 'no-independent-direction', '没有与已登记方向相距足够远的候选补拍机位，无法给出独立视角建议');
    }
  }

  // ── merge/dedupe camera suggestions by near direction ──
  const cameraAll = rawSuggestions.slice().sort((a, b) => {
    const pa = a.action === 'calibrate-roll' ? 2 : 1;
    const pb = b.action === 'calibrate-roll' ? 2 : 1;
    if (pa !== pb) return pb - pa;
    if (a.severity !== b.severity) return b.severity - a.severity;
    if (a.az !== b.az) return a.az - b.az;
    if (a.el !== b.el) return a.el - b.el;
    return byString(a.viewId || '', b.viewId || '');
  });
  const cameraKept = [];
  for (const suggestion of cameraAll) {
    const vec = viewDirection(suggestion.az, suggestion.el);
    let merged = null;
    for (const kept of cameraKept) {
      if (isNearDirection(vec, viewDirection(kept.az, kept.el))) { merged = kept; break; }
    }
    if (merged) {
      if (!merged.relatedViews.includes(suggestion.viewId)) merged.relatedViews.push(suggestion.viewId);
      for (const id of suggestion.candidates) if (!merged.candidates.includes(id)) merged.candidates.push(id);
      for (const op of suggestion.operations) if (!merged.operations.includes(op)) merged.operations.push(op);
      continue;
    }
    cameraKept.push(suggestion);
  }
  for (const entry of cameraKept) {
    entry.relatedViews.sort(byString);
    entry.candidates.sort(byString);
  }
  const cameraLimited = cameraKept.length > limits.maxCameraRetakes;
  const cameraFinal = cameraKept.slice(0, limits.maxCameraRetakes);

  // ── assemble, cap, assign deterministic ids ──
  const combined = [...cameraFinal, ...newDirSuggestions, ...(coverageSuggestion ? [coverageSuggestion] : [])];
  retakeCounts.available = combined.length;
  retakeCounts.selectionLimited = combined.length > limits.maxRetakes || cameraLimited;
  const finalRetakes = combined.slice(0, limits.maxRetakes).map((row, index) => ({
    id: `R${String(index + 1).padStart(2, '0')}`,
    kind: row.kind,
    action: row.action,
    operation: row.operation,
    operations: row.operations.slice(),
    az: row.az,
    el: row.el,
    viewId: row.viewId,
    relatedViews: row.relatedViews.slice(),
    candidates: row.candidates.slice(),
    distinguishing: row.distinguishing,
    discriminatingPixels: row.discriminatingPixels,
    pairs: row.pairs.slice(),
    precision: row.distinguishing === 'predicted-fine-geometry' ? 'fine' : null,
    evidence: row.evidence,
    reason: row.reason,
  }));
  retakeCounts.reported = finalRetakes.length;
  retakeCounts.cameraSuggestions = finalRetakes.filter((r) => r.kind === 'camera').length;
  retakeCounts.viewSuggestions = finalRetakes.filter((r) => r.kind === 'view').length;
  retakeCounts.coverageSuggestions = finalRetakes.filter((r) => r.distinguishing === 'coverage-only').length;
  retakeCounts.newDirectionSuggestions = finalRetakes.filter((r) => r.distinguishing === 'predicted-fine-geometry').length;
  if (retakeCounts.selectionLimited) {
    warning(sink, 'retake-suggestion-cap', `补拍建议数超过展示上限 ${limits.maxRetakes}（可选 ${combined.length}），仅输出排序靠前的建议`);
  }
  if (!finalRetakes.length) retakeCounts.status = 'no-suggestions';
  else if (retakeCounts.newDirectionSuggestions > 0) retakeCounts.status = 'planned';
  else if (retakeCounts.cameraSuggestions > 0) retakeCounts.status = 'camera-corrective';
  else retakeCounts.status = 'coverage';
  return { retakes: finalRetakes, retakeCounts };
}

/* ───────────────────────── main entry ───────────────────────── */

function createStats(limits) {
  return {
    truncated: false,
    coverageLimited: false,
    engine: 'none',
    engineReason: null,
    contextCounts: {
      received: 0,
      prepared: 0,
      usable: 0,
      unusable: 0,
      independentGroups: 0,
      duplicateShaViews: 0,
      singleIndependentGroup: false,
    },
    viewCounts: {
      total: 0,
      usable: 0,
      unusable: 0,
      suspicious: 0,
      robustnessChecked: 0,
      robustnessSkippedAtCap: 0,
      photoEdgeTouched: 0,
      baselineOffCanvas: 0,
      candidateOverflow: 0,
      rollUndeclaredUnstable: 0,
      measuredLocked: 0,
      singleIndependentView: 0,
      affectedPhotoIds: [],
    },
    hypothesisCounts: {
      received: 0,
      validated: 0,
      attemptedForViews: 0,
      projectedForViews: 0,
      skippedRemoveOnly: 0,
      skippedAtCap: 0,
      projectionUnavailable: 0,
      rasterCount: 0,
      candidateProjectionLimited: false,
      retakePoolSelected: 0,
    },
    retakeCounts: {
      status: 'no-suggestions',
      reported: 0,
      available: 0,
      cameraSuggestions: 0,
      viewSuggestions: 0,
      newDirectionSuggestions: 0,
      coverageSuggestions: 0,
      disambiguationStatus: 'none',
      candidatePoolTotal: 0,
      candidatePoolSelected: 0,
      candidatePoolLimited: false,
      gridDirectionsTotal: DISAMBIGUATION_VIEW_GRID.length,
      gridDirectionsEvaluated: 0,
      gridDirectionsExcludedByRange: 0,
      knownDirectionsExcluded: 0,
      nearDuplicatesExcluded: 0,
      gridDirectionsClipped: 0,
      pairsTotal: 0,
      pairsEvaluated: 0,
      pairsUnmeasured: 0,
      pairsIndistinguishable: 0,
      pairsBelowThreshold: 0,
      focusPairCount: 0,
      focusPairsIndistinguishable: 0,
      focusPairsBelowThreshold: 0,
      indistinguishablePairs: [],
      lowDifferencePairs: [],
      selectionLimited: false,
    },
    rankingInfo: {
      available: false,
      decision: null,
      bestId: null,
      truncated: false,
      rankedCount: 0,
      partial: false,
    },
    limits: { ...limits },
  };
}

function makeResult(sink, stats, views, retakes) {
  return {
    format: STRUCTURE_CAMERA_FORMAT,
    version: STRUCTURE_CAMERA_VERSION,
    ok: sink.errors.length === 0,
    errors: sink.errors.slice(),
    warnings: sink.warnings.slice(),
    stats: { ...stats, truncated: stats.truncated === true },
    views: Array.isArray(views) ? views : [],
    retakes: Array.isArray(retakes) ? retakes : [],
    applied: 0,
    identityAccepted: false,
    limitations: [...STRUCTURE_CAMERA_LIMITATIONS],
  };
}

/**
 * Synchronous camera / disambiguation diagnosis. See file header for contract.
 * @param {object} model read-only baseline model
 * @param {object} catalog merged catalog (`{ parts, colors }` or bare parts object)
 * @param {Array<{frame:object, registration:object}>} contexts fresh registered contexts
 * @param {Array<object>} hypotheses raw `solveStructure` hypotheses (may be `[]`)
 * @param {object|null} ranking raw `rankStructure` result (may be `null`)
 * @returns {object} deterministic JSON report
 */
export function diagnoseStructureCamera(model, catalog, contexts, hypotheses, ranking) {
  const limits = STRUCTURE_CAMERA_LIMITS;
  const sink = createCameraSink(limits);
  const stats = createStats(limits);

  try {
    if (!isPlainObject(model) || !Array.isArray(model.parts) || model.parts.length === 0) {
      sink.error('invalid-model', 'model 必须是含非空 parts 数组的对象');
      return makeResult(sink, stats, [], []);
    }
    if (!isPlainObject(catalog)) {
      sink.error('invalid-catalog', 'catalog 必须是对象');
      return makeResult(sink, stats, [], []);
    }
    const catalogMap = resolveCatalogPartsMap(catalog);
    if (!catalogMap) {
      sink.error('invalid-catalog-parts', 'catalog 缺少可用的 parts 表');
      return makeResult(sink, stats, [], []);
    }
    if (!Array.isArray(contexts)) {
      sink.error('invalid-contexts', 'contexts 必须是 { frame, registration } 数组');
      return makeResult(sink, stats, [], []);
    }
    if (contexts.length === 0) {
      sink.error('contexts-empty', '没有已登记上下文可诊断');
      return makeResult(sink, stats, [], []);
    }
    stats.contextCounts.received = contexts.length;

    const modelIds = new Set();
    for (let i = 0; i < model.parts.length; i += 1) {
      const part = model.parts[i];
      if (!isPlainObject(part) || typeof part.id !== 'string' || !part.id.trim()) {
        sink.error('invalid-model', `model.parts[${i}] 缺少合法实例 id`);
        return makeResult(sink, stats, [], []);
      }
      if (modelIds.has(part.id)) {
        sink.error('invalid-model', `model.parts 含重复实例 id：${part.id}`);
        return makeResult(sink, stats, [], []);
      }
      modelIds.add(part.id);
    }

    const normalizedHypotheses = normalizeHypotheses(modelIds, catalogMap, hypotheses, limits, sink);
    if (sink.errors.length) return makeResult(sink, stats, [], []);
    stats.hypothesisCounts.received = Array.isArray(hypotheses) ? hypotheses.length : 0;
    stats.hypothesisCounts.validated = normalizedHypotheses.list.length;

    const rankInfo = normalizeRanking(ranking, normalizedHypotheses.byId, sink);
    if (sink.errors.length) return makeResult(sink, stats, [], []);
    stats.rankingInfo = {
      available: rankInfo.available,
      decision: rankInfo.decision,
      bestId: rankInfo.bestId,
      truncated: rankInfo.truncated,
      rankedCount: rankInfo.rankedCount,
      partial: rankInfo.partial,
    };

    // prepareContexts validates frame/registration provenance and assigns SHA + spherical-direction groups.
    const prepSink = createCorrectionIssueSink();
    let prep;
    try {
      prep = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, prepSink);
    } catch {
      sink.error('context-preparation-failed', '已登记上下文准备阶段执行失败');
      return makeResult(sink, stats, [], []);
    }
    for (const issue of prepSink.errors) sink.error(issue.code || 'context-error', issue.msg || '上下文错误');
    for (const issue of prepSink.warnings) sink.warn(issue.code || 'context-warning', clip(issue.msg || '上下文警告'));
    if (prepSink.errors.length || sink.errors.length) return makeResult(sink, stats, [], []);
    const prepared = prep.prepared;
    if (!Array.isArray(prepared) || prepared.length !== contexts.length) {
      sink.error('context-preparation-incomplete', '上下文准备结果不完整');
      return makeResult(sink, stats, [], []);
    }
    const usable = prepared.filter((ctx) => ctx.usable === true);
    const independentGroups = prep.independentViewGroups || 0;
    const duplicateShaViews = prep.duplicateShaViews || 0;
    stats.contextCounts.prepared = prepared.length;
    stats.contextCounts.usable = usable.length;
    stats.contextCounts.unusable = prepared.length - usable.length;
    stats.contextCounts.independentGroups = independentGroups;
    stats.contextCounts.duplicateShaViews = duplicateShaViews;
    stats.contextCounts.singleIndependentGroup = independentGroups <= 1;
    stats.hypothesisCounts.retakePoolSelected = Math.min(normalizedHypotheses.list.length, limits.maxRetakeCandidates);
    if (independentGroups < limits.minIndependentViewGroups) {
      warning(sink, 'insufficient-independent-views', `独立有效视角仅 ${independentGroups} 个，不足 ${limits.minIndependentViewGroups} 个，单视角回退风险`);
    }

    // Global per-context independence peers (SHA + spherical direction; all prepared contexts).
    const shaOf = new Map();
    const dirVecOf = new Map();
    for (const ctx of prepared) {
      const frame = contexts[ctx.index]?.frame;
      shaOf.set(ctx.index, frame && typeof frame.sha256 === 'string' ? frame.sha256 : null);
      if (ctx.usable && Array.isArray(ctx.direction) && ctx.direction.length === 3) dirVecOf.set(ctx.index, ctx.direction);
      else if (frame && isFiniteNum(frame.az) && isFiniteNum(frame.el)) dirVecOf.set(ctx.index, viewDirection(frame.az, frame.el));
      else dirVecOf.set(ctx.index, null);
    }
    const groupSizeByGroup = new Map();
    for (const ctx of usable) {
      if (Number.isInteger(ctx.independenceGroup)) {
        groupSizeByGroup.set(ctx.independenceGroup, (groupSizeByGroup.get(ctx.independenceGroup) || 0) + 1);
      }
    }
    const sameDirectionDeg = CORRECTION_EVIDENCE_THRESHOLDS.viewSameDirectionDeg + 1e-6;

    // Fine geometry + fixed baseline engine selection.
    const fineData = buildFineData(model, catalog, catalogMap, limits);
    const engineSelection = selectEngine(model, catalog, fineData, usable);
    stats.engine = engineSelection.engine;
    stats.engineReason = engineSelection.reason;
    if (!fineData.available) {
      warning(sink, 'fine-geometry-unavailable', `真实精细几何不可用（${fineData.reason || 'unavailable'}），基线残差按方盒参考并保守披露`);
    } else if (engineSelection.engine === 'box') {
      warning(sink, 'box-engine-fallback', `精细几何已可用但未作为基线引擎（${engineSelection.reason}），基线残差按方盒参考并保守披露`);
    }

    // Candidate overflow scan on registered views (fixed pose & transform; no re-registration).
    const orderedHypotheses = normalizeHypothesisOrder(normalizedHypotheses.list, rankInfo);
    const overflow = scanCandidateOverflow({
      orderedHypotheses,
      engineName: engineSelection.engine,
      engineViews: engineSelection.views,
      fineData,
      model,
      catalog,
      usable,
      limits,
      sink,
    });
    stats.hypothesisCounts.attemptedForViews = overflow.counts.attempted;
    stats.hypothesisCounts.projectedForViews = overflow.counts.projected;
    stats.hypothesisCounts.skippedRemoveOnly = overflow.counts.skippedRemoveOnly;
    stats.hypothesisCounts.skippedAtCap = overflow.counts.skippedAtCap;
    stats.hypothesisCounts.projectionUnavailable = overflow.counts.projectionUnavailable;
    stats.hypothesisCounts.rasterCount = overflow.counts.rasterCount;
    stats.hypothesisCounts.candidateProjectionLimited = overflow.counts.capped === true;

    let budgetTruncated = overflow.counts.capped === true;
    let robustnessChecks = 0;

    // Build per-view diagnostics.
    const viewRows = [];
    for (const ctx of prepared) {
      const raw = contexts[ctx.index] || {};
      const frame = raw.frame;
      const reg = raw.registration;
      const usableCtx = ctx.usable === true;
      const w = ctx.w;
      const h = ctx.h;
      const photoEdgesRaw = photoEdgeMetrics(ctx.photoMask, w, h);
      const photoEdges = photoEdgesRaw ? {
        ...photoEdgesRaw,
        evidenceStrength: photoEdgesRaw.touchesBorder
          ? (photoEdgesRaw.borderPixels >= Math.max(limits.clippingEvidenceFloorPixels, Math.ceil(Math.max(1, ctx.photoFgPixels) * limits.clippingEvidenceFloorRatio)) ? 'strong' : 'moderate')
          : 'none',
      } : null;
      const declared = {
        az: round2(norm360(frame && isFiniteNum(frame.az) ? frame.az : 0)),
        el: round2(frame && isFiniteNum(frame.el) ? frame.el : 0),
        roll: round2(frame && isFiniteNum(frame.roll) ? frame.roll : 0),
        rollLocked: Boolean(frame && frame.rollLocked === true),
      };
      const registered = usableCtx ? {
        az: round2(norm360(ctx.pose.az)),
        el: round2(ctx.pose.el),
        roll: round2(ctx.pose.roll),
        scale: round6(ctx.warpStep.scale),
        dx: round4(ctx.warpStep.dx),
        dy: round4(ctx.warpStep.dy),
      } : null;
      const poseDelta = usableCtx ? {
        az: round2(angleDiffDeg(ctx.pose.az, frame.az)),
        el: round2(ctx.pose.el - frame.el),
        roll: round2(angleDiffDeg(ctx.pose.roll, frame && isFiniteNum(frame.roll) ? frame.roll : 0)),
      } : null;
      const iou = reg && isFiniteNum(reg.iou) ? round4(reg.iou) : (reg && reg.diagnostics && reg.diagnostics.fit && isFiniteNum(reg.diagnostics.fit.iou) ? round4(reg.diagnostics.fit.iou) : null);
      const initialIoU = reg && isFiniteNum(reg.initialIoU) ? round4(reg.initialIoU) : (reg && reg.diagnostics && reg.diagnostics.fit && isFiniteNum(reg.diagnostics.fit.initialIoU) ? round4(reg.diagnostics.fit.initialIoU) : null);
      const fit = usableCtx ? {
        iou,
        initialIoU,
        gain: iou !== null && initialIoU !== null ? round4(iou - initialIoU) : null,
      } : null;
      const roll = rollDiagnosis({ ctx, frame, reg, usable: usableCtx, limits });
      const engineView = usableCtx ? engineSelection.views.get(ctx.index) : null;
      const boxView = usableCtx ? engineSelection.boxByIndex.get(ctx.index) : null;
      const fineView = usableCtx && fineData.available ? engineSelection.fineByIndex.get(ctx.index) : null;

      let silhouette = null;
      if (usableCtx) {
        silhouette = {
          engine: engineView && engineView.ok === true ? engineSelection.engine : 'none',
          photoForegroundPixels: ctx.photoFgPixels,
          baselineInFrameForeground: engineView && engineView.ok === true ? engineView.inFrameFg : null,
          baselineResidualPixels: engineView && engineView.ok === true ? engineView.errIn : null,
          baselineOffCanvasPixels: engineView && engineView.ok === true ? engineView.off.offPhoto : null,
          baselineOffCanvasSides: engineView && engineView.ok === true ? engineView.off.sidesPhoto : null,
          baselineTouchedSides: engineView && engineView.ok === true ? engineView.off.touchedSides.slice() : [],
          boundsExceeded: engineView && engineView.ok === true ? engineView.raster.rasterBoundsExceeded === true : null,
          box: boxView ? (boxView.ok === true
            ? { available: true, residualPixels: boxView.errIn, offCanvasPixels: boxView.off.offPhoto, touchedSides: boxView.off.touchedSides.slice() }
            : { available: false, reason: boxView.reason }) : null,
          fine: fineView ? (fineView.ok === true
            ? { available: true, residualPixels: fineView.errIn, offCanvasPixels: fineView.off.offPhoto, touchedSides: fineView.off.touchedSides.slice() }
            : { available: false, reason: fineView.reason })
            : { available: false, reason: fineData.available ? 'fine-view-unprepared' : (fineData.reason || 'fine-unavailable') },
        };
      }

      const overflowMap = overflow.perViewOverflow.get(ctx.index) || new Map();
      const overflowEntries = [...overflowMap.values()].sort((a, b) => (b.extraOffCanvasPixels - a.extraOffCanvasPixels)
        || (b.candidateOffCanvasPixels - a.candidateOffCanvasPixels) || byString(a.hypothesisId, b.hypothesisId));
      const listedOverflow = overflowEntries.slice(0, limits.maxOverflowHypothesesPerView);
      const affectedHypothesisIds = [...new Set(overflowEntries.map((e) => e.hypothesisId))].sort(byString);
      const candidateNewSides = [...new Set(overflowEntries.flatMap((e) => (Array.isArray(e.newOverflowSides) ? e.newOverflowSides : [])))].sort(byString);
      const candidateIncreasedSides = [...new Set(overflowEntries.flatMap((e) => (Array.isArray(e.increasedOverflowSides) ? e.increasedOverflowSides : [])))].sort(byString);
      const photoBorderTouch = Boolean(photoEdges && photoEdges.touchesBorder);
      const baselineOffCanvas = Boolean(usableCtx && silhouette && isFiniteNumberOrNull(silhouette.baselineOffCanvasPixels) && silhouette.baselineOffCanvasPixels > 0);
      const candidateOverflow = Boolean(usableCtx && overflowEntries.length > 0);
      const classification = classifyClipping({ photoBorderTouch, baselineOffCanvas, candidateOverflow });
      const clippingSides = [...new Set([
        ...(photoEdges ? photoEdges.touchedSides : []),
        ...(silhouette ? silhouette.baselineTouchedSides : []),
        ...overflowEntries.flatMap((e) => e.overflowSides),
      ])].sort(byString);
      const maxExtraOffCanvas = overflowEntries.length ? Math.max(...overflowEntries.map((e) => e.extraOffCanvasPixels)) : 0;
      const clippingEvidence = clippingEvidenceStrength({
        photoBorderTouch,
        baselineOffCanvas,
        candidateOverflow,
        photoEdges,
        baselineOffCanvasPixels: silhouette && isFiniteNumberOrNull(silhouette.baselineOffCanvasPixels) ? silhouette.baselineOffCanvasPixels : 0,
        maxExtraOffCanvas,
        photoFg: ctx.photoFgPixels,
        limits,
      });
      const clipping = {
        classification,
        photoBorderTouch,
        baselineOffCanvas,
        candidateOverflow,
        candidateOverflowCount: overflowEntries.length,
        candidateOverflowListLimited: overflowEntries.length > listedOverflow.length,
        candidates: listedOverflow,
        candidateNewSides,
        candidateIncreasedSides,
        affectedHypothesisIds,
        affectedSides: clippingSides,
        maxExtraOffCanvasPixels: maxExtraOffCanvas,
        interpretation: clippingInterpretation(classification),
        evidenceStrength: clippingEvidence,
        limitations: [
          '候选越界仅表示投影超出固定取景框，不推断为确证缺件。',
          '照片触边为照片自身裁切证据，需补留白重拍。',
          '不重配准、不改原票、不修改原判定。',
          '候选列表仅登记总量净增（extraOffCanvasPixels>0）或相对基线新增/增大的越界方向；候选与基线同侧同量越界时列表为空，表示没有额外方向性损失，不代表候选完全在画幅内。',
          '逐侧像素是方向披露，角点像素可同时计入相邻两侧，不能按侧求和；总量净增以 extraOffCanvasPixels（offPhoto 差值，角点只计一次）为准。',
        ],
      };

      // Single-view fallback (duplicate SHA / spherical near-direction merges).
      let duplicateSha = false;
      let nearDirectionPeer = false;
      const mySha = shaOf.get(ctx.index);
      const myVec = dirVecOf.get(ctx.index);
      for (const other of prepared) {
        if (other.index === ctx.index) continue;
        const otherSha = shaOf.get(other.index);
        if (mySha && otherSha && mySha === otherSha) duplicateSha = true;
        const otherVec = dirVecOf.get(other.index);
        if (myVec && otherVec) {
          const dot = myVec[0] * otherVec[0] + myVec[1] * otherVec[1] + myVec[2] * otherVec[2];
          const deg = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
          if (deg <= sameDirectionDeg) nearDirectionPeer = true;
        }
      }
      const groupId = usableCtx && Number.isInteger(ctx.independenceGroup) ? ctx.independenceGroup : null;
      const groupSize = groupId !== null ? (groupSizeByGroup.get(groupId) || 0) : 0;
      const singleViewReasons = [];
      if (independentGroups < limits.minIndependentViewGroups) singleViewReasons.push('insufficient-independent-views');
      if (duplicateSha) singleViewReasons.push('duplicate-photo-sha');
      if (nearDirectionPeer) singleViewReasons.push('near-direction-peer');
      if (groupSize > 1) singleViewReasons.push('shares-independence-group');
      const singleView = {
        independenceGroup: groupId,
        groupSize,
        groupsTotal: independentGroups,
        duplicateSha,
        nearDirectionPeer,
        singleIndependentGroup: independentGroups <= 1,
        fallbackRisk: independentGroups < limits.minIndependentViewGroups,
        reasons: singleViewReasons,
      };

      // Suspicion & recomputable robustness check.
      const suspicionReasons = [...roll.suspicionReasons];
      if (photoBorderTouch) suspicionReasons.push('photo-edge-touch');
      if (baselineOffCanvas) suspicionReasons.push('baseline-off-canvas');
      if (candidateOverflow) suspicionReasons.push('candidate-off-canvas');
      const residualFloorForSuspicion = Math.max(limits.dominanceResidualFloor, Math.ceil(Math.max(1, ctx.photoFgPixels || 0) * limits.dominanceResidualRatio));
      if (usableCtx && silhouette && isFiniteNumberOrNull(silhouette.baselineResidualPixels) && silhouette.baselineResidualPixels >= residualFloorForSuspicion) {
        suspicionReasons.push('large-baseline-residual');
      }
      const suspicious = usableCtx && suspicionReasons.length > 0;
      let robustness = robustnessShell(false, !usableCtx ? 'unusable-view' : 'no-suspicion-signal');
      let robustnessSkippedAtCap = false;
      if (usableCtx && engineView && engineView.ok === true) {
        if (suspicious) {
          if (robustnessChecks < limits.maxRobustnessViews) {
            try {
              robustness = runRobustnessCheck({ view: engineView, ctx, engineName: engineSelection.engine, clippingSides, limits });
              robustnessChecks += 1;
            } catch {
              robustness = robustnessShell(false, 'check-failed');
              warning(sink, 'camera-robustness-failed', `视角 ${ctx.photoId} 的相机鲁棒性检查执行失败，已保守标记`);
            }
          } else {
            robustness = robustnessShell(false, 'diagnostic-cap');
            robustnessSkippedAtCap = true;
            budgetTruncated = true;
          }
        }
      } else if (usableCtx) {
        robustness = robustnessShell(false, 'baseline-projection-unavailable');
      }
      if (robustnessSkippedAtCap) {
        warning(sink, 'camera-diagnostic-cap', `相机鲁棒性检查达到上限 ${limits.maxRobustnessViews}，其余可疑视角未检查`);
      }
      if (robustness.checked && robustness.singleRegionDominated) {
        warning(sink, 'robustness-single-region', `视角 ${ctx.photoId} 的固定基线残差由单一分区主导（share=${robustness.baseline.dominantShare}，残差 ${robustness.baseline.residualPixels} px），可能由局部结构差异或取景裁切造成`);
      }
      if (robustness.checked && robustness.perturbationSensitive) {
        warning(sink, 'robustness-perturbation-sensitive', `视角 ${ctx.photoId} 的固定基线残差可被小范围扰动降低（改善 ${robustness.bestPerturbation ? robustness.bestPerturbation.improvementPixels : 0} px），登记姿态可能不稳定`);
      }
      // Fold the recomputable robustness result into the roll classification: an angle/warp signal
      // alone never labels the fit "unstable".
      if (roll.mode === 'undeclared-suspicious') {
        if (robustness.checked && (robustness.singleRegionDominated || robustness.perturbationSensitive)) {
          roll.mode = 'undeclared-unstable';
          roll.classification = 'undeclared-roll-unstable';
          roll.evidenceStrength = 'strong';
        } else if (robustness.checked) {
          roll.mode = 'undeclared-not-confirmed';
          roll.classification = 'undeclared-roll-not-confirmed';
          roll.evidenceStrength = 'moderate';
        } else {
          roll.mode = 'undeclared-inconclusive';
          roll.classification = 'undeclared-roll-inconclusive';
          roll.evidenceStrength = 'weak';
        }
      }
      const suspicion = {
        suspicious,
        reasons: suspicionReasons,
        evidenceStrength: suspicious
          ? maxStrength(roll.evidenceStrength, clippingEvidence, robustness.evidenceStrength)
          : (usableCtx ? 'none' : 'none'),
      };
      let cameraStatus = 'unusable';
      if (usableCtx) {
        const clippingIssue = classification !== 'none';
        const robustnessFinding = robustness.checked && (robustness.singleRegionDominated || robustness.perturbationSensitive);
        const rollIssue = roll.mode === 'undeclared-unstable' || roll.mode === 'undeclared-not-confirmed' || roll.mode === 'undeclared-inconclusive';
        if (rollIssue && clippingIssue) cameraStatus = 'undeclared-roll-and-clipping';
        else if (roll.mode === 'undeclared-unstable') cameraStatus = 'undeclared-roll-unstable';
        else if (roll.mode === 'undeclared-not-confirmed') cameraStatus = 'undeclared-roll-not-confirmed';
        else if (roll.mode === 'undeclared-inconclusive') cameraStatus = 'undeclared-roll-inconclusive';
        else if (clippingIssue) cameraStatus = 'clipping-suspected';
        else if (suspicious && robustnessFinding) cameraStatus = 'residual-suspected';
        else if (suspicious) cameraStatus = 'residual-diffuse';
        else if (roll.mode === 'measured-locked') cameraStatus = 'measured-pose';
        else cameraStatus = 'normal';
      }

      const view = {
        photoId: ctx.photoId,
        sha256: ctx.sha256,
        kind: ctx.kind,
        usable: usableCtx,
        status: usableCtx ? 'registered' : 'unusable',
        unusableReasons: usableCtx ? [] : (Array.isArray(ctx.unusableReasons) ? ctx.unusableReasons.slice() : ['unusable-view']),
        independenceGroup: groupId,
        declared,
        registered,
        poseDelta,
        fit,
        photoEdges,
        silhouette,
        clipping,
        roll,
        singleView,
        suspicion,
        robustness,
        cameraStatus,
      };
      viewRows.push(view);

      // Incremental counters.
      stats.viewCounts.total += 1;
      if (usableCtx) stats.viewCounts.usable += 1; else stats.viewCounts.unusable += 1;
      if (suspicious) stats.viewCounts.suspicious += 1;
      if (robustness.checked) stats.viewCounts.robustnessChecked += 1;
      if (robustnessSkippedAtCap) stats.viewCounts.robustnessSkippedAtCap += 1;
      if (photoBorderTouch) stats.viewCounts.photoEdgeTouched += 1;
      if (baselineOffCanvas) stats.viewCounts.baselineOffCanvas += 1;
      if (candidateOverflow) stats.viewCounts.candidateOverflow += 1;
      if (roll.mode === 'undeclared-unstable') stats.viewCounts.rollUndeclaredUnstable += 1;
      if (roll.mode === 'measured-locked') stats.viewCounts.measuredLocked += 1;
      if (independentGroups < limits.minIndependentViewGroups) stats.viewCounts.singleIndependentView += 1;
      if (suspicious || !usableCtx) stats.viewCounts.affectedPhotoIds.push(ctx.photoId);
    }
    stats.viewCounts.affectedPhotoIds.sort(byString);

    // Retakes (camera corrective + multi-solution geometric disambiguation + coverage).
    const retakePlan = planRetakes({
      model,
      catalog,
      fineData,
      prepared,
      contexts,
      uses: { independentGroups, duplicateShaViews },
      viewRows,
      hypotheses: normalizedHypotheses.list,
      rankingInfo: rankInfo,
      limits,
      sink,
    });
    stats.retakeCounts = retakePlan.retakeCounts;
    stats.coverageLimited = Boolean(overflow.counts.capped || retakePlan.retakeCounts.candidatePoolLimited
      || retakePlan.retakeCounts.selectionLimited || viewRows.some((v) => v.clipping && v.clipping.candidateOverflowListLimited));

    stats.truncated = Boolean(budgetTruncated || rankInfo.truncated || rankInfo.partial);
    return makeResult(sink, stats, viewRows, retakePlan.retakes);
  } catch {
    sink.error('camera-diagnosis-failed', '相机诊断执行失败（异常输入或内部错误），已失败关闭');
    stats.truncated = true;
    return makeResult(sink, stats, [], []);
  }
}

function isFiniteNumberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export default diagnoseStructureCamera;
