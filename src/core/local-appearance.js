/**
 * @fileoverview Per-part local photo appearance comparison over explicit human-annotated regions.
 *
 * Algorithm overview (Phase 32 local appearance):
 *   1. Strict eligibility & integrity gate (fail-closed):
 *      - Accepts only explicit `regions: [{ photoId, partId, rectNorm: [x,y,w,h] }]` where
 *        `rectNorm` is strictly in `[0,1]` with `w>0, h>0, x+w<=1, y+h<=1` (never clamped,
 *        never defaulted to a full-frame crop).
 *      - Accepts only `detail` / `module` / `interior` photos and unique individual part IDs
 *        whose `part.evidence` explicitly references `photoId`.
 *      - Resolves photo files strictly beneath `dir` (lexical + `realpath` symlink check) and
 *        verifies any declared `sha256` against raw file bytes BEFORE image decoding or scoring.
 *   2. Memory-bounded, single-decode photo processing:
 *      - Groups eligible regions by `photoId`, decoding each unique photo at most once via
 *        `@napi-rs/canvas` and releasing it before loading the next photo (never holding all
 *        full-size images in memory). Only bounded patch canvases (<= 96px side) and a tiny
 *        <= 64px thumbnail for border-background estimation are rasterized.
 *   3. Robust patch color extraction (tolerant to imperfect tight crops):
 *      - Splits each patch into an inset core (15% margin per side when size allows) and an
 *        outer rim so modest neighbor/background bleed on crop edges does not corrupt the part
 *        color, while measuring `borderContamination` separately.
 *      - Filters small minority (< 25%) specular glints and deep crevice shadows relative to the
 *        core distribution without suppressing true dark/light parts or bimodal patterns.
 *      - Finds the dominant CIELAB color mode deterministically (coarse histogram peak +
 *        mean-shift + median refinement) and detects competing secondary modes inside the core.
 *   4. Explicit abstention & colorimetric comparison:
 *      - Abstains (`verdict: 'uncertain'`, `confidence: null`) on tiny/transparent patches,
 *        uninformative clipped blank patches, seamless or dominant background patches, mixed/
 *        multimodal cores, high-dispersion noise, or ambiguous/borderline color matches.
 *      - Compares the dominant core Lab against the expected LDraw catalog color and ranks
 *        plausible catalog alternatives using illumination-tolerant CIEDE2000 (`kL=1.5`) plus
 *        exact CIEDE2000 (`kL=1`). Local pixel color consistency is appearance evidence only
 *        and never auto-accepts part identity (`identityAccepted: false`).
 *   5. Per-part cross-view aggregation:
 *      - Aggregates multi-view observations per `partId` and flags cross-view disagreements
 *        when distinct views yield conflicting verdicts (`consistent` vs `contradiction`) or
 *        divergent decisive color modes (`deltaE >= 16` with different top catalog colors).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { srgbToLab } from './sample-color.js';
import { hexToRgb } from './audit/color-availability.js';
import { sha256Bytes } from './diff-provenance.js';

export const LOCAL_APPEARANCE_FORMAT = 'brickkit-local-appearance/1';
export const ALLOWED_LOCAL_PHOTO_KINDS = Object.freeze(['detail', 'module', 'interior']);

const ALLOWED_KIND_SET = new Set(ALLOWED_LOCAL_PHOTO_KINDS);
const HEX64 = /^[0-9a-f]{64}$/i;
const RECT_EPS = 1e-9;

const MAX_PATCH_SIDE = 96;
const MAX_THUMB_SIDE = 64;
const MIN_VALID_PIXELS = 16;
const CORE_INSET_FRAC = 0.15;

// Illumination-tolerant CIEDE2000 weighting: modest exposure shifts change L* more than hue/chroma,
// while kL=1.5 still separates White / LBG / DBG / Black cleanly (dE >= 12.9).
const ILLUM_KL = 1.5;

// Decision thresholds (in CIEDE2000 with kL=1.5):
const EXACT_MATCH_DE = 3.5;
const MATCH_MAX_DE = 10.5;
const MATCH_MIN_MARGIN = 2.5;
const CONTRADICTION_MIN_DE = 12.0;
const CONTRADICTION_MIN_MARGIN = 6.0;
const CONTRADICTION_ALT_MAX_DE = 14.0;
const CONTRADICTION_EXTREME_DE = 22.0;
const CROSS_VIEW_COLOR_CONFLICT_DE = 16.0;

let defaultColorCatalogCache = null;

function loadDefaultColors() {
  if (!defaultColorCatalogCache) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'catalog', 'colors.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    defaultColorCatalogCache = buildColorIndex(raw.colors || raw);
  }
  return defaultColorCatalogCache;
}

function buildColorIndex(colorsObj) {
  const byId = new Map();
  if (!colorsObj || typeof colorsObj !== 'object') return byId;
  for (const [idStr, entry] of Object.entries(colorsObj)) {
    const id = Number(idStr);
    if (!Number.isFinite(id) || !entry || typeof entry !== 'object') continue;
    const rgb = Array.isArray(entry.rgb) && entry.rgb.length === 3
      ? entry.rgb.map((v) => Math.max(0, Math.min(255, Math.round(Number(v)))))
      : hexToRgb(entry.hex);
    if (!rgb || rgb.some((v) => !Number.isFinite(v))) continue;
    const hex = typeof entry.hex === 'string' && entry.hex.trim()
      ? entry.hex.trim().toUpperCase()
      : rgbToHex(rgb);
    const alpha = entry.alpha != null && Number.isFinite(Number(entry.alpha)) ? Number(entry.alpha) : 1;
    byId.set(id, Object.freeze({
      color: id,
      name: typeof entry.name === 'string' ? entry.name : null,
      zh: typeof entry.zh === 'string' ? entry.zh : null,
      hex,
      rgb: Object.freeze([...rgb]),
      lab: Object.freeze(srgbToLab(rgb[0], rgb[1], rgb[2])),
      alpha,
      transparent: alpha < 1,
    }));
  }
  return byId;
}

function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/**
 * Exact CIEDE2000 perceptual color difference (Sharma, Wu & Dalal 2005).
 *
 * @param {readonly [number, number, number]} lab1
 * @param {readonly [number, number, number]} lab2
 * @param {{ kL?: number, kC?: number, kH?: number }} [weights]
 * @returns {number}
 */
