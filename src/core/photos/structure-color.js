/**
 * Phase 46 C: Photo-RGB based LDraw colour estimation for *new parts* of
 * replayable structure hypotheses. Diagnostic only: never writes back, never
 * changes candidates / structure scores / decisions.
 *
 * Inputs are the already-validated fresh contexts from
 * `loadFreshCorrectionContext` (`{ frame, registration }[]`), raw hypotheses
 * from `solveStructure`, and the raw `rankStructure` result (or null).
 *
 * Method (no whole-image sampling, no baseline colour masquerade, no truth):
 *   - one fixed baseline camera per registered view, rebuilt from the baseline
 *     model via `prepareContexts` (SHA + spherical-direction independence);
 *   - hypotheses are replayed with the production `replayStructureHypothesis`;
 *   - official LDraw fine triangles are rasterised for the *replayed* model
 *     with fine depth; only frontmost, uniquely-owned, in-photo-mask, eroded
 *     interior pixels of the target part are sampled from `frame.rgba`;
 *   - robust Lab mode (highlight / shadow / mixed rejection) and explainable
 *     best / runner-up deltaE gap; at least two independent views must agree.
 *
 * Conservative abstention: missing RGBA, non-fine fallback, clipping,
 * occlusion, low sample count, low saturation, single-colour placeholder,
 * conflict, near-colour ambiguity, budget truncation.
 *
 * Returns deterministic JSON only. No paths, images, buffers, raw contexts,
 * timestamps, identity confirmation or write-back.
 */

import { srgbToLab } from '../sample-color.js';
import { deltaE2000 } from '../local-appearance.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  isFiniteNum,
  isPlainObject,
  prepareContexts,
  resolveCatalogPartsMap,
} from '../repair/correction-evidence.js';
import { replayStructureHypothesis } from '../repair/structure-search.js';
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
import { clone } from '../repair/group-geometry.js';

export const STRUCTURE_COLOR_FORMAT = 'brickkit-structure-color/1';
export const STRUCTURE_COLOR_VERSION = '1.0';

/** Fixed diagnostic budgets. Not tunable by callers, disclosed in stats.limits. */
export const STRUCTURE_COLOR_LIMITS = Object.freeze({
  ...FINE_GEOMETRY_LIMITS,
  maxHypotheses: 24,
  maxPartsPerHypothesis: 8,
  maxPartsTotal: 64,
  maxReasonCodes: 12,
  minSamplesPerView: 12,
  minTotalSamples: 24,
  minIndependentViews: 2,
  edgeErosionPx: 2,
  minAlpha: 200,
  clippedWhiteRgb: 252,
  deepShadowL: 13,
  artifactRatio: 0.4,
  outlierTrimMaxRatio: 0.25,
  clusterRadiusDE: 13,
  primaryShareMin: 0.58,
  clusterSpreadMax: 12,
  lowChroma: 8,
  maxBestDE: 10.5,
  minRunnerGap: 2.5,
  lowChromaMaxDE: 6,
  lowChromaMinGap: 5,
  maxOcclusionRatio: 0.55,
  nearZeroChannelStd: 1.5,
  illuminationKL: 1.5,
  exposureMinScale: 0.5,
  exposureMaxScale: 1.15,
  exposureMinDeviation: 0.12,
  exposureAliasMinImprovement: 1,
  exposureNominalExactDE: 3,
});

export const STRUCTURE_COLOR_LIMITATIONS = Object.freeze([
  '只读取已登记且字节校验通过的原始 frame.rgba；缺图、降级帧、登记不确定或 alpha 不足的视角直接弃权，不用全图或背景像素代替。',
  '颜色归因只使用候选真实回放后在固定基准相机下的精细 LDraw 深度投影：唯一 frontmost owner、照片前景掩膜内部、经侵蚀远离轮廓/邻件/深度并列的像素；方盒近似或精细几何不可用时不估色。',
  '裁切、离画布、过度遮挡、低样本、高光/阴影/混合/低饱和/单色占位、近色不可区分时保守弃权并记录通用原因码；不把单色占位轮廓当成全物体真实颜色。',
  '真实 rankStructure 排名含回退、裁切、跳过或未评价的候选不给肯定色号；方盒回退引擎下同样弃权。排名只用于拦截不可靠结构证据，不改变任何结构判定。',
  '预算失败（三角面/零件数上限）计入 stats.budgetFailures 并置 truncated；样本收集逐像素追加，避免大数组展开溢出。',
  '至少需要两个 SHA 与单位球面方向独立的可信视角给出同一色号，且任一有效视角给出不同色号即判冲突弃权；重复照片与近方向只算一票。',
  '无校准依据时检测曝光别名：若某色号在合理曝光缩放下比名义最近邻明显更可解释，标 exposure-alias-ambiguous 并封顶 low；不假设真实曝光、不强行提亮，也不声称解决实拍曝光问题。',
  'ranking 存在但形状残缺（缺 ranked[]、重复行、无法判定 engine/truncated）时按不可用处理或封顶 low；ranking=null 仍允许独立取色。',
  '色差为 CIELAB / CIEDE2000（kL=1.5，照明容差），并披露次选色与差距；材质、曝光、白平衡与透视仍可能造成残余误差，结果仅供人工复核。',
  '不改变候选、结构分或判定；applied 恒为 0，identityAccepted 恒为 false，不输出原始帧、图像缓冲或路径。',
]);

