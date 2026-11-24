/**
 * visual-hull.js: Multi-View 3D Visual Hull voxel-carving & greedy brick/slope fitting.
 *
 * Given >= 2 calibrated view masks (e.g. front + side, or front + side + top/bottom),
 * carves a discrete 3D voxel volume (studs x plates x studs) representing the visual hull intersection.
 * Then quantizes the carved voxels into interlocking Lego bricks, slopes, and plates with running-bond
 * parity alternation across vertical layers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATE, validate } from './core.js';
import { maskBBox } from './diff.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let DEFAULT_CATALOG = null;
function getDefaultCatalog() {
  if (!DEFAULT_CATALOG) {
    try {
      const p = path.join(__dirname, '../../catalog/parts.json');
      if (fs.existsSync(p)) DEFAULT_CATALOG = JSON.parse(fs.readFileSync(p, 'utf8'));
      else DEFAULT_CATALOG = { parts: {} };
    } catch {
      DEFAULT_CATALOG = { parts: {} };
    }
  }
  return DEFAULT_CATALOG;
}

let DEFAULT_COLORS = null;
function getDefaultColors() {
  if (!DEFAULT_COLORS) {
    try {
      const p = path.join(__dirname, '../../catalog/colors.json');
      if (fs.existsSync(p)) DEFAULT_COLORS = JSON.parse(fs.readFileSync(p, 'utf8')).colors || {};
      else DEFAULT_COLORS = {};
    } catch {
      DEFAULT_COLORS = {};
    }
  }
  return DEFAULT_COLORS;
}

function srgbToLabScalar(r, g, b) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lr = lin(r), lg = lin(g), lb = lin(b);
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function hexToRgbTriplet(hex) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const PALETTE_CACHE = new WeakMap();
const PALETTE_TRANS_CACHE = new WeakMap();
function getPaletteEntries(opts = {}) {
  const rawMap = opts.palette || opts.colors || getDefaultColors();
  const includeTrans = Boolean(opts.includeTransparent || opts.preferTransparent);
  const cache = includeTrans ? PALETTE_TRANS_CACHE : PALETTE_CACHE;
  if (rawMap && typeof rawMap === 'object' && cache.has(rawMap)) return cache.get(rawMap);

  const list = [];
  const pushEntry = (id, entry) => {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') return;
    const isTransparent = entry.alpha != null && Number(entry.alpha) < 1;
    if (!includeTrans && isTransparent) return;
    const rgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgbTriplet(entry.hex);
    if (!rgb) return;
    const [L, a, b] = srgbToLabScalar(rgb[0], rgb[1], rgb[2]);
    list.push({ id: numId, L, a, b, r: rgb[0], g: rgb[1], bb: rgb[2], isTransparent });
  };

  if (Array.isArray(rawMap)) {
    for (const item of rawMap) {
      if (item && item.id != null) pushEntry(item.id, item);
    }
  } else if (rawMap && typeof rawMap === 'object') {
    for (const [id, entry] of Object.entries(rawMap)) pushEntry(id, entry);
  }
  if (rawMap && typeof rawMap === 'object') cache.set(rawMap, list);
  return list;
}

/**
 * Maps an sRGB triplet to the nearest LDraw color ID in CIELAB perceptual space.
 */
export function mapRgbToLdrawColor(r, g, b, opts = {}) {
  const palette = getPaletteEntries(opts);
  if (!palette.length) return opts.defaultColor ?? 71;
  const preferTrans = Boolean(opts.preferTransparent);
  const candidates = (preferTrans && palette.some((p) => p.isTransparent))
    ? palette.filter((p) => p.isTransparent)
    : palette;
  const [L, a, bb] = srgbToLabScalar(r, g, b);
  let bestId = candidates[0].id;
  let bestD2 = Infinity;
  for (const p of candidates) {
    const dL = L - p.L, da = a - p.a, db = bb - p.b;
    const d2 = dL * dL + da * da + db * db;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestId = p.id;
    }
  }
  return bestId;
}

function normalizeRect(rect, w, h) {
  if (!rect) return { x0: 0, y0: 0, x1: w, y1: h };
  const rx = Array.isArray(rect) ? rect[0] : rect.x;
  const ry = Array.isArray(rect) ? rect[1] : rect.y;
  const rw = Array.isArray(rect) ? rect[2] : rect.w;
  const rh = Array.isArray(rect) ? rect[3] : rect.h;
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(Number(rx) || 0)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(Number(ry) || 0)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil((Number(rx) || 0) + (Number(rw) || w))));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil((Number(ry) || 0) + (Number(rh) || h))));
  return { x0, y0, x1, y1 };
}

/**
 * M14 贴纸/印刷区防碎拼启发式检测：
 * 检测平缓外轮廓内部的高频颜色熵与内部纹理边缘密度，防止下游把印刷光面板/斜砖切碎为 1×1 异色马赛克。
 */
export function detectStickerOrPrintZone(rgba, mask, w, h, rect = null) {
  if (!rgba || typeof rgba.length !== 'number') {
    throw new Error('detectStickerOrPrintZone：rgba 必须是像素字节数组');
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`detectStickerOrPrintZone：w/h 必须是正整数，收到 ${JSON.stringify([w, h])}`);
  }
  const { x0, y0, x1, y1 } = normalizeRect(rect, w, h);
  const rw = x1 - x0;
  const rh = y1 - y0;
  const margin = Math.min(rw, rh) >= 12 ? 2 : 1;

  const isFg = (x, y) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return false;
    return mask ? Boolean(mask[y * w + x]) : true;
  };
  const isInteriorFg = (x, y) => {
    if (!isFg(x, y)) return false;
    if (x - x0 < margin || x1 - 1 - x < margin || y - y0 < margin || y1 - 1 - y < margin) return false;
    if (!mask) return true;
    return isFg(x - margin, y) && isFg(x + margin, y) && isFg(x, y - margin) && isFg(x, y + margin);
  };

  const bins = new Map();
  let interiorPixels = 0;
  let edgeHits = 0;
  let edgeChecks = 0;

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!isInteriorFg(x, y)) continue;
      interiorPixels++;
      const idx = (y * w + x) * 4;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      const qKey = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      bins.set(qKey, (bins.get(qKey) || 0) + 1);

      if (isInteriorFg(x + 1, y)) {
        const rIdx = (y * w + x + 1) * 4;
        const diff = Math.max(Math.abs(r - rgba[rIdx]), Math.abs(g - rgba[rIdx + 1]), Math.abs(b - rgba[rIdx + 2]));
        edgeChecks++;
        if (diff > 28) edgeHits++;
      }
      if (isInteriorFg(x, y + 1)) {
        const bIdx = ((y + 1) * w + x) * 4;
        const diff = Math.max(Math.abs(r - rgba[bIdx]), Math.abs(g - rgba[bIdx + 1]), Math.abs(b - rgba[bIdx + 2]));
        edgeChecks++;
        if (diff > 28) edgeHits++;
      }
    }
  }

  let colorEntropy = 0;
  if (interiorPixels > 0) {
    for (const cnt of bins.values()) {
      const p = cnt / interiorPixels;
      colorEntropy -= p * Math.log2(p);
    }
  }
  const edgeDensity = edgeChecks > 0 ? edgeHits / edgeChecks : 0;
  const likelyPrintedOrStickered = interiorPixels >= 16
    && ((edgeDensity >= 0.06 && colorEntropy >= 0.85) || colorEntropy >= 1.75 || edgeDensity >= 0.14);

  return {
    likelyPrintedOrStickered,
    edgeDensity: +edgeDensity.toFixed(4),
    colorEntropy: +colorEntropy.toFixed(4),
    interiorPixels,
    advice: likelyPrintedOrStickered
      ? '检测到平滑外轮廓内部存在高频印刷/贴纸纹理，建议保持整块光面板/斜砖（tile/slope），勿切碎为 1×1 异色马赛克'
      : null,
  };
}

/**
 * M14 透明件候选识别：检测强高光条带（L>=88 且低饱和）与背景透射混色特征。
 */