export function deltaE2000(lab1, lab2, { kL = 1, kC = 1, kH = 1 } = {}) {
  const [L1, a1, b1] = lab1;
  const [L2, a2, b2] = lab2;
  const rad = (deg) => (deg * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;

  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const Cbar7 = Cbar ** 7;
  const G = 0.5 * (1 - Math.sqrt(Cbar7 / (Cbar7 + 25 ** 7)));

  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);

  const huePrime = (ap, bp) => (ap === 0 && bp === 0 ? 0 : (deg(Math.atan2(bp, ap)) + 360) % 360);
  const h1p = huePrime(a1p, b1);
  const h2p = huePrime(a2p, b2);

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    const diff = h2p - h1p;
    dhp = Math.abs(diff) <= 180 ? diff : (diff > 180 ? diff - 360 : diff + 360);
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));

  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) {
      hbarp = (h1p + h2p) / 2;
    } else if (h1p + h2p < 360) {
      hbarp = (h1p + h2p + 360) / 2;
    } else {
      hbarp = (h1p + h2p - 360) / 2;
    }
  }

  const T = 1
    - 0.17 * Math.cos(rad(hbarp - 30))
    + 0.24 * Math.cos(rad(2 * hbarp))
    + 0.32 * Math.cos(rad(3 * hbarp + 6))
    - 0.20 * Math.cos(rad(4 * hbarp - 63));

  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const Cbarp7 = Cbarp ** 7;
  const RC = 2 * Math.sqrt(Cbarp7 / (Cbarp7 + 25 ** 7));
  const L50Sq = (Lbarp - 50) ** 2;
  const SL = 1 + (0.015 * L50Sq) / Math.sqrt(20 + L50Sq);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(rad(2 * dTheta)) * RC;

  const tL = dLp / (kL * SL);
  const tC = dCp / (kC * SC);
  const tH = dHp / (kH * SH);
  return Math.sqrt(Math.max(0, tL * tL + tC * tC + tH * tH + RT * tC * tH));
}

function round2(v) { return Math.round(v * 100) / 100; }
function round3(v) { return Math.round(v * 1000) / 1000; }
function round4(v) { return Math.round(v * 10000) / 10000; }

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
  const s = [...arr].sort((a, b) => a - b);
  return quantileSorted(s, 0.5);
}

/** Check strict containment of a child file strictly inside `baseDir` (rejecting `.`, `..`, other drives). */
function isStrictlyWithinDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel === '' || rel === '.') return false;
  if (path.isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../')) return false;
  return true;
}

/** Safe display label for photo paths (never expose absolute host directories in issue messages). */
function safeFileLabel(file) {
  if (typeof file !== 'string' || !file.trim()) return '(missing)';
  const trimmed = file.trim();
  return path.isAbsolute(trimmed) ? path.basename(trimmed) || '(absolute-path)' : trimmed;
}

function resolvePhotoFileBeneathDir(dirInfo, rawFile) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) {
    return { ok: false, code: 'photo-file-missing-field', msg: 'Photo entry is missing a non-empty file path.' };
  }
  if (rawFile.includes('\0')) {
    return { ok: false, code: 'photo-path-out-of-bounds', msg: `Photo file contains a null byte: ${safeFileLabel(rawFile)}` };
  }
  const label = safeFileLabel(rawFile);
  let candidate;
  try {
    candidate = path.resolve(dirInfo.dir, rawFile);
  } catch {
    return { ok: false, code: 'photo-path-out-of-bounds', msg: `Photo file path could not be resolved: ${label}` };
  }
  // Lexical containment check BEFORE any filesystem probe.
  if (!isStrictlyWithinDir(dirInfo.dir, candidate)) {
    return { ok: false, code: 'photo-path-out-of-bounds', msg: `Photo path escapes photo directory: ${label}` };
  }
  // Symlink / realpath containment check BEFORE reading bytes.
  let realTarget;
  try {
    fs.lstatSync(candidate);
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { ok: false, code: 'photo-missing', msg: `Photo file does not exist or is unreadable: ${label}` };
  }
  if (!isStrictlyWithinDir(dirInfo.realDir, realTarget)) {
    return { ok: false, code: 'photo-path-out-of-bounds', msg: `Photo path resolves via symlink outside photo directory: ${label}` };
  }
  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, code: 'photo-missing', msg: `Photo file could not be inspected: ${label}` };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'photo-missing', msg: `Photo path is not a regular file: ${label}` };
  }
  return { ok: true, realPath: realTarget };
}

function validateRectNorm(rectNorm) {
  if (!Array.isArray(rectNorm) || rectNorm.length !== 4) {
    return { ok: false, reason: 'rectNorm must be a 4-element array [x, y, w, h]' };
  }
  const [x, y, w, h] = rectNorm;
  if (!rectNorm.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return { ok: false, reason: 'rectNorm entries must all be finite numbers' };
  }
  if (x < 0 || y < 0 || x > 1 || y > 1) {
    return { ok: false, reason: 'rectNorm x,y must lie within [0, 1]' };
  }
  if (w <= 0 || h <= 0 || w > 1 || h > 1) {
    return { ok: false, reason: 'rectNorm w,h must lie within (0, 1]' };
  }
  if (x + w > 1 + RECT_EPS || y + h > 1 + RECT_EPS) {
    return { ok: false, reason: 'rectNorm x+w and y+h must not exceed 1' };
  }
  return { ok: true, rect: [x, y, w, h] };
}

/**
 * Deterministic dominant Lab mode finder (coarse bin peak + mean-shift + median refinement).
 * Avoids random k-means initialization so repeated runs produce identical results.
 */
function findDominantLabMode(labList, rgbList = null, { binSize = 10, kernelRadius = 12, clusterRadius = 13 } = {}) {
  const n = labList.length;
  if (!n) return null;

  // Step 1: Deterministic coarse 3D Lab histogram to locate the densest mode seed.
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

  // Step 2: Fixed-iteration truncated-Gaussian mean-shift in Lab space.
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

  // Step 3: Collect cluster members by illumination-tolerant CIEDE2000 radius & take component medians.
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
      lab: seed,
      rgb: rgbList ? [Math.round(medianValues(rgbList.map((p) => p[0]))), Math.round(medianValues(rgbList.map((p) => p[1]))), Math.round(medianValues(rgbList.map((p) => p[2])))] : null,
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
 * Compute a lightweight photo-wide border/background profile on a <= 64px thumbnail.
 * Run once per decoded image so background-crop detection never allocates full-resolution buffers.
 */
function analyzePhotoBackground(img) {
  const scale = Math.min(1, MAX_THUMB_SIDE / Math.max(1, img.width, img.height));
  const tw = Math.max(1, Math.round(img.width * scale));
  const th = Math.max(1, Math.round(img.height * scale));
  const canvas = createCanvas(tw, th);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, img.width, img.height, 0, 0, tw, th);
  const { data } = ctx.getImageData(0, 0, tw, th);

  const allLabs = [];
  const borderLabs = [];
  let clippedWhite = 0;
  let clippedBlack = 0;
  let opaqueCount = 0;
  const borderBand = Math.max(1, Math.min(2, Math.floor(Math.min(tw, th) / 6)));

  for (let y = 0; y < th; y++) {
    const onYBorder = y < borderBand || y >= th - borderBand;
    for (let x = 0; x < tw; x++) {
      const i = (y * tw + x) * 4;
      if (data[i + 3] < 128) continue;
      opaqueCount++;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      if (r >= 253 && g >= 253 && b >= 253) clippedWhite++;
      if (r <= 2 && g <= 2 && b <= 2) clippedBlack++;
      const lab = srgbToLab(r, g, b);
      allLabs.push(lab);
      if (onYBorder || x < borderBand || x >= tw - borderBand) {
        borderLabs.push(lab);
      }
    }
  }

  const isBlankClippedFrame = opaqueCount > 0 && (clippedWhite / opaqueCount >= 0.98 || clippedBlack / opaqueCount >= 0.98);
  if (borderLabs.length < 8) {
    return {
      hasUniformBorder: false,
      borderModeLab: null,
      borderPrimaryShare: 0,
      borderSpread: null,
      nonBorderRatio: 0,
      isBlankClippedFrame,
    };
  }

  const borderMode = findDominantLabMode(borderLabs, null, { binSize: 8, kernelRadius: 10, clusterRadius: 8 });
  const borderPrimaryShare = borderMode.memberIndices.length / borderLabs.length;
  const hasUniformBorder = borderPrimaryShare >= 0.72 && borderMode.spread <= 4.5;

  let nonBorderCount = 0;
  if (hasUniformBorder) {
    for (let i = 0; i < allLabs.length; i++) {
      if (deltaE2000(allLabs[i], borderMode.lab, { kL: ILLUM_KL }) > 12) nonBorderCount++;
    }
  }
  const nonBorderRatio = allLabs.length ? nonBorderCount / allLabs.length : 0;

  return {
    hasUniformBorder,
    borderModeLab: borderMode.lab,
    borderPrimaryShare,
    borderSpread: borderMode.spread,
    nonBorderRatio,
    isBlankClippedFrame,
  };
}

