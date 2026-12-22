/**
 * Phase 43B final integration — conservative whole-model fine-geometry
 * verification for automatic suspect selection.
 *
 * 只回答一个问题：在**已经登记、已经配准、已经给定机位与固定取景**的前提下，
 * 当前基线模型的真实官方 DAT 三角面整机投影，是否已经充分解释所有可信原始照片的
 * 二值前景轮廓？若是，则 Phase42 盒投影产生的疑点只是方盒近似伪影，可以保守否决；
 * 若否（缺证据、缺 DAT、裁切、不支持姿态、预算不足或任一视角仍有显著残差），
 * 一律 available=false / explainsAllSilhouettes=false，交回旧判断，绝不硬推结论。
 *
 * 硬约束：
 *   · 绝不重新搜索相机、不拟合变换、不用任意更好分替换配准；只消费 prepareContexts
 *     已经核对过的 baselineFrame / warpStep / photoMask / independenceGroup。
 *   · 不读颜色、不用图片名 / 实例名 / SHA / 场景 / 真值标签 / 掩膜方法硬编码。
 *   · 不修改模型、照片、锁或任何输入；identityAccepted=false、applied=0。
 *   · 显式预算：视角、零件、三角面；任一超界即失败关闭（无否决权）。
 *   · 只输出紧凑统计与通用原因码，不含帧、掩膜、路径、归属或像素缓冲。
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  resolveCatalogPartsMap,
  validateModel,
} from '../repair/correction-evidence.js';
import {
  createFineGeometryProvider,
  unsupportedPoseReasons,
  FINE_GEOMETRY_LIMITS,
} from './fine-part-geometry.js';
import {
  rasterizeFineView,
  warpFineRaster,
  countFineOffCanvas,
  fineMaskBoundary,
} from './fine-part-raster.js';

export const VERIFY_SELECTION_GEOMETRY_FORMAT = 'brickkit-verify-selection-geometry/1';

export const VERIFY_SELECTION_GEOMETRY_THRESHOLDS = Object.freeze({
  /** 至少两个独立方向组，且每一个已登记可信视角都要过残差门槛。 */
  minIndependentGroups: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** 残差必须主要落在 1px 轮廓带内：最多允许边界带的这一比例。 */
  maxBoundaryResidualRatio: 0.30,
  /** 残差相对较小一侧前景面积的比例上限。 */
  maxForegroundResidualRatio: 0.02,
  /** 绝对残差像素上限，防止大件靠比例放宽。 */
  maxAbsoluteResidualPixels: 512,
  /** 残差中允许落在轮廓量化带之外的像素数（必须为 0：内部缺口/局部突起一律否决）。 */
  maxOffBandResidualPixels: 0,
  /** 残差像素必须至少有一定比例同时邻接照片与精细掩膜各自的 1px 轮廓带。 */
  minDualBoundaryResidualRatio: 0.5,
  /** 预算：视角数沿用 correction-evidence；零件/三角面沿用 fine-geometry。 */
  maxViews: CORRECTION_EVIDENCE_THRESHOLDS.maxContexts,
  ...FINE_GEOMETRY_LIMITS,
});