const LIMITS = STRUCTURE_COLOR_LIMITS;
const round2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};
const round3 = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
};

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function medianSorted(sorted) {
  return quantileSorted(sorted, 0.5);
}

function channelMedian(values) {
  const s = values.slice().sort((a, b) => a - b);
  return medianSorted(s);
}

function channelStd(values, mean) {
  if (!values.length) return 0;
  let acc = 0;
  for (const v of values) acc += (v - mean) ** 2;
  return Math.sqrt(acc / values.length);
}

/** Deterministic palette from catalog.colors; transparent swatches excluded. */
function buildPalette(colors) {
  const out = [];
  if (!isPlainObject(colors)) return out;
  for (const [key, entry] of Object.entries(colors)) {
    const id = Number(key);
    if (!Number.isInteger(id) || id < 0 || !isPlainObject(entry)) continue;
    if (entry.alpha != null && Number.isFinite(Number(entry.alpha)) && Number(entry.alpha) < 1) continue;
    if (entry.transparent === true) continue;
    const hex = typeof entry.hex === 'string' ? entry.hex.replace('#', '') : '';
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) continue;
    const n = parseInt(hex, 16);
    const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    out.push({ color: id, rgb, lab: srgbToLab(rgb[0], rgb[1], rgb[2]) });
  }
  out.sort((a, b) => a.color - b.color);
  return out.slice(0, 64);
}

/**
 * Sample colour set from replayed fine projection. `sampleAt(x,y)` returns
 * true when the photo pixel is a valid, interior, uniquely-owned target pixel.
 */
function collectViewSamples(ctx, raster, targetIdx, targetCoverage) {
  const { w, h, photoMask } = ctx;
  const warped = warpFineRaster(raster, ctx.warpStep, w, h);
  const photoBoundary = fineMaskBoundary(photoMask, w, h);
  const modelBoundary = fineMaskBoundary(warped.mask, w, h);

  // Build a 1-px validity mask, then erode by edgeErosionPx so all samples are
  // strictly interior (away from silhouette edge, mask edge and owner seams).
  let valid = new Uint8Array(w * h);
  let ownedRaw = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (photoMask[p] !== 1 || photoBoundary[p] || modelBoundary[p]) continue;
      if (warped.owners[p] !== targetIdx) continue;
      const a = ctx.rgba[p * 4 + 3];
      if (a < LIMITS.minAlpha) continue;
      ownedRaw++;
      valid[p] = 1;
    }
  }
  const radius = LIMITS.edgeErosionPx;
  for (let pass = 0; pass < radius; pass++) {
    const next = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const p = row + x;
        if (!valid[p]) continue;
        if (!valid[p - 1] || !valid[p + 1] || !valid[p - w] || !valid[p + w]) continue;
        next[p] = 1;
      }
    }
    valid = next;
  }

  // `coverage` is per-part (one entry per rasterized item), not per triangle.
  // Converting to photo-grid scale makes the denominator comparable with the
  // warped frontmost-owner count. Zero coverage means the part never projects
  // into this view, so it is fully occluded/absent from the depth result.
  const scale2 = Math.abs(ctx.warpStep.scale) ** 2;
  const projectedPhoto = targetCoverage > 0 ? targetCoverage * scale2 : 0;
  const occlusionRatio = projectedPhoto > 0
    ? Math.max(0, Math.min(1, 1 - ownedRaw / projectedPhoto))
    : 1;
  const off = countFineOffCanvas(raster, ctx.warpStep, w, h, new Set([targetIdx]));

  return { valid, occlusionRatio, projectedPhoto, ownedRaw, offPhoto: off.targetOffPhoto, warpedFg: warped.inFrameFg };
}

