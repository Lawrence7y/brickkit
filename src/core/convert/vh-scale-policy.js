/**
 * @fileoverview Visual Hull 尺度候选策略（纯函数，零 I/O、零随机）。
 *
 * 为什么需要它：`carveVisualHull` 的 `minVoteRatio` 默认值是 `(n-0.5)/n`，接近「全票」——
 * 只要有一张照片的像素比其它视角错开半格，整条机翼/悬臂就会被削掉。实测（mecha 5 视角）
 * 严格票选把声明 `12×6×29` 的模型解成 `4×6×17`，而 `diff` 的掩膜面积归一又会给这种
 * 「均匀偏小」的产物高分，于是尺度错误一路无人拦截。
 *
 * 正确做法是**按确定性顺序放宽票选、逐轮雕刻**，再用一组与体素数无关的判据挑候选：
 *   1. 先看 validate errors —— 结构不合法的一律不能靠"尺度更准"翻盘；
 *   2. 再看结构审计 warning 数 —— 放宽票选会引入虚假体积，通常在 seam/悬臂上先炸；
 *   3. 最后才比尺度误差。
 *
 * **禁止按体素数挑选候选**：放宽票选一定让体积单调变大，按体素数选等于总是选最松的那档，
 * 那正是"体积膨胀假阳性"。本模块不读 `voxelCount`（除随候选原样带出供诊断外）。
 */

/** 逐档放宽的票选序列：`null` = 用 `carveVisualHull` 的默认严格值（约等于全票）。 */
export const VH_VOTE_SEQUENCE = Object.freeze([null, 0.8, 0.6]);

/** 提前收敛容差：产物 span 与雕刻目标的逐轴最大相对误差 ≤ 5% 时不必再放宽。
 *  取值依据：拟合吃掉的零散边角（斜坡/外挑）实测 ≤ 5%（cottage 5 视角声明 30 片 → 产物 29 片，3.4%），
 *  再往下收紧只会把正常的铺砖取整判成尺度错误。 */
export const VH_SPAN_EARLY_EXIT_TOLERANCE = 0.05;

const AXES = [
  { key: 'xStuds', label: 'X 宽(格)' },
  { key: 'zStuds', label: 'Z 深(格)' },
  { key: 'yPlates', label: 'Y 高(片)' },
];

function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * spanScaleError：产物 span 与目标尺寸的**逐轴最大相对误差**（0..1+）。
 *
 * 取最大而不是均值：绝对尺度缺陷的特征往往是「某一轴被整条削掉」（mecha 的 X 12→4），
 * 均值会被另外两轴的准确掩盖掉（(0.67+0+0.41)/3 = 0.36，看起来只偏三成）。
 *
 * @param {{xStuds:number,zStuds:number,yPlates:number}|null} span 实测（`computeModelSpan`）
 * @param {{xStuds:number,zStuds:number,yPlates:number}|null} target 雕刻目标网格尺寸
 * @returns {number} 最大相对误差；任一输入缺轴时返回 `Infinity`（调用方须显式处理，
 *   不能让「测不出尺度」逐位比较时排到第一）
 */
export function spanScaleError(span, target) {
  if (!span || !target) return Number.POSITIVE_INFINITY;
  let worst = 0;
  for (const { key } of AXES) {
    const s = positive(span[key]);
    const t = positive(target[key]);
    if (s == null || t == null) return Number.POSITIVE_INFINITY;
    const rel = Math.abs(s - t) / t;
    if (!Number.isFinite(rel)) return Number.POSITIVE_INFINITY;
    if (rel > worst) worst = rel;
  }
  return worst;
}

function structuralOf(candidate) {
  const v = candidate?.validation || {};
  const errors = Number(v.errors);
  const warnings = Number(v.structuralTotal);
  return {
    errors: Number.isFinite(errors) && errors > 0 ? errors : 0,
    warnings: Number.isFinite(warnings) && warnings > 0 ? warnings : 0,
  };
}

function isUsable(candidate) {
  if (!candidate || candidate.error) return false;
  return positive(candidate.span?.xStuds) != null
    && positive(candidate.span?.zStuds) != null
    && positive(candidate.span?.yPlates) != null;
}

function coverageOf(candidate) {
  const c = candidate?.silhouette || candidate?.coverage || candidate?.fitResult?.silhouette || null;
  if (!c || typeof c !== 'object') return null;
  const minCoverage = positive(c.minSilhouetteCoverage);
  const meanCoverage = positive(c.meanSilhouetteCoverage);
  const maxEdgeErosion = Number(c.maxEdgeErosion);
  const meanEdgeErosion = Number(c.meanEdgeErosion);
  if (minCoverage == null && meanCoverage == null
    && !Number.isFinite(maxEdgeErosion) && !Number.isFinite(meanEdgeErosion)) return null;
  return {
    minCoverage: minCoverage ?? meanCoverage ?? 0,
    meanCoverage: meanCoverage ?? minCoverage ?? 0,
    maxEdgeErosion: Number.isFinite(maxEdgeErosion) ? maxEdgeErosion : 1,
    meanEdgeErosion: Number.isFinite(meanEdgeErosion) ? meanEdgeErosion : 1,
  };
}