export const VERIFY_SELECTION_GEOMETRY_LIMITATIONS = Object.freeze([
  '只使用 prepareContexts 已经核对过的登记机位与固定取景：不重搜相机、不拟合变换、不用任意更好分替换配准。',
  '只用真实官方 DAT 三角面整机二值轮廓：缺 DAT、不支持姿态、栅格越界、越界投影或预算超界一律弃权，不产生否决权。',
  '残差门槛是保守量化噪声上界（边界带比例 + 前景比例 + 绝对像素 + 空间邻接约束）；只允许否决盒投影疑点，不确认零件身份、不修改任何输入。',
  '不建模透视、光照、表面纹理或人工掩膜误差；真实摄影条件下验证失败时回退旧判断，不降低门槛。',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** 阈值只能收紧：非有限值一律回退默认值，下限不得低于硬门槛，上限不得高于硬上限。 */
function clampThresholds(raw) {
  const hard = VERIFY_SELECTION_GEOMETRY_THRESHOLDS;
  const th = { ...hard, ...(isObj(raw) ? raw : {}) };
  const floor = (key, min) => {
    const v = th[key];
    th[key] = Number.isInteger(v) && v >= min ? Math.max(v, min) : hard[key];
  };
  const cap = (key, min) => {
    const v = th[key];
    th[key] = Number.isFinite(v) && v >= min ? Math.min(v, hard[key]) : hard[key];
  };
  floor('minIndependentGroups', hard.minIndependentGroups);
  cap('maxViews', 1);
  cap('maxBoundaryResidualRatio', 0);
  cap('maxForegroundResidualRatio', 0);
  cap('maxAbsoluteResidualPixels', 0);
  cap('maxOffBandResidualPixels', 0);
  cap('minDualBoundaryResidualRatio', 0);
  // 空间约束下限同样只能收紧：当前实现固定为硬默认值，不接受外部放宽。
  th.minDualBoundaryResidualRatio = Math.max(
    hard.minDualBoundaryResidualRatio,
    Math.min(1, th.minDualBoundaryResidualRatio),
  );
  for (const key of ['maxParts', 'maxTrianglesPerModel', 'maxTrianglesPerPart', 'maxCachedLocalParts']) {
    cap(key, 1);
  }
  return th;
}

function baseResult(reasonCodes, stats, warnings = []) {
  return {
    format: VERIFY_SELECTION_GEOMETRY_FORMAT,
    ok: true,
    available: false,
    explainsAllSilhouettes: false,
    reasonCodes: [...new Set(reasonCodes)].sort(byString),
    stats,
    warnings,
    limitations: [...VERIFY_SELECTION_GEOMETRY_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

/**
 * 对已经 prepared 的整机视角做保守精细几何复核。
 *
 * @param {object} model 只读基线模型
 * @param {object} catalog 只读合并目录
 * @param {Array<object>} preparedViews prepareContexts 中 usable===true 的视角
 * @param {{resolve?:Function, thresholds?:object}} [options]
 */
export function verifySelectionGeometry(model, catalog, preparedViews, options = {}) {
  const th = clampThresholds(options?.thresholds);
  const views = Array.isArray(preparedViews) ? preparedViews : [];
  const stats = {
    format: VERIFY_SELECTION_GEOMETRY_FORMAT,
    views: views.length,
    groups: 0,
    passedViews: 0,
    residualPixels: 0,
    maxBoundaryRatio: 0,
    maxForegroundRatio: 0,
    triangles: 0,
    clippedViews: 0,
    unavailableViews: 0,
  };
  const warnings = [];
  if (!isObj(model) || !Array.isArray(model.parts) || !isObj(catalog)) {
    return baseResult(['invalid-input'], stats);
  }
  if (views.length === 0 || views.length > th.maxViews) {
    return baseResult(views.length === 0 ? ['no-views'] : ['view-budget-exceeded'], stats);
  }
  const usable = views.filter((v) => isObj(v) && v.usable === true
    && isObj(v.baselineFrame) && isObj(v.warpStep) && (v.photoMask instanceof Uint8Array)
    && Number.isInteger(v.independenceGroup));
  if (usable.length !== views.length) {
    stats.unavailableViews = views.length - usable.length;
    return baseResult(['unusable-prepared-view'], stats);
  }
  const groups = new Set(usable.map((v) => v.independenceGroup));
  stats.groups = groups.size;
  if (groups.size < th.minIndependentGroups) {
    return baseResult(['insufficient-independent-groups'], stats);
  }
  if (model.parts.length > th.maxParts) return baseResult(['parts-budget-exceeded'], stats);

  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) return baseResult(['unsupported-pose'], stats);

  const sink = createIssueSink();
  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) return baseResult(['invalid-catalog'], stats);
  const modelCheck = validateModel(model, catalogMap, sink);
  if (!modelCheck.valid || sink.errors.length) return baseResult(['invalid-model'], stats);

  const provider = createFineGeometryProvider(catalog, {
    limits: th,
    ...(typeof options?.resolve === 'function' ? { resolve: options.resolve } : {}),
  });
  const items = [];
  let triangles = 0;
  for (const part of model.parts) {
    if (!isObj(part) || typeof part.id !== 'string') return baseResult(['invalid-model-part'], stats);
    const def = catalogMap.get(String(part.part ?? ''));
    if (!def || def.occupies === false) continue;
    const w = provider.worldTrianglesFor(part);
    if (!w.triangles) return baseResult([`fine-geometry-${w.reason || 'unavailable'}`], stats);
    items.push({ id: part.id, triangles: w.triangles });
    triangles += w.triangles.length / 9;
    if (triangles > th.maxTrianglesPerModel) return baseResult(['triangles-budget-exceeded'], stats);
  }
  stats.triangles = triangles;
  if (items.length === 0) return baseResult(['empty-fine-model'], stats);

  const viewRows = [];
  let passedViews = 0;
  let residualPixels = 0;
  let offBandResidualPixels = 0;
  let dualBoundaryResidualPixels = 0;
  let minDualBoundaryRatio = 1;
  let maxBoundaryRatio = 0;
  let maxForegroundRatio = 0;
  let clippedViews = 0;
  for (const view of usable) {
    let raster;
    try {
      raster = rasterizeFineView(items, view.baselineFrame, { allowExpand: true });
    } catch {
      return baseResult(['fine-raster-failed'], stats);
    }
    if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) {
      clippedViews += 1;
      viewRows.push({ group: view.independenceGroup, passed: false, reasons: ['fine-raster-clipped'] });
      continue;
    }
    const off = countFineOffCanvas(raster, view.warpStep, view.w, view.h);
    if (off.offPhoto > 0) {
      clippedViews += 1;
      viewRows.push({ group: view.independenceGroup, passed: false, reasons: ['fine-projection-off-canvas'], off: off.offPhoto });
      continue;
    }
    const warped = warpFineRaster(raster, view.warpStep, view.w, view.h);
    const n = view.w * view.h;
    if (warped.mask.length !== n || warped.inFrameFg === 0) {
      viewRows.push({ group: view.independenceGroup, passed: false, reasons: ['empty-fine-projection'] });
      continue;
    }
    const photoBoundary = fineMaskBoundary(view.photoMask, view.w, view.h);
    const fineBoundary = fineMaskBoundary(warped.mask, view.w, view.h);
    let residual = 0;
    let offBand = 0;
    let dualBoundary = 0;
    for (let i = 0; i < n; i += 1) {
      if (warped.mask[i] === view.photoMask[i]) continue;
      residual += 1;
      const inPhotoBand = photoBoundary[i] === 1;
      const inFineBand = fineBoundary[i] === 1;
      if (!inPhotoBand && !inFineBand) offBand += 1;
      if (inPhotoBand && inFineBand) dualBoundary += 1;
    }
    offBandResidualPixels += offBand;
    dualBoundaryResidualPixels += dualBoundary;
    const dualRatio = residual > 0 ? dualBoundary / residual : 1;
    minDualBoundaryRatio = Math.min(minDualBoundaryRatio, dualRatio);
    let boundaryBand = 0;
    for (let i = 0; i < n; i += 1) if (photoBoundary[i] === 1 || fineBoundary[i] === 1) boundaryBand += 1;
    const smallerFg = Math.min(warped.inFrameFg, view.photoFgPixels || 0);
    const boundaryLimit = Math.floor(boundaryBand * th.maxBoundaryResidualRatio);
    const fgLimit = Math.floor(smallerFg * th.maxForegroundResidualRatio);
    const boundaryRatio = boundaryBand > 0 ? residual / boundaryBand : (residual > 0 ? Infinity : 0);
    const fgRatio = smallerFg > 0 ? residual / smallerFg : (residual > 0 ? Infinity : 0);
    maxBoundaryRatio = Math.max(maxBoundaryRatio, boundaryRatio);
    maxForegroundRatio = Math.max(maxForegroundRatio, fgRatio);
    const reasons = [];
    if (residual > th.maxAbsoluteResidualPixels) reasons.push('residual-above-absolute-cap');
    if (boundaryBand === 0 || residual > boundaryLimit) reasons.push('residual-above-boundary-noise');
    if (smallerFg <= 0 || residual > fgLimit) reasons.push('residual-above-foreground-noise');
    if (offBand > th.maxOffBandResidualPixels) reasons.push('residual-off-boundary-band');
    if (residual > 0 && dualRatio < th.minDualBoundaryResidualRatio) reasons.push('residual-lacks-dual-boundary-support');
    const passed = reasons.length === 0;
    if (passed) passedViews += 1;
    residualPixels += residual;
    viewRows.push({
      group: view.independenceGroup,
      passed,
      residual,
      offBand,
      dualBoundary,
      dualRatio: round6(dualRatio),
      boundary: boundaryBand,
      fg: smallerFg,
      boundaryRatio: round6(boundaryRatio),
      fgRatio: round6(fgRatio),
      reasons,
    });
  }
  stats.passedViews = passedViews;
  stats.residualPixels = residualPixels;
  stats.offBandResidualPixels = offBandResidualPixels;
  stats.dualBoundaryResidualPixels = dualBoundaryResidualPixels;
  stats.minDualBoundaryRatio = round6(minDualBoundaryRatio);
  stats.maxBoundaryRatio = round6(maxBoundaryRatio);
  stats.maxForegroundRatio = round6(maxForegroundRatio);
  stats.clippedViews = clippedViews;
  stats.unavailableViews = usable.length - viewRows.length;

  const passedGroups = new Set(viewRows.filter((r) => r.passed).map((r) => r.group));
  stats.passedGroups = passedGroups.size;
  const explainsAllSilhouettes = viewRows.length === usable.length
    && passedViews === usable.length
    && passedGroups.size === groups.size
    && clippedViews === 0
    && Number.isFinite(maxBoundaryRatio)
    && Number.isFinite(maxForegroundRatio)
    && offBandResidualPixels <= th.maxOffBandResidualPixels
    && minDualBoundaryRatio >= th.minDualBoundaryResidualRatio;
  if (!explainsAllSilhouettes) {
    const reasons = new Set();
    for (const row of viewRows) for (const r of row.reasons) reasons.add(r);
    if (clippedViews > 0) reasons.add('fine-projection-clipped');
    if (passedViews < usable.length) reasons.add('silhouette-residual-present');
    if (typeof options?.onViewResults === 'function'
      && clippedViews === 0
      && stats.unavailableViews === 0
      && viewRows.length === usable.length) {
      options.onViewResults(viewRows.map((r) => ({ group: r.group, passed: r.passed === true })));
    }
    return baseResult([...reasons], stats, warnings);
  }

  if (typeof options?.onViewResults === 'function'
    && clippedViews === 0
    && stats.unavailableViews === 0
    && viewRows.length === usable.length) {
    options.onViewResults(viewRows.map((r) => ({ group: r.group, passed: r.passed === true })));
  }

  return {
    ...baseResult(['all-views-explained-by-fine-baseline'], stats, warnings),
    available: true,
    explainsAllSilhouettes: true,
  };
}

export default verifySelectionGeometry;