/** Robust Lab/RGB statistic for one view's interior pixels. */
function summarizeSamples(rgbs) {
  const n = rgbs.length;
  if (!n) return null;
  const labs = rgbs.map(([r, g, b]) => srgbToLab(r, g, b));
  const medRgb = [0, 1, 2].map((c) => channelMedian(rgbs.map((v) => v[c])));
  const medLab = labs.map((lab) => lab.map((v) => v));
  for (let c = 0; c < 3; c++) medLab[c] = channelMedian(labs.map((lab) => lab[c]));

  let clipped = 0;
  let shadow = 0;
  for (let i = 0; i < n; i++) {
    const [r, g, b] = rgbs[i];
    if (r >= LIMITS.clippedWhiteRgb && g >= LIMITS.clippedWhiteRgb && b >= LIMITS.clippedWhiteRgb) clipped++;
    if (labs[i][0] < LIMITS.deepShadowL) shadow++;
  }
  const medC = Math.hypot(medLab[1], medLab[2]);
  const Ls = labs.map((l) => l[0]).sort((a, b) => a - b);
  const q25 = quantileSorted(Ls, 0.25);
  const q75 = quantileSorted(Ls, 0.75);
  const iqr = Math.max(q75 - q25, 6);
  const hi = q75 + 1.5 * iqr;
  const lo = q25 - 1.5 * iqr;

  const outliers = [];
  for (let i = 0; i < n; i++) {
    const [r, g, b] = rgbs[i];
    const [L, a, bb] = labs[i];
    const C = Math.hypot(a, bb);
    const glare = (r >= LIMITS.clippedWhiteRgb && g >= LIMITS.clippedWhiteRgb && b >= LIMITS.clippedWhiteRgb)
      || (medC > 15 && L > hi && L > 82 && C < 0.6 * medC);
    const dark = L < LIMITS.deepShadowL || (medLab[0] > 30 && L < lo && L < 18 && C < 12);
    outliers.push(glare || dark);
  }
  const outlierCount = outliers.filter(Boolean).length;
  const trim = outlierCount > 0 && outlierCount / n < LIMITS.outlierTrimMaxRatio;
  const activeLab = [];
  const activeRgb = [];
  for (let i = 0; i < n; i++) {
    if (trim && outliers[i]) continue;
    activeLab.push(labs[i]);
    activeRgb.push(rgbs[i]);
  }
  const lab = [0, 1, 2].map((c) => channelMedian(activeLab.map((v) => v[c])));
  const rgb = [0, 1, 2].map((c) => channelMedian(activeRgb.map((v) => v[c])));
  const chroma = Math.hypot(lab[1], lab[2]);

  let primary = 0;
  let spreadSum = 0;
  for (const v of activeLab) {
    const d = deltaE2000(v, lab, { kL: LIMITS.illuminationKL });
    if (d <= LIMITS.clusterRadiusDE) { primary++; spreadSum += d; }
  }
  const primaryShare = primary / activeLab.length;
  const spread = primary ? spreadSum / primary : 99;

  const means = [0, 1, 2].map((c) => activeRgb.reduce((s, v) => s + v[c], 0) / activeRgb.length);
  const std = [0, 1, 2].map((c) => channelStd(activeRgb.map((v) => v[c]), means[c]));

  return {
    samples: n,
    activeSamples: activeLab.length,
    trimmed: trim ? outlierCount : 0,
    clippedRatio: clipped / n,
    shadowRatio: shadow / n,
    medianRgb: rgb.map(Math.round),
    medianLab: lab.map(round3),
    chroma: round3(chroma),
    primaryShare: round3(primaryShare),
    spread: round3(spread),
    channelStd: std.map(round3),
  };
}

/**
 * Generic, calibration-free exposure-alias probe. Without assuming a real
 * camera response, ask whether a *different* catalog colour becomes a much
 * better explanation under a plausible multiplicative exposure change than
 * the nominal nearest swatch. No swatch is hard-coded; the same rule applies
 * to every catalogue colour and every observation.
 */
function exposureAliasFor(stat, palette, nominalColor, nominalDE) {
  if (!Number.isFinite(nominalDE) || nominalDE <= LIMITS.exposureNominalExactDE) return null;
  const obs = stat.medianRgb;
  const obsLab = stat.medianLab;
  let alt = null;
  for (const p of palette) {
    const denom = p.rgb.reduce((s, v) => s + v * v, 0);
    const raw = denom > 9
      ? (obs[0] * p.rgb[0] + obs[1] * p.rgb[1] + obs[2] * p.rgb[2]) / denom
      : 1;
    const k = Math.max(LIMITS.exposureMinScale, Math.min(LIMITS.exposureMaxScale, raw));
    if (Math.abs(k - 1) < LIMITS.exposureMinDeviation) continue;
    const scaled = p.rgb.map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
    const dE = deltaE2000(obsLab, srgbToLab(scaled[0], scaled[1], scaled[2]), { kL: LIMITS.illuminationKL });
    if (!alt || dE < alt.deltaE || (dE === alt.deltaE && p.color < alt.color)) {
      alt = { color: p.color, scale: round2(k), deltaE: round2(dE) };
    }
  }
  if (alt && alt.color !== nominalColor
    && alt.deltaE + LIMITS.exposureAliasMinImprovement < nominalDE) return alt;
  return null;
}

