/**
 * Phase 42B: 精细 LDraw 三角面多视角几何证据（`compareFinePartEvidence`）。
 *
 * 合同：
 *   compareFinePartEvidence(model, catalog, contexts, hypotheses, { maxCandidates: 8 } = {})
 *     → { ok, errors, warnings, available, rows:[{id, delta, support, regress, views}],
 *         stats, limitations, identityAccepted:false, applied:0 }
 *
 * 定位：**仅作 Phase 41 排名的几何补充证据**。本模块只消费真实官方 DAT 三角面
 * （fine-part-geometry）与固定机位 CPU 光栅（fine-part-raster），与 41A 的方盒评分
 * （part-hypothesis-evidence.js / rankPartHypotheses）**完全分开**：既不调用、也不混合
 * 方盒分数，不修改输入模型/原评分/入选资格，不确认身份（identityAccepted 恒 false、
 * applied 恒 0）。
 *
 * 复用（不重写、不改语义）：
 *   · correction-evidence.prepareContexts：直接吃 loadFreshCorrectionContext 的
 *     `{frame, registration}[]`，重建不可变基准相机、逐像素复现 registration.owners、
 *     按 SHA-256 与单位球面视向（≤20°）归并独立视角组（重复帧不加票）。
 *   · correction-evidence.validateModel / resolveCatalogPartsMap / createIssueSink：
 *     同一套入参 fail-closed 校验。
 *
 * 判据：基线整机与每个候选整机都在**同一基准相机**（含 registration 的 scale/dx/dy/roll，
 * 只加一次 roll）下投影，前景残差相对照片二值 mask 计分；只有可唯一归属到被改实例的
 * 轮廓变化算支持票，回退票永不丢弃；越界/裁切按 full-support 计为错误并否决支持；
 * 斜面内缘/内部面不作为外轮廓奖励（只比二值轮廓并集）。
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
  validateModel,
} from '../repair/correction-evidence.js';
import { createFineGeometryProvider, unsupportedPoseReasons, FINE_GEOMETRY_LIMITS } from './fine-part-geometry.js';
import {
  rasterizeFineView,
  warpFineRaster,
  countFineOffCanvas,
  fineMaskBoundary,
} from './fine-part-raster.js';
import {
  createMaskEquivTracker,
  recordFineProjectionEquivalence,
  readFineProjectionEquivalence,
} from './fine-projection-equivalence.js';

export { readFineProjectionEquivalence };

export const FINE_PART_EVIDENCE_FORMAT = 'brickkit-fine-part-evidence/1';
export const FINE_PART_EVIDENCE_VERSION = '1.0';

/** 硬阈值（离散几何/预算口径；opts.thresholds 可覆盖，但 maxCandidates 另有硬上限）。 */
export const FINE_PART_THRESHOLDS = Object.freeze({
  ...CORRECTION_EVIDENCE_THRESHOLDS,
  /** 默认候选数（合同要求 8，有限预算）。 */
  maxCandidates: 8,
  /** maxCandidates 的硬上限（防止调用方放大预算）。 */
  hardMaxCandidates: 64,
  /** 单假设允许改动的实例数上限（与 41B solvePartHypotheses 的 MAX_TARGETS=3 对齐）。 */
  maxChangesPerHypothesis: 3,
  ...FINE_GEOMETRY_LIMITS,
});

export const FINE_PART_LIMITATIONS = Object.freeze([
  '仅为 Phase 41 排名复核的几何补充证据：使用真实官方 DAT 三角面（含 anchor / 派生 pose / rot/up/侧装世界变换），不调用也不混合方盒评分，不修改输入模型/原评分/入选资格。',
  '固定正交相机：所有候选在基准模型的不可变取景框与 Phase 35 registration 的 scale/dx/dy/roll 下投影，roll 只施加一次，不重配准、不重拟合、不建模透视。',
  '只比二值前景轮廓并集：内部面/内缘/纹饰不改变外掩膜即不计分；不读颜色、不用颜色排序、不确认身份（identityAccepted 恒 false）。',
  '唯一归属与反隐藏：改善只认可唯一归属到被改实例、且候选仍在该视角前景可见至少 minCandidateVisiblePixels 像素；回退票（含越界）永不丢弃，任一独立视角显著回退即记 regress。',
  '重复帧按 SHA-256 与单位球面视向（≤20°）归并独立组，重复视角不增加支持票；不足两个独立方向时证据强度降低并给出警告。',
  '缺 DAT / 不支持的静态斜装姿态 / 空候选 / 无可用上下文 / 预算截断均可观测；正确口径不明时 available=false 并弃权，绝不声称唯一或确认身份。',
]);

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (v) => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? 0 : r; };
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

