/**
 * @fileoverview Phase 35 Task B: One-view visible-part localization & robust per-instance photo color diagnosis.
 *
 * Consumes a single validated photo `frame` and A's already-warped `registration` owner map
 * in raw photo pixel coordinates (`x` right, `y` down). Never performs a second camera transform,
 * never mutates inputs, never returns dense buffers, and never promotes appearance consistency
 * to part identity (`identityAccepted: false`).
 *
 * Thresholds & design rationale:
 *   - Spatial localization & interior sampling:
 *     - `MIN_OWNER_PIXELS = 4`: Minimum visible foreground unique-owner pixels (`owners === idx && mask === 1`)
 *       to emit a detected observation marker; smaller fragments are dominated by warp discretization.
 *     - Adaptive erosion (`ERODE_PREF_RADIUS = 2` if a `>= 16`-px patch survives, else `ERODE_MIN_RADIUS = 1`):
 *       Strips outer silhouette boundary uncertainty, neighbor-part seams, internal holes, and `-2` ties
 *       so `sampleRectNorm` is provably interior (every pixel inside it is uniquely owned and inside `mask`).
 *     - `MIN_SAMPLE_SIDE = 2`, `MIN_SAMPLE_PIXELS = 9` (preferring `min(w, h) >= 3`):
 *       Excludes 1-px/2-px/3-px edge-only strips while preserving the observation marker (`rectNorm` kept,
 *       `sampleRectNorm: null`, `colorVerdict: 'unknown'`).
 *   - Robust Lab / CIEDE2000 color diagnostics (aligned with `local-appearance.js`):
 *     - `ILLUM_KL = 1.5`: Illumination-tolerant CIEDE2000 lightness weight; absorbs moderate exposure/shading
 *       shifts while keeping White (15) / LBG (71) / DBG (72) / Black (0) cleanly separated (`dE >= 12.9`).
 *     - `CLIPPED_WHITE_RGB = 252` (`>= 40%` pixels or median): Rejects blown-out highlight glare without
 *       rejecting LEGO White (`#F4F4F4`, RGB 244).
 *     - `DEEP_SHADOW_L = 13` (`>= 40%` pixels or mode `L* < 13`): Rejects crushed shadow pixels darker than
 *       every opaque LEGO swatch (Dark Brown #308 has `L* ≈ 14.7`, Black #0 has `L* ≈ 16.2`) so shadow
 *       darkness is never misreported as a color mismatch.
 *     - Minority outlier trim (`< 25%` IQR specular glints / seam crevices) + deterministic coarse-bin
 *       mean-shift mode (`clusterRadius = 13` in `dE(kL=1.5)`):
 *       Requires `PRIMARY_SHARE_MIN = 0.58`, `CLUSTER_SPREAD_MAX = 12`, and no competing secondary mode
 *       (`SECONDARY_SHARE_MAX = 0.25`, `MODE_SEPARATION_MIN = 14`), rejecting mixed/multimodal patches.
 *     - Verdict bands (in `CIEDE2000`, `kL = 1.5`):
 *       - `consistent`: expected color is rank 1 and (`dE <= 3.5` OR (`dE <= 10.5` && margin to #2 `>= 2.5`)).
 *       - `mismatch`: (`dE >= 12.0` && margin over #1 `>= 6.0` && best `dE <= 14.0`) OR (`dE >= 22.0` && margin `>= 6.0`,
 *         or rank 1 in minimal catalog with `dE >= 22.0`).
 *       - `unknown`: abstains on borderline/ambiguous distances, transparent catalog colors (`alpha < 1`),
 *         transparent RGBA samples, glare, shadow, mixed samples, or edge-only/too-small patches.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { srgbToLab } from '../sample-color.js';
import { deltaE2000 } from '../local-appearance.js';
import { hexToRgb } from '../audit/color-availability.js';

export const LOCATE_VISIBLE_FORMAT = 'brickkit-locate-visible/1';

const ALLOWED_FRAME_KINDS = new Set(['exterior', 'top', 'bottom']);
const HEX64_LOWER = /^[0-9a-f]{64}$/;
const MAX_FRAME_DIM = 2048;
const MAX_FRAME_PIXELS = 4194304;

// Spatial & sampling thresholds
const MIN_OWNER_PIXELS = 4;
const ERODE_PREF_RADIUS = 2;
const ERODE_PREF_MIN_PIXELS = 16;
const ERODE_MIN_RADIUS = 1;
const MIN_SAMPLE_SIDE = 2;
const MIN_SAMPLE_PIXELS = 9;

// Colorimetry & robust statistics thresholds (CIEDE2000 with kL = 1.5)
const ILLUM_KL = 1.5;
const CLIPPED_WHITE_RGB = 252;
const DEEP_SHADOW_L = 13;
const ARTIFACT_REJECT_RATIO = 0.40;
const OUTLIER_TRIM_MAX_RATIO = 0.25;
const CLUSTER_RADIUS_DE = 13;
const PRIMARY_SHARE_MIN = 0.58;
const SECONDARY_SHARE_MAX = 0.25;
const MODE_SEPARATION_MIN = 14;
const CLUSTER_SPREAD_MAX = 12;

const EXACT_MATCH_DE = 3.5;
const MATCH_MAX_DE = 10.5;
const MATCH_MIN_MARGIN = 2.5;
const MISMATCH_MIN_DE = 12.0;
const MISMATCH_MIN_MARGIN = 6.0;
const MISMATCH_ALT_MAX_DE = 14.0;
const MISMATCH_EXTREME_DE = 22.0;

export const LOCATE_VISIBLE_THRESHOLDS = Object.freeze({
  minOwnerPixels: MIN_OWNER_PIXELS,
  erodePreferredRadius: ERODE_PREF_RADIUS,
  erodePreferredMinPixels: ERODE_PREF_MIN_PIXELS,
  erodeMinRadius: ERODE_MIN_RADIUS,
  minSampleSide: MIN_SAMPLE_SIDE,
  minSamplePixels: MIN_SAMPLE_PIXELS,
  ciede2000KL: ILLUM_KL,
  clippedWhiteRgb: CLIPPED_WHITE_RGB,
  deepShadowL: DEEP_SHADOW_L,
  artifactRejectRatio: ARTIFACT_REJECT_RATIO,
  primaryShareMin: PRIMARY_SHARE_MIN,
  secondaryShareMax: SECONDARY_SHARE_MAX,
  modeSeparationMin: MODE_SEPARATION_MIN,
  clusterSpreadMax: CLUSTER_SPREAD_MAX,
  exactMatchDe: EXACT_MATCH_DE,
  matchMaxDe: MATCH_MAX_DE,
  matchMinMargin: MATCH_MIN_MARGIN,
  mismatchMinDe: MISMATCH_MIN_DE,
  mismatchMinMargin: MISMATCH_MIN_MARGIN,
  mismatchAltMaxDe: MISMATCH_ALT_MAX_DE,
  mismatchExtremeDe: MISMATCH_EXTREME_DE,
});

let cachedDefaultColors = null;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function round4(v) {
  return Math.round(v * 10000) / 10000;
}

function round6(v) {
  return Math.round(v * 1000000) / 1000000;
}

function rgbToHex(rgb) {
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function quantileSorted(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function medianValues(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  return quantileSorted(sorted, 0.5);
}

function loadDefaultColorMap() {
  if (!cachedDefaultColors) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'catalog', 'colors.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    cachedDefaultColors = raw.colors || raw || {};
  }
  return cachedDefaultColors;
}

function buildColorIndex(colorsObj) {
  const byId = new Map();
  if (!isPlainObject(colorsObj)) return byId;
  for (const [idStr, entry] of Object.entries(colorsObj)) {
    const id = Number(idStr);
    if (!Number.isFinite(id) || !isPlainObject(entry)) continue;
    const rgb = Array.isArray(entry.rgb) && entry.rgb.length === 3
      ? entry.rgb.map((v) => Math.max(0, Math.min(255, Math.round(Number(v)))))
      : hexToRgb(entry.hex);
    if (!rgb || rgb.some((v) => !Number.isFinite(v))) continue;
    const alpha = entry.alpha != null && Number.isFinite(Number(entry.alpha)) ? Number(entry.alpha) : 1;
    const transparent = entry.transparent === true || alpha < 1;
    byId.set(id, {
      color: id,
      hex: typeof entry.hex === 'string' && entry.hex.trim() ? entry.hex.trim().toUpperCase() : rgbToHex(rgb),
      rgb,
      lab: srgbToLab(rgb[0], rgb[1], rgb[2]),
      alpha,
      transparent,
    });
  }
  return byId;
}

function normalizeRectNorm(x0, y0, rw, rh, w, h) {
  const rx = Math.max(0, Math.min(1, round6(x0 / w)));
  const ry = Math.max(0, Math.min(1, round6(y0 / h)));
  const rWidth = Math.min(round6(1 - rx), Math.max(round6(1 / w), round6(rw / w)));
  const rHeight = Math.min(round6(1 - ry), Math.max(round6(1 / h), round6(rh / h)));
  return [rx, ry, rWidth, rHeight];
}

function pushIssue(list, code, msg, extra = {}) {
  const issue = { code, msg };
  if (extra.photoId !== undefined) issue.photoId = extra.photoId;
  if (extra.partId !== undefined) issue.partId = extra.partId;
  list.push(issue);
}

function buildEmptyStats({
  photoId = null,
  sha256 = null,
  kind = null,
  w = null,
  h = null,
  modelParts = 0,
  registeredIds = 0,
  maskForegroundPixels = 0,
  skippedReason = null,
} = {}) {
  return {
    format: LOCATE_VISIBLE_FORMAT,
    photoId,
    sha256,
    kind,
    w,
    h,
    modelParts,
    registeredIds,
    maskForegroundPixels,
    detectedParts: 0,
    scorableColorParts: 0,
    skippedParts: 0,
    skippedReason,
    colorVerdicts: { consistent: 0, mismatch: 0, unknown: 0 },
    thresholds: LOCATE_VISIBLE_THRESHOLDS,
  };
}

/**
 * Deterministic Lab mode finder (coarse 3D Lab histogram seed + Gaussian mean-shift + median refinement).
 */