export function detectTransparentCandidate(rgba, mask, w, h, rect = null, bgLab = null) {
  if (!rgba || typeof rgba.length !== 'number') {
    throw new Error('detectTransparentCandidate：rgba 必须是像素字节数组');
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`detectTransparentCandidate：w/h 必须是正整数，收到 ${JSON.stringify([w, h])}`);
  }
  const { x0, y0, x1, y1 } = normalizeRect(rect, w, h);

  let refBgLab = Array.isArray(bgLab) && bgLab.length >= 3 ? bgLab : null;
  if (!refBgLab && mask) {
    let bL = 0, ba = 0, bb = 0, bn = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) continue;
        const idx = (y * w + x) * 4;
        const [L, a, b] = srgbToLabScalar(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
        bL += L; ba += a; bb += b; bn++;
      }
    }
    if (bn > 0) refBgLab = [bL / bn, ba / bn, bb / bn];
  }
  if (!refBgLab) refBgLab = [96, 0, 0];

  const fgLabs = [];
  let sumL = 0, sumA = 0, sumB = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (mask && !mask[y * w + x]) continue;
      const idx = (y * w + x) * 4;
      const lab = srgbToLabScalar(rgba[idx], rgba[idx + 1], rgba[idx + 2]);
      fgLabs.push(lab);
      sumL += lab[0]; sumA += lab[1]; sumB += lab[2];
    }
  }
  const n = fgLabs.length;
  if (n < 16) {
    return {
      isTransparentCandidate: false,
      confidence: 0,
      highlightRatio: 0,
      bgBleedRatio: 0,
      lumaStd: 0,
      meanLab: [0, 0, 0],
      bgLab: refBgLab.map((v) => +v.toFixed(2)),
      reason: 'too-few-pixels',
    };
  }

  const meanLab = [sumL / n, sumA / n, sumB / n];
  let varL = 0;
  let highlights = 0;
  let bgBleeds = 0;
  for (const [L, a, b] of fgLabs) {
    varL += (L - meanLab[0]) * (L - meanLab[0]);
    const chroma = Math.hypot(a, b);
    if ((L >= 88 && chroma <= 22) || (L - meanLab[0] >= 16 && chroma <= 32)) {
      highlights++;
    }
    const distBg = Math.hypot(L - refBgLab[0], a - refBgLab[1], b - refBgLab[2]);
    if (distBg < 36) {
      bgBleeds++;
    }
  }
  const lumaStd = Math.sqrt(varL / n);
  const highlightRatio = highlights / n;
  const bgBleedRatio = bgBleeds / n;

  const isTransparentCandidate = (highlightRatio >= 0.03 && (bgBleedRatio >= 0.12 || lumaStd >= 8))
    || (bgBleedRatio >= 0.30 && lumaStd >= 6);
  const confidence = Math.max(0, Math.min(1,
    0.45 * Math.min(1, highlightRatio / 0.15)
    + 0.35 * Math.min(1, bgBleedRatio / 0.5)
    + 0.20 * Math.min(1, lumaStd / 18)
  ));

  return {
    isTransparentCandidate,
    confidence: +confidence.toFixed(4),
    highlightRatio: +highlightRatio.toFixed(4),
    bgBleedRatio: +bgBleedRatio.toFixed(4),
    lumaStd: +lumaStd.toFixed(3),
    meanLab: meanLab.map((v) => +v.toFixed(2)),
    bgLab: refBgLab.map((v) => +v.toFixed(2)),
    reason: isTransparentCandidate ? 'specular-and-bg-bleed' : 'opaque-matte',
  };
}

/**
 * 3D Discrete Voxel Grid representing a Lego bounding volume.
 * x: 0 .. xStuds - 1 (in studs)
 * y: 0 .. yPlates - 1 (in plates, height = y * PLATE)
 * z: 0 .. zStuds - 1 (in studs)
 */
export class VoxelGrid {
  constructor(dims = {}) {
    const d = dims || {};
    this.xStuds = Math.max(1, Math.round(d.xStuds || d.w || 8));
    this.yPlates = Math.max(1, Math.round(d.yPlates || d.h || 9));
    this.zStuds = Math.max(1, Math.round(d.zStuds || d.d || 8));
    this.dims = { xStuds: this.xStuds, yPlates: this.yPlates, zStuds: this.zStuds };

    const total = this.xStuds * this.yPlates * this.zStuds;
    this.data = new Uint8Array(total);
    this.colors = new Int16Array(total).fill(-1);
    this.rgbColors = new Int32Array(total).fill(-1);
  }

  idx(x, y, z) {
    return (y * this.zStuds + z) * this.xStuds + x;
  }

  inBounds(x, y, z) {
    return x >= 0 && x < this.xStuds && y >= 0 && y < this.yPlates && z >= 0 && z < this.zStuds;
  }

  get(x, y, z) {
    if (!this.inBounds(x, y, z)) return 0;
    return this.data[this.idx(x, y, z)];
  }

  set(x, y, z, val = 1) {
    if (!this.inBounds(x, y, z)) return;
    this.data[this.idx(x, y, z)] = val ? 1 : 0;
  }

  getColor(x, y, z) {
    if (!this.inBounds(x, y, z)) return null;
    const c = this.colors[this.idx(x, y, z)];
    return c >= 0 ? c : null;
  }

  setColor(x, y, z, col) {
    if (!this.inBounds(x, y, z)) return;
    this.colors[this.idx(x, y, z)] = col != null && Number.isFinite(Number(col)) ? Number(col) : -1;
  }

  getRgb(x, y, z) {
    if (!this.inBounds(x, y, z)) return null;
    const packed = this.rgbColors[this.idx(x, y, z)];
    if (packed < 0) return null;
    return [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
  }

  setRgb(x, y, z, r, g, b) {
    if (!this.inBounds(x, y, z)) return;
    this.rgbColors[this.idx(x, y, z)] = ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
  }

  count() {
    let n = 0;
    for (let i = 0; i < this.data.length; i++) if (this.data[i]) n++;
    return n;
  }

  fillRatio() {
    return +(this.count() / Math.max(1, this.data.length)).toFixed(4);
  }

  layerCount(y) {
    if (y < 0 || y >= this.yPlates) return 0;
    let n = 0;
    for (let z = 0; z < this.zStuds; z++) {
      for (let x = 0; x < this.xStuds; x++) {
        if (this.data[this.idx(x, y, z)]) n++;
      }
    }
    return n;
  }

  layerOccupancy(y) {
    const rows = [];
    for (let z = 0; z < this.zStuds; z++) {
      const row = new Uint8Array(this.xStuds);
      for (let x = 0; x < this.xStuds; x++) {
        row[x] = this.data[this.idx(x, y, z)];
      }
      rows.push(row);
    }
    return rows;
  }
}

/**
 * Projects a 3D point in world coordinates through an orthographic camera matching BrickKit conventions.
 */
function getCameraProjection(az, el, roll, dims, pad = 0.08) {
  const X = dims.xStuds;
  const Y = dims.yPlates * PLATE;
  const Z = dims.zStuds;

  const cx = X * 0.5;
  const cy = Y * 0.5;
  const cz = Z * 0.5;

  const clampedEl = Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el;
  const a = (az * Math.PI) / 180;
  const e = (clampedEl * Math.PI) / 180;

  const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  const X_cam = [Math.cos(a), 0, -Math.sin(a)];
  const Y_cam = [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)];

  const rollRad = (roll * Math.PI) / 180;
  const cosR = Math.cos(rollRad);
  const sinR = Math.sin(rollRad);

  const u_axis = [
    cosR * X_cam[0] + sinR * Y_cam[0],
    cosR * X_cam[1] + sinR * Y_cam[1],
    cosR * X_cam[2] + sinR * Y_cam[2],
  ];
  const v_axis = [
    -sinR * X_cam[0] + cosR * Y_cam[0],
    -sinR * X_cam[1] + cosR * Y_cam[1],
    -sinR * X_cam[2] + cosR * Y_cam[2],
  ];

  let minXc = Infinity, maxXc = -Infinity;
  let minYc = Infinity, maxYc = -Infinity;
  let hw = 0, hh = 0;

  for (let i = 0; i < 8; i++) {
    const kx = (i & 1) ? X : 0;
    const ky = (i & 2) ? Y : 0;
    const kz = (i & 4) ? Z : 0;
    const dx = kx - cx, dy = ky - cy, dz = kz - cz;
    const px = dx * u_axis[0] + dy * u_axis[1] + dz * u_axis[2];
    const py = dx * v_axis[0] + dy * v_axis[1] + dz * v_axis[2];
    if (px < minXc) minXc = px;
    if (px > maxXc) maxXc = px;
    if (py < minYc) minYc = py;
    if (py > maxYc) maxYc = py;
    hw = Math.max(hw, Math.abs(px));
    hh = Math.max(hh, Math.abs(py));
  }

  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;

  hw *= (1 + pad);
  hh *= (1 + pad);

  return {
    cx, cy, cz,
    u_axis, v_axis, dir,
    minXc, maxXc, minYc, maxYc,
    hw, hh,
  };
}

/**
 * Cleans isolated background noise speckles from a binary foreground mask without eroding
 * multi-part Lego silhouettes (keeps largest component + components >= 1.5% of largest or within 4% bbox margin).
 */