function uniquePush(list, value, limit = 8) {
  if (typeof value === 'string' && value && !list.includes(value) && list.length < limit) list.push(value);
}

/**
 * 预算字段只能收紧不能放大：options.thresholds 可覆盖判定灵敏度，但**不得**放大
 * hardMaxCandidates / maxCandidates / 几何预算 / maxContexts / 每假设改动数。
 * 返回统一后的 th，硬上限恒取 FINE_PART_THRESHOLDS 的冻结值。
 */
function clampBudgets(options) {
  const hard = FINE_PART_THRESHOLDS;
  const raw = isPlainObject(options.thresholds) ? options.thresholds : {};
  const th = { ...hard, ...raw };
  const tighten = (key) => {
    const v = th[key];
    const h = hard[key];
    if (!Number.isFinite(v) || v < 1) th[key] = h;
    else th[key] = Math.min(Math.floor(v), h);
  };
  for (const key of ['maxCandidates', 'maxChangesPerHypothesis', 'maxTrianglesPerPart',
    'maxTrianglesPerModel', 'maxParts', 'maxCachedLocalParts', 'maxContexts']) tighten(key);
  // hardMaxCandidates 本身不可被覆盖
  th.hardMaxCandidates = hard.hardMaxCandidates;
  return th;
}

const ALLOWED_CHANGE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap']);
const FORBIDDEN_INJECTED_KEYS = new Set([
  'transform', 'matrix', 'warp', 'camera', 'frame', 'owners', 'mask', 'rgba',
  'photoMask', 'registration', 'parts', 'model', 'patch', 'edits', 'snapshot', 'buffer', 'bytes',
]);
const ALLOWED_SNAP_KEYS = new Set(['on', 'stud', 'receptor', 'under', 'along', 'rot', 'up']);
const VALID_ROTS = new Set([0, 90, 180, 270]);
const VALID_UPS = new Set(['+y', '-y', '+z', '-z', '+x', '-x']);

function deepEqualValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqualValue(a[i], b[i])) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) if (!deepEqualValue(a[key], b[key])) return false;
    return true;
  }
  return false;
}

function cloneCandidatePart(after) {
  const out = { ...after };
  if (Array.isArray(after.at)) out.at = [...after.at];
  if (Array.isArray(after.rootAt)) out.rootAt = [...after.rootAt];
  if (isPlainObject(after.snap)) out.snap = JSON.parse(JSON.stringify(after.snap));
  return out;
}

function effectivePoseState(part) {
  return {
    part: part.part,
    at: Array.isArray(part.at) ? part.at.slice() : null,
    rot: part.rot ?? 0,
    up: part.up ?? '+y',
    snot: part.snot ?? 0,
    rootAt: Array.isArray(part.rootAt) ? part.rootAt.slice() : null,
    snap: part.snap ?? null,
  };
}

function validateSnap(snap, partId, modelInfo) {
  if (!isPlainObject(snap)) return false;
  for (const key of Object.keys(snap)) if (!ALLOWED_SNAP_KEYS.has(key)) return false;
  if (snap.on !== undefined && snap.on !== null) {
    if (typeof snap.on !== 'string' || !snap.on.trim() || !modelInfo.partsById.has(snap.on) || snap.on === partId) return false;
  }
  for (const key of ['stud', 'receptor']) {
    if (snap[key] !== undefined && (!Number.isInteger(snap[key]) || snap[key] < 0)) return false;
  }
  if (snap.under !== undefined && typeof snap.under !== 'boolean') return false;
  if (snap.along !== undefined && !isFiniteNum(snap.along)) return false;
  if (snap.rot !== undefined && !VALID_ROTS.has(snap.rot)) return false;
  if (snap.up !== undefined && !VALID_UPS.has(snap.up)) return false;
  return true;
}

/**
 * 结构校验单个 change（不读 DAT：DAT 可用性在几何构建阶段以 warning 可观测）。
 * @returns {{partId, candPart}|null} 校验失败返回 null 并经 sink 报错
 */