function findDominantLabMode(labList, rgbList = null, { binSize = 10, kernelRadius = 12, clusterRadius = CLUSTER_RADIUS_DE } = {}) {
  const n = labList.length;
  if (!n) return null;

  const bins = new Map();
  for (let i = 0; i < n; i++) {
    const [L, a, b] = labList[i];
    const key = `${Math.floor(L / binSize)},${Math.floor(a / binSize)},${Math.floor(b / binSize)}`;
    let bucket = bins.get(key);
    if (!bucket) {
      bucket = { count: 0, sL: 0, sa: 0, sb: 0, key };
      bins.set(key, bucket);
    }
    bucket.count++;
    bucket.sL += L;
    bucket.sa += a;
    bucket.sb += b;
  }

  let bestBucket = null;
  for (const bucket of bins.values()) {
    if (
      !bestBucket
      || bucket.count > bestBucket.count
      || (bucket.count === bestBucket.count && bucket.key < bestBucket.key)
    ) {
      bestBucket = bucket;
    }
  }

  let mL = bestBucket.sL / bestBucket.count;
  let ma = bestBucket.sa / bestBucket.count;
  let mb = bestBucket.sb / bestBucket.count;

  const r2 = kernelRadius * kernelRadius;
  const twoSigma2 = 2 * (kernelRadius * 0.6) ** 2;
  for (let iter = 0; iter < 5; iter++) {
    let wSum = 0;
    let nL = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < n; i++) {
      const [L, a, b] = labList[i];
      const dL = (L - mL) / ILLUM_KL;
      const da = a - ma;
      const db = b - mb;
      const dist2 = dL * dL + da * da + db * db;
      if (dist2 <= r2) {
        const w = Math.exp(-dist2 / twoSigma2);
        wSum += w;
        nL += w * L;
        na += w * a;
        nb += w * b;
      }
    }
    if (wSum <= 0) break;
    const nextL = nL / wSum;
    const nextA = na / wSum;
    const nextB = nb / wSum;
    const shift = Math.hypot(nextL - mL, nextA - ma, nextB - mb);
    mL = nextL;
    ma = nextA;
    mb = nextB;
    if (shift < 0.2) break;
  }

  const seed = [mL, ma, mb];
  const memberIndices = [];
  const cL = [];
  const cA = [];
  const cB = [];
  const cR = [];
  const cG = [];
  const cBl = [];
  for (let i = 0; i < n; i++) {
    if (deltaE2000(labList[i], seed, { kL: ILLUM_KL }) <= clusterRadius) {
      memberIndices.push(i);
      cL.push(labList[i][0]);
      cA.push(labList[i][1]);
      cB.push(labList[i][2]);
      if (rgbList) {
        cR.push(rgbList[i][0]);
        cG.push(rgbList[i][1]);
        cBl.push(rgbList[i][2]);
      }
    }
  }

  if (!memberIndices.length) {
    return {
      lab: [medianValues(labList.map((p) => p[0])), medianValues(labList.map((p) => p[1])), medianValues(labList.map((p) => p[2]))],
      rgb: rgbList
        ? [Math.round(medianValues(rgbList.map((p) => p[0]))), Math.round(medianValues(rgbList.map((p) => p[1]))), Math.round(medianValues(rgbList.map((p) => p[2])))]
        : null,
      memberIndices: [0],
      spread: 0,
    };
  }

  const medLab = [medianValues(cL), medianValues(cA), medianValues(cB)];
  const medRgb = rgbList
    ? [Math.round(medianValues(cR)), Math.round(medianValues(cG)), Math.round(medianValues(cBl))]
    : null;

  let spreadSum = 0;
  for (const idx of memberIndices) {
    spreadSum += deltaE2000(labList[idx], medLab, { kL: ILLUM_KL });
  }
  return {
    lab: medLab,
    rgb: medRgb,
    memberIndices,
    spread: spreadSum / memberIndices.length,
  };
}