export function cleanMaskForHull(mask, w, h) {
  if (!mask || !w || !h) return { mask, removedPixels: 0, componentsKept: 0, componentsDropped: 0 };
  const n = w * h;
  const vis = new Uint8Array(n);
  const queue = new Int32Array(n);
  const comps = [];

  for (let i = 0; i < n; i++) {
    if (!mask[i] || vis[i]) continue;
    let qh = 0, qt = 0;
    queue[qt++] = i;
    vis[i] = 1;
    let minX = i % w, maxX = minX, minY = (i / w) | 0, maxY = minY;
    while (qh < qt) {
      const cur = queue[qh++];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          if (nx < 0 || nx >= w) continue;
          const ni = ny * w + nx;
          if (mask[ni] && !vis[ni]) {
            vis[ni] = 1;
            queue[qt++] = ni;
          }
        }
      }
    }
    const pixels = queue.slice(0, qt);
    comps.push({ area: qt, minX, maxX, minY, maxY, pixels });
  }

  if (comps.length <= 1) {
    return { mask, removedPixels: 0, componentsKept: comps.length, componentsDropped: 0 };
  }

  comps.sort((a, b) => b.area - a.area);
  const largest = comps[0];
  const areaThreshold = Math.max(4, Math.floor(largest.area * 0.015));
  const pad = Math.max(4, Math.round(Math.min(w, h) * 0.04));

  const out = new Uint8Array(n);
  let kept = 0, dropped = 0, removedPixels = 0;
  for (const c of comps) {
    const nearLargest = c.maxX >= largest.minX - pad && c.minX <= largest.maxX + pad
      && c.maxY >= largest.minY - pad && c.minY <= largest.maxY + pad;
    if (c === largest || c.area >= areaThreshold || (nearLargest && c.area >= 3)) {
      kept++;
      for (let k = 0; k < c.pixels.length; k++) out[c.pixels[k]] = 1;
    } else {
      dropped++;
      removedPixels += c.area;
    }
  }
  return { mask: out, removedPixels, componentsKept: kept, componentsDropped: dropped };
}