function evaluateViewColor(stat, palette, reasons) {
  if (!stat) { reasons.push('no-interior-samples'); return null; }
  if (stat.clippedRatio >= LIMITS.artifactRatio) { reasons.push('highlight-glare'); return null; }
  if (stat.shadowRatio >= LIMITS.artifactRatio) { reasons.push('deep-shadow'); return null; }
  if (stat.medianLab[0] < LIMITS.deepShadowL) { reasons.push('deep-shadow'); return null; }
  if (stat.medianRgb.every((v) => v >= LIMITS.clippedWhiteRgb)) { reasons.push('highlight-glare'); return null; }
  if (stat.channelStd.every((v) => v < LIMITS.nearZeroChannelStd)) {
    reasons.push('single-color-placeholder');
    return null;
  }
  if (stat.primaryShare < LIMITS.primaryShareMin) { reasons.push('mixed-sample'); return null; }
  if (stat.spread > LIMITS.clusterSpreadMax) { reasons.push('high-color-dispersion'); return null; }
  if (palette.length < 2) { reasons.push('palette-unavailable'); return null; }

  const scored = palette.map((p) => ({
    color: p.color,
    deltaE: deltaE2000(stat.medianLab, p.lab, { kL: LIMITS.illuminationKL }),
  })).sort((a, b) => (a.deltaE - b.deltaE) || (a.color - b.color));
  const best = scored[0];
  const second = scored[1] || null;
  const gap = second ? second.deltaE - best.deltaE : 99;
  const lowChroma = stat.chroma < LIMITS.lowChroma;
  const okDE = lowChroma ? best.deltaE <= LIMITS.lowChromaMaxDE : best.deltaE <= LIMITS.maxBestDE;
  const okGap = lowChroma ? gap >= LIMITS.lowChromaMinGap : gap >= LIMITS.minRunnerGap;
  if (!okDE) { reasons.push(lowChroma ? 'low-saturation-distance' : 'color-distance-too-large'); return null; }
  if (!okGap) { reasons.push('near-color-ambiguous'); return null; }

  const exposureAlias = exposureAliasFor(stat, palette, best.color, best.deltaE);

  return {
    color: best.color,
    deltaE: round2(best.deltaE),
    runnerUp: { color: second.color, deltaE: round2(second.deltaE) },
    gap: round2(gap),
    lowChroma,
    exposureAlias,
    ...stat,
  };
}

function reasonUnique(list, limit = LIMITS.maxReasonCodes) {
  return [...new Set(list)].slice(0, limit);
}