/**
 * Find the largest axis-aligned rectangle inside an eroded core of `ownerIdx`.
 * Every pixel inside the returned rectangle has `owners === ownerIdx && mask === 1`
 * across a `(2*radius + 1) x (2*radius + 1)` window, preventing leakage across
 * silhouette edges, neighbor seams, ties (-2), and internal holes.
 */
function findInteriorSampleRect(owners, mask, w, h, ownerIdx, box, radius, minPixels) {
  const bw = box.maxX - box.minX + 1;
  const bh = box.maxY - box.minY + 1;
  if (bw < 2 * radius + MIN_SAMPLE_SIDE || bh < 2 * radius + MIN_SAMPLE_SIDE) return null;

  const heights = new Int32Array(bw);
  const stackIdx = new Int32Array(bw + 1);
  let best = null;

  const considerRect = (x0, y0, rw, rh) => {
    if (rw < MIN_SAMPLE_SIDE || rh < MIN_SAMPLE_SIDE) return;
    const area = rw * rh;
    if (area < minPixels) return;
    const minSide = Math.min(rw, rh);
    const tier = minSide >= 3 ? 1 : 0;
    if (!best) {
      best = { x: box.minX + x0, y: box.minY + y0, w: rw, h: rh, area, minSide, tier };
      return;
    }
    if (
      tier > best.tier
      || (tier === best.tier && (
        area > best.area
        || (area === best.area && (
          minSide > best.minSide
          || (minSide === best.minSide && (
            (box.minY + y0) < best.y
            || ((box.minY + y0) === best.y && (box.minX + x0) < best.x)
          ))
        ))
      ))
    ) {
      best = { x: box.minX + x0, y: box.minY + y0, w: rw, h: rh, area, minSide, tier };
    }
  };

  for (let ly = 0; ly < bh; ly++) {
    const gy = box.minY + ly;
    for (let lx = 0; lx < bw; lx++) {
      const gx = box.minX + lx;
      let safe = true;
      if (gx - radius < 0 || gx + radius >= w || gy - radius < 0 || gy + radius >= h) {
        safe = false;
      } else {
        for (let dy = -radius; dy <= radius && safe; dy++) {
          const row = (gy + dy) * w;
          for (let dx = -radius; dx <= radius; dx++) {
            const p = row + gx + dx;
            if (owners[p] !== ownerIdx || mask[p] !== 1) {
              safe = false;
              break;
            }
          }
        }
      }
      heights[lx] = safe ? heights[lx] + 1 : 0;
    }

    let top = 0;
    for (let lx = 0; lx <= bw; lx++) {
      const curH = lx < bw ? heights[lx] : 0;
      while (top > 0 && heights[stackIdx[top - 1]] > curH) {
        const rh = heights[stackIdx[--top]];
        const left = top > 0 ? stackIdx[top - 1] + 1 : 0;
        const rw = lx - left;
        considerRect(left, ly - rh + 1, rw, rh);
      }
      stackIdx[top++] = lx;
    }
  }

  return best;
}