/**
 * Returns the per-view silhouette quality used for deterministic candidate tie-breaking.
 * Missing coverage is kept neutral so old callers that only provide spans retain their
 * historical order. A lower edge erosion and a higher minimum coverage are preferred.
 */
export function silhouetteCoverageKey(candidate) {
  const c = coverageOf(candidate);
  if (!c) return null;
  return {
    maxEdgeErosion: c.maxEdgeErosion,
    minCoverage: c.minCoverage,
    meanEdgeErosion: c.meanEdgeErosion,
    meanCoverage: c.meanCoverage,
  };
}

/**
 * Compare per-view silhouette evidence. Returns -1 when a is scientifically preferable.
 * Edge preservation is considered before area coverage because a candidate that fills area
 * while eroding a whole outer edge is a scale failure.
 */
function compareCoverage(a, b) {
  const ca = silhouetteCoverageKey(a);
  const cb = silhouetteCoverageKey(b);
  if (!ca || !cb) return 0;
  if (ca.maxEdgeErosion < cb.maxEdgeErosion) return -1;
  if (ca.maxEdgeErosion > cb.maxEdgeErosion) return 1;
  if (ca.minCoverage > cb.minCoverage) return -1;
  if (ca.minCoverage < cb.minCoverage) return 1;
  if (ca.meanEdgeErosion < cb.meanEdgeErosion) return -1;
  if (ca.meanEdgeErosion > cb.meanEdgeErosion) return 1;
  if (ca.meanCoverage > cb.meanCoverage) return -1;
  if (ca.meanCoverage < cb.meanCoverage) return 1;
  return 0;
}

/**
 * Choose a hull candidate without using voxel count as a proxy for scale.
 *
 * The ordering is structural validity, maximum span error, per-view outer-edge
 * preservation, per-view silhouette coverage, then the stricter attempt order.
 * Coverage is a tie-breaker after span error by design. It can resolve two candidates
 * with the same scale error, but it cannot make a structurally worse or less accurate
 * span win merely because it contains more pixels.
 */
export function chooseVisualHullCandidate(candidates, target) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter(isUsable);
  if (!valid.length) return null;
  let best = null;
  let bestKey = null;
  for (const c of valid) {
    const { errors, warnings } = structuralOf(c);
    const spanError = spanScaleError(c.span, target);
    if (!best) {
      best = c;
      bestKey = { errors, warnings, spanError };
      continue;
    }
    const bestErrors = bestKey.errors;
    const bestWarnings = bestKey.warnings;
    if (errors < bestErrors
      || (errors === bestErrors && warnings < bestWarnings)
      || (errors === bestErrors && warnings === bestWarnings && spanError < bestKey.spanError)) {
      best = c;
      bestKey = { errors, warnings, spanError };
      continue;
    }
    if (errors !== bestErrors || warnings !== bestWarnings || spanError !== bestKey.spanError) continue;
    const coverageOrder = compareCoverage(c, best);
    if (coverageOrder < 0 || (coverageOrder === 0 && (Number(c.order) || 0) < (Number(best.order) || 0))) {
      best = c;
      bestKey = { errors, warnings, spanError };
    }
  }
  return best;
}

export function losesSideCladdings(candidate, reference) {
  const previous = reference?.fitResult?.stats?.partAccurate?.snot?.sideCladdings ?? 0;
  const current = candidate?.fitResult?.stats?.partAccurate?.snot?.sideCladdings ?? 0;
  return current < previous;
}

/** Distinguish an asymmetric shape from a shifted projected centroid. */
function preservesBoundsSymmetry(candidate, reference) {
  const fit = candidate.builtSilhouettes;
  const baseline = reference?.builtSilhouettes;
  if (!fit?.views?.length || fit.views.length !== baseline?.views?.length) return false;
  return fit.violations.every((id) => {
    const view = fit.views.find((entry) => entry.photoId === id);
    const previous = baseline.views.find((entry) => entry.photoId === id);
    const observed = view?.anchored?.observed;
    const built = view?.anchored?.built;
    return observed && built && previous
      && Math.min(observed.x, observed.y) >= 0.82
      && Math.max(observed.x - built.x, observed.y - built.y) <= 0.08
      && view.silhouetteIoU >= previous.silhouetteIoU;
  });
}

