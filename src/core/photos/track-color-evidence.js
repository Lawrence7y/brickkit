/**
 * Phase 50B color-evidence helpers (diagnostic only).
 *
 * Everything in this file operates on the *already validated* prepared contexts
 * produced by `prepareContexts` (repair/correction-evidence.js). Those contexts
 * carry a bit-for-bit verified projection ownership map (`baseOwners` +
 * `baseIds`), so photo pixels can be attributed to one concrete draft instance
 * without guessing from colour or from the baseline swatch.
 *
 * No raw image, path, buffer, truth, or baseline-colour answer is emitted.
 */

import { srgbToLab } from '../sample-color.js';
import { deltaE2000 } from '../local-appearance.js';

/** Fixed, disclosed diagnostic thresholds. Not tunable by callers. */
export const TRACK_COLOR_LIMITS = Object.freeze({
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
  maxReasonCodes: 12,
  maxPalette: 64,
  maxViewsPerPart: 24,
});

const L = TRACK_COLOR_LIMITS;
const round2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};
const round3 = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
};

/** Deterministic, opaque palette from catalog.colors; transparent swatches excluded. */
export function buildColorPalette(colors) {
  const out = [];
  if (!colors || typeof colors !== 'object' || Array.isArray(colors)) return out;
  for (const [key, entry] of Object.entries(colors)) {
    const id = Number(key);
    if (!Number.isInteger(id) || id < 0 || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.alpha != null && Number.isFinite(Number(entry.alpha)) && Number(entry.alpha) < 1) continue;
    if (entry.transparent === true) continue;
    const hex = typeof entry.hex === 'string' ? entry.hex.replace('#', '') : '';
    if (!/^[0-9a-fA-F]{6}$/.test(hex)) continue;
    const n = parseInt(hex, 16);
    const rgb = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    out.push({ color: id, rgb, lab: srgbToLab(rgb[0], rgb[1], rgb[2]) });
  }
  out.sort((a, b) => a.color - b.color);
  return out.slice(0, L.maxPalette);
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function channelMedian(values) {
  const s = values.slice().sort((a, b) => a - b);
  return quantileSorted(s, 0.5);
}

function channelStd(values, mean) {
  if (!values.length) return 0;
  let acc = 0;
  for (const v of values) acc += (v - mean) ** 2;
  return Math.sqrt(acc / values.length);
}

/**
 * Interior pixels of one target instance in one verified view.
 *
 * `owner === targetIndex` is the verified frontmost/unique owner from the
 * registration map. Background (-1), depth ties (-2), photo/model silhouette
 * boundaries, and pixels outside either foreground mask are discarded. The
 * remaining set is eroded so no edge/neighbour background pixel is sampled.
 */
export function collectTargetSamples(ctx, targetIndex) {
  const { w, h, photoMask, baseMask, photoBoundaryMask, baseBoundaryMask, baseOwners, rgba } = ctx;
  if (!rgba || rgba.length < w * h * 4) return { valid: new Uint8Array(w * h), occlusionRatio: 1, ownedRaw: 0 };
  let valid = new Uint8Array(w * h);
  let ownedRaw = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (photoMask[p] !== 1 || baseMask[p] !== 1) continue;
      if (photoBoundaryMask[p] || baseBoundaryMask[p]) continue;
      if (baseOwners[p] !== targetIndex) continue;
      if (rgba[p * 4 + 3] < L.minAlpha) continue;
      ownedRaw++;
      valid[p] = 1;
    }
  }
  for (let pass = 0; pass < L.edgeErosionPx; pass++) {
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
  const coverage = Number.isInteger(ctx.baseRaster?.coverage?.[targetIndex])
    ? ctx.baseRaster.coverage[targetIndex] : 0;
  const scale2 = Math.abs(ctx.warpStep?.scale ?? 1) ** 2;
  const projectedPhoto = coverage > 0 ? coverage * scale2 : 0;
  const occlusionRatio = projectedPhoto > 0
    ? Math.max(0, Math.min(1, 1 - ownedRaw / projectedPhoto))
    : 1;
  return { valid, occlusionRatio, ownedRaw };
}