function selectSafeSampleRect(owners, mask, w, h, ownerIdx, box) {
  const pref = findInteriorSampleRect(owners, mask, w, h, ownerIdx, box, ERODE_PREF_RADIUS, ERODE_PREF_MIN_PIXELS);
  if (pref) return { rect: pref, radiusUsed: ERODE_PREF_RADIUS };
  const fallback = findInteriorSampleRect(owners, mask, w, h, ownerIdx, box, ERODE_MIN_RADIUS, MIN_SAMPLE_PIXELS);
  if (fallback) return { rect: fallback, radiusUsed: ERODE_MIN_RADIUS };
  return { rect: null, radiusUsed: null };
}

function classifyNonScorableInteriorReason(owners, mask, w, h, ownerIdx, box) {
  const bw = box.maxX - box.minX + 1;
  const bh = box.maxY - box.minY + 1;
  let coreCount = 0;
  for (let ly = 0; ly < bh; ly++) {
    const gy = box.minY + ly;
    if (gy - 1 < 0 || gy + 1 >= h) continue;
    for (let lx = 0; lx < bw; lx++) {
      const gx = box.minX + lx;
      if (gx - 1 < 0 || gx + 1 >= w) continue;
      let safe = true;
      for (let dy = -1; dy <= 1 && safe; dy++) {
        const row = (gy + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          const p = row + gx + dx;
          if (owners[p] !== ownerIdx || mask[p] !== 1) {
            safe = false;
            break;
          }
        }
      }
      if (safe) coreCount++;
    }
  }
  return coreCount === 0 ? 'edge-only-sample' : 'insufficient-sample-pixels';
}