function estimatePart(hyp, addPart, replayed, prepared, palette, sink) {
  const partId = typeof addPart.id === 'string' && addPart.id ? addPart.id : null;
  const originalColor = Number.isInteger(addPart.color) ? addPart.color : null;
  const originalColorSource = typeof addPart.colorSource === 'string' && addPart.colorSource
    ? addPart.colorSource : 'candidate-inherited';
  const base = {
    hypothesisId: hyp.id,
    partId,
    originalColor,
    originalColorSource,
    estimatedColor: null,
    status: 'abstained',
    reasons: [],
    views: [],
    sampleCount: 0,
    independentViews: 0,
    confidence: null,
    confidenceBasis: null,
  };
  const reasons = base.reasons;
  if (!partId) { reasons.push('invalid-part-id'); sink.warn('invalid-part-id', '新增件缺少合法 id', { trialId: hyp.id }); return base; }

  const replayedPart = replayed.parts.find((p) => p && p.id === partId);
  if (!replayedPart) { reasons.push('part-absent-after-replay'); return base; }
  const poseIssues = unsupportedPoseReasons(replayed);
  if (poseIssues.length) { reasons.push('unsupported-pose'); return base; }

  let provider;
  try {
    provider = createFineGeometryProvider({ parts: prepared.catalogMapRaw });
  } catch { /* handled below */ }
  // Use the raw catalog passed through prepared context when available.
  if (!provider) { reasons.push('fine-provider-unavailable'); return base; }

  // Build fine geometry for the entire replayed model (needed for ownership).
  const items = [];
  let targetIdx = -1;
  let totalTriangles = 0;
  for (const p of replayed.parts) {
    const def = prepared.catalogMap.get(String(p.part ?? ''));
    if (!def || def.occupies === false) continue;
    let wt;
    try { wt = provider.worldTrianglesFor(p); } catch { wt = null; }
    if (!wt || !wt.triangles) { reasons.push('fine-geometry-unavailable'); return base; }
    totalTriangles += wt.triangles.length / 9;
    if (totalTriangles > LIMITS.maxTrianglesPerModel) { reasons.push('triangle-budget-exceeded'); return base; }
    const item = { id: p.id, triangles: wt.triangles };
    items.push(item);
    if (p.id === partId) targetIdx = items.length - 1;
  }
  if (targetIdx < 0) { reasons.push('target-no-fine-geometry'); return base; }
  if (items.length > LIMITS.maxParts) { reasons.push('parts-budget-exceeded'); return base; }

  const votes = [];
  let totalSamples = 0;
  let allRgbs = [];

  for (const ctx of prepared.views) {
    if (!ctx.rgbaValid) {
      base.views.push(viewRow(ctx, 0, null, null, ['rgba-missing'], 0, 0, 0));
      continue;
    }
    const viewReasons = [];
    let raster;
    try {
      raster = rasterizeFineView(items, ctx.baselineFrame, { allowExpand: true });
    } catch { raster = null; }
    if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) {
      viewReasons.push(raster && raster.rasterBoundsExceeded ? 'raster-clipped' : 'raster-degenerate');
      base.views.push(viewRow(ctx, 0, null, null, viewReasons, 0, 0, 0));
      continue;
    }
    // fine-part-raster indexes coverage/front/tiePixels by part index
    // (one entry per rasterized item), NOT by cumulative triangle index.
    const targetCoverage = Number.isInteger(raster.coverage?.[targetIdx]) ? raster.coverage[targetIdx] : 0;
    const sampled = collectViewSamples(ctx, raster, targetIdx, targetCoverage);
    if (sampled.offPhoto > 0) viewReasons.push('target-cropped');
    if (sampled.occlusionRatio > LIMITS.maxOcclusionRatio) viewReasons.push('occlusion-dominant');

    const rgbs = [];
    for (let p = 0; p < sampled.valid.length; p++) {
      if (sampled.valid[p]) rgbs.push([ctx.rgba[p * 4], ctx.rgba[p * 4 + 1], ctx.rgba[p * 4 + 2]]);
    }
    if (rgbs.length < LIMITS.minSamplesPerView) viewReasons.push('insufficient-interior-samples');
    const stat = summarizeSamples(rgbs);
    const evaluated = viewReasons.length === 0 ? evaluateViewColor(stat, palette, viewReasons) : null;
    const allReasons = reasonUnique(viewReasons);
    base.views.push(viewRow(ctx, rgbs.length, evaluated, stat, allReasons,
      round3(sampled.occlusionRatio), sampled.offPhoto, sampled.warpedFg));
    if (evaluated) {
      votes.push({ ctx, value: evaluated });
      totalSamples += rgbs.length;
      for (const rgb of rgbs) allRgbs.push(rgb);
    }
  }

  base.sampleCount = totalSamples;
  if (votes.length === 0) {
    for (const r of new Set(base.views.flatMap((v) => v.reasons))) reasons.push(r);
    if (!reasons.length) reasons.push('no-reliable-view');
    return base;
  }
  if (totalSamples < LIMITS.minTotalSamples) { reasons.push('insufficient-total-samples'); return base; }

  // Deterministic single-colour placeholder check across all accepted views.
  if (allRgbs.length) {
    const means = [0, 1, 2].map((c) => allRgbs.reduce((s, v) => s + v[c], 0) / allRgbs.length);
    const std = [0, 1, 2].map((c) => channelStd(allRgbs.map((v) => v[c]), means[c]));
    if (std.every((v) => v < LIMITS.nearZeroChannelStd)) { reasons.push('single-color-placeholder'); return base; }
  }

  const byGroup = new Map();
  for (const v of votes) {
    const g = v.ctx.independenceGroup;
    if (!byGroup.has(g)) byGroup.set(g, []);
    byGroup.get(g).push(v.value);
  }
  const groupsPerColor = new Map();
  for (const [g, vals] of byGroup) {
    for (const val of vals) {
      if (!groupsPerColor.has(val.color)) groupsPerColor.set(val.color, new Set());
      groupsPerColor.get(val.color).add(g);
    }
  }
  const qualifying = [...groupsPerColor.entries()]
    .filter(([, groups]) => groups.size >= LIMITS.minIndependentViews)
    .sort((a, b) => (b[1].size - a[1].size) || (a[0] - b[0]));
  const distinctVotedColors = [...new Set(votes.map((v) => v.value.color))];
  if (distinctVotedColors.length > 1) { reasons.push('view-conflict'); return base; }
  if (qualifying.length !== 1) {
    reasons.push(qualifying.length > 1 ? 'view-conflict' : 'insufficient-independent-views');
    return base;
  }

  const [color, groups] = qualifying[0];
  const agreeing = votes.filter((v) => v.value.color === color);
  const maxDE = Math.max(...agreeing.map((v) => v.value.deltaE));
  const minGap = Math.min(...agreeing.map((v) => v.value.gap));
  const groupList = [...groups].sort((a, b) => a - b);
  const basis = {
    agreeingGroups: groupList,
    agreeingViews: agreeing.length,
    totalSamples,
    maxDeltaE: round2(maxDE),
    minRunnerUpGap: round2(minGap),
    lowChromaViews: agreeing.filter((v) => v.value.lowChroma).length,
    exposureAliasViews: agreeing.filter((v) => v.value.exposureAlias).length,
  };
  let confidence = 'low';
  if (groupList.length >= 3 && totalSamples >= 60 && maxDE <= 5 && minGap >= 5
    && basis.lowChromaViews === 0 && basis.exposureAliasViews === 0) confidence = 'high';
  else if (groupList.length >= 2 && totalSamples >= 30 && maxDE <= 8 && minGap >= 3.5
    && basis.exposureAliasViews === 0) confidence = 'medium';
  if (basis.exposureAliasViews > 0 && !reasons.includes('exposure-alias-ambiguous')) {
    reasons.push('exposure-alias-ambiguous');
  }

  base.estimatedColor = color;
  base.status = 'estimated';
  base.independentViews = groupList.length;
  base.confidence = confidence;
  base.confidenceBasis = basis;
  base.views = base.views.map((v) => ({
    ...v,
    agrees: v.result ? v.result.color === color : false,
  }));
  return base;
}