function viewUnitVector(azDeg, elDeg) {
  const a = (Number(azDeg || 0) * Math.PI) / 180;
  const e = (Number(elDeg || 0) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function angleBetweenDirsDeg(d1, d2) {
  const dot = Math.max(-1, Math.min(1, d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

/**
 * Resolves declared vs calibrated pose for a view with consistency verification.
 */
export function resolveViewPose(photo, calibrationList = []) {
  const declaredPose = {
    az: Number(photo?.azimuth ?? photo?.az ?? 0),
    el: Number(photo?.elevation ?? photo?.el ?? 0),
    roll: Number(photo?.roll ?? 0),
  };
  const cal = Array.isArray(calibrationList)
    ? calibrationList.find((c) => c && !c.error && (c.photoId === photo?.id || (photo?.file && c.file === photo.file)))
    : null;

  if (!cal || !cal.calibrated) {
    return {
      declaredPose,
      adoptedPose: { ...declaredPose },
      poseSource: 'declared',
      poseReason: 'no-calibration-available',
    };
  }

  const calAz = Number(cal.calibrated.azimuth);
  const calEl = Number(cal.calibrated.elevation);
  const calRoll = cal.calibrated.roll !== undefined ? Number(cal.calibrated.roll) : declaredPose.roll;
  const finiteOk = Number.isFinite(calAz) && Number.isFinite(calEl) && Number.isFinite(calRoll);
  const bestScore = Number(cal.bestScore);
  const declaredScore = Number(cal.declaredScore);
  const scoreGain = Number.isFinite(Number(cal.scoreGain))
    ? Number(cal.scoreGain)
    : (Number.isFinite(bestScore) && Number.isFinite(declaredScore) ? bestScore - declaredScore : 0);
  const azChanged = Math.abs((((calAz - declaredPose.az) % 360) + 540) % 360 - 180);
  const elChanged = Math.abs(calEl - declaredPose.el);
  const rollChanged = Math.abs((((calRoll - declaredPose.roll) % 360) + 540) % 360 - 180);
  const hasChange = azChanged >= 1 || elChanged >= 1 || rollChanged >= 1;
  const consistent = finiteOk && (!Number.isFinite(bestScore) || bestScore >= 0.35)
    && (!Number.isFinite(declaredScore) || !Number.isFinite(bestScore) || bestScore >= declaredScore);

  if (consistent && hasChange && (cal.needsCorrection === true || scoreGain >= 0.02 || azChanged >= 10 || rollChanged >= 10)) {
    return {
      declaredPose,
      adoptedPose: { az: calAz, el: calEl, roll: calRoll },
      poseSource: 'calibrated',
      poseReason: cal.suggestion || `adopted-calibrated-pose(gain=${scoreGain.toFixed(3)})`,
    };
  }

  return {
    declaredPose,
    adoptedPose: { ...declaredPose },
    poseSource: 'declared',
    poseReason: consistent ? 'declared-pose-within-tolerance' : 'calibration-rejected-inconsistent',
  };
}

/**
 * Evaluates view independence, deduplicates near/duplicate angles, prefers unclipped views,
 * and computes viewCoverage + degradation status for Visual Hull carving.
 */
export function analyzeVisualHullViews(candidates, opts = {}) {
  const dupAngleDeg = opts.dupAngleDeg ?? 15;
  const axisAngleDeg = opts.axisAngleDeg ?? 20;
  const usableRaw = [];
  const droppedViews = [];

  for (const c of candidates || []) {
    const id = c.photo?.id || c.photoId || c.file || 'unknown';
    if (!c.maskInfo || !c.maskInfo.mask || c.maskInfo.degraded) {
      droppedViews.push({ photoId: id, file: c.photo?.file || c.file || null, reason: 'degraded-mask' });
      continue;
    }
    const pose = c.adoptedPose || {
      az: Number(c.photo?.azimuth ?? c.az ?? 0),
      el: Number(c.photo?.elevation ?? c.el ?? 0),
      roll: Number(c.photo?.roll ?? c.roll ?? 0),
    };
    usableRaw.push({
      ...c,
      photoId: id,
      file: c.photo?.file || c.file || null,
      declaredPose: c.declaredPose || pose,
      adoptedPose: pose,
      poseSource: c.poseSource || 'declared',
      poseReason: c.poseReason || 'declared',
      dirVec: viewUnitVector(pose.az, pose.el),
      confidence: Number(c.maskInfo.maskConfidence ?? c.maskInfo.confidence ?? 0.9),
      isClipped: Boolean(c.isClipped),
    });
  }

  // Prefer unclipped and higher-confidence masks when deduplicating
  usableRaw.sort((a, b) => {
    if (a.isClipped !== b.isClipped) return a.isClipped ? 1 : -1;
    return b.confidence - a.confidence;
  });

  const deduped = [];
  for (const v of usableRaw) {
    const near = deduped.find((k) => angleBetweenDirsDeg(v.dirVec, k.dirVec) < dupAngleDeg);
    if (near) {
      droppedViews.push({
        photoId: v.photoId,
        file: v.file,
        adoptedPose: v.adoptedPose,
        reason: 'duplicate-or-near-view',
        duplicateOf: near.photoId,
      });
      continue;
    }
    deduped.push(v);
  }

  // Exclude clipped views if unclipped views alone provide >= 2 independent viewing axes
  const countIndependentAxes = (list) => {
    const axes = [];
    for (const v of list) {
      const sameAxis = axes.some((ax) => {
        const ang = angleBetweenDirsDeg(v.dirVec, ax);
        return Math.min(ang, 180 - ang) < axisAngleDeg;
      });
      if (!sameAxis) axes.push(v.dirVec);
    }
    return axes.length;
  };

  const unclipped = deduped.filter((v) => !v.isClipped);
  let usableViews = deduped;
  if (unclipped.length >= 2 && countIndependentAxes(unclipped) >= 2 && deduped.some((v) => v.isClipped)) {
    for (const v of deduped) {
      if (v.isClipped) {
        droppedViews.push({ photoId: v.photoId, file: v.file, adoptedPose: v.adoptedPose, reason: 'clipped-view-excluded' });
      }
    }
    usableViews = unclipped;
  }

  const independentDirections = countIndependentAxes(usableViews);
  const horizViews = usableViews.filter((v) => Math.abs(v.adoptedPose.el) < 60);
  const hasTopOrBottom = usableViews.some((v) => Math.abs(v.adoptedPose.el) >= 60);
  const independentHoriz = countIndependentAxes(horizViews);

  let maxHorizPairDeg = 0;
  for (let i = 0; i < horizViews.length; i++) {
    for (let j = i + 1; j < horizViews.length; j++) {
      const ang = angleBetweenDirsDeg(horizViews[i].dirVec, horizViews[j].dirVec);
      maxHorizPairDeg = Math.max(maxHorizPairDeg, Math.min(ang, 180 - ang));
    }
  }
  const els = usableViews.map((v) => v.adoptedPose.el);
  const elevationSpreadDeg = els.length ? +(Math.max(...els) - Math.min(...els)).toFixed(1) : 0;

  const hasCollinearOnly = usableViews.length >= 2 && independentDirections < 2;
  const canCarve = usableViews.length >= 2 && independentDirections >= 2;
  const anyClipped = usableViews.some((v) => v.isClipped);
  const degraded = !canCarve || anyClipped;

  let reason = 'ok';
  if (usableViews.length === 0) reason = 'no-usable-views';
  else if (hasCollinearOnly) reason = 'collinear-views-only';
  else if (!canCarve) reason = 'insufficient-independent-views';
  else if (anyClipped) reason = 'clipped-view-included';

  return {
    usableViews,
    droppedViews,
    viewCoverage: {
      candidateCount: (candidates || []).length,
      usableCount: usableViews.length,
      droppedCount: droppedViews.length,
      independentDirections,
      independentHorizontalAxes: independentHoriz,
      hasHorizontalSpan: maxHorizPairDeg >= 25,
      hasTopOrBottom,
      hasCollinearOnly,
      azimuthSpreadDeg: +maxHorizPairDeg.toFixed(1),
      elevationSpreadDeg,
    },
    canCarve,
    degraded,
    reason,
  };
}

/**
 * Carves a 3D visual hull voxel volume from >= 2 calibrated view masks.
 *
 * @param {Array<object>} viewMasks - [{ az, el, roll=0, mask, w, h, colorImg?, bbox? }]
 * @param {object} dims - { xStuds, yPlates, zStuds }
 * @param {object} opts - { minVoteRatio, margin=1, pad=0.08, align='bbox', denoiseMask=true }
 * @returns {VoxelGrid}
 */
export function carveVisualHull(viewMasks, dims, opts = {}) {
  const grid = new VoxelGrid(dims);
  if (!viewMasks || viewMasks.length === 0) return grid;

  const pad = opts.pad ?? 0.08;
  const margin = opts.margin ?? 1;
  const align = opts.align ?? 'bbox';
  const denoiseMask = opts.denoiseMask !== false;
  const minVoteRatio = opts.minVoteRatio ?? (
    viewMasks.length <= 2 ? 1.0 : (viewMasks.length - 0.5) / viewMasks.length
  );

  // Pre-compute camera projections & tight foreground bboxes for all views
  const views = viewMasks.map((v) => {
    const az = v.adoptedPose?.az ?? v.azimuth ?? v.az ?? 0;
    const el = v.adoptedPose?.el ?? v.elevation ?? v.el ?? 0;
    const roll = v.camRoll ?? v.roll ?? v.adoptedPose?.roll ?? 0;
    const cam = getCameraProjection(az, el, roll, grid.dims, pad);
    const activeMask = (!v.bbox && denoiseMask) ? cleanMaskForHull(v.mask, v.w, v.h).mask : v.mask;
    const bbox = v.bbox || maskBBox(activeMask, v.w, v.h) || { minX: 0, maxX: v.w - 1, minY: 0, maxY: v.h - 1 };
    return {
      az,
      el,
      roll,
      mask: activeMask,
      w: v.w,
      h: v.h,
      colorImg: v.colorImg || null,
      bbox,
      cam,
    };
  });

  const X = grid.xStuds;
  const Y = grid.yPlates;
  const Z = grid.zStuds;

  for (let iy = 0; iy < Y; iy++) {
    const vy = (iy + 0.5) * PLATE;
    for (let iz = 0; iz < Z; iz++) {
      const vz = iz + 0.5;
      for (let ix = 0; ix < X; ix++) {
        const vx = ix + 0.5;

        let votes = 0;
        const colorVotes = new Map();

        for (const view of views) {
          const { cam, mask, w, h, bbox, colorImg } = view;
          const dx = vx - cam.cx;
          const dy = vy - cam.cy;
          const dz = vz - cam.cz;

          const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
          const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];

          let px, py;
          if (align === 'bbox' && bbox && (bbox.maxX > bbox.minX) && (bbox.maxY > bbox.minY)) {
            const u = (xc - cam.minXc) / Math.max(1e-6, cam.maxXc - cam.minXc);
            const t = (cam.maxYc - yc) / Math.max(1e-6, cam.maxYc - cam.minYc);
            px = Math.round(bbox.minX + u * (bbox.maxX - bbox.minX));
            py = Math.round(bbox.minY + t * (bbox.maxY - bbox.minY));
          } else {
            const ndcX = xc / cam.hw;
            const ndcY = yc / cam.hh;
            px = Math.round((ndcX + 1) * 0.5 * (w - 1));
            py = Math.round((1 - ndcY) * 0.5 * (h - 1));
          }

          let hit = false;
          // Check pixel with small margin
          if (px >= 0 && px < w && py >= 0 && py < h) {
            if (mask[py * w + px] > 0) {
              hit = true;
            } else if (margin > 0) {
              for (let dyP = -margin; dyP <= margin && !hit; dyP++) {
                const ny = py + dyP;
                if (ny < 0 || ny >= h) continue;
                for (let dxP = -margin; dxP <= margin; dxP++) {
                  const nx = px + dxP;
                  if (nx >= 0 && nx < w && mask[ny * w + nx] > 0) {
                    hit = true;
                    break;
                  }
                }
              }
            }
          }

          if (hit) {
            votes++;
            if (colorImg && px >= 0 && px < w && py >= 0 && py < h) {
              const stride = colorImg.length === w * h * 4 ? 4 : 3;
              const cIdx = (py * w + px) * stride;
              const a = stride === 4 ? colorImg[cIdx + 3] : 255;
              if (a > 0) {
                const r = colorImg[cIdx], g = colorImg[cIdx + 1], b = colorImg[cIdx + 2];
                const colKey = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
                const bucket = colorVotes.get(colKey);
                if (bucket) {
                  bucket.count++;
                  bucket.r += r;
                  bucket.g += g;
                  bucket.b += b;
                } else {
                  colorVotes.set(colKey, { count: 1, r, g, b });
                }
              }
            }
          }
        }

        const voteRatio = votes / views.length;
        if (voteRatio >= minVoteRatio) {
          grid.set(ix, iy, iz, 1);
          if (colorVotes.size > 0) {
            let bestBucket = null;
            for (const bucket of colorVotes.values()) {
              if (!bestBucket || bucket.count > bestBucket.count) bestBucket = bucket;
            }
            if (bestBucket) {
              const avgR = Math.round(bestBucket.r / bestBucket.count);
              const avgG = Math.round(bestBucket.g / bestBucket.count);
              const avgB = Math.round(bestBucket.b / bestBucket.count);
              grid.setRgb(ix, iy, iz, avgR, avgG, avgB);
              grid.setColor(ix, iy, iz, mapRgbToLdrawColor(avgR, avgG, avgB, opts));
            }
          }
        }
      }
    }
  }

  return grid;
}

// Standard brick candidates: [part, w, d, rot]
const BRICK_CANDIDATES_A = [
  ['3001', 4, 2, 0],
  ['3002', 3, 2, 0],
  ['3003', 2, 2, 0],
  ['3010', 4, 1, 0],
  ['3622', 3, 1, 0],
  ['3004', 2, 1, 0],
  ['3001', 2, 4, 90],
  ['3002', 2, 3, 90],
  ['3010', 1, 4, 90],
  ['3622', 1, 3, 90],
  ['3004', 1, 2, 90],
  ['3005', 1, 1, 0],
];

// Swapped orientation for running bond parity
const BRICK_CANDIDATES_B = [
  ['3001', 2, 4, 90],
  ['3002', 2, 3, 90],
  ['3003', 2, 2, 0],
  ['3010', 1, 4, 90],
  ['3622', 1, 3, 90],
  ['3004', 1, 2, 90],
  ['3001', 4, 2, 0],
  ['3002', 3, 2, 0],
  ['3010', 4, 1, 0],
  ['3622', 3, 1, 0],
  ['3004', 2, 1, 0],
  ['3005', 1, 1, 0],
];

const PLATE_CANDIDATES_A = [
  ['3020', 4, 2, 0],
  ['3021', 3, 2, 0],
  ['3022', 2, 2, 0],
  ['3023', 2, 1, 0],
  ['3020', 2, 4, 90],
  ['3021', 2, 3, 90],
  ['3023', 1, 2, 90],
  ['3024', 1, 1, 0],
];

const PLATE_CANDIDATES_B = [
  ['3020', 2, 4, 90],
  ['3021', 2, 3, 90],
  ['3022', 2, 2, 0],
  ['3023', 1, 2, 90],
  ['3020', 4, 2, 0],
  ['3021', 3, 2, 0],
  ['3023', 2, 1, 0],
  ['3024', 1, 1, 0],
];

/**
 * Suppresses isolated single-voxel color noise in a non-mutating Int16Array copy:
 * only flips voxel (x, y, z) when >= 3 horizontal neighbors share one different color cNbr
 * and neither vertical neighbor shares the voxel's original color.
 */
function buildDenoisedColorBuffer(voxelGrid) {
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const out = new Int16Array(voxelGrid.colors);

  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!voxelGrid.get(x, y, z)) continue;
        const c0 = voxelGrid.getColor(x, y, z);
        if (c0 == null) continue;
        const upSame = y + 1 < Y && voxelGrid.get(x, y + 1, z) && voxelGrid.getColor(x, y + 1, z) === c0;
        const dnSame = y > 0 && voxelGrid.get(x, y - 1, z) && voxelGrid.getColor(x, y - 1, z) === c0;
        if (upSame || dnSame) continue;

        const nbrCounts = new Map();
        const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
        for (const [dx, dz] of dirs) {
          const nx = x + dx, nz = z + dz;
          if (nx < 0 || nx >= X || nz < 0 || nz >= Z) continue;
          if (!voxelGrid.get(nx, y, nz)) continue;
          const nc = voxelGrid.getColor(nx, y, nz);
          if (nc != null) nbrCounts.set(nc, (nbrCounts.get(nc) || 0) + 1);
        }
        let topNbr = null, topCount = 0;
        for (const [nc, cnt] of nbrCounts.entries()) {
          if (cnt > topCount) { topCount = cnt; topNbr = nc; }
        }
        if (topNbr != null && topNbr !== c0 && topCount >= 3) {
          out[voxelGrid.idx(x, y, z)] = topNbr;
        }
      }
    }
  }
  return out;
}