function diagnosePatchColor(rgba, w, sampleRect, expectedColorEntry, colorIndex) {
  const total = sampleRect.w * sampleRect.h;
  const labs = [];
  const rgbs = [];
  let clippedWhiteCount = 0;
  let deepShadowCount = 0;

  for (let dy = 0; dy < sampleRect.h; dy++) {
    const rowOffset = (sampleRect.y + dy) * w;
    for (let dx = 0; dx < sampleRect.w; dx++) {
      const p = (rowOffset + sampleRect.x + dx) * 4;
      if (rgba[p + 3] < 128) continue;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const lab = srgbToLab(r, g, b);
      labs.push(lab);
      rgbs.push([r, g, b]);
      if (r >= CLIPPED_WHITE_RGB && g >= CLIPPED_WHITE_RGB && b >= CLIPPED_WHITE_RGB) clippedWhiteCount++;
      if (lab[0] < DEEP_SHADOW_L) deepShadowCount++;
    }
  }

  if (labs.length < MIN_SAMPLE_PIXELS || labs.length / total < 0.5) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['transparent-rgba-sample'] };
  }

  if (expectedColorEntry && expectedColorEntry.transparent) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['transparent-surface'] };
  }

  if (clippedWhiteCount / labs.length >= ARTIFACT_REJECT_RATIO) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['highlight-glare'] };
  }
  if (deepShadowCount / labs.length >= ARTIFACT_REJECT_RATIO) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['deep-shadow'] };
  }

  const Ls = labs.map((p) => p[0]).sort((a, b) => a - b);
  const Cs = labs.map((p) => Math.hypot(p[1], p[2])).sort((a, b) => a - b);
  const q25L = quantileSorted(Ls, 0.25);
  const medL = quantileSorted(Ls, 0.5);
  const q75L = quantileSorted(Ls, 0.75);
  const medC = quantileSorted(Cs, 0.5);
  const effIqrL = Math.max(q75L - q25L, 6);
  const hiThresh = q75L + 1.5 * effIqrL;
  const loThresh = q25L - 1.5 * effIqrL;

  const outlierMask = new Uint8Array(labs.length);
  let outlierCount = 0;
  for (let i = 0; i < labs.length; i++) {
    const [L, a, b] = labs[i];
    const [r, g, bl] = rgbs[i];
    const C = Math.hypot(a, b);
    const isSpecular = (r >= CLIPPED_WHITE_RGB && g >= CLIPPED_WHITE_RGB && bl >= CLIPPED_WHITE_RGB)
      || (medC > 15 && L > hiThresh && L > 82 && C < 0.6 * medC);
    const isShadow = L < DEEP_SHADOW_L || (medL > 30 && L < loThresh && L < 18 && C < 12);
    if (isSpecular || isShadow) {
      outlierMask[i] = 1;
      outlierCount++;
    }
  }

  const applyOutlierTrim = outlierCount > 0 && outlierCount / labs.length < OUTLIER_TRIM_MAX_RATIO;
  const activeLabs = [];
  const activeRgbs = [];
  for (let i = 0; i < labs.length; i++) {
    if (applyOutlierTrim && outlierMask[i]) continue;
    activeLabs.push(labs[i]);
    activeRgbs.push(rgbs[i]);
  }

  const mode1 = findDominantLabMode(activeLabs, activeRgbs);
  const observedLab = mode1.lab;
  const observedRgb = mode1.rgb;

  let primaryCount = 0;
  let primarySpreadSum = 0;
  const residualLabs = [];
  for (let i = 0; i < labs.length; i++) {
    const d = deltaE2000(labs[i], observedLab, { kL: ILLUM_KL });
    if (d <= CLUSTER_RADIUS_DE) {
      primaryCount++;
      primarySpreadSum += d;
    } else if (!(applyOutlierTrim && outlierMask[i])) {
      residualLabs.push(labs[i]);
    }
  }

  const primaryShare = primaryCount / labs.length;
  const clusterSpread = primaryCount ? primarySpreadSum / primaryCount : 99;

  let isMultimodal = false;
  if (residualLabs.length >= 4) {
    const mode2 = findDominantLabMode(residualLabs);
    const secondaryShare = mode2.memberIndices.length / labs.length;
    const modeSeparation = deltaE2000(observedLab, mode2.lab, { kL: ILLUM_KL });
    if (secondaryShare >= SECONDARY_SHARE_MAX && modeSeparation >= MODE_SEPARATION_MIN) {
      isMultimodal = true;
    }
  }

  if (observedLab[0] < DEEP_SHADOW_L) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['deep-shadow'] };
  }
  if (observedRgb[0] >= CLIPPED_WHITE_RGB && observedRgb[1] >= CLIPPED_WHITE_RGB && observedRgb[2] >= CLIPPED_WHITE_RGB) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['highlight-glare'] };
  }
  if (isMultimodal || primaryShare < PRIMARY_SHARE_MIN) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['mixed-sample'] };
  }
  if (clusterSpread > CLUSTER_SPREAD_MAX) {
    return { colorVerdict: 'unknown', observedHex: null, deltaE: null, reasons: ['high-color-dispersion'] };
  }

  const observedHex = rgbToHex(observedRgb);
  if (!expectedColorEntry) {
    return { colorVerdict: 'unknown', observedHex, deltaE: null, reasons: ['catalog-color-unavailable'] };
  }

  const dExpected = deltaE2000(observedLab, expectedColorEntry.lab, { kL: ILLUM_KL });
  const scored = [];
  for (const entry of colorIndex.values()) {
    if (entry.transparent && entry.color !== expectedColorEntry.color) continue;
    const d = entry.color === expectedColorEntry.color
      ? dExpected
      : deltaE2000(observedLab, entry.lab, { kL: ILLUM_KL });
    scored.push({ color: entry.color, dE: d });
  }
  scored.sort((a, b) => (a.dE - b.dE) || (a.color - b.color));

  const best = scored[0] || null;
  const second = scored[1] || null;
  const reasons = [];
  let colorVerdict = 'unknown';

  if (best && best.color === expectedColorEntry.color) {
    const marginToSecond = second ? second.dE - dExpected : Infinity;
    if (dExpected <= EXACT_MATCH_DE || (dExpected <= MATCH_MAX_DE && marginToSecond >= MATCH_MIN_MARGIN)) {
      colorVerdict = 'consistent';
    } else if (dExpected <= MATCH_MAX_DE) {
      reasons.push('ambiguous-color-match');
    } else if (dExpected >= MISMATCH_EXTREME_DE) {
      colorVerdict = 'mismatch';
      reasons.push('color-mismatch');
    } else {
      reasons.push('borderline-color-distance');
    }
  } else {
    const dBest = best ? best.dE : Infinity;
    const marginOverBest = dExpected - dBest;
    const clearAltMismatch = dExpected >= MISMATCH_MIN_DE
      && marginOverBest >= MISMATCH_MIN_MARGIN
      && dBest <= MISMATCH_ALT_MAX_DE;
    const extremeMismatch = dExpected >= MISMATCH_EXTREME_DE
      && marginOverBest >= MISMATCH_MIN_MARGIN;
    if (clearAltMismatch || extremeMismatch) {
      colorVerdict = 'mismatch';
      reasons.push('color-mismatch');
    } else {
      reasons.push(dExpected <= MATCH_MAX_DE ? 'ambiguous-color-match' : 'borderline-color-distance');
    }
  }

  return {
    colorVerdict,
    observedHex,
    deltaE: round2(dExpected),
    reasons,
  };
}

/**
 * Localize registered unique-owner parts within one validated photo view and run
 * robust interior color diagnostics without mutating inputs or returning dense buffers.
 *
 * @param {object} model
 * @param {object|null|undefined} catalog
 * @param {object} frame
 * @param {object} registration
 * @returns {{ ok: boolean, errors: Array<object>, warnings: Array<object>, stats: object, observations: Array<object> }}
 */