function validateChange(change, hId, cIdx, modelInfo, catalogMap, sink) {
  if (!isPlainObject(change)) {
    sink.error('hypothesis-invalid-change', `假设 ${hId} 的 changes[${cIdx}] 必须是对象`);
    return null;
  }
  const partId = typeof change.partId === 'string' ? change.partId.trim() : '';
  const original = partId ? modelInfo.partsById.get(partId) : null;
  if (!original) {
    sink.error('hypothesis-unknown-part-id', `假设 ${hId} 引用了模型中不存在的实例 ${partId || '(空)'}`);
    return null;
  }
  if (!isPlainObject(change.after)) {
    sink.error('hypothesis-invalid-after', `假设 ${hId} 中实例 ${partId} 缺少完整候选零件对象 after`);
    return null;
  }
  const after = change.after;

  const allKeys = new Set([...Object.keys(original), ...Object.keys(after)]);
  let metadataError = false;
  for (const key of allKeys) {
    if (ALLOWED_CHANGE_KEYS.has(key)) continue;
    const beforeVal = original[key];
    const afterVal = after[key];
    if (key === 'id') {
      if (afterVal !== original.id) {
        sink.error('hypothesis-mutates-id', `假设 ${hId} 中实例 ${partId} 试图修改零件 id`);
        metadataError = true;
      }
      continue;
    }
    if (key === 'color') {
      if (afterVal !== original.color) {
        sink.error('hypothesis-recolor-forbidden', `假设 ${hId} 中实例 ${partId} 试图改色（几何证据严禁改色）`);
        metadataError = true;
      }
      continue;
    }
    if (!deepEqualValue(afterVal, beforeVal)) {
      sink.error(FORBIDDEN_INJECTED_KEYS.has(key) ? 'hypothesis-injected-field-forbidden' : 'hypothesis-metadata-edit-forbidden',
        `假设 ${hId} 中实例 ${partId} 的字段 ${key} 非允许的位姿/扣位变化`);
      metadataError = true;
    }
  }
  if (metadataError) return null;

  if (typeof after.part !== 'string' || !after.part.trim()) {
    sink.error('hypothesis-invalid-part', `假设 ${hId} 中实例 ${partId} 缺少合法件号`);
    return null;
  }
  if (!Array.isArray(after.at) || after.at.length !== 3 || !after.at.every(isFiniteNum)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hId} 中实例 ${partId} 的 at 必须是 3 个有限数字`);
    return null;
  }
  if (!VALID_ROTS.has(after.rot ?? 0)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hId} 中实例 ${partId} 的 rot 非法`);
    return null;
  }
  if (!VALID_UPS.has(after.up ?? '+y')) {
    sink.error('hypothesis-invalid-pose', `假设 ${hId} 中实例 ${partId} 的 up 非法`);
    return null;
  }
  if (after.snot !== undefined && after.snot !== null && (!isFiniteNum(after.snot) || after.snot < 0)) {
    sink.error('hypothesis-invalid-pose', `假设 ${hId} 中实例 ${partId} 的 snot 非法`);
    return null;
  }
  if (after.rootAt !== undefined && after.rootAt !== null) {
    if (!Array.isArray(after.rootAt) || after.rootAt.length !== 3 || !after.rootAt.every(isFiniteNum)) {
      sink.error('hypothesis-invalid-pose', `假设 ${hId} 中实例 ${partId} 的 rootAt 非法`);
      return null;
    }
  }
  if (after.snap !== undefined && after.snap !== null && !validateSnap(after.snap, partId, modelInfo)) {
    sink.error('hypothesis-invalid-snap', `假设 ${hId} 中实例 ${partId} 的 snap 扣位非法`);
    return null;
  }
  const candDef = catalogMap.get(after.part);
  if (!candDef) {
    sink.error('hypothesis-unknown-part', `假设 ${hId} 中实例 ${partId} 的候选件号 ${after.part} 不在目录中`);
    return null;
  }
  if (candDef.occupies === false) {
    sink.error('hypothesis-invalid-geometry', `假设 ${hId} 中实例 ${partId} 的候选件号不占实体空间`);
    return null;
  }
  if (deepEqualValue(effectivePoseState(original), effectivePoseState(after))) {
    sink.error('hypothesis-no-op', `假设 ${hId} 中实例 ${partId} 的 after 与基线完全一致`);
    return null;
  }
  return { partId, candPart: cloneCandidatePart(after) };
}