/**
 * Votes the majority LDraw color across occupied voxels in [x0..x0+w, yStart..yEnd, z0..z0+d].
 */
function resolvePlacementColor(colorBuf, voxelGrid, x0, yStart, yEnd, z0, w, d, fallbackColor) {
  const counts = new Map();
  const X = voxelGrid.xStuds, Y = voxelGrid.yPlates, Z = voxelGrid.zStuds;
  const xEnd = Math.min(X, x0 + w);
  const yMax = Math.min(Y, yEnd);
  const zEnd = Math.min(Z, z0 + d);

  for (let y = Math.max(0, yStart); y < yMax; y++) {
    for (let z = Math.max(0, z0); z < zEnd; z++) {
      for (let x = Math.max(0, x0); x < xEnd; x++) {
        if (!voxelGrid.get(x, y, z)) continue;
        const c = colorBuf[voxelGrid.idx(x, y, z)];
        if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
      }
    }
  }
  if (counts.size === 0) return fallbackColor;

  let bestColor = fallbackColor;
  let bestVotes = 0;
  for (const [c, cnt] of counts.entries()) {
    if (cnt > bestVotes || (cnt === bestVotes && c === fallbackColor)) {
      bestVotes = cnt;
      bestColor = c;
    }
  }
  return bestColor;
}

/**
 * Computes majority color across an entire [yStart..yEnd) course for default fallback.
 */
function resolveCourseColor(colorBuf, voxelGrid, yStart, yEnd, fallbackColor) {
  return resolvePlacementColor(
    colorBuf, voxelGrid, 0, yStart, yEnd, 0, voxelGrid.xStuds, voxelGrid.zStuds, fallbackColor
  );
}

/**
 * Normalizes flexible BOM specs ({ parts: [{part, qty}] } | { "3001": 4 } | [{part, count}])
 * into mutable remaining quantity Map.
 */
export function normalizeBomInventory(bom) {
  if (!bom) return null;
  const counts = new Map();
  const add = (part, qty) => {
    const id = String(part || '').trim();
    const n = Number(qty);
    if (!id || !Number.isFinite(n) || n <= 0) return;
    counts.set(id, (counts.get(id) || 0) + Math.floor(n));
  };
  if (Array.isArray(bom)) {
    for (const item of bom) add(item?.part ?? item?.id, item?.qty ?? item?.count ?? item?.quantity ?? 1);
  } else if (bom && typeof bom === 'object') {
    if (Array.isArray(bom.parts)) {
      for (const item of bom.parts) add(item?.part ?? item?.id, item?.qty ?? item?.count ?? item?.quantity ?? 1);
    } else {
      for (const [k, v] of Object.entries(bom)) add(k, v);
    }
  }
  return counts.size > 0 ? counts : null;
}

/**
 * Computes per-layer 1D seam-gradient strengths along X and Z from color transitions
 * in the voxel grid (or merges user-supplied edgeGradient cues).
 */
export function computeInternalSeamGradients(voxelGrid, colorBuf, yStart, yEnd, externalGuide = null) {
  const X = voxelGrid.xStuds;
  const Z = voxelGrid.zStuds;
  const xGrad = new Float64Array(X + 1);
  const zGrad = new Float64Array(Z + 1);
  const xOcc = new Float64Array(X + 1);
  const zOcc = new Float64Array(Z + 1);

  for (let y = Math.max(0, yStart); y < Math.min(voxelGrid.yPlates, yEnd); y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 1; x < X; x++) {
        if (!voxelGrid.get(x - 1, y, z) || !voxelGrid.get(x, y, z)) continue;
        xOcc[x] += 1;
        const c0 = colorBuf[voxelGrid.idx(x - 1, y, z)];
        const c1 = colorBuf[voxelGrid.idx(x, y, z)];
        if (c0 >= 0 && c1 >= 0 && c0 !== c1) xGrad[x] += 1;
      }
    }
    for (let z = 1; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!voxelGrid.get(x, y, z - 1) || !voxelGrid.get(x, y, z)) continue;
        zOcc[z] += 1;
        const c0 = colorBuf[voxelGrid.idx(x, y, z - 1)];
        const c1 = colorBuf[voxelGrid.idx(x, y, z)];
        if (c0 >= 0 && c1 >= 0 && c0 !== c1) zGrad[z] += 1;
      }
    }
  }

  // Normalize 0..1 by actual occupied neighbor pairs along each seam plane
  for (let x = 0; x <= X; x++) xGrad[x] = xOcc[x] > 0 ? xGrad[x] / xOcc[x] : 0;
  for (let z = 0; z <= Z; z++) zGrad[z] = zOcc[z] > 0 ? zGrad[z] / zOcc[z] : 0;

  if (externalGuide) {
    const extX = Array.isArray(externalGuide.xSeams) ? externalGuide.xSeams : [];
    const extZ = Array.isArray(externalGuide.zSeams) ? externalGuide.zSeams : [];
    for (let x = 0; x <= X; x++) {
      if (Number.isFinite(extX[x])) xGrad[x] = Math.max(xGrad[x], extX[x]);
    }
    for (let z = 0; z <= Z; z++) {
      if (Number.isFinite(extZ[z])) zGrad[z] = Math.max(zGrad[z], extZ[z]);
    }
  }

  return { xGrad, zGrad };
}

/**
 * Extracts normalized 1D X/Z Sobel internal-edge projections from view RGBA buffers
 * to guide brick split boundaries when multiple tilings have identical outer silhouettes.
 */
export function extractEdgeGradientFromViews(views, dims) {
  const X = Math.max(1, Number(dims?.xStuds || dims?.width || 4));
  const Z = Math.max(1, Number(dims?.zStuds || dims?.depth || 4));
  const xSeams = new Float64Array(X + 1);
  const zSeams = new Float64Array(Z + 1);
  let xWeight = 0;
  let zWeight = 0;

  for (const v of views || []) {
    if (!v?.rgba || !v?.width || !v?.height || !v?.mask) continue;
    const { rgba, width: W, height: H, mask, azimuth = 0, elevation = 0 } = v;
    const isTop = Math.abs(elevation) >= 65;
    const azNorm = ((azimuth % 360) + 360) % 360;
    const isFrontBack = Math.abs(azNorm - 0) <= 25 || Math.abs(azNorm - 180) <= 25 || Math.abs(azNorm - 360) <= 25;
    const isLeftRight = Math.abs(azNorm - 90) <= 25 || Math.abs(azNorm - 270) <= 25;

    let minX = W, maxX = -1, minY = H, maxY = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (mask[y * W + x]) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) continue;
    const spanW = maxX - minX + 1;
    const spanH = maxY - minY + 1;
    const luma = (px, py) => {
      const i = (py * W + px) * 4;
      return 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];
    };

    if (isTop || isFrontBack) {
      xWeight += 1;
      for (let bx = 1; bx < X; bx++) {
        const px = Math.min(W - 2, Math.max(1, Math.round(minX + (bx / X) * spanW)));
        let sum = 0, cnt = 0;
        for (let py = minY + 1; py < maxY; py++) {
          if (!mask[py * W + px]) continue;
          sum += Math.abs(luma(px + 1, py) - luma(px - 1, py)) / 255;
          cnt++;
        }
        if (cnt > 0) xSeams[bx] += sum / cnt;
      }
    }
    if (isTop || isLeftRight) {
      zWeight += 1;
      for (let bz = 1; bz < Z; bz++) {
        const pPos = isTop
          ? Math.min(H - 2, Math.max(1, Math.round(minY + (bz / Z) * spanH)))
          : Math.min(W - 2, Math.max(1, Math.round(minX + (bz / Z) * spanW)));
        let sum = 0, cnt = 0;
        if (isTop) {
          for (let px = minX + 1; px < maxX; px++) {
            if (!mask[pPos * W + px]) continue;
            sum += Math.abs(luma(px, pPos + 1) - luma(px, pPos - 1)) / 255;
            cnt++;
          }
        } else {
          for (let py = minY + 1; py < maxY; py++) {
            if (!mask[py * W + pPos]) continue;
            sum += Math.abs(luma(pPos + 1, py) - luma(pPos - 1, py)) / 255;
            cnt++;
          }
        }
        if (cnt > 0) zSeams[bz] += sum / cnt;
      }
    }
  }

  return {
    xSeams: Array.from(xSeams, (v) => (xWeight > 0 ? Math.min(1, (v / xWeight) * 2.5) : 0)),
    zSeams: Array.from(zSeams, (v) => (zWeight > 0 ? Math.min(1, (v / zWeight) * 2.5) : 0)),
  };
}

/**
 * Greedily tiles a 2D boolean mask with candidate parts while avoiding previous-course seam planes,
 * honoring optional BOM inventory conservation and internal edge-gradient seam alignment.
 */