/** The BOM assembly may shift the two ends of a level silhouette by one plate each. */
function preservesBomReprojection(candidate, reference, yPlates) {
  const fitted = candidate.builtSilhouettes;
  const previous = reference?.builtSilhouettes;
  if (!fitted?.views?.length || fitted.axisViolations?.length !== 0
    || fitted.views.length !== previous?.views?.length) return false;
  return fitted.views.every((view) => {
    const baseline = previous.views.find((v) => v.photoId === view.photoId);
    // End and tilted views get only pixel rounding slack. The plate-height
    // allowance is meaningful for level images, where Y projects vertically.
    const level = Math.abs(view.el) < 10 && Math.abs(view.roll) < 5;
    const tolerance = (level ? Math.min(0.08, 2 / yPlates) : 0) + 1 / view.height;
    return baseline && view.silhouetteIoU >= Math.max(0.55, baseline.silhouetteIoU - tolerance);
  });
}

/** Promote a finer hull only if it fits the observations and still builds at scale. */
export function chooseSharperVisualHull(
  reference,
  candidates,
  strictSilhouette,
  { fitSymmetry = false, allowPriorAsymmetry = false, bomReprojectionHeight = null,
    openingReference = reference?.silhouette } = {},
) {
  const baseline = reference?.silhouette;
  const referenceBom = reference?.fitResult?.stats?.partAccurate?.bom;
  // A relaxed vote may recover scale by accepting clear background. Measure
  // the permissible loss against the strict projection as well as the winner.
  const coverageLoss = fitSymmetry ? 0.05 : 0.01;
  const coverageFloor = Math.max(0.55, Math.min(
    baseline?.minSilhouetteCoverage ?? 0,
    strictSilhouette?.minSilhouetteCoverage ?? 0,
  ) - coverageLoss);
  const quality = (c) => {
    const raw = c?.silhouette?.meanSilhouetteIoU ?? 0;
    return fitSymmetry ? (raw + (c?.builtSilhouettes?.meanIoU ?? raw)) / 2 : raw;
  };
  let best = reference;
  let bestQuality = quality(reference);
  for (const candidate of candidates) {
    if (!candidate?.spanGate?.ok || !candidate.occupiedSpanGate?.ok) continue;
    const { errors, warnings } = structuralOf(candidate);
    if (errors || warnings || candidate.validation?.connectedComponents !== 1) continue;
    const fit = candidate.fitResult?.stats?.partAccurate;
    if (fit?.hardGate?.ok === false) continue;
    if (referenceBom && (fit?.bom?.outsideBom !== 0
      || !(fit.bom.conservationRate >= referenceBom.conservationRate)
      || !candidate.fitResult.stats.bomUsage?.deficits
      || Object.keys(candidate.fitResult.stats.bomUsage.deficits).length)) continue;
    const restoredColumns = candidate.audit?.restoredColumns?.length > 0;
    if (restoredColumns && losesSideCladdings(candidate, reference)) continue;
    if (bomReprojectionHeight) {
      if (!preservesBomReprojection(candidate, reference, bomReprojectionHeight)) continue;
    } else if (candidate.builtSilhouettes?.violations.length) {
      if (restoredColumns ? !preservesBoundsSymmetry(candidate, reference) : !allowPriorAsymmetry) continue;
    }
    const silhouette = candidate.silhouette;
    if (!silhouette || silhouette.minSilhouetteCoverage < coverageFloor) continue;
    const fillsObservedOpening = silhouette.views?.some((view) => {
      if (view.holePixels < Math.max(16, view.observedPixels * 0.015)) return false;
      const filled = view.filledHolePixels / view.holePixels;
      if (restoredColumns && filled > 2 / 3) return true;
      const previous = openingReference?.views?.find((v) => v.photoId === view.photoId);
      return previous?.holePixels > 0 && filled > previous.filledHolePixels / previous.holePixels + 0.015;
    });
    if (fillsObservedOpening) continue;
    const score = quality(candidate);
    if (score <= bestQuality + 0.001) continue;
    best = candidate;
    bestQuality = score;
  }
  return best;
}

/**
 * shouldStopCarving：当前候选是否已经「结构干净 + 尺度够准」，无需再放宽票选。
 *
 * 与 `chooseVisualHullCandidate` 分开是有意的：选择是"在所有候选里挑最好的"，
 * 提前收敛是"已经够好就别再花一轮雕刻/拟合/validate"。两者判据一致（errors 0、
 * 结构 warning 0、尺度误差 ≤ 容差），但不共用一个函数，避免以后有人只改一处。
 *
 * @param {object|null} candidate
 * @param {object|null} target
 * @param {{tolerance?:number}} [opts]
 */
export function shouldStopCarving(candidate, target, { tolerance = VH_SPAN_EARLY_EXIT_TOLERANCE } = {}) {
  if (!isUsable(candidate)) return false;
  const { errors, warnings } = structuralOf(candidate);
  if (errors !== 0 || warnings !== 0) return false;
  return spanScaleError(candidate.span, target) <= tolerance + 1e-9;
}