function validateHypotheses(hypotheses, modelInfo, catalogMap, th, maxCandidates, sink) {
  if (!Array.isArray(hypotheses)) {
    sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
    return { valid: [], truncated: false, truncatedCount: 0 };
  }
  let truncated = false;
  let truncatedCount = 0;
  let list = hypotheses;
  if (list.length > maxCandidates) {
    truncated = true;
    truncatedCount = list.length - maxCandidates;
    list = list.slice(0, maxCandidates);
    sink.warn('candidates-truncated', `候选数 ${hypotheses.length} 超出预算 maxCandidates=${maxCandidates}，仅取前 ${maxCandidates} 个；本轮不可声称结论`);
  }
  const seen = new Set();
  const valid = [];
  for (let i = 0; i < list.length; i++) {
    const h = list[i];
    const hId = isPlainObject(h) && typeof h.id === 'string' && h.id.trim() ? h.id.trim() : `H${String(i + 1).padStart(2, '0')}`;
    if (!isPlainObject(h)) {
      sink.error('invalid-hypothesis', `hypotheses[${i}] 必须是对象`);
      continue;
    }
    if (typeof h.id !== 'string' || !h.id.trim()) {
      sink.error('invalid-hypothesis-id', `hypotheses[${i}] 缺少非空字符串 id`);
      continue;
    }
    if (seen.has(hId)) {
      sink.error('duplicate-hypothesis-id', `重复的假设 id: ${hId}`);
      continue;
    }
    seen.add(hId);
    if (!Array.isArray(h.changes) || h.changes.length < 1 || h.changes.length > th.maxChangesPerHypothesis) {
      sink.error('invalid-changes', `假设 ${hId} 的 changes 必须是 1..${th.maxChangesPerHypothesis} 个数组`);
      continue;
    }
    const changes = [];
    const changeIds = new Set();
    let bad = false;
    for (let c = 0; c < h.changes.length; c++) {
      const v = validateChange(h.changes[c], hId, c, modelInfo, catalogMap, sink);
      if (!v) { bad = true; break; }
      if (changeIds.has(v.partId)) {
        sink.error('duplicate-change-part', `假设 ${hId} 重复修改实例 ${v.partId}`);
        bad = true; break;
      }
      changeIds.add(v.partId);
      changes.push(v);
    }
    if (!bad) valid.push({ id: hId, changes });
  }
  return { valid, truncated, truncatedCount };
}

/** 构建候选整机三角面（只替换被改实例；缺 DAT 以 reason 返回，由上层 warning 跳过）。 */
function buildCandidateItems(h, model, catalogMap, provider, th) {
  const byId = new Map(h.changes.map((c) => [c.partId, c.candPart]));
  const items = [];
  let triangleCount = 0;
  for (const p of model.parts) {
    const baseDef = catalogMap.get(String(p.part ?? ''));
    if (!baseDef || baseDef.occupies === false) continue;
    const instance = byId.has(p.id) ? byId.get(p.id) : p;
    const w = provider.worldTrianglesFor(instance);
    if (!w.triangles) return { items: null, reason: w.reason, partId: p.id };
    items.push({ id: p.id, triangles: w.triangles });
    triangleCount += w.triangles.length / 9;
    if (triangleCount > th.maxTrianglesPerModel) {
      return { items: null, reason: 'model-triangles-budget-exceeded', partId: null };
    }
  }
  return { items, triangleCount, changedIds: h.changes.map((c) => c.partId) };
}