export function tileRegion(mask2D, W, D, candidates, pattern = 'A', seamCtx = null) {
  const covered = Array.from({ length: D }, () => new Uint8Array(W));
  const placements = [];
  const avoidX = seamCtx?.avoidXSeams || null;
  const avoidZ = seamCtx?.avoidZSeams || null;
  const bomBudget = seamCtx?.bomBudget || null;
  const edgeGrad = seamCtx?.edgeGradient || null;
  const xGrad = edgeGrad?.xGrad || null;
  const zGrad = edgeGrad?.zGrad || null;
  const useScoring = Boolean(bomBudget || xGrad || zGrad);

  const canPlace = (pw, pd, x, z) => {
    if (x + pw > W || z + pd > D) return false;
    for (let dz = 0; dz < pd; dz++) {
      for (let dx = 0; dx < pw; dx++) {
        if (!mask2D[z + dz][x + dx] || covered[z + dz][x + dx]) return false;
      }
    }
    return true;
  };

  const countSeamHits = (pw, pd, x, z) => {
    let hits = 0;
    if (avoidX && x > 0 && mask2D[z][x - 1] && avoidX.has(x)) hits++;
    if (avoidX && x + pw < W && mask2D[z][x + pw] && avoidX.has(x + pw)) hits++;
    if (avoidZ && z > 0 && mask2D[z - 1]?.[x] && avoidZ.has(z)) hits++;
    if (avoidZ && z + pd < D && mask2D[z + pd]?.[x] && avoidZ.has(z + pd)) hits++;
    return hits;
  };

  const scoreCandidate = (cand, x, z) => {
    const [part, pw, pd] = cand;
    const hits = countSeamHits(pw, pd, x, z);
    let crossGrad = 0;
    let boundaryGrad = 0;
    if (xGrad) {
      for (let bx = x + 1; bx < x + pw; bx++) crossGrad += xGrad[bx] || 0;
      if (x > 0 && mask2D[z][x - 1]) boundaryGrad += xGrad[x] || 0;
      if (x + pw < W && mask2D[z][x + pw]) boundaryGrad += xGrad[x + pw] || 0;
    }
    if (zGrad) {
      for (let bz = z + 1; bz < z + pd; bz++) crossGrad += zGrad[bz] || 0;
      if (z > 0 && mask2D[z - 1]?.[x]) boundaryGrad += zGrad[z] || 0;
      if (z + pd < D && mask2D[z + pd]?.[x]) boundaryGrad += zGrad[z + pd] || 0;
    }
    const bomLeft = bomBudget ? (bomBudget.get(part) || 0) : null;
    const bomPenalty = bomBudget ? (bomLeft > 0 ? 0 : 500) : 0;
    return hits * 100 + bomPenalty + crossGrad * 12 - boundaryGrad * 4 - (pw * pd) * 1.5;
  };

  const markPlaced = (part, pw, pd, rot, x, z) => {
    for (let dz = 0; dz < pd; dz++) {
      for (let dx = 0; dx < pw; dx++) {
        covered[z + dz][x + dx] = 1;
      }
    }
    if (bomBudget && (bomBudget.get(part) || 0) > 0) {
      bomBudget.set(part, bomBudget.get(part) - 1);
    }
    placements.push({ part, x, z, w: pw, d: pd, rot });
  };

  const zOrder = [];
  if (pattern === 'B' && D > 1) {
    zOrder.push(D - 1);
    for (let z = 0; z < D - 1; z++) zOrder.push(z);
  } else {
    for (let z = 0; z < D; z++) zOrder.push(z);
  }

  for (const z of zOrder) {
    const xStart = (pattern === 'B' && (z % 2 === 1) && W > 1) ? 0 : 0;
    for (let x = xStart; x < W; x++) {
      if (!mask2D[z][x] || covered[z][x]) continue;

      if (useScoring) {
        let bestCand = null;
        let bestScore = Infinity;
        for (const cand of candidates) {
          const [, pw, pd] = cand;
          if (!canPlace(pw, pd, x, z)) continue;
          const sc = scoreCandidate(cand, x, z);
          if (sc < bestScore) {
            bestScore = sc;
            bestCand = cand;
          }
        }
        if (bestCand) {
          markPlaced(bestCand[0], bestCand[1], bestCand[2], bestCand[3], x, z);
          continue;
        }
      }

      let chosen = null;
      let fallbackChoice = null;
      let bestHits = Infinity;

      for (let idx = 0; idx < candidates.length - 1; idx++) {
        const cand = candidates[idx];
        const [, pw, pd] = cand;
        if (!canPlace(pw, pd, x, z)) continue;
        const hits = countSeamHits(pw, pd, x, z);
        if (hits === 0) {
          chosen = cand;
          break;
        }
        if (hits < bestHits) {
          bestHits = hits;
          fallbackChoice = cand;
        }
      }

      const pick = chosen || fallbackChoice;
      if (pick) {
        markPlaced(pick[0], pick[1], pick[2], pick[3], x, z);
      } else {
        const unit = candidates[candidates.length - 1];
        markPlaced(unit[0], 1, 1, 0, x, z);
      }
    }
  }

  return placements;
}

function collectLayerSeams(placements, mask2D, W, D) {
  const xSeams = new Set();
  const zSeams = new Set();
  for (const p of placements) {
    const x1 = p.x + p.w;
    const z1 = p.z + p.d;
    if (p.x > 0 && mask2D[p.z]?.[p.x - 1]) xSeams.add(p.x);
    if (x1 < W && mask2D[p.z]?.[x1]) xSeams.add(x1);
    if (p.z > 0 && mask2D[p.z - 1]?.[p.x]) zSeams.add(p.z);
    if (z1 < D && mask2D[z1]?.[p.x]) zSeams.add(z1);
  }
  return { xSeams, zSeams };
}

/**
 * 4-direction slope & curved slope fitting along inward stepped boundaries.
 * Supports 2x2 (3039 / 15068) and 1x2 (3040b / 11477) in +z(0), +x(90), -z(180), -x(270).
 */
function fitCourseSlopes(voxelGrid, courseMask, coveredBySlopes, {
  X, Z, yStart, nextY, hasNextCourse, colorBuf, courseColor,
}) {
  const placed = [];
  const nextOccAt = (x, z) => {
    if (!hasNextCourse || x < 0 || x >= X || z < 0 || z >= Z) return 0;
    let occ = 0;
    for (let py = nextY; py < nextY + 3; py++) {
      if (voxelGrid.get(x, py, z)) occ++;
    }
    return occ;
  };

  const canUseCells = (cells) => cells.every(
    ([cx, cz]) => cx >= 0 && cx < X && cz >= 0 && cz < Z && courseMask[cz][cx] && !coveredBySlopes[cz][cx]
  );

  const claimCells = (cells) => {
    for (const [cx, cz] of cells) coveredBySlopes[cz][cx] = 1;
  };

  const isCurvedBevel = (ox, oz, ix, iz) => {
    // 2-plate curved slope applies only when upper course is completely absent on BOTH cells
    // (11477/15068 have no top studs) and outer cell drops before the top plate (yStart + 2 empty).
    if (hasNextCourse && (nextOccAt(ox, oz) >= 2 || nextOccAt(ix, iz) >= 2)) return false;
    const outerTopEmpty = !voxelGrid.get(ox, yStart + 2, oz);
    const outerLowOcc = voxelGrid.get(ox, yStart, oz) && voxelGrid.get(ox, yStart + 1, oz);
    const innerTopOcc = voxelGrid.get(ix, yStart + 2, iz);
    return outerLowOcc && outerTopEmpty && innerTopOcc;
  };

  const isLinearStep = (ox, oz, ix, iz, dirOuterX, dirOuterZ) => {
    if (!hasNextCourse) return false;
    const outerNext = nextOccAt(ox, oz);
    const innerNext = nextOccAt(ix, iz);
    if (outerNext !== 0 || innerNext < 2) return false;
    const fx = ox + dirOuterX, fz = oz + dirOuterZ;
    if (fx >= 0 && fx < X && fz >= 0 && fz < Z && courseMask[fz][fx]) return false;
    return true;
  };

  const DIRS = [
    // { ox/oz step from inner->outer, rot, anchor offset for 2x2 and 1x2 }
    { dx: 0, dz: 1, rot: 0 },    // +z downhill (plateau at z-1, slope tip at z)
    { dx: 0, dz: -1, rot: 180 }, // -z downhill (plateau at z+1, slope tip at z)
    { dx: 1, dz: 0, rot: 90 },   // +x downhill (plateau at x-1, slope tip at x)
    { dx: -1, dz: 0, rot: 270 }, // -x downhill (plateau at x+1, slope tip at x)
  ];

  // Pass 1: 2x2 slopes (3039 / 15068)
  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      if (!courseMask[z][x] || coveredBySlopes[z][x]) continue;
      for (const { dx, dz, rot } of DIRS) {
        const ix = x - dx, iz = z - dz;
        if (ix < 0 || ix >= X || iz < 0 || iz >= Z) continue;
        // Tangential neighbor offset (+x when slope along z; +z when slope along x)
        const tx = dz !== 0 ? 1 : 0;
        const tz = dx !== 0 ? 1 : 0;
        const cells = [[x, z], [ix, iz], [x + tx, z + tz], [ix + tx, iz + tz]];
        if (!canUseCells(cells)) continue;

        const lin = isLinearStep(x, z, ix, iz, dx, dz) && isLinearStep(x + tx, z + tz, ix + tx, iz + tz, dx, dz);
        const cur = !lin && isCurvedBevel(x, z, ix, iz) && isCurvedBevel(x + tx, z + tz, ix + tx, iz + tz);
        if (!lin && !cur) continue;

        const ax = Math.min(x, ix, x + tx, ix + tx);
        const az = Math.min(z, iz, z + tz, iz + tz);
        claimCells(cells);
        placed.push({
          part: cur ? '15068' : '3039',
          color: resolvePlacementColor(colorBuf, voxelGrid, ax, yStart, yStart + 3, az, 2, 2, courseColor),
          at: [ax, yStart, az],
          rot,
          isCurved: cur,
        });
        break;
      }
    }
  }

  // Pass 2: 1x2 slopes (3040b / 11477) for remaining 1-stud edges
  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      if (!courseMask[z][x] || coveredBySlopes[z][x]) continue;
      for (const { dx, dz, rot } of DIRS) {
        const ix = x - dx, iz = z - dz;
        if (ix < 0 || ix >= X || iz < 0 || iz >= Z) continue;
        const cells = [[x, z], [ix, iz]];
        if (!canUseCells(cells)) continue;

        const lin = isLinearStep(x, z, ix, iz, dx, dz);
        const cur = !lin && isCurvedBevel(x, z, ix, iz);
        if (!lin && !cur) continue;

        const ax = Math.min(x, ix);
        const az = Math.min(z, iz);
        const pw = Math.abs(x - ix) + 1;
        const pd = Math.abs(z - iz) + 1;
        claimCells(cells);
        placed.push({
          part: cur ? '11477' : '3040b',
          color: resolvePlacementColor(colorBuf, voxelGrid, ax, yStart, yStart + 3, az, pw, pd, courseColor),
          at: [ax, yStart, az],
          rot,
          isCurved: cur,
        });
        break;
      }
    }
  }

  return placed;
}