/** Robust Lab/RGB statistic for one view's interior pixels. */
export function summarizeSamples(rgbs) {
  const n = rgbs.length;
  if (!n) return null;
  const labs = rgbs.map(([r, g, b]) => srgbToLab(r, g, b));
  const medRgb = [0, 1, 2].map((c) => channelMedian(rgbs.map((v) => v[c])));
  const medLab = [0, 1, 2].map((c) => channelMedian(labs.map((v) => v[c])));

  let clipped = 0;
  let shadow = 0;
  for (let i = 0; i < n; i++) {
    const [r, g, b] = rgbs[i];
    if (r >= L.clippedWhiteRgb && g >= L.clippedWhiteRgb && b >= L.clippedWhiteRgb) clipped++;
    if (labs[i][0] < L.deepShadowL) shadow++;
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
    const [ll, a, bb] = labs[i];
    const C = Math.hypot(a, bb);
    const glare = (r >= L.clippedWhiteRgb && g >= L.clippedWhiteRgb && b >= L.clippedWhiteRgb)
      || (medC > 15 && ll > hi && ll > 82 && C < 0.6 * medC);
    const dark = ll < L.deepShadowL || (medLab[0] > 30 && ll < lo && ll < 18 && C < 12);
    outliers.push(glare || dark);
  }
  const outlierCount = outliers.filter(Boolean).length;
  const trim = outlierCount > 0 && outlierCount / n < L.outlierTrimMaxRatio;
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
    const d = deltaE2000(v, lab, { kL: L.illuminationKL });
    if (d <= L.clusterRadiusDE) { primary++; spreadSum += d; }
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

function exposureAliasFor(stat, palette, nominalColor, nominalDE) {
  if (!Number.isFinite(nominalDE) || nominalDE <= L.exposureNominalExactDE) return null;
  const obs = stat.medianRgb;
  let alt = null;
  for (const p of palette) {
    const denom = p.rgb.reduce((s, v) => s + v * v, 0);
    const raw = denom > 9
      ? (obs[0] * p.rgb[0] + obs[1] * p.rgb[1] + obs[2] * p.rgb[2]) / denom
      : 1;
    const k = Math.max(L.exposureMinScale, Math.min(L.exposureMaxScale, raw));
    if (Math.abs(k - 1) < L.exposureMinDeviation) continue;
    const scaled = p.rgb.map((v) => Math.max(0, Math.min(255, Math.round(v * k))));
    const dE = deltaE2000(stat.medianLab, srgbToLab(scaled[0], scaled[1], scaled[2]), { kL: L.illuminationKL });
    if (!alt || dE < alt.deltaE || (dE === alt.deltaE && p.color < alt.color)) {
      alt = { color: p.color, scale: round2(k), deltaE: round2(dE) };
    }
  }
  if (alt && alt.color !== nominalColor && alt.deltaE + L.exposureAliasMinImprovement < nominalDE) return alt;
  return null;
}

/** Map one robust view statistic to the nearest catalogue colour, or abstain. */
export function evaluateViewColor(stat, palette, reasons) {
  if (!stat) { reasons.push('no-interior-samples'); return null; }
  if (stat.clippedRatio >= L.artifactRatio) { reasons.push('highlight-glare'); return null; }
  if (stat.shadowRatio >= L.artifactRatio) { reasons.push('deep-shadow'); return null; }
  if (stat.medianLab[0] < L.deepShadowL) { reasons.push('deep-shadow'); return null; }
  if (stat.medianRgb.every((v) => v >= L.clippedWhiteRgb)) { reasons.push('highlight-glare'); return null; }
  if (stat.channelStd.every((v) => v < L.nearZeroChannelStd)) {
    reasons.push('single-color-placeholder');
    return null;
  }
  if (stat.primaryShare < L.primaryShareMin) { reasons.push('mixed-sample'); return null; }
  if (stat.spread > L.clusterSpreadMax) { reasons.push('high-color-dispersion'); return null; }
  if (palette.length < 2) { reasons.push('palette-unavailable'); return null; }

  const scored = palette.map((p) => ({
    color: p.color,
    deltaE: deltaE2000(stat.medianLab, p.lab, { kL: L.illuminationKL }),
  })).sort((a, b) => (a.deltaE - b.deltaE) || (a.color - b.color));
  const best = scored[0];
  const second = scored[1] || null;
  const gap = second ? second.deltaE - best.deltaE : 99;
  const lowChroma = stat.chroma < L.lowChroma;
  const okDE = lowChroma ? best.deltaE <= L.lowChromaMaxDE : best.deltaE <= L.maxBestDE;
  const okGap = lowChroma ? gap >= L.lowChromaMinGap : gap >= L.minRunnerGap;
  if (!okDE) { reasons.push(lowChroma ? 'low-saturation-distance' : 'color-distance-too-large'); return null; }
  if (!okGap) { reasons.push('near-color-ambiguous'); return null; }
  const exposureAlias = exposureAliasFor(stat, palette, best.color, best.deltaE);
  if (exposureAlias) reasons.push('exposure-alias-ambiguous');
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

export function uniqueReasons(list, limit = L.maxReasonCodes) {
  return [...new Set(list.filter((v) => typeof v === 'string' && v))].slice(0, limit);
}

/** Compact, JSON-only per-view diagnostic row (no image, buffer, path, or truth). */
export function makeViewRow(ctx, samples, evaluated, stat, reasons, occlusionRatio) {
  const row = {
    photoId: ctx.photoId,
    sha256: ctx.sha256,
    independenceGroup: ctx.independenceGroup ?? null,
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
    reasons: uniqueReasons(reasons),
    occlusionRatio: round3(occlusionRatio),
  };
  if (stat && !evaluated) {
    row.observed = { medianRgb: stat.medianRgb, medianLab: stat.medianLab, channelStd: stat.channelStd };
  }
  return row;
}

/**
 * Conservative protection snapshot. Explicit model/part locks and structural
 * membership are treated as "do not propose a colour change".
 */
export function snapshotProtectionReasons(model) {
  const out = new Map();
  const add = (id, reason) => {
    if (typeof id !== 'string' || !id) return;
    if (!out.has(id)) out.set(id, new Set());
    out.get(id).add(reason);
    if (out.get(id).size > 4) {
      const keep = [...out.get(id)].slice(0, 4);
      out.set(id, new Set(keep));
    }
  };
  const idList = (value) => (Array.isArray(value) ? value : []).filter((v) => typeof v === 'string' && v);
  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) add(id, `模型级 ${field}`);
    }
  }
  for (const name of ['modules', 'mechanisms', 'subassemblies']) {
    for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      for (const id of [...idList(item.parts), ...idList([item.anchor])]) add(id, `${name} 成员/锚点`);
    }
  }
  for (const name of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      for (const id of [...idList(item.part), ...idList(item.parts), ...idList(item.on)]) add(id, `${name} 声明件`);
      for (const ins of Array.isArray(item.insertions) ? item.insertions : []) add(ins?.part, `${name} 插入件`);
    }
  }
  for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!link || typeof link !== 'object' || Array.isArray(link)) continue;
    add(link.a, 'illegalLinks 声明件');
    add(link.b, 'illegalLinks 声明件');
  }
  for (const part of Array.isArray(model?.parts) ? model.parts : []) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const pid = typeof part.id === 'string' ? part.id : null;
    if (!pid) continue;
    for (const field of ['locked', 'manualLock', 'userLocked', 'lock', 'frozen', 'protected', 'userConfirmed']) {
      if (part[field] === true) add(pid, `零件 ${field}:true`);
    }
    if (part.status === 'confirmed') add(pid, 'status:confirmed');
    for (const field of ['confirmedBy', 'lockedBy', 'lockReason']) {
      if (typeof part[field] === 'string' && part[field]) add(pid, `${field} 声明`);
    }
    if (typeof part.mount === 'string' && part.mount) {
      add(pid, '挂接件 mount');
      add(part.mount, '挂接父件');
    }
    if (part.subassembly !== undefined && part.subassembly !== null && part.subassembly !== '') {
      add(pid, '子组件成员');
    }
  }
  const frozen = new Map();
  for (const [id, set] of out) frozen.set(id, [...set].sort());
  return frozen;
}