function failedResult(sink, th, extra = {}) {
  return {
    format: FINE_PART_EVIDENCE_FORMAT,
    version: FINE_PART_EVIDENCE_VERSION,
    ok: false,
    errors: sink.errors,
    warnings: sink.warnings,
    available: false,
    rows: [],
    stats: {
      format: FINE_PART_EVIDENCE_FORMAT,
      version: FINE_PART_EVIDENCE_VERSION,
      candidates: 0,
      candidatesEvaluated: 0,
      contexts: 0,
      usableViews: 0,
      independentViewGroups: 0,
      ...extra,
    },
    limitations: [...FINE_PART_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

/* ───────────────────────── 单视角计分 ───────────────────────── */

/** 计算基线精细掩膜相对照片 mask 的帧内误差（候选使用同一口径）。 */
function inFrameError(mask, photoMask) {
  let err = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] !== photoMask[i]) err += 1;
  return err;
}

/**
 * 单视角残差与判据：与 correction-evidence.evaluateTargetOnView 同构，但投影全部来自真实
 * 三角面；只有可唯一归属到被改实例且候选仍可见的变化算 gain。
 */
function scoreFineView(ce, candRaster, targetIdxSet, th, onWarpedMask = null) {
  const { ctx, baseFine, photoBoundary, baseBoundary } = ce;
  const { w, h, photoMask, photoFgPixels, warpStep } = ctx;
  const base = {
    photoId: ctx.photoId,
    sha256: null,        // 紧凑：不带 sha / 原始帧 / 路径
    group: ctx.independenceGroup,
    verdict: 'unusable',
    beforeError: baseFine.baseErrIn,
    afterError: baseFine.baseErrIn,
    gainedPixels: 0,
    lostPixels: 0,
    netPixels: 0,
    changedPixels: 0,
    uncertaintyPixels: 0,
    candUniqueFg: 0,
    clipped: false,
    degenerate: false,
    reasons: [],
  };
  if (!ctx.usable) { base.reasons.push(...ctx.unusableReasons.slice(0, 4)); return base; }

  if (candRaster.degenerate || candRaster.ids.length !== baseFine.raster.ids.length
    || candRaster.ids.some((id, i) => id !== baseFine.raster.ids[i])) {
    base.degenerate = true;
    base.clipped = candRaster.rasterBoundsExceeded === true;
    base.reasons.push('degenerate-candidate-projection');
    if (base.clipped) base.reasons.push('raster-bounds-exceeded');
    return base;
  }

  const candWarped = warpFineRaster(candRaster, warpStep, w, h);
  const candOff = countFineOffCanvas(candRaster, warpStep, w, h, targetIdxSet);
  const extraOffCanvas = Math.max(0, candOff.offPhoto - baseFine.baseOff.offPhoto);
  const totalCandFg = candWarped.inFrameFg + candOff.offPhoto;
  const candClippedRatio = totalCandFg > 0 ? candOff.offPhoto / totalCandFg : 0;
  // 只在候选比基线**增加**了越界时才判裁切；真实 DAT 的凸点本来就略超出盒导出取景框，
  // 若用 targetOffPhoto>0 绝对值判裁切会把所有带凸点的合法候选误杀。
  const clipped = candRaster.rasterBoundsExceeded
    || extraOffCanvas > 0
    || (candClippedRatio > th.maxClippedRatio && candOff.offPhoto > baseFine.baseOff.offPhoto);

  let candErrIn = 0;
  let gained = 0, lost = 0, unattributed = 0, uncertainGained = 0, uncertainLost = 0;
  let candUniqueFg = 0, candTie = 0, baseTie = 0;
  const bmArr = baseFine.warped.mask;
  const boArr = baseFine.warped.owners;
  const cmArr = candWarped.mask;
  const coArr = candWarped.owners;
  for (let i = 0; i < w * h; i++) {
    const pm = photoMask[i];
    const bm = bmArr[i];
    const bo = boArr[i];
    const cm = cmArr[i];
    const co = coArr[i];
    if (bo === -2) baseTie += 1;
    if (co === -2) candTie += 1;
    const coTarget = co >= 0 && targetIdxSet.has(co);
    const boTarget = bo >= 0 && targetIdxSet.has(bo);
    if (coTarget && pm === 1) candUniqueFg += 1;
    const eBefore = bm !== pm ? 1 : 0;
    const eAfter = cm !== pm ? 1 : 0;
    candErrIn += eAfter;
    if (bm !== cm) {
      const uncertain = photoBoundary[i] === 1 && baseBoundary[i] === 1;
      if (eBefore === 1 && eAfter === 0) {
        const attributable = (bm === 0 && cm === 1 && coTarget) || (bm === 1 && cm === 0 && boTarget);
        if (attributable) {
          gained += 1;
          if (uncertain) uncertainGained += 1;
        } else {
          unattributed += 1;
        }
      } else if (eBefore === 0 && eAfter === 1) {
        lost += 1;
        if (uncertain) uncertainLost += 1;
      }
    }
  }

  const beforeError = baseFine.baseErrIn;
  const afterError = candErrIn + extraOffCanvas;
  const netPixels = gained - lost - extraOffCanvas;
  const changedPixels = gained + lost + extraOffCanvas;
  const uncertaintyPixels = uncertainGained + uncertainLost;
  const supportFloor = Math.max(th.minSupportNetPixels, Math.ceil(photoFgPixels * th.minSupportFgRatio));
  const regressFloor = Math.max(th.minRegressNetPixels, Math.ceil(photoFgPixels * th.minRegressFgRatio));
  const supportUnc = Math.ceil(uncertaintyPixels * th.supportBoundaryUncertaintyFactor);
  const regressUnc = Math.floor(uncertaintyPixels * th.regressBoundaryUncertaintyFactor);

  const reasons = [];
  let verdict = 'neutral';
  if (unattributed > 0) {
    uniquePush(reasons, 'unattributed-silhouette-change');
    verdict = 'unusable';
  } else if (clipped) {
    uniquePush(reasons, 'candidate-clipped-off-canvas');
    if (candRaster.rasterBoundsExceeded) uniquePush(reasons, 'raster-bounds-exceeded');
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUnc) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else verdict = 'unusable';
  } else if (changedPixels === 0) {
    uniquePush(reasons, (baseTie > 0 || candTie > 0) ? 'tied-only-evidence' : 'identical-projection');
  } else if (netPixels < 0) {
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUnc) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else {
      uniquePush(reasons, loss < regressFloor ? 'below-noise-threshold' : 'within-boundary-uncertainty');
    }
  } else if (netPixels > 0) {
    const gainRatio = changedPixels > 0 ? gained / changedPixels : 0;
    if (candUniqueFg < th.minCandidateVisiblePixels) {
      uniquePush(reasons, candTie > 0 ? 'candidate-tied-only' : 'candidate-hidden');
    } else if (netPixels < supportFloor) {
      uniquePush(reasons, 'below-noise-threshold');
    } else if (netPixels <= supportUnc) {
      uniquePush(reasons, 'within-boundary-uncertainty');
    } else if (gainRatio < th.minSupportGainRatio) {
      uniquePush(reasons, 'mixed-gain-and-loss');
    } else {
      uniquePush(reasons, 'silhouette-error-reduced');
      verdict = 'support';
    }
  } else {
    uniquePush(reasons, 'zero-net-change');
  }

  const result = {
    ...base,
    verdict,
    afterError,
    gainedPixels: gained,
    lostPixels: lost,
    netPixels,
    changedPixels,
    uncertaintyPixels,
    candUniqueFg,
    clipped,
    reasons,
  };
  if (typeof onWarpedMask === 'function') {
    onWarpedMask(result, candWarped.mask);
  }
  return result;
}