function viewRow(ctx, samples, evaluated, stat, reasons, occlusionRatio, offPhoto, warpedForeground) {
  const row = {
    photoId: ctx.photoId,
    sha256: ctx.sha256,
    independenceGroup: ctx.independenceGroup,
    sampleCount: samples,
    result: evaluated ? {
      color: evaluated.color,
      deltaE: evaluated.deltaE,
      runnerUpColor: evaluated.runnerUp.color,
      runnerUpDeltaE: evaluated.runnerUp.deltaE,
      gap: evaluated.gap,
      lowChroma: evaluated.lowChroma,
      exposureAlias: evaluated.exposureAlias || null,
      medianRgb: evaluated.medianRgb,
      medianLab: evaluated.medianLab,
      primaryShare: evaluated.primaryShare,
      spread: evaluated.spread,
    } : null,
    reasons,
    occlusionRatio,
    offCanvasCount: offPhoto,
    warpedForeground,
  };
  if (stat && !evaluated) {
    row.observed = { medianRgb: stat.medianRgb, medianLab: stat.medianLab, channelStd: stat.channelStd };
  }
  return row;
}

function makeAbstainedEstimate(hyp, ap, reasons) {
  return {
    hypothesisId: hyp.id,
    partId: isPlainObject(ap) && typeof ap.id === 'string' ? ap.id : null,
    originalColor: isPlainObject(ap) && Number.isInteger(ap.color) ? ap.color : null,
    originalColorSource: isPlainObject(ap) && typeof ap.colorSource === 'string' && ap.colorSource
      ? ap.colorSource : 'candidate-inherited',
    estimatedColor: null,
    status: 'abstained',
    reasons: reasonUnique(reasons),
    views: [], sampleCount: 0, independentViews: 0,
    confidence: null, confidenceBasis: null,
  };
}

/**
 * Inspect the shape/provenance of a supplied ranking without trusting it.
 * ranking=null/undefined is the explicit independent-colour mode. A present
 * but malformed or metadata-poor object must not silently behave like a raw
 * rankStructure result.
 */
function inspectRanking(ranking) {
  const base = {
    present: false, usable: false, malformed: false, ranked: null,
    truncatedKnown: false, truncated: false, engine: null, decision: null,
  };
  if (ranking === null || ranking === undefined) return base;
  if (!isPlainObject(ranking)) return { ...base, present: true, malformed: true };
  const ranked = Array.isArray(ranking.ranked) ? ranking.ranked : null;
  let malformed = ranked === null;
  if (ranked) {
    const ids = new Set();
    for (const row of ranked) {
      if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id || ids.has(row.id)) {
        malformed = true;
        break;
      }
      ids.add(row.id);
    }
  }
  const hasTop = ranking.truncated === true || ranking.truncated === false;
  const hasStats = isPlainObject(ranking.stats)
    && (ranking.stats.truncated === true || ranking.stats.truncated === false);
  const engine = isPlainObject(ranking.stats) && typeof ranking.stats.engine === 'string'
    ? ranking.stats.engine
    : (typeof ranking.engine === 'string' ? ranking.engine : null);
  return {
    present: true,
    usable: !malformed,
    malformed,
    ranked,
    truncatedKnown: hasTop || hasStats,
    truncated: ranking.truncated === true
      || (isPlainObject(ranking.stats) && ranking.stats.truncated === true),
    engine,
    decision: typeof ranking.decision === 'string' ? ranking.decision : null,
  };
}

/**
 * Diagnostic gate from the raw rankStructure result. A real ranking is used
 * only to withhold colour hints for candidates with unreliable structural
 * evidence (regression / clipping / skipped / unevaluated) or a box fallback.
 * It never changes the structure decision and is inactive for null/absent
 * rankings so colour can still be judged independently.
 */
function rankingGateReasons(hypId, info) {
  const out = [];
  if (!info || !info.present) return out;
  if (!info.usable) { out.push('ranking-unavailable'); return out; }
  const row = info.ranked.find((r) => isPlainObject(r) && r.id === hypId);
  if (!row) {
    out.push('candidate-not-ranked');
    return out;
  }
  if (row.skipped === true || typeof row.skipReason === 'string') out.push('ranking-candidate-skipped');
  if (row.verdict === 'regressed'
    || (Number.isInteger(row.regress) && row.regress > 0)
    || (Number.isInteger(row.regressViews) && row.regressViews > 0)
    || (Array.isArray(row.regressGroups) && row.regressGroups.length > 0)) {
    out.push('ranking-regression');
  }
  if ((Number.isInteger(row.clippedViews) && row.clippedViews > 0)
    || (Number.isInteger(row.unusableViews) && row.unusableViews > 0)) {
    out.push('ranking-clipped-or-unusable');
  }
  if (Array.isArray(row.views)) {
    for (const v of row.views) {
      if (!isPlainObject(v)) continue;
      if (v.verdict === 'regression') { out.push('ranking-regression'); break; }
      if (v.clipped === true) { out.push('ranking-clipped-view'); break; }
      if (v.verdict === 'unusable') { out.push('ranking-unusable-view'); break; }
    }
  }
  const engine = info.engine || (typeof row.engine === 'string' ? row.engine : null);
  if (engine === 'box') out.push('ranking-box-fallback');
  return reasonUnique(out);
}