/**
 * Sample the immediate halo ring outside `(sx, sy, sw, sh)` to verify whether a flat patch
 * continues seamlessly into surrounding background (no part boundary around the box).
 */
function sampleHaloLabs(img, sx, sy, sw, sh) {
  const padX = Math.max(2, Math.round(sw * 0.15));
  const padY = Math.max(2, Math.round(sh * 0.15));
  const ex0 = Math.max(0, sx - padX);
  const ey0 = Math.max(0, sy - padY);
  const ex1 = Math.min(img.width, sx + sw + padX);
  const ey1 = Math.min(img.height, sy + sh + padY);
  const ew = ex1 - ex0;
  const eh = ey1 - ey0;
  if (ew <= sw && eh <= sh) return [];

  const scale = Math.min(1, MAX_THUMB_SIDE / Math.max(1, ew, eh));
  const dw = Math.max(1, Math.round(ew * scale));
  const dh = Math.max(1, Math.round(eh * scale));
  const canvas = createCanvas(dw, dh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, ex0, ey0, ew, eh, 0, 0, dw, dh);
  const { data } = ctx.getImageData(0, 0, dw, dh);

  const innerX0 = Math.floor((sx - ex0) * (dw / ew));
  const innerY0 = Math.floor((sy - ey0) * (dh / eh));
  const innerX1 = Math.ceil((sx + sw - ex0) * (dw / ew));
  const innerY1 = Math.ceil((sy + sh - ey0) * (dh / eh));

  const labs = [];
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      if (x >= innerX0 && x < innerX1 && y >= innerY0 && y < innerY1) continue;
      const i = (y * dw + x) * 4;
      if (data[i + 3] < 128) continue;
      labs.push(srgbToLab(data[i], data[i + 1], data[i + 2]));
    }
  }
  return labs;
}

function rankCatalogColors(observedLab, colorIndex, expectedColorId, { includeTransparent = false, topK = 5 } = {}) {
  const expectedEntry = colorIndex.get(expectedColorId) || null;
  const allowTransparent = includeTransparent || Boolean(expectedEntry?.transparent);

  const scored = [];
  for (const entry of colorIndex.values()) {
    if (entry.transparent && !allowTransparent && entry.color !== expectedColorId) continue;
    const dIllum = deltaE2000(observedLab, entry.lab, { kL: ILLUM_KL });
    const dExact = deltaE2000(observedLab, entry.lab, { kL: 1 });
    scored.push({
      color: entry.color,
      name: entry.name,
      zh: entry.zh,
      hex: entry.hex,
      transparent: entry.transparent,
      deltaE: round2(dIllum),
      deltaE00: round2(dExact),
      _dIllum: dIllum,
      _dExact: dExact,
      isExpected: entry.color === expectedColorId,
    });
  }
  scored.sort((a, b) => (a._dIllum - b._dIllum) || (a._dExact - b._dExact) || (a.color - b.color));

  let expectedRank = null;
  let expectedItem = null;
  const rankedAll = scored.map((item, idx) => {
    const rec = {
      color: item.color,
      name: item.name,
      zh: item.zh,
      hex: item.hex,
      transparent: item.transparent,
      deltaE: item.deltaE,
      deltaE00: item.deltaE00,
      isExpected: item.isExpected,
      rank: idx + 1,
    };
    if (item.isExpected) {
      expectedRank = idx + 1;
      expectedItem = { ...rec, _dIllum: item._dIllum, _dExact: item._dExact };
    }
    return rec;
  });

  const limit = Math.max(1, Math.min(20, Math.floor(topK)));
  const rankedColors = rankedAll.slice(0, limit);
  const dExpRaw = expectedItem ? expectedItem._dIllum : null;
  const alternatives = rankedAll
    .filter((c) => !c.isExpected)
    .slice(0, limit)
    .map((c) => ({
      color: c.color,
      name: c.name,
      zh: c.zh,
      hex: c.hex,
      transparent: c.transparent,
      deltaE: c.deltaE,
      deltaE00: c.deltaE00,
      rank: c.rank,
      advantageOverExpected: dExpRaw !== null ? round2(dExpRaw - c.deltaE) : null,
    }));

  return {
    rankedColors,
    alternatives,
    best: scored[0] || null,
    second: scored[1] || null,
    expectedItem,
    expectedRank,
  };
}