const RECT_BRICK_MAP = new Map([
  ['4,2', ['3001', 0]], ['2,4', ['3001', 90]],
  ['3,2', ['3002', 0]], ['2,3', ['3002', 90]],
  ['2,2', ['3003', 0]],
  ['4,1', ['3010', 0]], ['1,4', ['3010', 90]],
  ['3,1', ['3622', 0]], ['1,3', ['3622', 90]],
  ['2,1', ['3004', 0]], ['1,2', ['3004', 90]],
  ['1,1', ['3005', 0]],
]);

const RECT_PLATE_MAP = new Map([
  ['4,2', ['3020', 0]], ['2,4', ['3020', 90]],
  ['3,2', ['3021', 0]], ['2,3', ['3021', 90]],
  ['2,2', ['3022', 0]],
  ['2,1', ['3023', 0]], ['1,2', ['3023', 90]],
  ['1,1', ['3024', 0]],
]);

function partRect(p, cat) {
  const def = cat.parts?.[p.part];
  if (!def) return null;
  const rot = p.rot || 0;
  const [sx, sz] = def.size || [1, 1];
  const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
  return { x0: p.at[0], x1: p.at[0] + w, y: p.at[1], h: def.h || 3, z0: p.at[2], z1: p.at[2] + d, w, d, def };
}

/**
 * Post-fitting repair loop using validate(model, cat, { seamAudit: true }):
 * 1) Bridges collinear pairs spanning flagged vertical-through-seam / seam-disconnected planes.
 * 2) Re-splits stacked identical bricks (e.g. 4+2 -> 3+3) when merging across seam exceeds 4 studs.
 * 3) Prunes ungrounded floating noise parts if disconnected components exist.
 */
function repairModelSeamsAndConnectivity(parts, cat, opts = {}) {
  const bomKeys = opts.bomAllowedParts || null;
  const normalizeIdsAndSteps = (list) => {
    list.sort((a, b) => (a.at[1] - b.at[1]) || (a.step - b.step) || (a.at[2] - b.at[2]) || (a.at[0] - b.at[0]));
    const yToStep = new Map();
    let seq = 0, partSeq = 0;
    for (const p of list) {
      const yKey = p.at[1];
      if (!yToStep.has(yKey)) yToStep.set(yKey, ++seq);
      p.step = yToStep.get(yKey);
      p.id = `p${++partSeq}`;
    }
  };

  let curParts = parts.map((p) => ({ ...p, at: [...p.at] }));
  normalizeIdsAndSteps(curParts);
  if (!cat || !cat.parts || Object.keys(cat.parts).length === 0) return curParts;

  for (let pass = 0; pass < 6; pass++) {
    const val = validate({ meta: { name: 'repair-check' }, parts: curParts }, cat, { seamAudit: true });
    const floatingErrors = (val.errors || []).filter((e) =>
      e.code === 'floating' || e.code === 'unconnected' || e.code === 'support'
    );
    const seamWarnings = (val.warnings || []).filter((w) =>
      w.code === 'seam-disconnected' || w.code === 'vertical-through-seam' || w.code === 'cantilever-single-stud'
    );
    if (floatingErrors.length === 0 && seamWarnings.length === 0 && val.stats?.connectedComponents <= 1) {
      break;
    }

    let mutated = false;

    // 1. Bridge flagged seams by merging or re-splitting abutting plain bricks/plates
    if (seamWarnings.length > 0) {
      const targetIds = new Set();
      for (const w of seamWarnings) {
        for (const id of w.ids || []) targetIds.add(id);
      }

      outerLoop:
      for (let i = 0; i < curParts.length; i++) {
        const a = curParts[i];
        const ra = partRect(a, cat);
        if (!ra || (ra.def.kind !== 'brick' && ra.def.kind !== 'plate')) continue;
        if (targetIds.size > 0 && !targetIds.has(a.id)) continue;

        for (let j = i + 1; j < curParts.length; j++) {
          const b = curParts[j];
          const rb = partRect(b, cat);
          if (!rb || rb.y !== ra.y || rb.h !== ra.h || rb.def.kind !== ra.def.kind) continue;

          const lookup = ra.h === 3 ? RECT_BRICK_MAP : RECT_PLATE_MAP;
          // Try exact rectangle merge along X or Z
          const touchX = ra.z0 === rb.z0 && ra.z1 === rb.z1 && (ra.x1 === rb.x0 || rb.x1 === ra.x0);
          const touchZ = ra.x0 === rb.x0 && ra.x1 === rb.x1 && (ra.z1 === rb.z0 || rb.z1 === ra.z0);
          if (!touchX && !touchZ) continue;

          const ux0 = Math.min(ra.x0, rb.x0), uz0 = Math.min(ra.z0, rb.z0);
          const uw = Math.max(ra.x1, rb.x1) - ux0;
          const ud = Math.max(ra.z1, rb.z1) - uz0;

          const mergedSpec = lookup.get(`${uw},${ud}`);
          if (mergedSpec && (!bomKeys || bomKeys.has(mergedSpec[0]))) {
            curParts[i] = { ...a, part: mergedSpec[0], at: [ux0, ra.y, uz0], rot: mergedSpec[1] };
            curParts.splice(j, 1);
            mutated = true;
            break outerLoop;
          }

          // Re-split (e.g. 4+2 -> 3+3) if merging would exceed 4 studs
          if (touchX && uw >= 3 && uw <= 8 && ud <= 2 && ra.w !== Math.floor(uw / 2)) {
            const w1 = Math.floor(uw / 2);
            const w2 = uw - w1;
            const s1 = lookup.get(`${w1},${ud}`);
            const s2 = lookup.get(`${w2},${ud}`);
            if (s1 && s2 && (!bomKeys || (bomKeys.has(s1[0]) && bomKeys.has(s2[0])))) {
              curParts[i] = { ...a, part: s1[0], at: [ux0, ra.y, uz0], rot: s1[1] };
              curParts[j] = { ...b, part: s2[0], at: [ux0 + w1, ra.y, uz0], rot: s2[1] };
              mutated = true;
              break outerLoop;
            }
          }
          if (touchZ && ud >= 3 && ud <= 8 && uw <= 2 && ra.d !== Math.floor(ud / 2)) {
            const d1 = Math.floor(ud / 2);
            const d2 = ud - d1;
            const s1 = lookup.get(`${uw},${d1}`);
            const s2 = lookup.get(`${uw},${d2}`);
            if (s1 && s2 && (!bomKeys || (bomKeys.has(s1[0]) && bomKeys.has(s2[0])))) {
              curParts[i] = { ...a, part: s1[0], at: [ux0, ra.y, uz0], rot: s1[1] };
              curParts[j] = { ...b, part: s2[0], at: [ux0, ra.y, uz0 + d1], rot: s2[1] };
              mutated = true;
              break outerLoop;
            }
          }
        }
      }
    }

    // 2. Remove genuinely floating parts if connectivity error persists and nothing else mutated
    if (!mutated && (floatingErrors.length > 0 || (val.stats?.connectedComponents > 1))) {
      const badIds = new Set();
      for (const e of floatingErrors) {
        for (const id of e.ids || []) badIds.add(id);
      }
      if (badIds.size > 0 && badIds.size < curParts.length) {
        curParts = curParts.filter((p) => !badIds.has(p.id));
        mutated = true;
      }
    }

    if (!mutated) break;
    normalizeIdsAndSteps(curParts);
  }

  return curParts;
}