export function locateVisibleParts(model, catalog, frame, registration) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(model) || !Array.isArray(model.parts)) {
    pushIssue(errors, 'invalid-model', 'model must be an object containing a parts array.');
  }

  if (catalog !== undefined && catalog !== null && !isPlainObject(catalog)) {
    pushIssue(errors, 'invalid-catalog', 'catalog must be an object when provided.');
  } else if (catalog && catalog.colors !== undefined && catalog.colors !== null && !isPlainObject(catalog.colors)) {
    pushIssue(errors, 'invalid-catalog', 'catalog.colors must be an object when provided.');
  }

  if (!isPlainObject(frame)) {
    pushIssue(errors, 'invalid-frame', 'frame must be an object.');
  }
  if (!isPlainObject(registration)) {
    pushIssue(errors, 'invalid-registration', 'registration must be an object.');
  }

  const photoId = isPlainObject(frame) && typeof frame.photoId === 'string' && frame.photoId.trim()
    ? frame.photoId.trim()
    : null;
  if (isPlainObject(frame) && !photoId) {
    pushIssue(errors, 'invalid-photo-id', 'frame.photoId must be a non-empty string.');
  }

  const sha256 = isPlainObject(frame) && typeof frame.sha256 === 'string' && HEX64_LOWER.test(frame.sha256)
    ? frame.sha256
    : null;
  if (isPlainObject(frame) && !sha256) {
    pushIssue(errors, 'invalid-sha256', 'frame.sha256 must be a lowercase 64-character hex digest.', { photoId: photoId ?? undefined });
  }

  const kind = isPlainObject(frame) && typeof frame.kind === 'string' ? frame.kind : null;
  if (isPlainObject(frame) && (!kind || !ALLOWED_FRAME_KINDS.has(kind))) {
    pushIssue(
      errors,
      'unsupported-photo-kind',
      `frame.kind "${kind ?? '(missing)'}" is not allowed; expected exterior, top, or bottom.`,
      { photoId: photoId ?? undefined },
    );
  }

  const w = isPlainObject(frame) ? frame.w : null;
  const h = isPlainObject(frame) ? frame.h : null;
  const validDims = Number.isInteger(w) && Number.isInteger(h)
    && w >= 1 && h >= 1 && w <= MAX_FRAME_DIM && h <= MAX_FRAME_DIM
    && w * h <= MAX_FRAME_PIXELS;
  if (isPlainObject(frame) && !validDims) {
    pushIssue(errors, 'invalid-frame-dimensions', `frame dimensions must be integers in [1, ${MAX_FRAME_DIM}] with w*h <= ${MAX_FRAME_PIXELS}.`, { photoId: photoId ?? undefined });
  }

  if (isPlainObject(frame)) {
    if (typeof frame.az !== 'number' || !Number.isFinite(frame.az) || typeof frame.el !== 'number' || !Number.isFinite(frame.el)) {
      pushIssue(errors, 'invalid-frame-pose', 'frame.az and frame.el must be finite numbers.', { photoId: photoId ?? undefined });
    }
    if (frame.roll !== undefined && (typeof frame.roll !== 'number' || !Number.isFinite(frame.roll))) {
      pushIssue(errors, 'invalid-frame-pose', 'frame.roll must be a finite number when provided.', { photoId: photoId ?? undefined });
    }
    if (frame.degraded !== undefined && typeof frame.degraded !== 'boolean') {
      pushIssue(errors, 'invalid-frame-degraded', 'frame.degraded must be a boolean when provided.', { photoId: photoId ?? undefined });
    }
    if (validDims) {
      if (!(frame.rgba instanceof Uint8Array) || frame.rgba.length !== w * h * 4) {
        pushIssue(errors, 'invalid-frame-rgba', `frame.rgba must be a Uint8Array of length ${w * h * 4}.`, { photoId: photoId ?? undefined });
      }
      if (!(frame.mask instanceof Uint8Array) || frame.mask.length !== w * h) {
        pushIssue(errors, 'invalid-frame-mask', `frame.mask must be a Uint8Array of length ${w * h}.`, { photoId: photoId ?? undefined });
      } else {
        for (let i = 0; i < frame.mask.length; i++) {
          const mv = frame.mask[i];
          if (mv !== 0 && mv !== 1) {
            pushIssue(errors, 'invalid-mask-values', 'frame.mask must contain only 0 and 1 values.', { photoId: photoId ?? undefined });
            break;
          }
        }
      }
    }
  }

  // Validate model parts & detect duplicate IDs
  const partsById = new Map();
  const partOrderById = new Map();
  if (isPlainObject(model) && Array.isArray(model.parts)) {
    for (let i = 0; i < model.parts.length; i++) {
      const part = model.parts[i];
      if (!isPlainObject(part) || typeof part.id !== 'string' || !part.id.trim()) {
        pushIssue(errors, 'invalid-model-part', `model.parts[${i}] must be an object with a non-empty string id.`);
        continue;
      }
      if (partsById.has(part.id)) {
        pushIssue(errors, 'duplicate-part-id', `model.parts contains duplicate part id "${part.id}".`, { partId: part.id });
        continue;
      }
      partsById.set(part.id, part);
      partOrderById.set(part.id, i);
    }
  }

  // Validate registration binding to frame
  if (isPlainObject(registration)) {
    if (typeof registration.photoId !== 'string' || !registration.photoId.trim()) {
      pushIssue(errors, 'invalid-registration-photo-id', 'registration.photoId must be a non-empty string.', { photoId: photoId ?? undefined });
    } else if (photoId && registration.photoId.trim() !== photoId) {
      pushIssue(errors, 'photo-id-mismatch', `registration.photoId "${registration.photoId}" does not match frame.photoId "${photoId}".`, { photoId });
    }

    if (typeof registration.sha256 !== 'string' || !HEX64_LOWER.test(registration.sha256)) {
      pushIssue(errors, 'invalid-registration-sha256', 'registration.sha256 must be a lowercase 64-character hex digest.', { photoId: photoId ?? undefined });
    } else if (sha256 && registration.sha256 !== sha256) {
      pushIssue(errors, 'photo-sha256-mismatch', 'registration.sha256 does not match frame.sha256.', { photoId: photoId ?? undefined });
    }

    if (registration.kind !== undefined && (typeof registration.kind !== 'string' || (kind && registration.kind !== kind))) {
      pushIssue(errors, 'photo-kind-mismatch', `registration.kind "${registration.kind}" does not match frame.kind "${kind}".`, { photoId: photoId ?? undefined });
    }

    if (!Number.isInteger(registration.w) || !Number.isInteger(registration.h) || (validDims && (registration.w !== w || registration.h !== h))) {
      pushIssue(errors, 'registration-dimension-mismatch', 'registration dimensions (w, h) must match frame dimensions.', { photoId: photoId ?? undefined });
    }

    if (registration.status !== 'registered' && registration.status !== 'uncertain') {
      pushIssue(errors, 'invalid-registration-status', `registration.status must be "registered" or "uncertain".`, { photoId: photoId ?? undefined });
    }

    if (registration.iou !== undefined && registration.iou !== null) {
      if (typeof registration.iou !== 'number' || !Number.isFinite(registration.iou) || registration.iou < 0 || registration.iou > 1) {
        pushIssue(errors, 'invalid-registration-iou', 'registration.iou must be a finite number in [0, 1].', { photoId: photoId ?? undefined });
      }
    }

    if (registration.status === 'registered' || (registration.pose !== undefined && registration.pose !== null)) {
      const rp = registration.pose;
      if (!isPlainObject(rp) || typeof rp.az !== 'number' || !Number.isFinite(rp.az) || typeof rp.el !== 'number' || !Number.isFinite(rp.el) || typeof rp.roll !== 'number' || !Number.isFinite(rp.roll)) {
        pushIssue(errors, 'invalid-registration-pose', 'registration.pose must contain finite numbers { az, el, roll }.', { photoId: photoId ?? undefined });
      }
    }

    if (validDims && registration.owners !== undefined && registration.owners !== null) {
      if (!(registration.owners instanceof Int32Array) || registration.owners.length !== w * h) {
        pushIssue(errors, 'invalid-owners', `registration.owners must be an Int32Array of length ${w * h}.`, { photoId: photoId ?? undefined });
      }
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w: validDims ? w : null,
        h: validDims ? h : null,
        modelParts: partsById.size,
      }),
      observations: [],
    };
  }

  let maskForegroundPixels = 0;
  for (let i = 0; i < frame.mask.length; i++) {
    if (frame.mask[i] === 1) maskForegroundPixels++;
  }

  // Skip degraded or uncertain views cleanly (no location or color claims).
  if (frame.degraded === true) {
    pushIssue(warnings, 'degraded-frame-skipped', `Frame "${photoId}" is marked degraded and was skipped.`, { photoId });
    return {
      ok: true,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w,
        h,
        modelParts: partsById.size,
        maskForegroundPixels,
        skippedReason: 'degraded-frame',
      }),
      observations: [],
    };
  }

  if (registration.status === 'uncertain') {
    pushIssue(warnings, 'uncertain-registration-skipped', `Registration for "${photoId}" has status "uncertain" and cannot claim part locations.`, { photoId });
    return {
      ok: true,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w,
        h,
        modelParts: partsById.size,
        maskForegroundPixels,
        skippedReason: 'uncertain-registration',
      }),
      observations: [],
    };
  }

  // Validate registered owners & ids strictly before extracting observations.
  if (!(registration.owners instanceof Int32Array) || registration.owners.length !== w * h) {
    pushIssue(errors, 'invalid-owners', `registration.owners must be an Int32Array of length ${w * h} for registered views.`, { photoId });
  }
  if (!Array.isArray(registration.ids)) {
    pushIssue(errors, 'invalid-registration-ids', 'registration.ids must be an array of model part IDs for registered views.', { photoId });
  }

  const seenRegIds = new Set();
  if (Array.isArray(registration.ids)) {
    for (let i = 0; i < registration.ids.length; i++) {
      const id = registration.ids[i];
      if (typeof id !== 'string' || !id.trim()) {
        pushIssue(errors, 'invalid-registration-id', `registration.ids[${i}] must be a non-empty string.`, { photoId });
        continue;
      }
      if (seenRegIds.has(id)) {
        pushIssue(errors, 'duplicate-registration-id', `registration.ids contains duplicate partId "${id}".`, { photoId, partId: id });
        continue;
      }
      seenRegIds.add(id);
      if (!partsById.has(id)) {
        pushIssue(errors, 'unknown-part-id', `registration.ids references unknown model partId "${id}".`, { photoId, partId: id });
      }
    }
  }

  const ids = Array.isArray(registration.ids) ? registration.ids : [];
  const owners = registration.owners;
  const nIds = ids.length;

  const projectedPixels = new Int32Array(nIds);
  const fgPixels = new Int32Array(nIds);
  const minX = new Int32Array(nIds).fill(w);
  const minY = new Int32Array(nIds).fill(h);
  const maxX = new Int32Array(nIds).fill(-1);
  const maxY = new Int32Array(nIds).fill(-1);

  if (errors.length === 0 && owners instanceof Int32Array) {
    const mask = frame.mask;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const idx = row + x;
        const owner = owners[idx];
        if (owner === -1 || owner === -2) continue;
        if (owner < 0 || owner >= nIds) {
          pushIssue(errors, 'invalid-owner-index', `registration.owners contains out-of-range index ${owner} at (${x}, ${y}).`, { photoId });
          break;
        }
        projectedPixels[owner]++;
        if (mask[idx] === 1) {
          fgPixels[owner]++;
          if (x < minX[owner]) minX[owner] = x;
          if (x > maxX[owner]) maxX[owner] = x;
          if (y < minY[owner]) minY[owner] = y;
          if (y > maxY[owner]) maxY[owner] = y;
        }
      }
      if (errors.length > 0) break;
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w,
        h,
        modelParts: partsById.size,
        registeredIds: nIds,
        maskForegroundPixels,
      }),
      observations: [],
    };
  }

  if (maskForegroundPixels === 0) {
    pushIssue(warnings, 'empty-foreground-mask', `Frame "${photoId}" has an empty foreground mask; 0 parts localized.`, { photoId });
    return {
      ok: true,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w,
        h,
        modelParts: partsById.size,
        registeredIds: nIds,
        maskForegroundPixels: 0,
        skippedReason: 'empty-foreground-mask',
      }),
      observations: [],
    };
  }

  if (nIds === 0) {
    pushIssue(warnings, 'no-owned-parts', `Registration for "${photoId}" lists no owned part IDs.`, { photoId });
    return {
      ok: true,
      errors,
      warnings,
      stats: buildEmptyStats({
        photoId,
        sha256,
        kind,
        w,
        h,
        modelParts: partsById.size,
        registeredIds: 0,
        maskForegroundPixels,
        skippedReason: 'no-owned-parts',
      }),
      observations: [],
    };
  }

  const rawColors = catalog && isPlainObject(catalog.colors) ? catalog.colors : loadDefaultColorMap();
  const colorIndex = buildColorIndex(rawColors);
  const pose = {
    az: registration.pose.az,
    el: registration.pose.el,
    roll: registration.pose.roll,
  };

  const detectedIndices = [];
  let skippedParts = 0;
  for (let i = 0; i < nIds; i++) {
    if (fgPixels[i] < MIN_OWNER_PIXELS) {
      skippedParts++;
      continue;
    }
    detectedIndices.push(i);
  }

  // Deterministic ordering matching model.parts order.
  detectedIndices.sort((a, b) => (partOrderById.get(ids[a]) ?? 0) - (partOrderById.get(ids[b]) ?? 0));

  const observations = [];
  const colorVerdicts = { consistent: 0, mismatch: 0, unknown: 0 };
  let scorableColorParts = 0;

  for (const ownerIdx of detectedIndices) {
    const partId = ids[ownerIdx];
    const part = partsById.get(partId);
    const box = {
      minX: minX[ownerIdx],
      minY: minY[ownerIdx],
      maxX: maxX[ownerIdx],
      maxY: maxY[ownerIdx],
    };

    const rectNorm = normalizeRectNorm(
      box.minX,
      box.minY,
      box.maxX - box.minX + 1,
      box.maxY - box.minY + 1,
      w,
      h,
    );
    const ownerPx = fgPixels[ownerIdx];
    const projPx = projectedPixels[ownerIdx];
    const coverage = projPx > 0 ? round4(Math.max(0, Math.min(1, ownerPx / projPx))) : 0;

    const { rect: sampleRect } = selectSafeSampleRect(owners, frame.mask, w, h, ownerIdx, box);
    let sampleRectNorm = null;
    let samplePixels = 0;
    let colorDiag;

    if (!sampleRect) {
      const nonScorableReason = classifyNonScorableInteriorReason(owners, frame.mask, w, h, ownerIdx, box);
      colorDiag = {
        colorVerdict: 'unknown',
        observedHex: null,
        deltaE: null,
        reasons: [nonScorableReason],
      };
    } else {
      sampleRectNorm = normalizeRectNorm(sampleRect.x, sampleRect.y, sampleRect.w, sampleRect.h, w, h);
      samplePixels = sampleRect.area;
      const expectedColorId = typeof part.color === 'number' && Number.isFinite(part.color) ? part.color : null;
      const expectedColorEntry = expectedColorId !== null ? (colorIndex.get(expectedColorId) ?? null) : null;
      colorDiag = diagnosePatchColor(frame.rgba, w, sampleRect, expectedColorEntry, colorIndex);
      if (colorDiag.colorVerdict !== 'unknown') scorableColorParts++;
    }

    colorVerdicts[colorDiag.colorVerdict]++;
    observations.push({
      partId,
      photoId,
      sha256,
      pose: { ...pose },
      rectNorm,
      sampleRectNorm,
      ownerPixels: ownerPx,
      samplePixels,
      coverage,
      colorVerdict: colorDiag.colorVerdict,
      observedHex: colorDiag.observedHex,
      deltaE: colorDiag.deltaE,
      reasons: colorDiag.reasons,
      identityAccepted: false,
    });
  }

  return {
    ok: true,
    errors,
    warnings,
    stats: {
      format: LOCATE_VISIBLE_FORMAT,
      photoId,
      sha256,
      kind,
      w,
      h,
      modelParts: partsById.size,
      registeredIds: nIds,
      maskForegroundPixels,
      detectedParts: observations.length,
      scorableColorParts,
      skippedParts,
      skippedReason: null,
      colorVerdicts,
      thresholds: LOCATE_VISIBLE_THRESHOLDS,
    },
    observations,
  };
}