function evaluatePatchOnImage(img, photoBg, task, colorIndex, sha256Meta, opts) {
  const [rx, ry, rw, rh] = task.rectNorm;
  const imgW = img.width;
  const imgH = img.height;
  const rawPxW = rw * imgW;
  const rawPxH = rh * imgH;
  const expectedEntry = colorIndex.get(task.expectedColorId);

  const baseResult = {
    regionIndex: task.regionIndex,
    photoId: task.photoId,
    photoKind: task.photoKind,
    partId: task.partId,
    part: task.partCode,
    rectNorm: [...task.rectNorm],
    expectedColor: {
      color: expectedEntry.color,
      name: expectedEntry.name,
      zh: expectedEntry.zh,
      hex: expectedEntry.hex,
      transparent: expectedEntry.transparent,
      lab: expectedEntry.lab.map(round2),
    },
    sha256: { ...sha256Meta },
    identityAccepted: false,
    crossViewDisagreement: false,
  };

  if (rawPxW < 1 || rawPxH < 1) {
    return {
      ...baseResult,
      verdict: 'uncertain',
      confidence: null,
      abstainReasons: ['insufficient-pixels'],
      pixelRect: { x: Math.floor(rx * imgW), y: Math.floor(ry * imgH), w: 0, h: 0, imageWidth: imgW, imageHeight: imgH, sampleWidth: 0, sampleHeight: 0 },
      observed: null,
      expectedDistance: null,
      rankedColors: [],
      alternatives: [],
    };
  }

  const sx = Math.min(imgW - 1, Math.floor(rx * imgW));
  const sy = Math.min(imgH - 1, Math.floor(ry * imgH));
  const sx1 = Math.min(imgW, Math.max(sx + 1, Math.ceil((rx + rw) * imgW)));
  const sy1 = Math.min(imgH, Math.max(sy + 1, Math.ceil((ry + rh) * imgH)));
  const sw = sx1 - sx;
  const sh = sy1 - sy;

  const scale = Math.min(1, MAX_PATCH_SIDE / Math.max(sw, sh));
  const dstW = Math.max(1, Math.round(sw * scale));
  const dstH = Math.max(1, Math.round(sh * scale));

  const canvas = createCanvas(dstW, dstH);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dstW, dstH);
  const { data } = ctx.getImageData(0, 0, dstW, dstH);

  const pixelRect = {
    x: sx, y: sy, w: sw, h: sh,
    imageWidth: imgW, imageHeight: imgH,
    sampleWidth: dstW, sampleHeight: dstH,
  };

  // Inset core by 15% per side when patch is large enough, preserving >= 4px core width/height.
  const insetX = dstW >= 6 ? Math.min(Math.floor(dstW * CORE_INSET_FRAC), Math.floor((dstW - 4) / 2)) : 0;
  const insetY = dstH >= 6 ? Math.min(Math.floor(dstH * CORE_INSET_FRAC), Math.floor((dstH - 4) / 2)) : 0;
  const coreX0 = insetX;
  const coreY0 = insetY;
  const coreX1 = dstW - insetX;
  const coreY1 = dstH - insetY;

  const totalPatchPixels = dstW * dstH;
  let totalOpaque = 0;
  const coreLabs = [];
  const coreRgbs = [];
  const rimLabs = [];
  let clippedWhiteCore = 0;
  let clippedBlackCore = 0;

  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const i = (y * dstW + x) * 4;
      if (data[i + 3] < 128) continue;
      totalOpaque++;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lab = srgbToLab(r, g, b);
      const inCore = x >= coreX0 && x < coreX1 && y >= coreY0 && y < coreY1;
      if (inCore) {
        coreLabs.push(lab);
        coreRgbs.push([r, g, b]);
        if (r >= 253 && g >= 253 && b >= 253) clippedWhiteCore++;
        if (r <= 2 && g <= 2 && b <= 2) clippedBlackCore++;
      } else {
        rimLabs.push(lab);
      }
    }
  }

  const opaqueRatio = totalPatchPixels ? totalOpaque / totalPatchPixels : 0;
  if (opaqueRatio < 0.5) {
    return {
      ...baseResult,
      verdict: 'uncertain',
      confidence: null,
      abstainReasons: ['transparent-patch'],
      pixelRect,
      observed: {
        srgb: null, hex: null, lab: null,
        primaryShare: 0, secondaryShare: 0, secondaryLab: null, modeSeparation: null,
        clusterSpread: null, borderContamination: null,
        corePixelCount: coreLabs.length, validPixelCount: totalOpaque, opaqueRatio: round3(opaqueRatio),
        backgroundMatch: false,
      },
      expectedDistance: null,
      rankedColors: [],
      alternatives: [],
    };
  }

  if (sw * sh < MIN_VALID_PIXELS || totalOpaque < MIN_VALID_PIXELS || coreLabs.length < 4) {
    return {
      ...baseResult,
      verdict: 'uncertain',
      confidence: null,
      abstainReasons: ['insufficient-pixels'],
      pixelRect,
      observed: {
        srgb: null, hex: null, lab: null,
        primaryShare: 0, secondaryShare: 0, secondaryLab: null, modeSeparation: null,
        clusterSpread: null, borderContamination: null,
        corePixelCount: coreLabs.length, validPixelCount: totalOpaque, opaqueRatio: round3(opaqueRatio),
        backgroundMatch: false,
      },
      expectedDistance: null,
      rankedColors: [],
      alternatives: [],
    };
  }

  // Compute average internal RGB gradient inside core (measures texture vs flat uniform backdrop).
  let edgeSum = 0;
  let edgeCount = 0;
  for (let y = coreY0; y < coreY1; y++) {
    for (let x = coreX0; x < coreX1; x++) {
      const i = (y * dstW + x) * 4;
      if (data[i + 3] < 128) continue;
      if (x + 1 < coreX1) {
        const j = i + 4;
        if (data[j + 3] >= 128) {
          edgeSum += Math.hypot(data[i] - data[j], data[i + 1] - data[j + 1], data[i + 2] - data[j + 2]);
          edgeCount++;
        }
      }
      if (y + 1 < coreY1) {
        const j = ((y + 1) * dstW + x) * 4;
        if (data[j + 3] >= 128) {
          edgeSum += Math.hypot(data[i] - data[j], data[i + 1] - data[j + 1], data[i + 2] - data[j + 2]);
          edgeCount++;
        }
      }
    }
  }
  const coreEdgeMean = edgeCount ? edgeSum / edgeCount : 0;

  // Identify minority (< 25%) specular glints & deep seam crevices relative to core distribution.
  const Ls = coreLabs.map((p) => p[0]).sort((a, b) => a - b);
  const Cs = coreLabs.map((p) => Math.hypot(p[1], p[2])).sort((a, b) => a - b);
  const q25L = quantileSorted(Ls, 0.25);
  const medL = quantileSorted(Ls, 0.5);
  const q75L = quantileSorted(Ls, 0.75);
  const iqrL = q75L - q25L;
  const medC = quantileSorted(Cs, 0.5);

  const outlierMask = new Uint8Array(coreLabs.length);
  let outlierCount = 0;
  const effIqrL = Math.max(iqrL, 6);
  const hiThresh = q75L + 1.5 * effIqrL;
  const loThresh = q25L - 1.5 * effIqrL;
  for (let i = 0; i < coreLabs.length; i++) {
    const [L, a, b] = coreLabs[i];
    const C = Math.hypot(a, b);
    const isSpecular = medC > 15 && L > hiThresh && L > 82 && C < 0.6 * medC;
    const isCrevice = medL > 30 && L < loThresh && L < 18 && C < 12;
    if (isSpecular || isCrevice) {
      outlierMask[i] = 1;
      outlierCount++;
    }
  }
  const applyOutlierTrim = outlierCount > 0 && outlierCount / coreLabs.length < 0.25;
  const activeCoreLabs = [];
  const activeCoreRgbs = [];
  for (let i = 0; i < coreLabs.length; i++) {
    if (applyOutlierTrim && outlierMask[i]) continue;
    activeCoreLabs.push(coreLabs[i]);
    activeCoreRgbs.push(coreRgbs[i]);
  }

  // Primary dominant Lab mode on active core pixels.
  const mode1 = findDominantLabMode(activeCoreLabs, activeCoreRgbs);
  const observedLab = mode1.lab;
  const observedRgb = mode1.rgb;

  // Measure primary membership & residuals against ALL opaque core pixels.
  const inPrimary = new Uint8Array(coreLabs.length);
  let primaryCount = 0;
  let primarySpreadSum = 0;
  const residualLabs = [];
  for (let i = 0; i < coreLabs.length; i++) {
    const d = deltaE2000(coreLabs[i], observedLab, { kL: ILLUM_KL });
    if (d <= 13) {
      inPrimary[i] = 1;
      primaryCount++;
      primarySpreadSum += d;
    } else if (!(applyOutlierTrim && outlierMask[i])) {
      residualLabs.push(coreLabs[i]);
    }
  }
  const primaryShare = primaryCount / coreLabs.length;
  const clusterSpread = primaryCount ? primarySpreadSum / primaryCount : 99;

  // Detect any competing secondary mode in the core (multimodal / split-part patch).
  let secondaryShare = 0;
  let secondaryLab = null;
  let modeSeparation = null;
  let isMultimodal = false;
  if (residualLabs.length >= 4) {
    const mode2 = findDominantLabMode(residualLabs);
    secondaryLab = mode2.lab;
    secondaryShare = mode2.memberIndices.length / coreLabs.length;
    modeSeparation = deltaE2000(observedLab, secondaryLab, { kL: ILLUM_KL });
    const secC = Math.hypot(secondaryLab[1], secondaryLab[2]);
    const isMinorGlintOrShadow = secondaryShare < 0.22 && secC < 10 && (secondaryLab[0] > 85 || secondaryLab[0] < 18);
    if (!isMinorGlintOrShadow && secondaryShare >= 0.25 && modeSeparation >= 14) {
      isMultimodal = true;
    }
  }

  // Diagnostic border contamination on the rim outside the core.
  let borderContamination = null;
  if (rimLabs.length > 0) {
    let diffRim = 0;
    for (let i = 0; i < rimLabs.length; i++) {
      if (deltaE2000(rimLabs[i], observedLab, { kL: ILLUM_KL }) > 15) diffRim++;
    }
    borderContamination = round3(diffRim / rimLabs.length);
  }

  // Halo contrast (immediate surrounding ring outside rectNorm).
  const haloLabs = sampleHaloLabs(img, sx, sy, sw, sh);
  let haloContrast = null;
  if (haloLabs.length >= 4) {
    const haloMed = [
      medianValues(haloLabs.map((p) => p[0])),
      medianValues(haloLabs.map((p) => p[1])),
      medianValues(haloLabs.map((p) => p[2])),
    ];
    haloContrast = deltaE2000(observedLab, haloMed, { kL: ILLUM_KL });
  }

  // Background & uninformative-clipped detection.
  const abstainReasons = [];
  const clippedWhiteRatio = clippedWhiteCore / coreLabs.length;
  const clippedBlackRatio = clippedBlackCore / coreLabs.length;
  const isCoreClipped = clippedWhiteRatio >= 0.98 || clippedBlackRatio >= 0.98;
  if (isCoreClipped && (photoBg.isBlankClippedFrame || (photoBg.hasUniformBorder && haloContrast !== null && haloContrast < 2.5))) {
    abstainReasons.push('uninformative-clipped-patch');
  }

  let backgroundMatch = false;
  if (photoBg.hasUniformBorder && photoBg.nonBorderRatio >= 0.03 && photoBg.borderModeLab) {
    const distToBorder = deltaE2000(observedLab, photoBg.borderModeLab, { kL: ILLUM_KL });
    const dLightBorder = Math.abs(observedLab[0] - photoBg.borderModeLab[0]);
    let bgCoreCount = 0;
    for (let i = 0; i < coreLabs.length; i++) {
      if (deltaE2000(coreLabs[i], photoBg.borderModeLab, { kL: ILLUM_KL }) <= 5.0) bgCoreCount++;
    }
    const bgCoreShare = bgCoreCount / coreLabs.length;
    const isSeamlessFlatBg = distToBorder < 4.0 && dLightBorder < 3.5 && clusterSpread < 3.5 && coreEdgeMean < 2.5
      && (haloContrast === null || haloContrast < 4.5);
    const expectedDiffFromBg = deltaE2000(expectedEntry.lab, photoBg.borderModeLab, { kL: ILLUM_KL });
    const isBgDominated = bgCoreShare >= 0.5 && distToBorder < 5.0 && expectedDiffFromBg > 10.0;
    if (isSeamlessFlatBg) {
      backgroundMatch = true;
      abstainReasons.push('background-patch');
    } else if (isBgDominated) {
      backgroundMatch = true;
      abstainReasons.push('background-dominated');
    }
  }

  if (isMultimodal || primaryShare < 0.58) {
    abstainReasons.push('mixed-patch');
  } else if (clusterSpread > 12) {
    abstainReasons.push('high-dispersion');
  }

  // Rank catalog colors against the dominant observed core Lab.
  const ranking = rankCatalogColors(observedLab, colorIndex, task.expectedColorId, {
    includeTransparent: Boolean(opts.includeTransparent),
    topK: opts.topK ?? 5,
  });

  const dExpected = ranking.expectedItem ? ranking.expectedItem._dIllum : Infinity;
  const dExpectedExact = ranking.expectedItem ? ranking.expectedItem._dExact : Infinity;
  const dBest = ranking.best ? ranking.best._dIllum : Infinity;
  const dSecond = ranking.second ? ranking.second._dIllum : Infinity;

  let verdict = 'uncertain';
  let confidence = null;

  if (abstainReasons.length === 0) {
    const expectedIsBest = ranking.best && ranking.best.color === task.expectedColorId;
    if (expectedIsBest) {
      const marginToSecond = dSecond - dExpected;
      if (dExpected <= EXACT_MATCH_DE || (dExpected <= MATCH_MAX_DE && marginToSecond >= MATCH_MIN_MARGIN)) {
        verdict = 'consistent';
        const closeness = Math.exp(-dExpected / 12);
        const marginFactor = Number.isFinite(marginToSecond) ? Math.min(1, marginToSecond / 10) : 1;
        const borderPenalty = borderContamination !== null ? Math.min(0.15, borderContamination * 0.2) : 0;
        confidence = round3(Math.max(0.05, Math.min(0.99, (0.55 * closeness + 0.25 * marginFactor + 0.20 * primaryShare) - borderPenalty)));
      } else if (dExpected <= MATCH_MAX_DE) {
        abstainReasons.push('ambiguous-color-match');
      } else {
        abstainReasons.push('borderline-color-distance');
      }
    } else {
      const marginOverBest = dExpected - dBest;
      const clearAltContradiction = dExpected >= CONTRADICTION_MIN_DE
        && marginOverBest >= CONTRADICTION_MIN_MARGIN
        && dBest <= CONTRADICTION_ALT_MAX_DE;
      const extremeContradiction = dExpected >= CONTRADICTION_EXTREME_DE
        && marginOverBest >= CONTRADICTION_MIN_MARGIN;
      if (clearAltContradiction || extremeContradiction) {
        verdict = 'contradiction';
        const marginFactor = Math.min(1, marginOverBest / 18);
        const mismatchFactor = 1 - Math.exp(-Math.max(0, dExpected - 8) / 14);
        const borderPenalty = borderContamination !== null ? Math.min(0.15, borderContamination * 0.2) : 0;
        confidence = round3(Math.max(0.05, Math.min(0.99, (0.45 * marginFactor + 0.35 * mismatchFactor + 0.20 * primaryShare) - borderPenalty)));
      } else {
        abstainReasons.push(dExpected <= MATCH_MAX_DE ? 'ambiguous-color-match' : 'borderline-color-distance');
      }
    }
  }

  return {
    ...baseResult,
    verdict,
    confidence: verdict === 'uncertain' ? null : confidence,
    abstainReasons,
    pixelRect,
    observed: {
      srgb: observedRgb,
      hex: rgbToHex(observedRgb),
      lab: observedLab.map(round2),
      primaryShare: round3(primaryShare),
      secondaryShare: round3(secondaryShare),
      secondaryLab: secondaryLab ? secondaryLab.map(round2) : null,
      modeSeparation: modeSeparation !== null ? round2(modeSeparation) : null,
      clusterSpread: round2(clusterSpread),
      borderContamination,
      corePixelCount: coreLabs.length,
      validPixelCount: totalOpaque,
      opaqueRatio: round3(opaqueRatio),
      backgroundMatch,
    },
    expectedDistance: {
      deltaE: round2(dExpected),
      deltaE00: round2(dExpectedExact),
      rank: ranking.expectedRank,
    },
    rankedColors: ranking.rankedColors,
    alternatives: ranking.alternatives,
  };
}