const BUDGET_REASON_CODES = new Set(['triangle-budget-exceeded', 'parts-budget-exceeded']);

/**
 * Synchronous colour estimation. See STRUCTURE_COLOR_LIMITATIONS.
 * @returns {object} JSON-only report.
 */
export function estimateStructureColors(model, catalog, contexts, hypotheses, ranking) {
  const sink = createIssueSink();
  const errors = sink.errors;
  const warnings = sink.warnings;
  const emptyViews = [];
  let truncated = false;
  let prepared = { views: emptyViews, catalogMap: new Map(), independentViewGroups: 0 };

  const stats = {
    truncated: false,
    contexts: 0,
    usableViews: 0,
    independentGroups: 0,
    hypothesesReceived: 0,
    hypothesesEvaluated: 0,
    partsEvaluated: 0,
    viewsEvaluated: 0,
    samplesCollected: 0,
    estimatesReported: 0,
    estimatesAbstained: 0,
    omittedByBudget: 0,
    budgetFailures: 0,
    budgetFailureCodes: {},
    rankingGatedCandidates: 0,
    rankingGatedParts: 0,
    replayFailures: 0,
    partsUnevaluated: 0,
    paletteSize: 0,
    engine: 'fine',
    ranking: {
      available: false, usable: false, malformed: false,
      decision: null, truncated: false, truncatedKnown: false,
      engine: null, rankedCount: 0,
    },
    limits: { ...LIMITS },
  };

  const finish = () => ({
    ok: errors.length === 0,
    errors: errors.slice(0, LIMITS.maxReasonCodes),
    warnings: warnings.slice(0, LIMITS.maxReasonCodes),
    stats,
    estimates: [],
    applied: 0,
    identityAccepted: false,
    format: STRUCTURE_COLOR_FORMAT,
    version: STRUCTURE_COLOR_VERSION,
    limitations: [...STRUCTURE_COLOR_LIMITATIONS],
  });

  if (!isPlainObject(model) || !Array.isArray(model.parts) || model.parts.length === 0) {
    sink.error('invalid-model', 'model 必须是含非空 parts 数组的对象');
    return finish();
  }
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts) || !Object.keys(catalog.parts).length) {
    sink.error('invalid-catalog', 'catalog 必须是含 parts 表的对象');
    return finish();
  }
  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog-parts', 'catalog.parts 表非法');
    return finish();
  }
  if (!Array.isArray(contexts)) {
    sink.error('invalid-contexts', 'contexts 必须是 { frame, registration } 数组');
    return finish();
  }
  stats.contexts = contexts.length;
  if (!Array.isArray(hypotheses)) {
    sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
    return finish();
  }
  stats.hypothesesReceived = hypotheses.length;

  const rankingInfo = inspectRanking(ranking);
  const rankingUncertain = rankingInfo.present
    && (!rankingInfo.truncatedKnown || !rankingInfo.engine);
  if (rankingInfo.present) {
    stats.ranking.available = true;
    stats.ranking.usable = rankingInfo.usable;
    stats.ranking.malformed = rankingInfo.malformed;
    stats.ranking.decision = rankingInfo.decision;
    stats.ranking.truncated = rankingInfo.truncated;
    stats.ranking.truncatedKnown = rankingInfo.truncatedKnown;
    stats.ranking.engine = rankingInfo.engine;
    stats.ranking.rankedCount = rankingInfo.ranked ? rankingInfo.ranked.length : 0;
    if (!rankingInfo.usable) {
      sink.warn('ranking-unavailable', 'ranking 形状残缺（缺 ranked[]、重复行或非对象），不据此给肯定色号');
    }
    if (!rankingInfo.truncatedKnown) {
      sink.warn('ranking-truncation-unknown', 'ranking 未披露截断状态，颜色提示封顶 low');
    }
    if (!rankingInfo.engine) {
      sink.warn('ranking-engine-unknown', 'ranking 未披露 engine，无法排除方盒回退，颜色提示封顶 low');
    }
    if (rankingInfo.truncated) {
      truncated = true;
      sink.warn('ranking-truncated', '排名结果标记为截断，颜色提示只作低置信复核');
    }
  }

  // prepareContexts validates frame/registration provenance and assigns
  // SHA + spherical-direction independence groups on the baseline model.
  const prep = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  const views = prep.prepared.filter((c) => c.usable === true).map((c) => {
    const rgba = c.photoMask && contexts[c.index]?.frame?.rgba;
    const rgbaValid = rgba instanceof Uint8Array && rgba.length >= c.w * c.h * 4;
    if (!rgbaValid) sink.warn('rgba-missing', '已登记视角缺少合法 RGBA，不参与颜色证据', { photoId: c.photoId });
    return { ...c, rgba, rgbaValid };
  });
  prepared = { views, catalogMap, catalogMapRaw: catalog.parts, independentViewGroups: prep.independentViewGroups };
  stats.usableViews = views.filter((v) => v.rgbaValid).length;
  stats.independentGroups = new Set(views.filter((v) => v.rgbaValid).map((v) => v.independenceGroup)).size;
  if (prep.duplicateShaViews > 0) {
    sink.warn('duplicate-photo-sha', `检测到 ${prep.duplicateShaViews} 个重复 SHA 视角，只计一票`);
  }
  if (!views.some((v) => v.rgbaValid)) {
    sink.warn('no-rgba-views', '没有可用的原始照片 RGBA，无法估色');
  }

  const palette = buildPalette(catalog.colors);
  stats.paletteSize = palette.length;
  if (palette.length < 2) sink.warn('palette-unavailable', 'catalog.colors 不足以区分颜色');

  let hypList = hypotheses.slice(0, LIMITS.maxHypotheses);
  if (hypotheses.length > hypList.length) {
    truncated = true;
    stats.omittedByBudget += hypotheses.length - hypList.length;
    sink.warn('hypotheses-budget-truncated', `候选数超过上限 ${LIMITS.maxHypotheses}，超出部分未估色`);
  }

  const estimates = [];
  const seenHyp = new Set();
  let partsDone = 0;
  let partsAttempted = 0;
  for (const hyp of hypList) {
    if (!isPlainObject(hyp) || typeof hyp.id !== 'string' || !hyp.id || seenHyp.has(hyp.id)) {
      sink.warn('invalid-hypothesis', '候选缺少合法唯一 id，跳过');
      truncated = true;
      continue;
    }
    seenHyp.add(hyp.id);
    const addParts = Array.isArray(hyp.addParts) ? hyp.addParts : [];
    if (!addParts.length) continue;
    if (addParts.length > LIMITS.maxPartsPerHypothesis) {
      truncated = true;
      stats.omittedByBudget += addParts.length - LIMITS.maxPartsPerHypothesis;
      sink.warn('parts-per-hypothesis-truncated', `候选 ${hyp.id} 新增件数超过上限`);
    }
    const useParts = addParts.slice(0, LIMITS.maxPartsPerHypothesis);
    if (partsDone + useParts.length > LIMITS.maxPartsTotal) {
      const room = Math.max(0, LIMITS.maxPartsTotal - partsDone);
      truncated = true;
      stats.omittedByBudget += useParts.length - room;
      sink.warn('parts-total-truncated', '新增件总数超过预算，超出部分未估色');
      if (room === 0) continue;
      useParts.length = room;
    }
    let replayed;
    const gateReasons = rankingGateReasons(hyp.id, rankingInfo);
    if (gateReasons.length) {
      stats.rankingGatedCandidates++;
      stats.rankingGatedParts += useParts.length;
      for (const ap of useParts) estimates.push(makeAbstainedEstimate(hyp, ap, gateReasons));
      partsDone += useParts.length;
      continue;
    }
    try {
      replayed = replayStructureHypothesis(model, hyp, catalog);
    } catch {
      sink.warn('replay-failed', `候选 ${hyp.id} 回放失败，跳过其颜色估计`, { trialId: hyp.id });
      stats.replayFailures++;
      for (const ap of useParts) {
        estimates.push(makeAbstainedEstimate(hyp, ap, ['replay-failed']));
      }
      partsDone += useParts.length;
      continue;
    }
    if (!replayed || !Array.isArray(replayed.parts)) {
      sink.warn('replay-invalid', `候选 ${hyp.id} 回放结果非法`, { trialId: hyp.id });
      stats.replayFailures++;
      for (const ap of useParts) {
        estimates.push(makeAbstainedEstimate(hyp, ap, ['replay-failed']));
      }
      partsDone += useParts.length;
      continue;
    }
    for (const ap of useParts) {
      if (!isPlainObject(ap)) continue;
      const result = estimatePart(hyp, ap, replayed, prepared, palette, sink);
      estimates.push(result);
      partsDone++;
      partsAttempted++;
      stats.viewsEvaluated += result.views.length;
      stats.samplesCollected += result.sampleCount;
    }
  }

  stats.hypothesesEvaluated = seenHyp.size;
  stats.partsEvaluated = partsAttempted;
  stats.partsUnevaluated = Math.max(0, estimates.length - partsAttempted);
  stats.estimatesReported = estimates.filter((e) => e.status === 'estimated').length;
  stats.estimatesAbstained = estimates.length - stats.estimatesReported;
  for (const est of estimates) {
    for (const code of est.reasons) {
      if (!BUDGET_REASON_CODES.has(code)) continue;
      truncated = true;
      stats.budgetFailures++;
      stats.budgetFailureCodes[code] = (stats.budgetFailureCodes[code] || 0) + 1;
    }
  }
  stats.truncated = truncated;
  if (truncated || rankingUncertain) {
    for (const est of estimates) {
      if (est.status !== 'estimated') continue;
      if (truncated && !est.reasons.includes('ranking-or-budget-truncated')) {
        est.reasons.push('ranking-or-budget-truncated');
      }
      if (rankingUncertain && !est.reasons.includes('ranking-metadata-incomplete')) {
        est.reasons.push('ranking-metadata-incomplete');
      }
      if (truncated || rankingUncertain) est.confidence = 'low';
    }
  }
  const report = finish();
  report.estimates = estimates;
  return report;
}

export default estimateStructureColors;