/** 按独立视角组聚合（重复帧不加票；回退永不丢弃），返回 delta / support / regress。 */
function aggregateGroups(views, th) {
  const groups = new Map();
  for (const v of views) {
    if (v.group === null || v.group === undefined) continue;
    if (!groups.has(v.group)) groups.set(v.group, []);
    groups.get(v.group).push(v);
  }
  const gids = [...groups.keys()].sort((a, b) => a - b);
  let support = 0, regress = 0, sumBefore = 0, sumAfter = 0;
  for (const gid of gids) {
    const members = groups.get(gid);
    const reg = members.filter((m) => m.verdict === 'regression');
    const sup = members.filter((m) => m.verdict === 'support');
    const nonUnusable = members.filter((m) => m.verdict !== 'unusable');
    if (reg.length) {
      regress += 1;
      let worst = reg[0];
      for (let i = 1; i < reg.length; i++) if (reg[i].netPixels < worst.netPixels) worst = reg[i];
      sumBefore += worst.beforeError;
      sumAfter += worst.afterError;
    } else if (sup.length) {
      support += 1;
      const pool = nonUnusable.length ? nonUnusable : sup;
      sumBefore += round6(pool.reduce((s, m) => s + m.beforeError, 0) / pool.length);
      sumAfter += round6(pool.reduce((s, m) => s + m.afterError, 0) / pool.length);
    } else if (nonUnusable.length) {
      sumBefore += round6(nonUnusable.reduce((s, m) => s + m.beforeError, 0) / nonUnusable.length);
      sumAfter += round6(nonUnusable.reduce((s, m) => s + m.afterError, 0) / nonUnusable.length);
    } else {
      let worst = members[0];
      for (let i = 1; i < members.length; i++) if (members[i].netPixels < worst.netPixels) worst = members[i];
      sumBefore += worst.beforeError;
      sumAfter += worst.afterError;
    }
  }
  return { support, regress, delta: round6(sumBefore - sumAfter) };
}

function compactViews(views) {
  return views.map((v) => ({
    photoId: v.photoId,
    group: v.group,
    verdict: v.verdict,
    delta: round6(v.beforeError - v.afterError),
    gained: v.gainedPixels,
    lost: v.lostPixels,
    clipped: v.clipped,
    reasons: v.reasons.slice(0, 4),
  }));
}

/* ───────────────────────── 主入口 ───────────────────────── */

/**
 * 精细 LDraw 三角面多视角几何补充证据。只读、确定性、有界、fail-closed。
 */