function aggregatePerPart(comparisons, warnings) {
  const byPart = new Map();
  for (const c of comparisons) {
    if (!byPart.has(c.partId)) byPart.set(c.partId, []);
    byPart.get(c.partId).push(c);
  }

  const perPart = {};
  const crossViewDisagreements = [];

  for (const [partId, items] of byPart.entries()) {
    const first = items[0];
    const photoIds = [...new Set(items.map((c) => c.photoId))];
    const verdicts = { consistent: 0, contradiction: 0, uncertain: 0 };
    for (const c of items) verdicts[c.verdict]++;

    const decisive = items.filter((c) => c.verdict === 'consistent' || c.verdict === 'contradiction');

    // Compute inter-view Lab divergence across distinct photos and intra-view conflicts.
    let maxInterViewDeltaE = null;
    let crossVerdictConflict = false;
    let crossColorConflict = false;
    let intraViewDisagreement = false;

    for (let i = 0; i < decisive.length; i++) {
      for (let j = i + 1; j < decisive.length; j++) {
        const a = decisive[i];
        const b = decisive[j];
        const samePhoto = a.photoId === b.photoId;
        const dLab = (a.observed?.lab && b.observed?.lab)
          ? deltaE2000(a.observed.lab, b.observed.lab, { kL: ILLUM_KL })
          : 0;
        const topA = a.rankedColors?.[0]?.color ?? null;
        const topB = b.rankedColors?.[0]?.color ?? null;
        const vConflict = a.verdict !== b.verdict;
        const cConflict = dLab >= CROSS_VIEW_COLOR_CONFLICT_DE && topA !== null && topB !== null && topA !== topB;

        if (!samePhoto) {
          if (maxInterViewDeltaE === null || dLab > maxInterViewDeltaE) maxInterViewDeltaE = dLab;
          if (vConflict) crossVerdictConflict = true;
          if (cConflict) crossColorConflict = true;
        } else if (vConflict || cConflict) {
          intraViewDisagreement = true;
        }
      }
    }

    // Also compute maxInterViewDeltaE across all views with valid observed.lab (even if uncertain) for diagnostics.
    if (maxInterViewDeltaE === null && photoIds.length >= 2) {
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          if (items[i].photoId === items[j].photoId) continue;
          if (!items[i].observed?.lab || !items[j].observed?.lab) continue;
          const d = deltaE2000(items[i].observed.lab, items[j].observed.lab, { kL: ILLUM_KL });
          if (maxInterViewDeltaE === null || d > maxInterViewDeltaE) maxInterViewDeltaE = d;
        }
      }
    }

    const disagreementReasons = [];
    if (crossVerdictConflict) disagreementReasons.push('verdict-disagreement');
    if (crossColorConflict) disagreementReasons.push('color-disagreement');
    const disagreement = disagreementReasons.length > 0;

    if (disagreement) {
      for (const c of items) c.crossViewDisagreement = true;
      const topColors = [...new Set(decisive.map((c) => c.rankedColors?.[0]?.color).filter((v) => v != null))];
      const rec = {
        partId,
        part: first.part,
        expectedColor: first.expectedColor.color,
        photoIds,
        regionIndices: items.map((c) => c.regionIndex),
        verdicts: { ...verdicts },
        topColors,
        maxInterViewDeltaE: maxInterViewDeltaE !== null ? round2(maxInterViewDeltaE) : null,
        reasons: disagreementReasons,
      };
      crossViewDisagreements.push(rec);
      warnings.push({
        code: 'cross-view-disagreement',
        msg: `Part "${partId}" (${first.part}, expected color ${first.expectedColor.color}) has cross-view appearance disagreement across photos [${photoIds.join(', ')}] (${disagreementReasons.join(', ')}).`,
        partId,
        photoIds,
      });
    } else if (intraViewDisagreement) {
      warnings.push({
        code: 'same-view-disagreement',
        msg: `Part "${partId}" (${first.part}) has conflicting local appearance observations within the same photo.`,
        partId,
        photoIds,
      });
    }

    // Aggregate consensus alternative ranking across decisive observations.
    const altAccum = new Map();
    for (const c of decisive) {
      for (const alt of c.alternatives || []) {
        let entry = altAccum.get(alt.color);
        if (!entry) {
          entry = {
            color: alt.color, name: alt.name, zh: alt.zh, hex: alt.hex,
            sumDeltaE: 0, count: 0, topVotes: 0,
          };
          altAccum.set(alt.color, entry);
        }
        entry.sumDeltaE += alt.deltaE;
        entry.count++;
        if (c.rankedColors?.[0]?.color === alt.color) entry.topVotes++;
      }
    }
    const consensusAlternatives = [...altAccum.values()]
      .map((e) => ({
        color: e.color,
        name: e.name,
        zh: e.zh,
        hex: e.hex,
        meanDeltaE: round2(e.sumDeltaE / e.count),
        viewsSupporting: e.count,
        topRankVotes: e.topVotes,
      }))
      .sort((a, b) => (b.topRankVotes - a.topRankVotes) || (a.meanDeltaE - b.meanDeltaE) || (a.color - b.color))
      .slice(0, 5);

    let status = 'uncertain';
    if (disagreement) {
      status = 'disagreement';
    } else if (verdicts.contradiction > 0 && verdicts.consistent === 0) {
      status = 'contradiction';
    } else if (verdicts.consistent > 0 && verdicts.contradiction === 0) {
      status = 'consistent';
    }

    perPart[partId] = {
      partId,
      part: first.part,
      expectedColor: first.expectedColor.color,
      regionCount: items.length,
      photoIds,
      verdicts,
      status,
      disagreement,
      disagreementReasons,
      intraViewDisagreement,
      maxInterViewDeltaE: maxInterViewDeltaE !== null ? round2(maxInterViewDeltaE) : null,
      consensusAlternatives,
      identityAccepted: false,
    };
  }

  return { perPart, crossViewDisagreements };
}