/**
 * Quantizes carved voxels per 3-plate course (and remainder 1-plate layers)
 * into valid interlocking Lego brick, slope, and plate placements.
 *
 * @param {VoxelGrid} voxelGrid - The carved voxel grid
 * @param {object} opts - { name, defaultColor=71, useSlopes=true, catalog?, repair=true }
 * @returns {{ parts: Array<object>, model: object, courses: Array<object>, stats: object }}
 */
export function fitHullToParts(voxelGrid, opts = {}) {
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;

  const defaultColor = opts.defaultColor ?? 71;
  const useSlopes = opts.useSlopes !== false;
  const name = opts.name || 'Visual Hull Model';
  const rawCat = opts.catalog || getDefaultCatalog();
  const cat = rawCat?.parts ? rawCat : { parts: rawCat || {} };

  const partStatus = opts.status || 'inferred';
  const colorBuf = buildDenoisedColorBuffer(voxelGrid);
  const bomBudget = normalizeBomInventory(opts.bom);
  const bomInitial = bomBudget ? new Map(bomBudget) : null;
  const externalEdgeGuide = opts.edgeGradient
    || (Array.isArray(opts.photoViews) ? extractEdgeGradientFromViews(opts.photoViews, { xStuds: X, zStuds: Z }) : null);
  const edgeGuided = Boolean(opts.edgeGuided || externalEdgeGuide);

  const parts = [];
  const courses = [];
  let partSeq = 0;
  let step = 0;

  let brickCount = 0;
  let plateCount = 0;
  let slopeCount = 0;

  const nBrickCourses = Math.floor(Y / 3);
  const remainderPlates = Y - nBrickCourses * 3;
  let prevSeams = null;

  for (let c = 0; c < nBrickCourses; c++) {
    const yStart = c * 3;
    const yEnd = yStart + 3;
    step++;

    const courseMask = Array.from({ length: Z }, () => new Uint8Array(X));
    let cellCount = 0;

    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        let occ = 0;
        for (let py = yStart; py < yEnd; py++) {
          if (voxelGrid.get(x, py, z)) occ++;
        }
        if (occ >= 2) {
          courseMask[z][x] = 1;
          cellCount++;
        }
      }
    }

    if (cellCount === 0) continue;

    const courseColor = resolveCourseColor(colorBuf, voxelGrid, yStart, yEnd, defaultColor);
    const pattern = (c % 2 === 0) ? 'A' : 'B';
    const coveredBySlopes = Array.from({ length: Z }, () => new Uint8Array(X));

    if (useSlopes) {
      const slopePlacements = fitCourseSlopes(voxelGrid, courseMask, coveredBySlopes, {
        X, Z,
        yStart,
        nextY: (c + 1) * 3,
        hasNextCourse: c < nBrickCourses - 1,
        colorBuf,
        courseColor,
      });
      for (const sp of slopePlacements) {
        parts.push({
          id: `p${++partSeq}`,
          part: sp.part,
          color: sp.color,
          at: sp.at,
          rot: sp.rot,
          step,
          status: partStatus,
        });
        slopeCount++;
      }
    }

    const flatMask = Array.from({ length: Z }, (_, z) => {
      const row = new Uint8Array(X);
      for (let x = 0; x < X; x++) {
        if (courseMask[z][x] && !coveredBySlopes[z][x]) row[x] = 1;
      }
      return row;
    });

    const candidates = (pattern === 'A') ? BRICK_CANDIDATES_A : BRICK_CANDIDATES_B;
    const edgeGradient = edgeGuided
      ? computeInternalSeamGradients(voxelGrid, colorBuf, yStart, yEnd, externalEdgeGuide)
      : null;
    const seamCtx = {
      ...(prevSeams ? { avoidXSeams: prevSeams.xSeams, avoidZSeams: prevSeams.zSeams } : {}),
      ...(bomBudget ? { bomBudget } : {}),
      ...(edgeGradient ? { edgeGradient } : {}),
    };
    const tiles = tileRegion(flatMask, X, Z, candidates, pattern, Object.keys(seamCtx).length ? seamCtx : null);
    prevSeams = collectLayerSeams(tiles, flatMask, X, Z);

    for (const t of tiles) {
      const color = resolvePlacementColor(colorBuf, voxelGrid, t.x, yStart, yEnd, t.z, t.w, t.d, courseColor);
      parts.push({
        id: `p${++partSeq}`,
        part: t.part,
        color,
        at: [t.x, yStart, t.z],
        rot: t.rot,
        step,
        status: partStatus,
      });
      brickCount++;
    }

    courses.push({
      course: c + 1,
      y: yStart,
      h: 3,
      pattern,
      partCount: tiles.length,
      cellCount,
    });
  }

  // Remainder 1-plate layers at the top
  for (let r = 0; r < remainderPlates; r++) {
    const y = nBrickCourses * 3 + r;
    step++;
    const plateMask = Array.from({ length: Z }, () => new Uint8Array(X));
    let cellCount = 0;

    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (voxelGrid.get(x, y, z)) {
          plateMask[z][x] = 1;
          cellCount++;
        }
      }
    }

    if (cellCount === 0) continue;

    const courseColor = resolveCourseColor(colorBuf, voxelGrid, y, y + 1, defaultColor);
    const pattern = (r % 2 === 0) ? 'B' : 'A';
    const candidates = (pattern === 'A') ? PLATE_CANDIDATES_A : PLATE_CANDIDATES_B;
    const edgeGradient = edgeGuided
      ? computeInternalSeamGradients(voxelGrid, colorBuf, y, y + 1, externalEdgeGuide)
      : null;
    const seamCtx = {
      ...(prevSeams ? { avoidXSeams: prevSeams.xSeams, avoidZSeams: prevSeams.zSeams } : {}),
      ...(bomBudget ? { bomBudget } : {}),
      ...(edgeGradient ? { edgeGradient } : {}),
    };
    const tiles = tileRegion(plateMask, X, Z, candidates, pattern, Object.keys(seamCtx).length ? seamCtx : null);
    prevSeams = collectLayerSeams(tiles, plateMask, X, Z);

    for (const t of tiles) {
      const color = resolvePlacementColor(colorBuf, voxelGrid, t.x, y, y + 1, t.z, t.w, t.d, courseColor);
      parts.push({
        id: `p${++partSeq}`,
        part: t.part,
        color,
        at: [t.x, y, t.z],
        rot: t.rot,
        step,
        status: partStatus,
      });
      plateCount++;
    }

    courses.push({
      course: nBrickCourses + r + 1,
      y,
      h: 1,
      pattern,
      partCount: tiles.length,
      cellCount,
    });
  }

  const repairedParts = opts.repair === false
    ? parts
    : repairModelSeamsAndConnectivity(parts, cat, { bomAllowedParts: bomInitial ? new Set(bomInitial.keys()) : null });
  if (repairedParts.length > 0) {
    const minY = Math.min(...repairedParts.map((p) => p.at[1]));
    if (minY > 0) {
      for (const p of repairedParts) p.at = [p.at[0], p.at[1] - minY, p.at[2]];
      for (const c of courses) c.y -= minY;
    }
  }

  let bomUsage = null;
  if (bomInitial) {
    const used = {};
    for (const p of repairedParts) used[p.part] = (used[p.part] || 0) + 1;
    const provided = Object.fromEntries(bomInitial);
    const remaining = {};
    const deficits = {};
    const surplus = {};
    let totalProvided = 0;
    let matched = 0;
    for (const [k, qty] of Object.entries(provided)) {
      totalProvided += qty;
      const u = used[k] || 0;
      matched += Math.min(qty, u);
      remaining[k] = Math.max(0, qty - u);
      if (qty > u) surplus[k] = qty - u;
      if (u > qty) deficits[k] = u - qty;
    }
    for (const [k, u] of Object.entries(used)) {
      if (!(k in provided)) deficits[k] = u;
    }
    bomUsage = {
      provided,
      used,
      remaining,
      deficits,
      surplus,
      conservationRate: totalProvided > 0
        ? Math.round((matched / Math.max(totalProvided, repairedParts.length)) * 1000) / 1000
        : 1,
    };
  }

  const model = {
    meta: {
      name,
      front: '+z',
      visualHull: {
        dims: { xStuds: X, yPlates: Y, zStuds: Z },
        totalVoxels: voxelGrid.count(),
        fillRatio: voxelGrid.fillRatio(),
      },
    },
    parts: repairedParts,
  };

  let finalBricks = 0, finalPlates = 0, finalSlopes = 0;
  for (const p of repairedParts) {
    const def = cat.parts?.[p.part];
    if (def?.kind === 'slope' || def?.kind === 'cslope') finalSlopes++;
    else if (def?.h === 1) finalPlates++;
    else finalBricks++;
  }

  const stats = {
    totalVoxels: voxelGrid.count(),
    totalParts: repairedParts.length,
    brickCount: finalBricks,
    plateCount: finalPlates,
    slopeCount: finalSlopes,
    edgeGuided,
    ...(bomUsage ? { bomUsage } : {}),
  };

  return { parts: repairedParts, model, courses, stats };
}