export function compareFinePartEvidence(model, catalog, contexts, hypotheses, options = {}) {
  const sink = createIssueSink();
  if (!isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
    return failedResult(sink, FINE_PART_THRESHOLDS);
  }
  const th = clampBudgets(options);
  // resolve 仅为可测试性注入点（与 createFineGeometryProvider 同签名）；正常 CLI 不传，
  // 使用仓库内官方 DAT。注入的残缺 resolver 必须走与真实缺失完全相同的 fail-closed 路径。
  const resolveOption = typeof options.resolve === 'function' ? options.resolve : undefined;
  const rawMax = options.maxCandidates ?? th.maxCandidates;
  if (!Number.isInteger(rawMax) || rawMax < 1 || rawMax > th.hardMaxCandidates) {
    sink.error('invalid-max-candidates', `maxCandidates 必须是 1..${th.hardMaxCandidates} 的整数`);
    return failedResult(sink, th);
  }
  const maxCandidates = rawMax;

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
    return failedResult(sink, th);
  }
  const modelInfo = validateModel(model, catalogMap, sink);
  if (!modelInfo.valid || sink.errors.length) return failedResult(sink, th);
  if (model.parts.length > th.maxParts) {
    sink.error('parts-budget-exceeded', `模型零件数 ${model.parts.length} 超出上限 ${th.maxParts}`);
    return failedResult(sink, th);
  }

  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) {
    sink.error('unsupported-pose', `模型含无法正确变换三角面的静态姿态: ${poseReasons.join(', ')}`);
    return failedResult(sink, th);
  }

  const hyp = validateHypotheses(hypotheses, modelInfo, catalogMap, th, maxCandidates, sink);
  if (sink.errors.length) return failedResult(sink, th, { candidates: Array.isArray(hypotheses) ? hypotheses.length : 0 });

  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  if (sink.errors.length) return failedResult(sink, th, { candidates: hyp.valid.length });
  const usableContexts = ctxResult.prepared.filter((c) => c.usable);
  if (ctxResult.prepared.length === 0) sink.warn('no-contexts', '没有可供比对的上下文');
  else if (usableContexts.length === 0) sink.warn('no-usable-views', '没有已配准且可用的视角');
  if (ctxResult.independentViewGroups < th.minIndependentSupportViews) {
    sink.warn('insufficient-independent-views',
      `独立有效视角 ${ctxResult.independentViewGroups} 个，不足 ${th.minIndependentSupportViews} 个，证据强度降低`);
  }

  // 基线精细几何（真实 DAT）
  const provider = createFineGeometryProvider(catalog, {
    limits: th,
    ...(resolveOption ? { resolve: resolveOption } : {}),
  });
  const baselineItems = [];
  let baselineTriangles = 0;
  for (const p of model.parts) {
    const def = catalogMap.get(String(p.part ?? ''));
    if (!def || def.occupies === false) continue;
    const w = provider.worldTrianglesFor(p);
    if (!w.triangles) {
      sink.error('baseline-dat-missing', `基线实例 ${p.id} 的三角面不可用（${w.reason}），无法建立精细证据`);
      return failedResult(sink, th, { candidates: hyp.valid.length });
    }
    baselineItems.push({ id: p.id, triangles: w.triangles });
    baselineTriangles += w.triangles.length / 9;
    if (baselineTriangles > th.maxTrianglesPerModel) {
      sink.error('triangles-budget-exceeded', `基线三角面总数超出上限 ${th.maxTrianglesPerModel}`);
      return failedResult(sink, th, { candidates: hyp.valid.length });
    }
  }

  // 每个可用视角的基线精细投影只算一次，供全部候选复用（固定取景，绝不重算相机）
  const contextEvals = usableContexts.map((ctx) => {
    // 基线也用扩展栅格：真实 DAT 的凸点会略超出盒导出的取景框，只有两侧同口径
    // 统计越界像素，extraOffCanvas = candOff - baseOff 才公平（否则合法候选被误判裁切）。
    const raster = rasterizeFineView(baselineItems, ctx.baselineFrame, { allowExpand: true });
    const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
    const baseOff = countFineOffCanvas(raster, ctx.warpStep, ctx.w, ctx.h);
    return {
      ctx,
      raster,
      warped,
      baseOff,
      baseErrIn: inFrameError(warped.mask, ctx.photoMask),
      photoBoundary: fineMaskBoundary(ctx.photoMask, ctx.w, ctx.h),
      baseBoundary: fineMaskBoundary(warped.mask, ctx.w, ctx.h),
    };
  });

  const rows = [];
  const skipped = [];
  let maxCandidateTriangles = 0;
  const verdictCounts = { support: 0, regress: 0, neutral: 0, unusable: 0 };
  const maskTracker = createMaskEquivTracker(contextEvals.length);
  const equivByCand = new Map();
  for (const h of hyp.valid) {
    const built = buildCandidateItems(h, model, catalogMap, provider, th);
    if (!built.items) {
      skipped.push({ id: h.id, reason: built.reason, partId: built.partId });
      sink.warn('candidate-geometry-unavailable',
        `假设 ${h.id} 的三角面不可用（${built.reason}），已跳过该候选`, { trialId: h.id });
      continue;
    }
    maxCandidateTriangles = Math.max(maxCandidateTriangles, built.triangleCount);
    const changedSet = new Set(h.changes.map((c) => c.partId));
    const targetIdxSet = new Set();
    for (let i = 0; i < built.items.length; i++) {
      if (changedSet.has(built.items[i].id)) targetIdxSet.add(i);
    }
    const equivEntries = contextEvals.map((ce) => Object.freeze({
      photoId: ce.ctx.photoId,
      group: ce.ctx.independenceGroup,
      verdict: 'unusable',
      delta: 0,
      clipped: false,
      classId: -1,
    }));
    const views = contextEvals.map((ce, viewIdx) => {
      const candRaster = rasterizeFineView(built.items, ce.ctx.baselineFrame, { allowExpand: true });
      return scoreFineView(
        { ...ce, baseFine: { raster: ce.raster, warped: ce.warped, baseErrIn: ce.baseErrIn, baseOff: ce.baseOff } },
        candRaster,
        targetIdxSet,
        th,
        (scored, warpedMask) => {
          const qualify = scored.verdict === 'support' && !scored.clipped && !scored.degenerate;
          const classId = qualify ? maskTracker.record(viewIdx, warpedMask) : -1;
          equivEntries[viewIdx] = Object.freeze({
            photoId: scored.photoId,
            group: scored.group,
            verdict: scored.verdict,
            delta: round6(scored.beforeError - scored.afterError),
            clipped: scored.clipped === true,
            classId,
          });
        },
      );
    });
    equivByCand.set(h.id, Object.freeze(equivEntries));
    for (const v of views) {
      if (verdictCounts[v.verdict] !== undefined) verdictCounts[v.verdict] += 1;
    }
    const agg = aggregateGroups(views, th);
    rows.push({
      id: h.id,
      delta: agg.delta,
      support: agg.support,
      regress: agg.regress,
      views: compactViews(views),
    });
  }
  rows.sort((a, b) => b.delta - a.delta || byString(a.id, b.id));

  const available = sink.errors.length === 0
    && !hyp.truncated
    && rows.length > 0
    && usableContexts.length > 0
    && ctxResult.independentViewGroups > 0;

  const output = {
    format: FINE_PART_EVIDENCE_FORMAT,
    version: FINE_PART_EVIDENCE_VERSION,
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    available,
    rows,
    stats: {
      format: FINE_PART_EVIDENCE_FORMAT,
      version: FINE_PART_EVIDENCE_VERSION,
      candidates: Array.isArray(hypotheses) ? hypotheses.length : 0,
      candidatesEvaluated: rows.length,
      candidatesSkipped: skipped,
      truncated: hyp.truncated,
      truncatedCount: hyp.truncatedCount,
      contexts: ctxResult.prepared.length,
      usableViews: usableContexts.length,
      unusableViews: ctxResult.prepared.length - usableContexts.length,
      independentViewGroups: ctxResult.independentViewGroups,
      duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
      baselineTriangles,
      maxCandidateTriangles,
      geometryCacheSize: provider.cacheSize,
      verdictCounts,
      maxCandidates,
      limits: {
        hardMaxCandidates: th.hardMaxCandidates,
        maxCandidates: th.maxCandidates,
        maxChangesPerHypothesis: th.maxChangesPerHypothesis,
        maxTrianglesPerPart: th.maxTrianglesPerPart,
        maxTrianglesPerModel: th.maxTrianglesPerModel,
        maxParts: th.maxParts,
        maxCachedLocalParts: th.maxCachedLocalParts,
        maxContexts: th.maxContexts,
      },
    },
    limitations: [...FINE_PART_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
  if (available) {
    recordFineProjectionEquivalence(output, equivByCand);
  }
  return output;
}

export default compareFinePartEvidence;