function emptyStats(totalRegions = 0) {
  return {
    format: LOCAL_APPEARANCE_FORMAT,
    totalRegions,
    evaluatedRegions: 0,
    rejectedRegions: 0,
    uniquePhotosRequested: 0,
    uniquePhotosDecoded: 0,
    uniqueParts: 0,
    verdicts: { consistent: 0, contradiction: 0, uncertain: 0 },
    crossViewDisagreementCount: 0,
    crossViewDisagreements: [],
    perPart: {},
    identityAcceptedAny: false,
  };
}

/**
 * Compare explicit human-annotated local photo patches against referenced model parts'
 * expected LDraw colors, rank plausible catalog alternatives, and aggregate per-part
 * cross-view disagreements.
 *
 * @param {object} model BrickKit model `{ parts: [{ id, part, color, evidence?: string[] }] }`
 * @param {object} photoSet Photos manifest `{ photos: [{ id, kind, file, sha256? }] }`
 * @param {Array<{ photoId: string, partId: string, rectNorm: [number, number, number, number] }>} regions
 * @param {{
 *   dir: string,
 *   colors?: object,
 *   topK?: number,
 *   includeTransparent?: boolean,
 *   requireSha256?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   errors: Array<{ code: string, msg: string, [k: string]: any }>,
 *   warnings: Array<{ code: string, msg: string, [k: string]: any }>,
 *   stats: object,
 *   comparisons: Array<object>,
 * }>}
 */
export async function compareLocalAppearance(model, photoSet, regions, options = {}) {
  const errors = [];
  const warnings = [];
  const opts = options && typeof options === 'object' ? options : {};

  // ---- 1) Top-level input validation ----
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) {
    errors.push({ code: 'invalid-model', msg: 'model must be an object containing a parts array.' });
  }
  if (!photoSet || typeof photoSet !== 'object' || !Array.isArray(photoSet.photos)) {
    errors.push({ code: 'invalid-photo-set', msg: 'photoSet must be an object containing a photos array.' });
  }
  if (!Array.isArray(regions)) {
    errors.push({ code: 'invalid-regions', msg: 'regions must be an array of { photoId, partId, rectNorm } entries.' });
  }

  let dirInfo = null;
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) {
    errors.push({ code: 'invalid-dir', msg: 'options.dir must be a non-empty directory path string.' });
  } else {
    try {
      const resolvedDir = path.resolve(opts.dir);
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
        errors.push({ code: 'invalid-dir', msg: 'options.dir does not point to an existing directory.' });
      } else {
        dirInfo = { dir: resolvedDir, realDir: fs.realpathSync(resolvedDir) };
      }
    } catch {
      errors.push({ code: 'invalid-dir', msg: 'options.dir could not be accessed as a directory.' });
    }
  }

  let colorIndex = null;
  try {
    colorIndex = opts.colors ? buildColorIndex(opts.colors.colors || opts.colors) : loadDefaultColors();
    if (!colorIndex || colorIndex.size === 0) {
      errors.push({ code: 'invalid-colors', msg: 'LDraw color catalog is empty or invalid.' });
    }
  } catch (e) {
    errors.push({ code: 'invalid-colors', msg: `Failed to load LDraw color catalog: ${e?.message || e}` });
  }

  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      warnings,
      stats: emptyStats(Array.isArray(regions) ? regions.length : 0),
      comparisons: [],
    };
  }

  if (regions.length === 0) {
    warnings.push({ code: 'no-regions', msg: 'No explicit regions were provided; no local appearance evidence evaluated.' });
    return {
      ok: true,
      errors,
      warnings,
      stats: emptyStats(0),
      comparisons: [],
    };
  }

  // ---- 2) Index photos and parts (detecting duplicate IDs rather than silently overwriting) ----
  const photosById = new Map();
  const duplicatePhotoIds = new Set();
  for (const ph of photoSet.photos) {
    if (!ph || typeof ph !== 'object' || typeof ph.id !== 'string' || !ph.id.trim()) continue;
    const id = ph.id;
    if (photosById.has(id)) duplicatePhotoIds.add(id);
    else photosById.set(id, ph);
  }

  const partsById = new Map();
  const duplicatePartIds = new Set();
  for (const pt of model.parts) {
    if (!pt || typeof pt !== 'object' || typeof pt.id !== 'string' || !pt.id.trim()) continue;
    const id = pt.id;
    if (partsById.has(id)) duplicatePartIds.add(id);
    else partsById.set(id, pt);
  }

  // ---- 3) Validate every region & group eligible tasks by photoId ----
  const tasksByPhoto = new Map();
  let rejectedRegions = 0;

  for (let i = 0; i < regions.length; i++) {
    const reg = regions[i];
    if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
      errors.push({ code: 'invalid-region', msg: `Region[${i}] must be an object with photoId, partId, rectNorm.`, regionIndex: i });
      rejectedRegions++;
      continue;
    }

    const photoId = typeof reg.photoId === 'string' && reg.photoId.trim() ? reg.photoId : null;
    const partId = typeof reg.partId === 'string' && reg.partId.trim() ? reg.partId : null;
    if (!photoId || !partId) {
      errors.push({ code: 'invalid-region', msg: `Region[${i}] must declare non-empty string photoId and partId.`, regionIndex: i });
      rejectedRegions++;
      continue;
    }

    const rectCheck = validateRectNorm(reg.rectNorm);
    if (!rectCheck.ok) {
      errors.push({ code: 'invalid-rect', msg: `Region[${i}] (${photoId}/${partId}) has invalid rectNorm: ${rectCheck.reason}.`, regionIndex: i, photoId, partId });
      rejectedRegions++;
      continue;
    }

    if (duplicatePhotoIds.has(photoId)) {
      errors.push({ code: 'duplicate-photo-id', msg: `Region[${i}] references duplicated photoId "${photoId}" in photoSet.`, regionIndex: i, photoId, partId });
      rejectedRegions++;
      continue;
    }
    const photo = photosById.get(photoId);
    if (!photo) {
      errors.push({ code: 'unknown-photo', msg: `Region[${i}] references unknown photoId "${photoId}".`, regionIndex: i, photoId, partId });
      rejectedRegions++;
      continue;
    }

    if (!ALLOWED_KIND_SET.has(photo.kind)) {
      errors.push({
        code: 'unsupported-photo-kind',
        msg: `Region[${i}] references photo "${photoId}" with kind "${photo.kind ?? '(missing)'}"; only ${ALLOWED_LOCAL_PHOTO_KINDS.join('/')} photos are allowed.`,
        regionIndex: i,
        photoId,
        partId,
      });
      rejectedRegions++;
      continue;
    }

    if (duplicatePartIds.has(partId)) {
      errors.push({ code: 'duplicate-part-id', msg: `Region[${i}] references duplicated partId "${partId}" in model.parts.`, regionIndex: i, photoId, partId });
      rejectedRegions++;
      continue;
    }
    const part = partsById.get(partId);
    if (!part) {
      errors.push({ code: 'unknown-part', msg: `Region[${i}] references unknown partId "${partId}".`, regionIndex: i, photoId, partId });
      rejectedRegions++;
      continue;
    }

    const evidence = Array.isArray(part.evidence) ? part.evidence : [];
    if (!evidence.includes(photoId)) {
      errors.push({
        code: 'part-missing-photo-evidence',
        msg: `Region[${i}] maps part "${partId}" to photo "${photoId}", but part.evidence does not reference "${photoId}".`,
        regionIndex: i,
        photoId,
        partId,
      });
      rejectedRegions++;
      continue;
    }

    const expectedColorId = typeof part.color === 'number' && Number.isFinite(part.color) ? part.color : null;
    if (expectedColorId === null || !colorIndex.has(expectedColorId)) {
      errors.push({
        code: 'unknown-expected-color',
        msg: `Region[${i}] part "${partId}" has missing or unknown LDraw color "${part.color}".`,
        regionIndex: i,
        photoId,
        partId,
      });
      rejectedRegions++;
      continue;
    }

    if (colorIndex.get(expectedColorId).transparent) {
      warnings.push({
        code: 'transparent-expected-color',
        msg: `Region[${i}] part "${partId}" uses transparent LDraw color ${expectedColorId}; photo patch color may blend with underlying surfaces.`,
        regionIndex: i,
        photoId,
        partId,
      });
    }

    if (!tasksByPhoto.has(photoId)) tasksByPhoto.set(photoId, []);
    tasksByPhoto.get(photoId).push({
      regionIndex: i,
      photoId,
      photoKind: photo.kind,
      partId,
      partCode: part.part != null ? String(part.part) : null,
      expectedColorId,
      rectNorm: rectCheck.rect,
    });
  }

  // ---- 4) Decode each unique photo at most once & evaluate its regions sequentially ----
  const decodeImage = typeof opts._decodeImage === 'function' ? opts._decodeImage : loadImage;
  const resultsByIndex = new Map();
  let uniquePhotosDecoded = 0;

  for (const [photoId, tasks] of tasksByPhoto.entries()) {
    const photo = photosById.get(photoId);

    // Resolve path beneath dir (lexical + realpath symlink containment) before touching bytes.
    const pathRes = resolvePhotoFileBeneathDir(dirInfo, photo.file);
    if (!pathRes.ok) {
      errors.push({ code: pathRes.code, msg: `Photo "${photoId}": ${pathRes.msg}`, photoId });
      rejectedRegions += tasks.length;
      continue;
    }

    // Validate declared sha256 syntax before reading/decoding.
    const hasDeclaredSha = photo.sha256 !== undefined && photo.sha256 !== null;
    let declaredSha = null;
    if (hasDeclaredSha) {
      if (typeof photo.sha256 !== 'string' || !HEX64.test(photo.sha256.trim())) {
        errors.push({ code: 'photo-sha256-invalid', msg: `Photo "${photoId}" has malformed declared sha256 (expected 64 hex chars).`, photoId });
        rejectedRegions += tasks.length;
        continue;
      }
      declaredSha = photo.sha256.trim().toLowerCase();
    } else if (opts.requireSha256 === true) {
      errors.push({ code: 'photo-sha256-missing', msg: `Photo "${photoId}" is missing required sha256 digest.`, photoId });
      rejectedRegions += tasks.length;
      continue;
    }

    // Read file bytes once and verify declared SHA256 BEFORE decoding/scoring.
    let fileBuf;
    try {
      fileBuf = fs.readFileSync(pathRes.realPath);
    } catch {
      errors.push({ code: 'photo-missing', msg: `Photo "${photoId}" could not be read: ${safeFileLabel(photo.file)}`, photoId });
      rejectedRegions += tasks.length;
      continue;
    }

    const actualSha = sha256Bytes(fileBuf);
    let shaVerified = false;
    if (declaredSha) {
      if (actualSha !== declaredSha) {
        errors.push({
          code: 'photo-sha256-mismatch',
          msg: `Photo "${photoId}" SHA256 mismatch: file bytes do not match declared digest.`,
          photoId,
        });
        rejectedRegions += tasks.length;
        continue;
      }
      shaVerified = true;
    } else {
      warnings.push({
        code: 'photo-sha256-undeclared',
        msg: `Photo "${photoId}" has no declared sha256; appearance was evaluated without hash verification.`,
        photoId,
      });
    }

    // Decode image once; do not retain references across loop iterations.
    let img;
    try {
      img = await decodeImage(fileBuf);
      if (!img || !Number.isFinite(img.width) || !Number.isFinite(img.height) || img.width <= 0 || img.height <= 0) {
        throw new Error('decoded image has invalid dimensions');
      }
    } catch (e) {
      errors.push({
        code: 'photo-decode-failed',
        msg: `Photo "${photoId}" failed to decode: ${e?.message || e}`,
        photoId,
      });
      rejectedRegions += tasks.length;
      continue;
    }

    uniquePhotosDecoded++;
    const photoBg = analyzePhotoBackground(img);
    const sha256Meta = { declared: declaredSha, actual: actualSha, verified: shaVerified };

    for (const task of tasks) {
      const comparison = evaluatePatchOnImage(img, photoBg, task, colorIndex, sha256Meta, opts);
      resultsByIndex.set(task.regionIndex, comparison);
    }
    // `img` and `fileBuf` fall out of scope here before reading the next photo.
  }

  // ---- 5) Reassemble comparisons in original region order & aggregate cross-view stats ----
  const comparisons = [];
  for (let i = 0; i < regions.length; i++) {
    if (resultsByIndex.has(i)) comparisons.push(resultsByIndex.get(i));
  }

  const { perPart, crossViewDisagreements } = aggregatePerPart(comparisons, warnings);

  const verdicts = { consistent: 0, contradiction: 0, uncertain: 0 };
  for (const c of comparisons) verdicts[c.verdict]++;

  const stats = {
    format: LOCAL_APPEARANCE_FORMAT,
    totalRegions: regions.length,
    evaluatedRegions: comparisons.length,
    rejectedRegions,
    uniquePhotosRequested: tasksByPhoto.size,
    uniquePhotosDecoded,
    uniqueParts: Object.keys(perPart).length,
    verdicts,
    crossViewDisagreementCount: crossViewDisagreements.length,
    crossViewDisagreements,
    perPart,
    identityAcceptedAny: false,
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
    comparisons,
  };
}
