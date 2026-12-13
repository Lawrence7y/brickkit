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
import { PLATE, validate, partBoxes } from './core.js';
import { maskBBox } from './diff.js';
import { evaluateScaleGate } from './convert/scale-gate.js';
import { computeModelSpan } from './convert/layer-profile.js';
import { fitPartsAccurate, localSurfaceObservations } from './convert/parts/part-accurate-fitter.js';
import {
  applySurfaceColors, regularizeColorBuffer, recalibrateColorBuffer, collectPhotometricResponse,
  shouldAcceptPhotometricResponse, recoverChromaBuffer, shouldAcceptChromaRecovery,
} from './convert/parts/surface-color.js';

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

/**
 * 精选目录件号集合（`catalog/parts.json`）。
 * 无 BOM 的零件级拟合只允许发**精选目录**里的规范件——合并目录里同一形状常有二十多个
 * 件号（`brick|3|2x4` 实测 29 个），随机挑一个会让 Part F1 直接归零。
 */
let CURATED_IDS = null;
function getCuratedPartIds() {
  if (!CURATED_IDS) {
    try {
      CURATED_IDS = new Set(Object.keys(getDefaultCatalog().parts || {}));
    } catch {
      CURATED_IDS = new Set();
    }
  }
  return CURATED_IDS;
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

  /**
   * 3D 形态学开运算（先腐蚀后膨胀），用于剔除雕刻产生的「薄凸斑」。
   *
   * 为什么需要：多视角雕刻是「所有视角都说这里可能有料」的交集，边缘处很容易留下
   * 1 格厚、只在一层里有料的凸斑。这类凸斑在铺砖阶段必然只能放 1 格宽件，
   * 而那根 1 格宽的柱子沿高度方向与主体只有侧面相贴、没有任何跨缝件扣住，
   * 于是成为独立的连通分量（seam-disconnected + connectedComponents>1）。
   *
   * 开运算的语义正好对：先腐蚀退掉所有「在 6 邻域里有任意方向没料」的格子（薄凸斑被削平），
   * 再膨胀把剩下的实心区域恢复原尺寸（真正的实体边缘不会被侵蚀掉，因为它四周都有料）。
   * 3×3×3 全邻域版本会更狠（连正常棱角都削），这里用 **6 邻域**（面相邻），
   * 只针对「一维厚度」的凸斑，代价最小。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.erode=true]     是否执行腐蚀（仅膨胀用于回填，见 fillDilate）
   * @param {number}  [opts.minNeighbors=2] 腐蚀时要求的面相邻格数下限（默认 2：至少贴着一个面）
   * @returns {{removed:number, restored:number}} 统计信息，便于调用方决定是否重试
   */
  morphOpen({ erode = true, minNeighbors = 2 } = {}) {
    const X = this.xStuds, Y = this.yPlates, Z = this.zStuds;
    const base = this.data;
    const get = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) ? 0 : base[this.idx(x, y, z)];

    // ① 腐蚀：面相邻格数 < minNeighbors 的实心格视为薄斑
    let removed = 0;
    const eroded = base.slice();
    if (erode) {
      for (let y = 0; y < Y; y++) {
        for (let z = 0; z < Z; z++) {
          for (let x = 0; x < X; x++) {
            const i = this.idx(x, y, z);
            if (!base[i]) continue;
            const n = get(x - 1, y, z) + get(x + 1, y, z)
              + get(x, y - 1, z) + get(x, y + 1, z)
              + get(x, y, z - 1) + get(x, y, z + 1);
            if (n < minNeighbors) { eroded[i] = 0; removed++; }
          }
        }
      }
    }

    // ② 膨胀：把腐蚀后的实体向外扩 1 格（只补回刚刚被削掉的格子，不新增体积）
    //    只回填「原本有料、且与被保留下来的料相邻」的格，避免长出雕刻没有的形状。
    let restored = 0;
    const out = eroded.slice();
    if (removed > 0) {
      const getE = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) ? 0 : eroded[this.idx(x, y, z)];
      for (let y = 0; y < Y; y++) {
        for (let z = 0; z < Z; z++) {
          for (let x = 0; x < X; x++) {
            const i = this.idx(x, y, z);
            if (!base[i] || eroded[i]) continue;      // 只要原本有料、且被腐蚀掉的
            const n = getE(x - 1, y, z) + getE(x + 1, y, z)
              + getE(x, y - 1, z) + getE(x, y + 1, z)
              + getE(x, y, z - 1) + getE(x, y, z + 1);
            if (n >= 2) { out[i] = 1; restored++; }    // 两侧都有支撑才回填，单边凸出仍然削掉
          }
        }
      }
    }

    this.data = out;
    // colors/rgbColors 保持原索引不变（被削掉的格不再被读到，膨胀回的格沿用原色）
    return { removed, restored };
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

/**
 * resolveAnchorBBox：从**掩膜自身**求「主体锚框」，而不是拿并集 bbox 当锚。
 *
 * 为什么需要单独一个函数（2026-12-08，Phase 6 包 B 实测）：
 * `carveVisualHull` 的 `align:'bbox'` / `'bbox-uniform'` 都把这个 bbox 当作
 * 「网格投影框 ↔ 照片像素」的线性映射基准。若 bbox 取**整幅前景并集**，
 * 那么任何「主体之外还有第二个物体」的照片都会把主体自身的锚框撑大：
 * 实测 `60239`（跑车 16×11.4×14.5 格 + 右侧两个橙色路障锥）——
 *   · `flat_270`（实拍左侧）：主体 bbox `43,155-184,230`（142×76 px），
 *     并集却是 `38,105-286,244`（249×140 px），**横向被路障锥拉宽 75%**；
 *   · `bottom`（仰视）：主体 `63,143-269,259`，并集 `25,61-286,259`（纵向多 38 px）。
 * 主体锚框一旦被撑大，网格的 Z 向就被压进并集里很小的一段：
 * `--dims 16x12x12` 实测雕刻 Z 只有 `z=0..6`（并集锚）vs `z=0..11`（主体锚），
 * 随后 `fitPartsAccurate` 又沿 Z 吃掉边角，产物 `spanZ` 从 12 塌到 7（0.58×），
 * 而 `validate` 报 0 error——低矮细长模型（车/船/机翼）就是在这里被整段削掉深度。
 *
 * 判据纯几何、与模型名无关，且对「只有单个物体」的掩膜恒等（返回并集 bbox）：
 *   1. 按 8 邻域取连通分量，面积降序；
 *   2. 从最大分量出发，迭代吸收「与本簇当前 bbox 的**间隙** ≤ `gap`」的分量——
 *      吸收裂缝/发丝级断开（抗锯齿、细高光把一件零件切成两块），
 *      但不吸收「明显分离的第二个物体」；
 *   3. 返回吸收后的 bbox。
 * `gap` 取 `max(2, 2% 图幅短边)`：远小于任何真实物体间的间距（实测 60239 主体与锥
 * 相距 ≥ 26 px），又足以跨过 1~2 px 的抗锯齿缝。
 *
 * @param {Uint8Array} mask 二值掩膜（0/1）
 * @param {number} w 掩膜宽
 * @param {number} h 掩膜高
 * @param {object} [opts]
 * @param {number} [opts.gap] 吸收间隙（像素），缺省 `max(2, round(0.02·min(w,h)))`
 * @returns {{minX:number,maxX:number,minY:number,maxY:number,components:number,absorbed:number}|null}
 *   空掩膜返回 null；`components` 是原始分量数，`absorbed` 是被吸收进主体锚框的分量数。
 */
export function resolveAnchorBBox(mask, w, h, opts = {}) {
  if (!mask || !w || !h) return null;
  const n = w * h;
  const vis = new Uint8Array(n);
  const comps = [];
  const queue = new Int32Array(n);

  for (let i = 0; i < n; i++) {
    if (!mask[i] || vis[i]) continue;
    let qh = 0, qt = 0;
    queue[qt++] = i;
    vis[i] = 1;
    let minX = i % w, maxX = minX, minY = (i / w) | 0, maxY = minY, area = 0;
    while (qh < qt) {
      const cur = queue[qh++];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      area++;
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
          if (mask[ni] && !vis[ni]) { vis[ni] = 1; queue[qt++] = ni; }
        }
      }
    }
    comps.push({ area, minX, maxX, minY, maxY });
  }

  if (comps.length === 0) return null;
  // 单分量：主体锚框就是并集 bbox —— 对绝大多数输入（合成渲染图、填充良好的实拍）零改动。
  if (comps.length === 1) {
    const c = comps[0];
    return { minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY, components: 1, absorbed: 1 };
  }

  comps.sort((a, b) => b.area - a.area);
  const gap = Number.isFinite(opts.gap) && opts.gap >= 0
    ? opts.gap
    : Math.max(2, Math.round(Math.min(w, h) * 0.02));

  const kept = [comps[0]];
  const taken = new Uint8Array(comps.length);
  taken[0] = 1;
  let box = { ...comps[0] };
  let grew = true;
  while (grew) {
    grew = false;
    for (let i = 1; i < comps.length; i++) {
      if (taken[i]) continue;
      const c = comps[i];
      // 分量 bbox 与当前簇 bbox 的轴向间隙（重叠记 0）。两者都 ≤ gap 才吸收。
      const gx = Math.max(0, box.minX - c.maxX, c.minX - box.maxX);
      const gy = Math.max(0, box.minY - c.maxY, c.minY - box.maxY);
      if (gx <= gap && gy <= gap) {
        taken[i] = 1;
        kept.push(c);
        grew = true;
        if (c.minX < box.minX) box.minX = c.minX;
        if (c.maxX > box.maxX) box.maxX = c.maxX;
        if (c.minY < box.minY) box.minY = c.minY;
        if (c.maxY > box.maxY) box.maxY = c.maxY;
      }
    }
  }

  return {
    minX: box.minX, maxX: box.maxX, minY: box.minY, maxY: box.maxY,
    components: comps.length, absorbed: kept.length,
  };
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

function hasForegroundNear(mask, w, h, x, y, margin) {
  for (let py = y - margin; py <= y + margin; py++) {
    if (py < 0 || py >= h) continue;
    for (let px = x - margin; px <= x + margin; px++) {
      if (px >= 0 && px < w && mask[py * w + px] > 0) return true;
    }
  }
  return false;
}

/** Mark enclosed background components. Four-neighbour connectivity matches mask extraction. */
function enclosedBackground(mask, w, h) {
  const holes = new Uint8Array(w * h);
  const queue = new Int32Array(holes.length);
  for (let start = 0; start < holes.length; start++) {
    if (mask[start] || holes[start]) continue;
    queue[0] = start;
    holes[start] = 1;
    let end = 1;
    let exterior = false;
    for (let head = 0; head < end; head++) {
      const i = queue[head];
      const x = i % w;
      const y = (i / w) | 0;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) exterior = true;
      for (const j of [x > 0 ? i - 1 : -1, x + 1 < w ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= holes.length || mask[j] || holes[j]) continue;
        queue[end++] = j;
        holes[j] = 1;
      }
    }
    // Isolated thresholding speckles carry less evidence than a resolved opening.
    if (exterior || end < 4) for (let k = 0; k < end; k++) holes[queue[k]] = 2;
  }
  for (let i = 0; i < holes.length; i++) holes[i] = Number(holes[i] === 1);
  return holes;
}

/** Determine scale along world axes visible in the image plane of an oblique view. */
function obliqueAnchor(mask, w, bbox, cam, dims) {
  const axes = [0, 1, 2].filter((i) => Math.abs(cam.dir[i]) < 0.045);
  if (axes.length === 0) return null;
  const spans = [dims.xStuds, dims.yPlates * PLATE, dims.zStuds];
  const extrema = axes.map((i) => ({ i, u: cam.u_axis[i], v: cam.v_axis[i], lo: Infinity, hi: -Infinity }));
  for (let y = Math.max(0, bbox.minY); y <= Math.min(mask.length / w - 1, bbox.maxY); y++) {
    for (let x = Math.max(0, bbox.minX); x <= Math.min(w - 1, bbox.maxX); x++) {
      if (!mask[y * w + x]) continue;
      for (const e of extrema) {
        const t = e.u * x - e.v * y;
        e.lo = Math.min(e.lo, t);
        e.hi = Math.max(e.hi, t);
      }
    }
  }
  const scale = extrema.reduce((sum, e) => sum + (e.hi - e.lo + 1) / spans[e.i], 0) / axes.length;
  if (!Number.isFinite(scale) || scale <= 0) return null;
  let bcx = (bbox.minX + bbox.maxX) / 2;
  let bcy = (bbox.minY + bbox.maxY) / 2;
  for (const e of extrema) {
    const delta = (e.lo + e.hi) / 2 - (e.u * bcx - e.v * bcy);
    bcx += delta * e.u;
    bcy -= delta * e.v;
  }
  return { scale, pcx: 0, pcy: 0, bcx, bcy };
}

/** Rasterize the convex image of a voxel when perspective changes its footprint with depth. */
function projectPerspectiveBox(projected, view, points) {
  const polygon = [];
  const appendHull = (vertices) => {
    const start = polygon.length;
    for (const c of vertices) {
      while (polygon.length >= start + 2) {
        const [ax, ay] = polygon[polygon.length - 2];
        const [bx, by] = polygon[polygon.length - 1];
        if ((bx - ax) * (c[1] - ay) - (by - ay) * (c[0] - ax) > 1e-7) break;
        polygon.pop();
      }
      polygon.push(c);
    }
    polygon.pop();
  };
  points.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  appendHull(points);
  const minX = Math.max(0, Math.ceil(points[0][0]));
  const maxX = Math.min(view.w - 1, Math.floor(points.at(-1)[0]));
  appendHull(points.reverse());
  if (polygon.length < 3) return;
  const ys = polygon.map((p) => p[1]);
  const minY = Math.max(0, Math.ceil(Math.min(...ys)));
  const maxY = Math.min(view.h - 1, Math.floor(Math.max(...ys)));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const inside = polygon.every(([a, b], i) => {
        const [c, d] = polygon[(i + 1) % polygon.length];
        return (c - a) * (y - b) - (d - b) * (x - a) >= -1e-7;
      });
      if (inside) projected[y * view.w + x] = 1;
    }
  }
}

/**
 * Carves a 3D visual hull voxel volume from >= 2 calibrated view masks.
 *
 * @param {Array<object>} viewMasks - [{ az, el, roll=0, mask, w, h, colorImg?, bbox? }]
 * @param {object} dims - { xStuds, yPlates, zStuds }
 * @param {object} opts - Legacy sampling uses {minVoteRatio, margin=1, pad=0.08, align, denoiseMask}.
 *   `carveFidelity: 'sharp'` enables interior voxel samples and an enclosed-background veto.
 *   `sampleY` and `sampleVotes` set the vertical sample phase and minimum support (out of seven).
 *   `topExact` tests an axial projection for near-normal top and bottom views.
 *   `perspective` estimates focal length in units of the short image edge. `perspectiveScale`
 *   compensates for the foreground bbox measuring near surfaces larger than the model centre.
 *   `levelPerspective` lets level views retain their focal estimate when end views are bracketed.
 *   `columnScale` tests an alternate horizontal calibration for runs supported by symmetric end plates.
 * @returns {VoxelGrid} 网格对象上附加 `carveAudit`（本档票选/对齐策略的逐视角审计）
 */
export function carveVisualHull(viewMasks, dims, opts = {}) {
  const grid = new VoxelGrid(dims);
  if (!viewMasks || viewMasks.length === 0) return grid;

  const sharp = opts.carveFidelity === 'sharp';
  const preciseSilhouette = sharp || opts.preciseSilhouette === true;
  const sampleY = opts.sampleY ?? 0.5;
  const sampleVotes = opts.sampleVotes ?? 4;
  const pad = opts.pad ?? 0.08;
  const margin = opts.margin ?? (sharp ? 0 : 1);
  const align = opts.align ?? 'bbox';
  const denoiseMask = opts.denoiseMask !== false;
  const minVoteRatio = opts.minVoteRatio ?? (
    viewMasks.length <= 2 ? 1.0 : (viewMasks.length - 0.5) / viewMasks.length
  );

  // Pre-compute camera projections & tight foreground bboxes for all views
  const views = viewMasks.map((v) => {
    const az = v.adoptedPose?.az ?? v.azimuth ?? v.az ?? 0;
    const el0 = v.adoptedPose?.el ?? v.elevation ?? v.el ?? 0;
    const el = sharp && opts.topExact && Math.abs(el0) > 85 ? Math.sign(el0) * 90 : el0;
    const roll = v.camRoll ?? v.roll ?? v.adoptedPose?.roll ?? 0;
    const cam = getCameraProjection(az, el, roll, grid.dims, pad);
    const activeMask = (!v.bbox && denoiseMask) ? cleanMaskForHull(v.mask, v.w, v.h).mask : v.mask;
    // ── 锚框口径：主体分量 vs 整幅前景并集 ─────────────────────────────────
    // 调用方显式给了 `bbox` 就照用（历史契约，逐字不变）；否则从掩膜求**主体锚框**
    // （`resolveAnchorBBox`：最大分量 + 裂缝级吸收），而不是拿整幅并集当锚。
    // 原因见 `resolveAnchorBBox` 头注释：并集锚会被画面里第二个物体撑大，
    // 低矮细长模型（车/船/翼）的深度轴会因此被压掉一半以上，而 `validate` 仍报 0 error。
    // 只有单个连通分量时两者逐值相同，所以合成渲染图与填充良好的实拍零改动。
    //
    // 审计用的分量统计**无论走哪条分支都算**：即使调用方自带 `bbox`（`vh-diagnose` 会传主体锚框），
    // 「这个掩膜有几个分量、主体吸收了几个」仍是判断锚框是否被第二物体撑大的唯一证据。
    // 早先把统计挂在 `v.bbox ||` 的短路后面，导致显式 bbox 路径永远报 `anchorComponents: 0`。
    const anchorStats = resolveAnchorBBox(activeMask, v.w, v.h);
    const anchor = v.bbox || anchorStats;
    const bbox = anchor || { minX: 0, maxX: v.w - 1, minY: 0, maxY: v.h - 1 };
    // 并集锚只进审计（`carveAudit.views[].unionBBox`），让「锚框被第二个物体撑大了多少」
    // 在诊断里可查，而不是只能靠肉眼回看照片。
    const unionBBox = v.unionBBox ?? maskBBox(activeMask, v.w, v.h);

    // ── 对齐策略：'bbox' / 'bbox-uniform' / 'ndc' ───────────────────────────
    // `bbox` 把网格投影范围线性映射到掩膜前景 bbox 上，能吸收「相机把主体放偏/放小」的误差，
    // 但它假设「掩膜 bbox 长宽比 ≈ 网格投影长宽比」。两者差得多时（实测斜视/顶视图常见），
    // 这个映射会变成一次**各向异性拉伸**，把 X 向机翼整体拉偏半格再交给全票票选削掉。
    // 这里按长宽比偏差选策略：偏差 ≤ 10% 用 bbox（对机位误差更宽容）；
    // 偏差更大时**不能**退回整幅 ndc——见下一段。
    // 阈值用 `|log(ratio)|` 而不是 `|ratio-1|`，让「放大 10%」与「缩小 10%」对称。
    //
    // 为什么长宽比偏差大时不能用整幅 `ndc`（2026-12-04 灯笼 GT4 实测）：
    // `ndc` 把 `[-cam.hw, cam.hw]` 线性映射到 `[0, w-1]`、`[-cam.hh, cam.hh]` 到 `[h-1, 0]`，
    // 它隐含「主体恰好铺满整张照片」这一前提，并且**完全不看**掩膜的 `bbox`。
    // 合成渲染图确实如此，但真实手持照片四周有大量背景留白（灯笼 4 张实拍的
    // 前景 bbox 只占画面 40%~70%），于是网格边缘的体素被投影到背景留白上、票选时被削掉，
    // 产物从声明的 `10×10×36` 塌成 `9×10×27` / `7×4×24`（Y、Z 轴被整段削掉）。
    //
    // 替代方案是 `bbox-uniform`：**仍然锚定主体 bbox**（吸收「主体偏心/偏小」与留白），
    // 但两个方向共用同一个缩放系数，避免各向异性拉伸。
    const bw0 = bbox.maxX - bbox.minX + 1;
    const bh0 = bbox.maxY - bbox.minY + 1;
    const bboxAspect = bw0 / Math.max(1, bh0);
    const projAspect = (cam.maxXc - cam.minXc) / Math.max(1e-6, cam.maxYc - cam.minYc);
    const aspectMismatch = Math.abs(Math.log(Math.max(1e-6, bboxAspect) / Math.max(1e-6, projAspect)));
    const hasTightBox = bbox && (bbox.maxX > bbox.minX) && (bbox.maxY > bbox.minY);
    const alignMode = align === 'auto'
      ? (hasTightBox
        ? (aspectMismatch <= Math.log(1.1) ? 'bbox' : 'bbox-uniform')
        : 'ndc')
      : align;

    // `bbox-uniform` 的等比参数（每视角算一次，投影循环里只做一次乘加）：
    //   scale —— 网格投影框映射到 bbox 的**统一**缩放（像素/世界单位），两个方向共用；
    //   pcx/pcy —— 网格投影框中心（相机平面坐标）；bcx/bcy —— 掩膜前景 bbox 中心（像素）。
    // `scale` 采用内接比例 `min(bw/projW,bh/projH)`，保证网格投影不会越过主体
    // bbox。候选阶段另行审计每视角边缘覆盖，若严格票选侵蚀外轮廓则由放宽档竞争，
    // 不通过扩大单视角命中范围来伪造遮挡区域。

    let uniform = null;
    if (alignMode === 'bbox-uniform' && hasTightBox) {
      const projW = Math.max(1e-6, cam.maxXc - cam.minXc);
      const projH = Math.max(1e-6, cam.maxYc - cam.minYc);
      const bw = bbox.maxX - bbox.minX;
      const bh = bbox.maxY - bbox.minY;
      const scale = Math.min(bw / projW, bh / projH);
      uniform = sharp ? obliqueAnchor(activeMask, v.w, bbox, cam, grid.dims) : null;
      if (uniform && opts.perspectiveScale) uniform.scale *= opts.perspectiveScale;
      if (uniform && opts.horizontalScale && Math.abs(el) < 10) uniform.horizontalScale = opts.horizontalScale;
      if (!uniform && Number.isFinite(scale) && scale > 0) {
        uniform = {
          scale,
          pcx: (cam.minXc + cam.maxXc) / 2,
          pcy: (cam.minYc + cam.maxYc) / 2,
          bcx: (bbox.minX + bbox.maxX) / 2,
          bcy: (bbox.minY + bbox.maxY) / 2,
        };
      }
    }

    const depthLimit = (Math.abs(cam.dir[0]) * grid.xStuds + Math.abs(cam.dir[1]) * grid.yPlates * PLATE
      + Math.abs(cam.dir[2]) * grid.zStuds) / 2;
    const focal = sharp && Math.abs(el) < 10 ? opts.levelPerspective ?? opts.perspective : opts.perspective;
    const distance = sharp && uniform && focal > 0
      ? Math.max(depthLimit + 1, focal * Math.min(v.w, v.h) / uniform.scale)
      : null;
    return {
      az,
      el,
      roll,
      mask: activeMask,
      holes: preciseSilhouette ? enclosedBackground(activeMask, v.w, v.h) : null,
      w: v.w,
      h: v.h,
      colorImg: v.colorImg || null,
      bbox,
      cam,
      alignMode: uniform ? 'bbox-uniform' : (alignMode === 'bbox-uniform' ? 'ndc' : alignMode),
      uniform,
      distance,
      aspectMismatch,
      // 锚框审计（只进 `carveAudit`）：`anchorComponents` 是掩膜原始连通分量数，
      // `anchorAbsorbed` 是被吸收进主体锚框的分量数，`unionBBox` 是旧口径的整幅并集。
      // 三者的差值就是「画面里第二物体把锚框撑大了多少」，是深度轴被压扁的直接证据。
      anchorComponents: anchorStats?.components ?? 0,
      anchorAbsorbed: anchorStats?.absorbed ?? 0,
      unionBBox,
      photoId: v.photoId ?? v.adoptedPose?.photoId ?? null,
    };
  });


  const X = grid.xStuds;
  const Y = grid.yPlates;
  const Z = grid.zStuds;


  const projectVoxelToView = (vx, vy, vz, view, round = Math.round) => {
    const { cam, w, h, bbox } = view;
    const dx = vx - cam.cx;
    const dy = vy - cam.cy;
    const dz = vz - cam.cz;
    const perspective = view.distance
      ? view.distance / (view.distance - (dx * cam.dir[0] + dy * cam.dir[1] + dz * cam.dir[2])) : 1;
    const xc = (dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2]) * perspective;
    const yc = (dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2]) * perspective;
    if (view.alignMode === 'bbox' && bbox && (bbox.maxX > bbox.minX) && (bbox.maxY > bbox.minY)) {
      const u = (xc - cam.minXc) / Math.max(1e-6, cam.maxXc - cam.minXc);
      const t = (cam.maxYc - yc) / Math.max(1e-6, cam.maxYc - cam.minYc);
      return [
        round(bbox.minX + u * (bbox.maxX - bbox.minX)),
        round(bbox.minY + t * (bbox.maxY - bbox.minY)),
      ];
    }
    if (view.alignMode === 'bbox-uniform' && view.uniform) {
      // 等比（各向同性）投影：两个方向共用 `view.uniform.scale`，
      // 并把网格投影框中心对齐到掩膜前景 bbox 中心——既不拉伸，也不落到背景留白上。
      const u = view.uniform;
      return [
        round(u.bcx + (xc - u.pcx) * u.scale * (u.horizontalScale ?? 1)),
        round(u.bcy - (yc - u.pcy) * u.scale),
      ];
    }
    const ndcX = xc / cam.hw;
    const ndcY = yc / cam.hh;
    return [
      round((ndcX + 1) * 0.5 * (w - 1)),
      round((1 - ndcY) * 0.5 * (h - 1)),
    ];
  };

  // ── 把「算好的相机 + 掩膜 + 彩色图」挂到网格上（不可枚举，序列化零影响）──────────
  // Pass 2 之后还要做**按件外露表面取样**（`convert/parts/surface-color.js`）：那一步必须
  // 用与雕刻完全相同的相机/对齐/掩膜，否则同一个体素在 Pass 2 与取样阶段会落到不同像素上。
  // 因此这里把视图原样带出去，而不是让下游重新推一遍（重推必然漂移）。
  //
  // 用 `Object.defineProperty` + `enumerable: false`：`JSON.stringify(grid)` 不会带上它，
  // 所以 `convert-diagnose -o`、MCP 的 `visualHull.grid` 剥离逻辑、任何快照/指纹都不受影响。
  // `projectVoxelToView` 同样挂在网格上（不可枚举），保证取样端复用**同一个**闭包实现。
  Object.defineProperty(grid, 'colorViews', {
    value: views.map((v) => ({
      az: v.az,
      el: v.el,
      roll: v.roll,
      cam: v.cam,
      mask: v.mask,
      w: v.w,
      h: v.h,
      colorImg: v.colorImg,
      bbox: v.bbox,
      alignMode: v.alignMode,
      uniform: v.uniform,
      ...(v.distance ? { distance: v.distance } : {}),
      photoId: v.photoId,
    })),
    writable: true,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(grid, 'projectVoxelToView', {
    value: projectVoxelToView,
    writable: true,
    configurable: true,
    enumerable: false,
  });

  // Pass 1：纯几何多视角剪影交集雕刻（保持二值体素占据完全不变）
  const fallbackRgb = new Int32Array(grid.data.length).fill(-1);
  const hasAnyColorImg = views.some((v) => v.colorImg);

  const sampleOffsets = [[0, 0, 0], [-0.25, 0, 0], [0.25, 0, 0],
    [0, -PLATE * 0.25, 0], [0, PLATE * 0.25, 0], [0, 0, -0.25], [0, 0, 0.25]];

  for (let iy = 0; iy < Y; iy++) {
    const vy = (iy + (sharp ? sampleY : 0.5)) * PLATE;
    for (let iz = 0; iz < Z; iz++) {
      const vz = iz + 0.5;
      for (let ix = 0; ix < X; ix++) {
        const vx = ix + 0.5;

        let votes = 0;
        let vetoed = false;
        const colorVotes = hasAnyColorImg ? new Map() : null;

        for (const view of views) {
          const { mask, w, h, colorImg } = view;
          const [px, py] = projectVoxelToView(vx, vy, vz, view);

          let hit = false;
          if (sharp) {
            // Vote with interior samples. A resolved opening is free-space
            // evidence even when the other views meet the relaxed threshold.
            let foreground = 0;
            let background = 0;
            for (const [dx, dy, dz] of sampleOffsets) {
              const [x, y] = projectVoxelToView(vx + dx, vy + dy, vz + dz, view);
              if (x < 0 || x >= w || y < 0 || y >= h) continue;
              const i = y * w + x;
              if (view.holes[i]) background++;
              else if (mask[i] || (margin > 0 && hasForegroundNear(mask, w, h, x, y, margin))) foreground++;
            }
            hit = foreground >= sampleVotes;
            if (background >= 5) {
              vetoed = true;
              break;
            }
          } else if (px >= 0 && px < w && py >= 0 && py < h) {
            hit = mask[py * w + px] > 0 || (margin > 0 && hasForegroundNear(mask, w, h, px, py, margin));
          }

          if (hit) {
            votes++;
            if (colorVotes && colorImg && px >= 0 && px < w && py >= 0 && py < h && mask[py * w + px] > 0) {
              const stride = colorImg.length === w * h * 4 ? 4 : 3;
              const cIdx = (py * w + px) * stride;
              const a = stride === 4 ? colorImg[cIdx + 3] : 255;
              if (a > 0) {
                const r = colorImg[cIdx], g = colorImg[cIdx + 1], b = colorImg[cIdx + 2];
                const colId = mapRgbToLdrawColor(r, g, b, opts);
                const bucket = colorVotes.get(colId);
                if (bucket) {
                  bucket.count++;
                  bucket.r += r;
                  bucket.g += g;
                  bucket.b += b;
                } else {
                  colorVotes.set(colId, { count: 1, r, g, b });
                }
              }
            }
          }
        }

        const voteRatio = votes / views.length;
        if (!vetoed && voteRatio >= minVoteRatio) {
          grid.set(ix, iy, iz, 1);
          if (colorVotes && colorVotes.size > 0) {
            let bestId = -1;
            let bestBucket = null;
            for (const [colId, bucket] of colorVotes.entries()) {
              if (!bestBucket || bucket.count > bestBucket.count || (bucket.count === bestBucket.count && colId < bestId)) {
                bestBucket = bucket;
                bestId = colId;
              }
            }
            if (bestBucket) {
              const avgR = Math.round(bestBucket.r / bestBucket.count);
              const avgG = Math.round(bestBucket.g / bestBucket.count);
              const avgB = Math.round(bestBucket.b / bestBucket.count);
              fallbackRgb[grid.idx(ix, iy, iz)] = ((avgR & 255) << 16) | ((avgG & 255) << 8) | (avgB & 255);
            }
          }
        }
      }
    }
  }

  if (sharp && (opts.mirrorAxis === 'x' || opts.mirrorAxis === 'z')) {
    const data = grid.data.slice();
    for (let iy = 0; iy < Y; iy++) {
      for (let iz = 0; iz < Z; iz++) {
        for (let ix = 0; ix < X; ix++) {
          const mirrorX = opts.mirrorAxis === 'x' ? X - 1 - ix : ix;
          const mirrorZ = opts.mirrorAxis === 'z' ? Z - 1 - iz : iz;
          if (!data[grid.idx(mirrorX, iy, mirrorZ)]) grid.data[grid.idx(ix, iy, iz)] = 0;
        }
      }
    }
  }

  const reflectionsAt = (x, z) => [[x, z], [z, x], [X - 1 - z, Z - 1 - x], [X - 1 - x, Z - 1 - z]];
  const symmetricEvidence = (data, x, y, z) => {
    const reflections = reflectionsAt(x, z);
    return [y, Y - 1 - y].flatMap((ry) => reflections.map(([rx, rz]) => grid.idx(rx, ry, rz)))
      .filter((i) => data[i]);
  };
  const restoredColumns = [];
  if (sharp && opts.symmetricEnds === true && X === Z && opts.columnScale > 1) {
    // Diagonal masks can retain isolated runs under a different transverse
    // calibration while the unscaled estimate better anchors the end plates.
    const probe = carveVisualHull(viewMasks.map((v) => ({ ...v, colorImg: null })), dims, {
      ...opts, columnScale: null, horizontalScale: opts.columnScale,
    });
    const data = grid.data.slice();
    const symmetric = (x, y, z) => x >= 0 && x < X && z >= 0 && z < Z
      && symmetricEvidence(data, x, y, z).length >= 3;
    const isolated = (present, x, y, z) => !present(x - 1, y, z) && !present(x + 1, y, z)
      && !present(x, y, z - 1) && !present(x, y, z + 1);
    const present = (x, y, z) => probe.get(x, y, z);
    const recarveLayers = new Set();
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        for (let y = 1; y < Y - 1; y++) {
          const start = y;
          let exposed = 0;
          while (y < Y - 1 && present(x, y, z) && isolated(present, x, y, z)) {
            if (isolated(symmetric, x, y, z) && !symmetric(x, y, z)) exposed++;
            y++;
          }
          const length = y - start;
          if (length < 6 || exposed < length * 0.75 || !symmetric(x, start - 1, z) || !symmetric(x, y, z)) continue;
          restoredColumns.push({ x, z, y0: start, y1: y });
          for (let py = start; py < y; py++) {
            grid.set(x, py, z, 1);
            recarveLayers.add(py);
          }
        }
      }
    }
    // Apply the sharper free-space estimate only in the layers bracketed by
    // supported runs. Carry the same camera into reprojection and sampling.
    for (const y of recarveLayers) {
      for (let z = 0; z < Z; z++) for (let x = 0; x < X; x++) {
        if (!probe.get(x, y, z)) grid.set(x, y, z, 0);
      }
    }
    if (restoredColumns.length) {
      for (const view of views) if (view.uniform && Math.abs(view.el) < 10) view.uniform.horizontalScale = opts.columnScale;
    }
  }

  // Pass 2：可见性感知的表面颜色投影 + 同层水平优先向内扩散（解决背面/底面无遮挡串色）
  // 根因：旧实现无深度遮挡检查，导致 views[0]（如灯笼 el=-90 沙绿底板）穿透 36 层把整座粉紫灯笼染成沙绿；
  // 且旧 5-bit RGB 桶几乎每视角 count=1，永远平票取 views[0]。
  if (hasAnyColorImg) {
    const colorViews = views.filter((v) => v.colorImg).map((v) => {
      const sx = v.cam.dir[0];
      const sy = v.cam.dir[1] / PLATE;
      const sz = v.cam.dir[2];
      const maxS = Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz), 1e-6);
      return {
        view: v,
        stepX: (sx / maxS) * 0.5,
        stepY: (sy / maxS) * 0.5,
        stepZ: (sz / maxS) * 0.5,
      };
    });
    const maxRaySteps = (X + Y + Z) * 3;
    const isVisible = (ix, iy, iz, cv) => {
      const ox = ix + 0.5, oy = iy + 0.5, oz = iz + 0.5;
      for (let k = 1; k <= maxRaySteps; k++) {
        const jx = Math.floor(ox + k * cv.stepX);
        const jy = Math.floor(oy + k * cv.stepY);
        const jz = Math.floor(oz + k * cv.stepZ);
        if (jx < 0 || jx >= X || jy < 0 || jy >= Y || jz < 0 || jz >= Z) return true;
        if (jx === ix && jy === iy && jz === iz) continue;
        if (grid.data[grid.idx(jx, jy, jz)]) return false;
      }
      return true;
    };

    const seeded = [];
    for (let iy = 0; iy < Y; iy++) {
      const vy = (iy + 0.5) * PLATE;
      for (let iz = 0; iz < Z; iz++) {
        const vz = iz + 0.5;
        for (let ix = 0; ix < X; ix++) {
          const idx = grid.idx(ix, iy, iz);
          if (!grid.data[idx]) continue;
          const exP = (ix + 1 >= X || !grid.data[grid.idx(ix + 1, iy, iz)]) ? 1 : 0;
          const exM = (ix - 1 < 0 || !grid.data[grid.idx(ix - 1, iy, iz)]) ? 1 : 0;
          const eyP = (iy + 1 >= Y || !grid.data[grid.idx(ix, iy + 1, iz)]) ? 1 : 0;
          const eyM = (iy - 1 < 0 || !grid.data[grid.idx(ix, iy - 1, iz)]) ? 1 : 0;
          const ezP = (iz + 1 >= Z || !grid.data[grid.idx(ix, iy, iz + 1)]) ? 1 : 0;
          const ezM = (iz - 1 < 0 || !grid.data[grid.idx(ix, iy, iz - 1)]) ? 1 : 0;
          if (!(exP || exM || eyP || eyM || ezP || ezM)) continue; // 内部体素留待同层水平 BFS 扩散

          const nx = exP - exM;
          const ny = eyP - eyM;
          const nz = ezP - ezM;
          const nLen = Math.hypot(nx, ny, nz);
          const vx = ix + 0.5;

          const ldrawVotes = new Map();
          for (const cv of colorViews) {
            const { view } = cv;
            if (!isVisible(ix, iy, iz, cv)) continue;
            const { cam, mask, w, h, colorImg } = view;
            const cosAlign = nLen > 0
              ? (nx * cam.dir[0] + ny * cam.dir[1] + nz * cam.dir[2]) / nLen
              : 0.5;
            if (nLen > 0 && cosAlign < -0.15) continue;
            const [px, py] = projectVoxelToView(vx, vy, vz, view);
            if (px < 0 || px >= w || py < 0 || py >= h || mask[py * w + px] <= 0) continue;
            const stride = colorImg.length === w * h * 4 ? 4 : 3;
            const cIdx = (py * w + px) * stride;
            const a = stride === 4 ? colorImg[cIdx + 3] : 255;
            if (a <= 0) continue;
            const r = colorImg[cIdx], g = colorImg[cIdx + 1], b = colorImg[cIdx + 2];
            const weight = Math.max(0.1, cosAlign);
            const colId = mapRgbToLdrawColor(r, g, b, opts);
            const entry = ldrawVotes.get(colId);
            if (entry) {
              entry.w += weight;
              entry.r += r * weight;
              entry.g += g * weight;
              entry.b += b * weight;
            } else {
              ldrawVotes.set(colId, { w: weight, r: r * weight, g: g * weight, b: b * weight });
            }
          }

          if (ldrawVotes.size > 0) {
            let bestId = -1;
            let best = null;
            for (const [colId, entry] of ldrawVotes.entries()) {
              if (!best || entry.w > best.w + 1e-9 || (Math.abs(entry.w - best.w) <= 1e-9 && colId < bestId)) {
                best = entry;
                bestId = colId;
              }
            }
            if (best && best.w > 0) {
              const avgR = Math.round(best.r / best.w);
              const avgG = Math.round(best.g / best.w);
              const avgB = Math.round(best.b / best.w);
              grid.setRgb(ix, iy, iz, avgR, avgG, avgB);
              grid.setColor(ix, iy, iz, bestId);
              seeded.push(idx);
            }
          }
        }
      }
    }

    // Pass 2b：同层水平优先 BFS 把外表面真实色向内腔体素扩散（避免底板色向上渗透）
    if (seeded.length > 0) {
      const horizDirs = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
      const allDirs = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];
      const runBfs = (initialQueue, dirs) => {
        const q = initialQueue.slice();
        let head = 0;
        while (head < q.length) {
          const cur = q[head++];
          const ix = cur % X;
          const rem = (cur - ix) / X;
          const iz = rem % Z;
          const iy = (rem - iz) / Z;
          const cCol = grid.colors[cur];
          const cRgb = grid.rgbColors[cur];
          for (const [dx, dy, dz] of dirs) {
            const nx = ix + dx, ny = iy + dy, nz = iz + dz;
            if (nx < 0 || nx >= X || ny < 0 || ny >= Y || nz < 0 || nz >= Z) continue;
            const nIdx = grid.idx(nx, ny, nz);
            if (!grid.data[nIdx] || grid.colors[nIdx] >= 0) continue;
            grid.colors[nIdx] = cCol;
            grid.rgbColors[nIdx] = cRgb;
            q.push(nIdx);
          }
        }
        return q;
      };
      const afterHoriz = runBfs(seeded, horizDirs);
      runBfs(afterHoriz, allDirs);
    }

    // 兜底：若存在完全无可见表面种子的孤立占据体素，回退 Pass 1 采样色
    for (let i = 0; i < grid.data.length; i++) {
      if (!grid.data[i] || grid.colors[i] >= 0) continue;
      const packed = fallbackRgb[i];
      if (packed >= 0) {
        const r = (packed >> 16) & 255;
        const g = (packed >> 8) & 255;
        const b = packed & 255;
        grid.rgbColors[i] = packed;
        grid.colors[i] = mapRgbToLdrawColor(r, g, b, opts);
      }
    }
  }

  // Independent silhouettes can support a symmetric envelope even when small
  // pose errors shift the corresponding voxels in opposite directions. Share
  // support and colour only across reflections corroborated by the caller.
  if (sharp && opts.symmetricEnds === true && X === Z) {
    const data = grid.data.slice();
    const colors = grid.colors.slice();
    const rgb = grid.rgbColors.slice();
    for (let iy = 0; iy < Y; iy++) {
      for (let iz = 0; iz < Z; iz++) {
        for (let ix = 0; ix < X; ix++) {
          const i = grid.idx(ix, iy, iz);
          const evidence = symmetricEvidence(data, ix, iy, iz);
          grid.data[i] = Number(evidence.length >= 3);
          if (grid.data[i] && !data[i]) {
            grid.colors[i] = colors[evidence[0]];
            grid.rgbColors[i] = rgb[evidence[0]];
          }
        }
      }
    }
  }

  // ── 雕刻后处理：默认**不做**形态学开运算（实测无益且有害）─────────────────
  // 曾尝试用 `morphOpen` 削掉「1 格厚凸斑」，指望消除铺砖后的 1 格宽孤柱。实测结论：
  //   · minNeighbors=2 的 6 邻域判据削不掉它们——那根柱子沿竖直方向是连续的，
  //     面邻数足够，被判为"已有支撑"；
  //   · 改成"水平邻 <= 1"的单维判据会命中 34 格（占总体素 18%），过于激进，
  //     直接改变实拍轮廓；
  //   · 手工把 x=3 列的窄区整段删掉再拟合：连通分量 2 → 3（更差），voxels 185 → 178。
  // 也就是说 x=3 的窄区不是雕刻噪声，而是掩膜三视图交会的真实输出。
  // 真正的瓶颈在铺砖阶段（同层贪心先占公共列导致孤立窄柱 + 平台内部误放弧面斜坡），
  // 不在雕刻——已由 `isCurvedBevel` 外边界护栏与 `reseatDetachedLayers` 跨缝种子重铺解决。
  // 因此这里保持不做形态学处理；`morphOpen()` 作为诊断工具保留，
  // 需要对比实验时显式传 `opts.morphOpen === true`。
  if (opts.morphOpen === true) {
    grid.morphOpen({ minNeighbors: opts.morphMinNeighbors ?? 2 });
  }

  // ── 候选外轮廓审计：保留每张照片的覆盖与边缘侵蚀证据 ────────────────
  // 体素数量只反映占据量，不能说明候选是否把某一张照片的外轮廓整段削掉。
  // 这里把每个占据体素投影成其像素足迹，再按照片掩膜计算召回、IoU 和边缘覆盖。
  // 这些指标只用于候选审计/并列判定，不参与体素雕刻本身，避免改变默认几何路径。
  const auditSilhouette = () => {
    const summaries = [];
    for (const view of views) {
      const projected = new Uint8Array(view.w * view.h);
      const mark = (cxPx, cyPx, rx, ry) => {
        const x0 = Math.max(0, Math.floor(cxPx - rx));
        const x1 = Math.min(view.w - 1, Math.ceil(cxPx + rx));
        const y0 = Math.max(0, Math.floor(cyPx - ry));
        const y1 = Math.min(view.h - 1, Math.ceil(cyPx + ry));
        for (let py = y0; py <= y1; py++) {
          const row = py * view.w;
          for (let px = x0; px <= x1; px++) projected[row + px] = 1;
        }
      };

      const scaleForAxis = () => {
        if (view.alignMode === 'bbox' && view.bbox
          && view.bbox.maxX > view.bbox.minX && view.bbox.maxY > view.bbox.minY) {
          return {
            x: (view.bbox.maxX - view.bbox.minX) / Math.max(1e-6, view.cam.maxXc - view.cam.minXc),
            y: (view.bbox.maxY - view.bbox.minY) / Math.max(1e-6, view.cam.maxYc - view.cam.minYc),
          };
        }
        if (view.alignMode === 'bbox-uniform' && view.uniform) {
          return { x: view.uniform.scale * (view.uniform.horizontalScale ?? 1), y: view.uniform.scale };
        }
        return {
          x: (view.w - 1) / Math.max(1e-6, 2 * view.cam.hw),
          y: (view.h - 1) / Math.max(1e-6, 2 * view.cam.hh),
        };
      };
      const scale = scaleForAxis();
      // A voxel is a 1×0.4×1 stud box. Projecting its half extents gives a
      // conservative pixel footprint, so a large voxel is not treated as a point.
      const halfX = Math.max(1, Math.ceil((
        Math.abs(view.cam.u_axis[0]) * 0.5 * scale.x
        + Math.abs(view.cam.u_axis[1]) * (PLATE * 0.5) * scale.x
        + Math.abs(view.cam.u_axis[2]) * 0.5 * scale.x
      )));
      const halfY = Math.max(1, Math.ceil((
        Math.abs(view.cam.v_axis[0]) * 0.5 * scale.y
        + Math.abs(view.cam.v_axis[1]) * (PLATE * 0.5) * scale.y
        + Math.abs(view.cam.v_axis[2]) * 0.5 * scale.y
      )));

      // The projected box is the sum of three line segments. Its edges are
      // parallel to those segments, so three pairs of half-planes bound it.
      const extents = [0.5, PLATE * 0.5, 0.5];
      const basis = extents.map((extent, axis) => [
        extent * view.cam.u_axis[axis] * scale.x,
        -extent * view.cam.v_axis[axis] * scale.y,
      ]);
      const boxX = basis.reduce((sum, [x]) => sum + Math.abs(x), 0);
      const boxY = basis.reduce((sum, [, y]) => sum + Math.abs(y), 0);
      const planes = basis.filter(([x, y]) => Math.hypot(x, y) > 1e-6).map(([x, y]) => ({
        x: -y,
        y: x,
        extent: basis.reduce((sum, [bx, by]) => sum + Math.abs(-y * bx + x * by), 0) + 1e-6,
      }));
      const markBox = (cx, cy) => {
        for (let py = Math.max(0, Math.ceil(cy - boxY)); py <= Math.min(view.h - 1, Math.floor(cy + boxY)); py++) {
          for (let px = Math.max(0, Math.ceil(cx - boxX)); px <= Math.min(view.w - 1, Math.floor(cx + boxX)); px++) {
            if (planes.every((p) => Math.abs(p.x * (px - cx) + p.y * (py - cy)) <= p.extent)) {
              projected[py * view.w + px] = 1;
            }
          }
        }
      };

      for (let iy = 0; iy < Y; iy++) {
        const vy = (iy + 0.5) * PLATE;
        for (let iz = 0; iz < Z; iz++) {
          for (let ix = 0; ix < X; ix++) {
            if (!grid.data[grid.idx(ix, iy, iz)]) continue;
            if (view.distance) {
              const corners = [];
              for (let i = 0; i < 8; i++) {
                corners.push(projectVoxelToView(ix + (i & 1), (iy + ((i >> 1) & 1)) * PLATE,
                  iz + ((i >> 2) & 1), view, (x) => x));
              }
              projectPerspectiveBox(projected, view, corners);
            } else if (preciseSilhouette) {
              const [px, py] = projectVoxelToView(ix + 0.5, vy, iz + 0.5, view, (x) => x);
              markBox(px, py);
            } else {
              const [px, py] = projectVoxelToView(ix + 0.5, vy, iz + 0.5, view);
              mark(px, py, halfX, halfY);
            }
          }
        }
      }

      let observed = 0;
      let holePixels = 0;
      let filledHolePixels = 0;
      let projectedCount = 0;
      let intersection = 0;
      let edgePixels = 0;
      let edgeHits = 0;
      for (let py = 0; py < view.h; py++) {
        const row = py * view.w;
        for (let px = 0; px < view.w; px++) {
          const i = row + px;
          const isObserved = view.mask[i] > 0;
          const isProjected = projected[i] > 0;
          if (isObserved) {
            observed++;
            if (isProjected) intersection++;
            const boundary = px === 0 || px === view.w - 1 || py === 0 || py === view.h - 1
              || view.mask[i - 1] === 0 || view.mask[i + 1] === 0
              || view.mask[i - view.w] === 0 || view.mask[i + view.w] === 0;
            if (boundary) {
              edgePixels++;
              if (isProjected) edgeHits++;
            }
          }
          if (view.holes?.[i]) {
            holePixels++;
            if (isProjected) filledHolePixels++;
          }
          if (isProjected) projectedCount++;
        }
      }
      const union = observed + projectedCount - intersection;
      const silhouetteCoverage = observed > 0 ? intersection / observed : 0;
      const silhouetteIoU = union > 0 ? intersection / union : 0;
      const edgeCoverage = edgePixels > 0 ? edgeHits / edgePixels : silhouetteCoverage;
      summaries.push({
        photoId: view.photoId,
        silhouetteCoverage: +silhouetteCoverage.toFixed(4),
        silhouetteIoU: +silhouetteIoU.toFixed(4),
        edgeCoverage: +edgeCoverage.toFixed(4),
        edgeErosion: +(1 - edgeCoverage).toFixed(4),
        observedPixels: observed,
        projectedPixels: projectedCount,
        ...(preciseSilhouette ? { holePixels, filledHolePixels } : {}),
      });
    }
    if (!summaries.length) return null;
    const coverage = summaries.map((s) => s.silhouetteCoverage);
    const edge = summaries.map((s) => s.edgeErosion);
    const iou = summaries.map((s) => s.silhouetteIoU);
    const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
    return {
      views: summaries,
      minSilhouetteCoverage: +Math.min(...coverage).toFixed(4),
      meanSilhouetteCoverage: +mean(coverage).toFixed(4),
      minSilhouetteIoU: +Math.min(...iou).toFixed(4),
      meanSilhouetteIoU: +mean(iou).toFixed(4),
      maxEdgeErosion: +Math.max(...edge).toFixed(4),
      meanEdgeErosion: +mean(edge).toFixed(4),
    };
  };
  const silhouetteAudit = auditSilhouette();

  // 雕刻审计：把「这一档用了什么票选阈值、每张照片各自走哪种对齐策略、偏差多大」留在网格上。
  // 下游（vh-diagnose 的候选审计、scale gate 诊断、photo-loop 的 scaffold.scale.json）据此
  // 才能区分「尺度错是照片机位问题」还是「尺度错是票选削掉的」，不用反推。
  grid.carveAudit = {
    minVoteRatio,
    ...(sharp ? {
      carveFidelity: 'sharp', margin, pad, morphOpen: opts.morphOpen === true,
      sampleY, sampleVotes, topExact: opts.topExact === true, mirrorAxis: opts.mirrorAxis ?? null,
      symmetricEnds: opts.symmetricEnds === true,
      perspective: opts.perspective ?? null, perspectiveScale: opts.perspectiveScale ?? null,
      ...(opts.levelPerspective ? { levelPerspective: opts.levelPerspective } : {}),
      ...(opts.horizontalScale ? { horizontalScale: opts.horizontalScale } : {}),
      ...(opts.columnScale ? { columnScale: opts.columnScale, restoredColumns } : {}),
    } : {}),
    align,
    viewCount: views.length,
    voxelCount: grid.count(),
    silhouette: silhouetteAudit,
    views: views.map((v, i) => ({
      photoId: v.photoId,
      az: v.az,
      el: v.el,
      roll: v.roll,
      alignMode: v.alignMode,
      ...(sharp ? { cameraDistanceStuds: v.distance ? +v.distance.toFixed(3) : null } : {}),
      aspectMismatch: +Number(v.aspectMismatch ?? 0).toFixed(4),
      // 锚框口径审计：主体锚 vs 整幅并集。`anchorAbsorbed < anchorComponents`
      // 说明画面里有被排除的第二物体，`unionBBox` 与 `bbox` 的差值即被排除的那部分。
      // 深度轴被压扁时，这两行的差值就是最直接的证据。
      anchorComponents: v.anchorComponents ?? 0,
      anchorAbsorbed: v.anchorAbsorbed ?? 0,
      unionBBox: v.unionBBox ?? null,
      ...(preciseSilhouette ? silhouetteAudit?.views[i] : silhouetteAudit?.views.find((s) => s.photoId === v.photoId)),
    })),
  };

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
  // 评分路径现在恒定启用：`scoreCandidate` 已把三类目标统一进一个标量——
  //   避开上层砖缝（hits*100）、对齐色彩/纹理边界（crossGrad/boundaryGrad）、
  //   跨过孤立窄条以维持连通（bridges*60）。
  // 早先只在有 bom/edgeGradient 时才走评分，其余走「第一个不撞缝的候选」，
  // 那条路径完全不看连通性，于是 1 格宽孤柱无从避免。恒开评分不改变任何既有权重。
  const useScoring = true;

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

  // ── 连接性奖励（防止 1 格宽孤柱）─────────────────────────────────────────────
  // 逐层独立铺砖时，若某一列/行在掩膜里只有 1 格宽，它必然被一个 1 格宽的件占满，
  // 而 1 格宽的件无法横跨到邻列，于是在「这一列 × 全部层」方向上形成一根与主体
  // 只有侧面相贴的孤柱——整根柱子会成为独立的连通分量（实测灯笼：x=3 列，
  // connectedComponents=2，seam-disconnected 报 x=3 处侧面相贴）。
  //
  // 修法不是删掉那根柱子（那会损失实拍轮廓），而是**优先让更宽的件把它和邻列一起占掉**：
  // 当某个候选件跨过一条"孤立窄条边界"时给负分（越大越好），使其排在纯窄件之前。
  // 这与 `hits*100`（避开上层砖缝）方向一致：两者都是「让这一层的件尽量横跨」。
  const colWidth = new Uint8Array(W);   // 每一列在当前层掩膜里的料格数
  for (let cx = 0; cx < W; cx++) {
    let w = 0;
    for (let cz = 0; cz < D; cz++) if (mask2D[cz][cx]) w++;
    colWidth[cx] = w;
  }
  /**
   * 该候选件跨过了多少条「相对孤立」的列/行边界（跨过即可把窄条并进主体）。
   *
   * 「孤立」的判据要宽松一点：只看 `=== 1` 会漏掉真实情形——实测灯笼 x=3 列有 2 格料
   * （z=1,2），按 `===1` 不算窄，但它依然是根 1 格宽的柱子（沿 z 只有 2 格，
   * 任何沿 x 方向的件都无法落在它上面而不越界）。判据改为「本列料格数 ≤ 2 且邻列更多」：
   * 这正好刻画「这列撑不起一件 2 格宽的件，必须靠横向件把它带走」。
   */
  /**
   * 窄条判据：只针对**列**（沿 z 方向料格少、且邻列更宽）。
   *
   * 为什么不把"行窄"也算进来：实测灯笼 y=9 层 rowWidth = [2,4,4,3,2]，
   * 首尾两行都只有 2 格，若也算窄，排序会把 (1,0) 这类主体起点也提到最前，
   * 宽件照样先被它占掉，反而让 x=3 更没机会（实测 seam 从 2 涨到 4）。
   * 「孤立 1 格宽竖柱」才是真正会造成独立连通分量的形态，它的标志是**列**窄，
   * 因为柱子沿 z 延伸、只能靠沿 x 展宽的件带走。
   */
  const isNarrowCol = (cx) => {
    if (cx < 0 || cx >= W || colWidth[cx] === 0) return false;
    const left = cx > 0 ? colWidth[cx - 1] : 0;
    const right = cx + 1 < W ? colWidth[cx + 1] : 0;
    return colWidth[cx] <= 2 && (left > colWidth[cx] || right > colWidth[cx]);
  };
  const countBridges = (pw, pd, x, z) => {
    let n = 0;
    if (pw >= 2) {
      // 件沿 x 展宽：统计它覆盖到的、属于窄列的格子
      for (let dx = 0; dx < pw; dx++) {
        if (!isNarrowCol(x + dx)) continue;
        for (let dz = 0; dz < pd; dz++) if (mask2D[z + dz][x + dx]) n++;
      }
    }
    return n;
  };

  const scoreCandidate = (cand, x, z) => {
    const [part, pw, pd] = cand;
    const hits = countSeamHits(pw, pd, x, z);
    const bridges = countBridges(pw, pd, x, z);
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
    // `bridges * 60`：跨过一条孤立窄条的价值高于「多占一格」的收益（后者系数 1.5），
    // 但低于「避开上层砖缝」（hits*100）——连通性优先，但砖缝错开仍是硬要求。
    return hits * 100 + bomPenalty + crossGrad * 12 - boundaryGrad * 4 - bridges * 60 - (pw * pd) * 1.5;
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

  // ── 遍历顺序：维持「z 优先、x 递增」的自然顺序 ──────────────────────────────
  // 曾尝试把「窄列及左邻列」的格子提到最前，指望宽件先把孤柱带走；实测适得其反：
  // 排序打乱了原有的「大件先并、余格补小块」节奏，单层件数从 5 涨到 9（严重碎片化），
  // 整模 seam 从 2 涨到 10。连通性问题的正解在别处（见 repairModelSeamsAndConnectivity
  // 的单调护栏），不该用牺牲铺砖质量的顺序手段去换。
  const cells = [];
  for (const z of zOrder) for (let x = 0; x < W; x++) if (mask2D[z][x]) cells.push({ x, z });
  for (const { x, z } of cells) {
    {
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
        // 兜底：用候选集里**真正最小的件**填这一格，按候选元组自带的 (w,d) 记账。
        //
        // 原实现是 `const unit = candidates[candidates.length - 1]; markPlaced(unit[0], 1, 1, 0, x, z)`——
        // 直接假定「候选集末尾那个就是 1×1」。这个假定在默认候选表里成立（末尾是 3005），
        // 但只要调用方过滤过候选（例如重铺时剔除 1 格宽件以逼出跨缝件），末尾就会是
        // 3021(3×2) / 3002(3×2) 这类大件，却仍按 1×1 记账 —— 覆盖表只标 1 格，
        // 实际件占 6 格，后续件落进它的实体范围，生成脚本组装时直接抛 3D 穿模。
        // 注意：这里的 (w,d) 取自候选元组，与 `canPlace` / `countSeamHits` 的口径一致；
        // rot 只用于生成代码时的朝向，不改占用格数（tileRegion 全程如此）。
        let unit = candidates[0];
        for (const cand of candidates) if (cand[1] * cand[2] < unit[1] * unit[2]) unit = cand;
        // 只有真正 1×1 的件才能安全兜底；更大的件会撑破这一格、与邻居实体重叠，
        // 宁可留空让上层判「未覆盖」也不要静默穿模。
        if (unit[1] === 1 && unit[2] === 1) markPlaced(unit[0], 1, 1, 0, x, z);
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

  const isCurvedBevel = (ox, oz, ix, iz, dirOuterX, dirOuterZ) => {
    // 2-plate curved slope applies only when upper course is completely absent on BOTH cells
    // (11477/15068 have no top studs) and outer cell drops before the top plate (yStart + 2 empty).
    // Exterior-boundary guard matching isLinearStep: never carve a downward slope facing into an occupied cell.
    if (hasNextCourse && (nextOccAt(ox, oz) >= 2 || nextOccAt(ix, iz) >= 2)) return false;
    const fx = ox + dirOuterX, fz = oz + dirOuterZ;
    if (fx >= 0 && fx < X && fz >= 0 && fz < Z && courseMask[fz][fx]) return false;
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
        const cur = !lin && isCurvedBevel(x, z, ix, iz, dx, dz) && isCurvedBevel(x + tx, z + tz, ix + tx, iz + tz, dx, dz);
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
        const cur = !lin && isCurvedBevel(x, z, ix, iz, dx, dz);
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
 * Collects X/Z internal seam coordinates for a layer's parts on a W×D grid.
 */
function collectLayerPartSeams(layerParts, cat, W, D) {
  const mask = Array.from({ length: D }, () => new Uint8Array(W));
  const rects = [];
  for (const p of layerParts) {
    const r = partRect(p, cat);
    if (!r) continue;
    rects.push({ part: p.part, x: r.x0, z: r.z0, w: r.w, d: r.d, rot: p.rot || 0 });
    for (let z = Math.max(0, r.z0); z < Math.min(D, r.z1); z++) {
      for (let x = Math.max(0, r.x0); x < Math.min(W, r.x1); x++) mask[z][x] = 1;
    }
  }
  return collectLayerSeams(rects, mask, W, D);
}

/**
 * Generates candidate complete tilings for a layer's flatMask:
 * plain pattern A/B (with adjacent seam avoidance) plus bridge-seeded tilings
 * straddling any flagged problem seam / detached-component boundary edge.
 */
function buildReseatTilings(flatMask, flatParts, problemIds, cat, W, D, candsA, candsB, seamCtxBase) {
  const targetCells = flatMask.reduce((acc, row) => acc + row.reduce((s, v) => s + v, 0), 0);
  if (targetCells === 0) return [];

  const isFullCoverage = (tiles) => {
    if (!Array.isArray(tiles) || tiles.length === 0) return false;
    let covCount = 0;
    const cov = Array.from({ length: D }, () => new Uint8Array(W));
    for (const t of tiles) {
      if (t.x < 0 || t.z < 0 || t.x + t.w > W || t.z + t.d > D) return false;
      for (let dz = 0; dz < t.d; dz++) {
        for (let dx = 0; dx < t.w; dx++) {
          if (!flatMask[t.z + dz][t.x + dx] || cov[t.z + dz][t.x + dx]) return false;
          cov[t.z + dz][t.x + dx] = 1;
          covCount++;
        }
      }
    }
    return covCount === targetCells;
  };

  const unique = new Map();
  const addVariant = (tiles) => {
    if (!isFullCoverage(tiles)) return;
    const key = tiles
      .map((t) => `${t.part}@${t.x},${t.z},${t.w}x${t.d},${t.rot}`)
      .sort()
      .join('|');
    if (!unique.has(key)) unique.set(key, tiles);
  };

  const cloneCtx = () => {
    if (!seamCtxBase) return null;
    const out = { ...seamCtxBase };
    if (seamCtxBase.bomBudget) out.bomBudget = new Map(seamCtxBase.bomBudget);
    return out;
  };

  // 1) Plain A / B tilings (with adjacent-layer seam avoidance & edge gradients)
  for (const [cands, pat] of [[candsA, 'A'], [candsB, 'B']]) {
    if (!cands.length) continue;
    try { addVariant(tileRegion(flatMask, W, D, cands, pat, cloneCtx())); } catch { /* skip */ }
    if (seamCtxBase) {
      try { addVariant(tileRegion(flatMask, W, D, cands, pat, null)); } catch { /* skip */ }
    }
  }

  // 2) Bridge-seeded tilings across detached / seam-flagged edges inside flatMask
  const owner = Array.from({ length: D }, () => new Array(W).fill(null));
  for (const p of flatParts) {
    const r = partRect(p, cat);
    if (!r) continue;
    for (let z = Math.max(0, r.z0); z < Math.min(D, r.z1); z++) {
      for (let x = Math.max(0, r.x0); x < Math.min(W, r.x1); x++) {
        if (flatMask[z][x]) owner[z][x] = p.id;
      }
    }
  }

  const edges = [];
  const seenCuts = new Set();
  for (let z = 0; z < D; z++) {
    for (let x = 0; x < W; x++) {
      const aId = owner[z][x];
      if (!aId) continue;
      for (const [nx, nz, axis] of [[x + 1, z, 'x'], [x, z + 1, 'z']]) {
        if (nx >= W || nz >= D) continue;
        const bId = owner[nz][nx];
        if (!bId || aId === bId) continue;
        if (!problemIds.has(aId) && !problemIds.has(bId)) continue;
        const cutKey = `${axis}:${axis === 'x' ? nx : nz}:${aId < bId ? aId + '|' + bId : bId + '|' + aId}`;
        if (seenCuts.has(cutKey)) continue;
        seenCuts.add(cutKey);
        edges.push({ x1: x, z1: z, x2: nx, z2: nz, axis });
      }
    }
  }

  for (const edge of edges.slice(0, 6)) {
    const cands = edge.axis === 'x' ? candsA : candsB;
    for (const [part, pw, pd, rot] of cands) {
      if (edge.axis === 'x' && pw < 2) continue;
      if (edge.axis === 'z' && pd < 2) continue;
      for (let bx = Math.max(0, edge.x2 - pw + 1); bx <= Math.min(W - pw, edge.x1); bx++) {
        for (let bz = Math.max(0, edge.z2 - pd + 1); bz <= Math.min(D - pd, edge.z1); bz++) {
          let fits = true;
          for (let dz = 0; dz < pd && fits; dz++) {
            for (let dx = 0; dx < pw; dx++) {
              if (!flatMask[bz + dz][bx + dx]) { fits = false; break; }
            }
          }
          if (!fits) continue;
          const remMask = flatMask.map((row) => row.slice());
          for (let dz = 0; dz < pd; dz++) {
            for (let dx = 0; dx < pw; dx++) remMask[bz + dz][bx + dx] = 0;
          }
          for (const [restCands, pat] of [[candsA, 'A'], [candsB, 'B']]) {
            if (!restCands.length) continue;
            const ctx = cloneCtx();
            if (ctx?.bomBudget) {
              const cur = ctx.bomBudget.get(part) || 0;
              if (cur > 0) ctx.bomBudget.set(part, cur - 1);
            }
            let rest = [];
            try { rest = tileRegion(remMask, W, D, restCands, pat, ctx); } catch { continue; }
            addVariant([{ part, x: bx, z: bz, w: pw, d: pd, rot }, ...rest]);
          }
        }
      }
      if (unique.size >= 32) break;
    }
    if (unique.size >= 32) break;
  }

  return Array.from(unique.values());
}

/**
 * 断连层重铺：当修补后仍存在连通分量 > 1 或局部接缝断连时，
 * 针对涉及问题件（及受相邻层砖缝影响的邻层）做「跨缝种子铺砖 + 相邻层错缝传播」，
 * 仅在严格改善校验分且不恶化 BOM 守恒时采纳。
 *
 * @returns 新的 parts 数组（未改善时原样返回）
 */
function reseatDetachedLayers(parts, cat, voxelGrid, {
  X, Z, yPlates, colorBuf = null, defaultColor = 71,
  edgeGuided = false, externalEdgeGuide = null,
  bomInitial = null, bomAllowedParts = null, partStatus = 'inferred',
} = {}) {
  if (!cat?.parts || Object.keys(cat.parts).length === 0) return parts;
  if (!voxelGrid || !parts?.length) return parts;

  const mkModel = (list) => ({
    meta: { name: 'seat-check' },
    parts: list.map((p, i) => ({ ...p, id: p.id || `s${i + 1}` })),
  });
  const bomDeficitOf = (list) => {
    if (!bomInitial) return 0;
    const used = new Map();
    for (const p of list) used.set(p.part, (used.get(p.part) || 0) + 1);
    let deficit = 0;
    for (const [part, count] of used.entries()) {
      const cap = bomInitial.get(part) || 0;
      if (count > cap) deficit += count - cap;
    }
    return deficit;
  };

  const evalState = (list) => {
    const v = validate(mkModel(list), cat, { seamAudit: true });
    const float = (v.errors || []).filter((e) =>
      e.code === 'floating' || e.code === 'unconnected' || e.code === 'support'
      || e.code === 'overlap' || e.code === 'stud-intrusion'
    ).length;
    const seamWarnings = (v.warnings || []).filter((w) =>
      w.code === 'seam-disconnected' || w.code === 'vertical-through-seam' || w.code === 'cantilever-single-stud'
    );
    const scattered = (v.warnings || []).find((w) => w.code === 'scattered-parts');
    const comps = v.stats?.connectedComponents ?? 1;
    const bomDeficit = bomDeficitOf(list);
    const problemIds = new Set(scattered?.parts || []);
    for (const w of seamWarnings) {
      for (const id of (w.parts || w.ids || [])) problemIds.add(id);
    }
    const total = float * 1000 + bomDeficit * 200 + Math.max(0, comps - 1) * 100 + seamWarnings.length * 10;
    return { float, bomDeficit, seam: seamWarnings.length, comps, total, problemIds };
  };

  let best = parts.map((p, i) => ({ ...p, at: [...p.at], id: p.id || `s${i + 1}` }));
  let bestState = evalState(best);
  if (bestState.comps <= 1 && bestState.seam === 0 && bestState.float === 0) return parts;

  const filterCands = (list) => list.filter((cand) => !bomAllowedParts || bomAllowedParts.has(cand[0]));
  const brickA = filterCands(BRICK_CANDIDATES_A);
  const brickB = filterCands(BRICK_CANDIDATES_B);
  const plateA = filterCands(PLATE_CANDIDATES_A);
  const plateB = filterCands(PLATE_CANDIDATES_B);
  const activeColorBuf = colorBuf || buildDenoisedColorBuffer(voxelGrid);
  const touchedNeighborYs = new Set();

  for (let pass = 0; pass < 3; pass++) {
    if (bestState.comps <= 1 && bestState.seam === 0 && bestState.float === 0) break;
    let improved = false;

    const layerYs = [...new Set(best.map((p) => p.at[1]))].sort((a, b) => a - b);
    // Prioritize layers directly involved in seam warnings / detached components
    layerYs.sort((ya, yb) => {
      const ca = best.filter((p) => p.at[1] === ya && bestState.problemIds.has(p.id)).length;
      const cb = best.filter((p) => p.at[1] === yb && bestState.problemIds.has(p.id)).length;
      return (cb - ca) || (ya - yb);
    });

    for (const y of layerYs) {
      const layerParts = best.filter((p) => p.at[1] === y);
      const hasProblem = layerParts.some((p) => bestState.problemIds.has(p.id));
      if (!hasProblem && !touchedNeighborYs.has(y)) continue;
      touchedNeighborYs.delete(y);
      const hasPlate = layerParts.some((p) => (cat.parts?.[p.part]?.h ?? 3) === 1 && cat.parts?.[p.part]?.kind === 'plate');
      const layerH = hasPlate ? 1 : 3;
      const flatKind = hasPlate ? 'plate' : 'brick';
      const candsA = hasPlate ? plateA : brickA;
      const candsB = hasPlate ? plateB : brickB;
      if (!candsA.length && !candsB.length) continue;

      const flatParts = layerParts.filter((p) => {
        const def = cat.parts?.[p.part];
        return def && def.kind === flatKind && (def.h ?? 3) === layerH;
      });
      if (!flatParts.length) continue;

      const preserved = layerParts.filter((p) => !flatParts.includes(p));
      const flatMask = Array.from({ length: Z }, () => new Uint8Array(X));
      for (const p of flatParts) {
        const r = partRect(p, cat);
        if (!r) continue;
        for (let z = Math.max(0, r.z0); z < Math.min(Z, r.z1); z++) {
          for (let x = Math.max(0, r.x0); x < Math.min(X, r.x1); x++) flatMask[z][x] = 1;
        }
      }

      const prevLayerParts = best.filter((p) => {
        const h = cat.parts?.[p.part]?.h ?? 3;
        return p.at[1] + h === y;
      });
      const prevLayerSeams = prevLayerParts.length
        ? collectLayerPartSeams(prevLayerParts, cat, X, Z)
        : null;
      const edgeGradient = edgeGuided
        ? computeInternalSeamGradients(voxelGrid, activeColorBuf, y, y + layerH, externalEdgeGuide)
        : null;

      let bomRem = null;
      if (bomInitial) {
        bomRem = new Map(bomInitial);
        for (const p of best) {
          if (p.at[1] === y && flatParts.includes(p)) continue;
          const cur = bomRem.get(p.part) || 0;
          if (cur > 0) bomRem.set(p.part, cur - 1);
        }
      }

      const seamCtxBase = (prevLayerSeams || bomRem || edgeGradient) ? {
        ...(prevLayerSeams ? { avoidXSeams: prevLayerSeams.xSeams, avoidZSeams: prevLayerSeams.zSeams } : {}),
        ...(bomRem ? { bomBudget: bomRem } : {}),
        ...(edgeGradient ? { edgeGradient } : {}),
      } : null;

      const variants = buildReseatTilings(
        flatMask, flatParts, bestState.problemIds, cat, X, Z, candsA, candsB, seamCtxBase
      );
      if (!variants.length) continue;

      const others = best.filter((p) => p.at[1] !== y);
      const courseColor = resolveCourseColor(activeColorBuf, voxelGrid, y, y + layerH, defaultColor);

      for (const tiles of variants) {
        const reseated = tiles.map((t, i) => ({
          part: t.part,
          color: resolvePlacementColor(activeColorBuf, voxelGrid, t.x, y, y + layerH, t.z, t.w, t.d, courseColor),
          at: [t.x, y, t.z],
          rot: t.rot,
          step: flatParts[0]?.step ?? 1,
          status: partStatus,
          id: `r${y}_${i + 1}`,
        }));
        const cand = [...others, ...preserved, ...reseated].map((p, i) => ({
          ...p,
          id: 'c' + String(i + 1).padStart(3, '0'),
        }));
        if (!cand.length) continue;

        const sc = evalState(cand);
        if (sc.total < bestState.total) {
          best = cand;
          bestState = sc;
          improved = true;
          touchedNeighborYs.add(y + layerH);
          if (y >= 3) touchedNeighborYs.add(y - 3);
          if (bestState.comps <= 1 && bestState.seam === 0 && bestState.float === 0) break;
        }
      }
      if (bestState.comps <= 1 && bestState.seam === 0 && bestState.float === 0) break;
    }
    if (!improved) break;
  }

  if (bestState.total >= evalState(parts).total) return parts;

  best.sort((a, b) => (a.at[1] - b.at[1]) || (a.at[2] - b.at[2]) || (a.at[0] - b.at[0]));
  const yToStep = new Map();
  let seq = 0;
  best.forEach((p, i) => {
    if (!yToStep.has(p.at[1])) yToStep.set(p.at[1], ++seq);
    p.step = yToStep.get(p.at[1]);
    p.id = `p${String(i + 1).padStart(3, '0')}`;
  });
  return best;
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

  // ── 单调改进护栏 ─────────────────────────────────────────────────────────────
  // 每轮只接受「让问题数严格减少」的改动，其余一律回滚。
  //
  // 为什么必须这样：原实现每轮只要还有 seam 就继续合并/拆件，从不比较改动前后的好坏。
  // 实测灯笼：原始拟合 2 个 seam-disconnected，修补后变成 11 个 + 1 个 vertical-through-seam
  // ——修补把本来没问题的布局改坏了。原因是 `bridge`/`re-split` 只保证了「这一对相邻件
  // 能合并成一个合法件」，但合并会改变整层的错缝关系，可能让原本扣住的邻近件失去跨缝件。
  // seam 数是个天然的可比指标，用它做接受/回滚判据，改动只能是净收益。
  const score = (partsNow) => {
    const v = validate({ meta: { name: 'repair-score' }, parts: partsNow }, cat, { seamAudit: true });
    const float = (v.errors || []).filter((e) => e.code === 'floating' || e.code === 'unconnected' || e.code === 'support').length;
    const seam = (v.warnings || []).filter((w) =>
      w.code === 'seam-disconnected' || w.code === 'vertical-through-seam' || w.code === 'cantilever-single-stud'
    ).length;
    const comps = v.stats?.connectedComponents ?? 1;
    // 排序键：先压浮空（硬错误），再压 seam 数，最后压连通分量数
    return { float, seam, comps, total: float * 1000 + seam * 10 + Math.max(0, comps - 1) };
  };
  let bestScore = score(curParts);
  // 当前最优快照：每轮改动通过单调护栏后刷新；改动变差时整体回滚到它。
  let snapshot = curParts.map((p) => ({ ...p, at: [...p.at] }));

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
      // 审计码的零件清单字段是 `parts`（见 src/core/audit/seam-core.js 的 `parts: [...runParts]`）。
      // 早先这里读 `w.ids`，恒为 undefined → targetIds 永远为空 → 下面的 `targetIds.size > 0`
      // 判断失效，修补循环退化成「遍历所有件找可合并对」，既慢又抓不到真正的接缝对。
      // 兼容读取：优先 `parts`，回落到 `ids`（旧字段名）。
      for (const w of seamWarnings) {
        for (const id of (w.parts || w.ids || [])) targetIds.add(id);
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
      // 同 1 处：validate 的错误条目用 `parts`，不是 `ids`。读错字段会让这段清理永不触发，
      // 悬空件只能靠外层再判一次连通性，白白多跑几轮。
      for (const e of floatingErrors) {
        for (const id of (e.parts || e.ids || [])) badIds.add(id);
      }
      if (badIds.size > 0 && badIds.size < curParts.length) {
        curParts = curParts.filter((p) => !badIds.has(p.id));
        mutated = true;
      }
    }

    if (!mutated) break;
    normalizeIdsAndSteps(curParts);

    // 单调护栏：本轮改动必须让总分严格变好，否则丢弃整轮、回滚到上一轮快照。
    // 这样修补只会在"确实减少 seam / 浮空 / 断连"时生效，不会把好布局改坏。
    const nextScore = score(curParts);
    if (nextScore.total >= bestScore.total) {
      curParts = snapshot;
      break;
    }
    bestScore = nextScore;
    snapshot = curParts.map((p) => ({ ...p, at: [...p.at] }));
  }

  return curParts;
}

/**
 * `partAccurate` 分支的后处理：颜色通道增强（Phase 4A）。
 *
 * ── 它到底做什么，以及**为什么是这两步** ──────────────────────────────────
 * 两步都在体素颜色缓冲区上做（不是逐件拍脑袋改色），顺序不可颠倒：
 *
 *   ① **缓冲区去斑（`regularizeColorBuffer`）**：把「6 邻域里连一个同色邻格都没有」的
 *      孤立单格，改判为邻域里 ≥3 格一致的那个色。这类单格是 Pass 2 可见性投票的漏网噪声
 *      （半格遮挡、边缘混色、镜面高光），它们**不是**真实色块边界——真实边界两侧的色块都很厚，
 *      邻域里自己的同色格数远大于 0，因此这条规则天然不碰真实边界。
 *      实测（lantern/cottage/mecha × BOM/无 BOM 六变体，各 3 次重复）：Part+Color F1 全部
 *      **不劣化**，lantern BOM `0.2841 → 0.2955`。
 *
 *   ② **按件表面取样（`applySurfaceColors`）只在「无歧义」时采纳**：某件全部外露表面像素
 *      映射到**同一个**色号、且证据像素 ≥3，才替换。实测这条在 BOM 变体上会劣化（件级体积
 *      投票用了更多体素，表面单点采样反而更容易被前方邻件遮挡影响），因此**默认关闭**，
 *      仅在 `opts.surfaceColor === true` 时显式启用，供后续在更干净的骨架上复核。
 *
 * ── 为什么放在拟合之后而不是塞进 `part-accurate-fitter.js` ────────────────
 *   · 那一份是别人独占的文件，本轮不得改动；
 *   · 拟合器负责「几何骨架」，颜色只用一个内联多数票；把颜色集中到一处才能被单测直接覆盖。
 *
 * 三条**保守护栏**（任何一条不满足就保留原色，绝不把颜色改坏）：
 *   1. 新色号必须在 `catalog.colors` 里（否则 `validate` 会报 `color-unknown`）；
 *   2. 去斑只改「孤立单格」，且仅在邻域有一致多数时改；
 *   3. 采样路径默认关闭，且 `fallback` 来源一律不采纳。
 */
function applySurfaceColorPass(fitted, voxelGrid, cat, opts) {
  if (!fitted || !Array.isArray(fitted.parts) || fitted.parts.length === 0) return fitted;
  if (opts.surfaceColor === false) return fitted;
  const colors = cat?.colors || getDefaultColors();

  // ① 缓冲区去斑：先得到一张更干净的网格，后续拟合/取样都建在它上面。
  // Phase 11 包 B：`selfEvidenceK` 是**自身像素自证闸门**（见 `regularizeColorBuffer` 的说明）。
  // 缺省 2 = 「自身像素支持当前色号」的把握是支持邻域票的 2 倍才否决邻域票；
  // 实测这一条把 `mecha` 无 BOM 的 −0.0146 回归挡掉，同时保住 `lantern` 有 BOM 的 +0.0114。
  // `opts.surfaceColorSelfEvidenceK === 0` 或 `null` 可退回 Phase 4A 的纯邻域票语义。
  const { grid: denoisedGrid, changedVoxels, vetoedVoxels } = regularizeColorBuffer(voxelGrid, {
    minNeighborAgreement: opts.surfaceColorMinNeighborAgreement ?? 3,
    colors,
    ...(opts.surfaceColorSelfEvidenceK === null
      ? {}
      : { selfEvidenceK: opts.surfaceColorSelfEvidenceK ?? 2 }),
  });

  // ①b Phase 10 包 B：**光度响应曲线重判缓冲区**。
  // 先用「拟合件的外露面」估一条全模型共享的响应曲线（观测 L* → 反照率 L*），
  // 再把缓冲区里**灰阶之间**的误判按曲线纠正回来（`recalibrateColorBuffer` 里有为什么
  // 只限灰阶的实测依据）。必须放在拟合之**前**：`part-accurate-fitter.js` 的整件多数票
  // 直接读 `voxelGrid.colors`，缓冲区错了下游怎么投票都救不回来。
  // `opts.surfaceColorRecalibrate === false` 可关掉这一步（保留旧行为）。
  let workingGrid = denoisedGrid;
  let recalibration = null;
  let chromaRecovery = null;
  if (opts.surfaceColorRecalibrate !== false) {
    const partsCatForCurve = cat?.parts || {};
    const forCurve = fitted.parts.map((p) => {
      const def = partsCatForCurve[p.part];
      if (!def) return { ...p, footprint: null, _boxes: null };
      const [sx, sz] = def.size || [1, 1];
      const rot = ((Math.round((p.rot || 0) / 90) * 90) % 360 + 360) % 360;
      const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
      let boxes = null;
      try {
        boxes = partBoxes({ ...p, at: [0, 0, 0] }, def).map((b) => ({
          x0: b.x0 + p.at[0], x1: b.x1 + p.at[0],
          y0: b.y0 + p.at[1], y1: b.y1 + p.at[1],
          z0: b.z0 + p.at[2], z1: b.z1 + p.at[2],
        }));
      } catch { boxes = null; }
      return { ...p, footprint: [w, d, def.h ?? 3], _boxes: boxes };
    });
    const info = collectPhotometricResponse(forCurve, denoisedGrid, {
      colors,
      boxesFor: (p) => p._boxes,
      ...(opts.surfaceColorResponseIterations != null ? { iterations: opts.surfaceColorResponseIterations } : {}),
    });
    // 采纳守卫：只有曲线让缓冲区色号分布**更集中**时才真的重判（见 `shouldAcceptPhotometricResponse`）。
    const accepted = info.knots && shouldAcceptPhotometricResponse(denoisedGrid, info.knots, { colors })
      ? info.knots : null;
    const recal = recalibrateColorBuffer(denoisedGrid, accepted, { colors });
    if (recal && recal.changedVoxels > 0) workingGrid = recal.grid;
    recalibration = {
      knots: info.knots,
      accepted: accepted != null,
      samples: info.samples,
      identity: info.identity,
      changedVoxels: recal?.changedVoxels ?? 0,
      consideredVoxels: recal?.considered ?? 0,
    };

    // ①c Phase 11 包 B：**彩色件色度补偿**（`recoverChromaBuffer`）。
    // 亮度曲线只解 L* 轴；彩色件在阴影下还会丢色度（实测 `lantern` 的 Bright Pink 观测
    // `C*` 只有调色板的一半，而色相几乎不变）。这一步沿色度轴做**有界、单调**的恢复，
    // 并且必须通过双条件自洽守卫（不坍缩 + 单侧色度缺口真的下降）才生效。
    // 顺序不可颠倒：曲线先把 L* 拉回反照率，色度缺口才是真正的「缺口」而不是亮度错位。
    //
    // ⚠ **默认关闭**（`opts.surfaceColorChromaRecovery !== true` 即跳过）。
    // 理由是本包实测的**负结果**，不是「没做」：该口径下 7 格（六变体 + 60239）里
    // 唯一有实际改动的 `lantern` 有 BOM 反而从 0.2955 **掉到 0.2841**；放宽守卫后
    // `mecha` 无 BOM 又会掉 0.0146。目前没有一条纯观测的采纳判据能稳定分开这些情形，
    // 因此不进入生产默认路径。函数本体与守卫保留，供后续在更准的几何上复核时显式开启。
    if (opts.surfaceColorChromaRecovery === true) {
      const chromaAttempt = recoverChromaBuffer(workingGrid, accepted, {
        colors,
        ...(opts.surfaceColorChromaTau != null ? { tau: opts.surfaceColorChromaTau } : {}),
        ...(opts.surfaceColorChromaMaxGain != null ? { gMax: opts.surfaceColorChromaMaxGain } : {}),
        ...(opts.surfaceColorChromaMaxHueDeg != null ? { maxHueDeg: opts.surfaceColorChromaMaxHueDeg } : {}),
      });
      const chromaAccepted = chromaAttempt && shouldAcceptChromaRecovery(workingGrid, chromaAttempt, { colors });
      if (chromaAccepted && chromaAttempt.changedVoxels > 0) workingGrid = chromaAttempt.grid;
      chromaRecovery = {
        attempted: chromaAttempt != null,
        enabled: true,
        accepted: Boolean(chromaAccepted),
        changedVoxels: chromaAccepted ? chromaAttempt.changedVoxels : 0,
        chromaticVoxels: chromaAttempt?.chromaticVoxels ?? 0,
        gatedVoxels: chromaAttempt?.gatedVoxels ?? 0,
        consideredVoxels: chromaAttempt?.considered ?? 0,
      };
    } else {
      chromaRecovery = { attempted: false, enabled: false, accepted: false, changedVoxels: 0 };
    }
  } else {
    chromaRecovery = { attempted: false, enabled: false, accepted: false, changedVoxels: 0 };
  }

  let parts = fitted.parts;
  let model = fitted.model;
  let refit = null;
  if (workingGrid !== denoisedGrid || changedVoxels > 0) {
    // 缓冲区变了，颜色通道必须让拟合器按新缓冲区重新走一遍——`fitPartsAccurate` 的颜色是
    // 从 `voxelGrid.colors` 读的，直接在旧 parts 上改色会漏掉「缓冲区改善后课程色也变了」的部分。
    // 几何（占据 `data`）一格没动，所以 span/结构审计结果不变；只重跑颜色相关的多数票。
    refit = fitPartsAccurate(workingGrid, {
      catalog: cat,
      name: fitted.model?.meta?.name || opts.name || 'Visual Hull Model',
      dims: { xStuds: workingGrid.xStuds, zStuds: workingGrid.zStuds, yPlates: workingGrid.yPlates },
      // 去斑后重拟合仍需对同一区域使用局部提示并统计实际命中。
      observations: localSurfaceObservations(opts),
      bom: opts.bom ?? null,
      defaultColor: opts.defaultColor ?? 71,
      partStatus: opts.status || 'inferred',
      preferredIds: getCuratedPartIds(),
      ...(opts.shellThickness != null ? { shellThickness: opts.shellThickness } : {}),
      ...(opts.forcePlateLayers ? { forcePlateLayers: opts.forcePlateLayers } : {}),
      ...(opts.thicknessMode != null ? { thicknessMode: opts.thicknessMode } : {}),
    });
    parts = refit.parts;
    model = refit.model;
  }

  // ② 按件表面取样：默认关闭（见文件头说明），显式开启时才跑，且只在无歧义时采纳。
  let surfaceStats = null;
  if (opts.surfaceColor === true) {
    const partsCat = cat?.parts || {};
    const withGeometry = parts.map((p) => {
      const def = partsCat[p.part];
      let footprint = null;
      let boxes = null;
      if (def) {
        const [sx, sz] = def.size || [1, 1];
        const rot = ((Math.round((p.rot || 0) / 90) * 90) % 360 + 360) % 360;
        const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
        footprint = [w, d, def.h ?? 3];
        try {
          boxes = partBoxes({ ...p, at: [0, 0, 0] }, def).map((b) => ({
            x0: b.x0 + p.at[0], x1: b.x1 + p.at[0],
            y0: b.y0 + p.at[1], y1: b.y1 + p.at[1],
            z0: b.z0 + p.at[2], z1: b.z1 + p.at[2],
          }));
        } catch { boxes = null; }
      }
      return { ...p, footprint, _boxes: boxes };
    });
    const sampled = applySurfaceColors(withGeometry, workingGrid, {
      colors,
      boxesFor: (p) => p._boxes ?? null,
      // Phase 10 包 B 的接线：`applySurfaceColors` 现在自带两道新的护栏——
      //   ① 先在全模型范围估一条**光度响应曲线**（观测 L* → 反照率 L*），再用
      //      `decodeLabWithResponse` 逐像素判色（取代裸 `matchLdrawShadingInvariant`）；
      //   ② **双估计量共识**：只有「逐件外露面取样」与该件「体素缓冲区表层多数票」说同一个
      //      色号时才采纳（见 `applySurfaceColors` 的注释，实测这条在六变体上零回归）。
      // 因此置信度门禁回到默认 `0`（共识本身已经是「无歧义才改」的更强判据），
      // 需要旧行为时用 `opts.surfaceColorMinConfidence` / `opts.surfaceColorAgreement`。
      minEvidence: opts.surfaceColorMinEvidence ?? 1,
      minConfidence: opts.surfaceColorMinConfidence ?? 0,
      agreement: opts.surfaceColorAgreement ?? 'dual',
      ...(opts.surfaceColorAperture != null ? { sampleAperture: opts.surfaceColorAperture } : {}),
      ...(opts.surfaceColorMaskInterior != null ? { maskInterior: opts.surfaceColorMaskInterior } : {}),
    });
    parts = sampled.parts.map((p) => {
      const { footprint: _f, _boxes: _b, ...rest } = p;
      return rest;
    });
    surfaceStats = { changed: sampled.changed, ...sampled.stats };
  }

  // 护栏 1：色号必须在目录颜色表里
  const valid = parts.map((p, i) => {
    if (!colors || colors[String(p.color)]) return p;
    return fitted.parts[i] ?? p;
  });

  const finalModel = { ...model, parts: valid };
  const statsOut = {
    ...(refit ? refit.stats : fitted.stats),
    partAccurate: {
      ...((refit ? refit.stats : fitted.stats)?.partAccurate || {}),
      surfaceColor: {
        enabled: true,
        denoiseVoxels: changedVoxels,
        denoiseVetoed: vetoedVoxels,
        sampled: surfaceStats ? surfaceStats.changed : 0,
        bySource: surfaceStats?.bySource ?? null,
        hasViews: Array.isArray(voxelGrid.colorViews) && voxelGrid.colorViews.some((v) => v?.colorImg),
        // Phase 10 包 B：光度响应曲线的可审计旁挂（曲线本身 + 样本数 + 是否退化成恒等）
        photometricResponse: surfaceStats?.photometricResponse ?? recalibration,
        // 缓冲区重判（灰阶之间的照度修正）单独记一份：它与逐件取样是两处独立接入点
        recalibration,
        // Phase 11 包 B：彩色件色度补偿（有界 + 单调 + 双条件守卫）的可审计旁挂
        chromaRecovery,
      },
    },
  };
  return {
    ...(refit ? refit : fitted),
    parts: valid,
    model: finalModel,
    stats: statsOut,
  };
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

  // ── 零件级精确拟合分派（Track B / B1）──────────────────────────────────────
  // `partAccurate` 缺省 false：**默认路径逐位不变**（既有 12 条 visual-hull 契约测试与
  // W4.3 全部走原路径）。只有显式 `=== true` 才分派到 `src/core/convert/parts/` 的拟合器。
  if (opts.partAccurate === true) {
    const fitted = fitPartsAccurate(voxelGrid, {
      catalog: cat,
      name,
      observations: localSurfaceObservations(opts),
      dims: { xStuds: X, zStuds: Z, yPlates: Y },
      bom: opts.bom ?? null,
      defaultColor,
      partStatus,
      preferredIds: getCuratedPartIds(),
      ...(opts.shellThickness != null ? { shellThickness: opts.shellThickness } : {}),
      ...(opts.forcePlateLayers ? { forcePlateLayers: opts.forcePlateLayers } : {}),
      ...(opts.thicknessMode != null ? { thicknessMode: opts.thicknessMode } : {}),
    });
    return applySurfaceColorPass(fitted, voxelGrid, cat, opts);
  }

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

  // ── 修补顺序：先重铺（reseat）→ 再修补（repair）→ 最后再重铺一次 ────────────────
  // 为什么把 `reseatDetachedLayers` 提到 `repairModelSeamsAndConnectivity` **之前**：
  //   · repair 只在「同层相邻件合并 / 拆件」这一维度上工作，无法解决
  //     「某层的一列自成一格宽、与主体只侧面相贴」的情形（那需要改另一件的占位）；
  //   · 原顺序（repair → reseat）意味着 repair 是在**尚未重铺**的布局上做的：
  //     它为了凑跨缝件而合并/拆分的那些件，随后会被 reseat 整层重铺掉，白做一轮，
  //     更糟的是 repair 的单调护栏可能已经回滚到一个「重铺后本可以更好」的中间态。
  //   · 新顺序让 repair 面对的是 reseat 已经收拾干净的布局；两者都启用时，
  //     repair 之后**再**跑一次 reseat，接住 repair 合并/拆件后新冒出来的断连。
  //
  // `repair: false` 仍是「完全不做后处理」的开关（既有调用方靠它拿原始铺砖结果，
  // 例如 test/w4-perception-and-l4.test.mjs 的砖缝梯度用例）：关掉它就既不 repair 也不 reseat，
  // 否则重铺会把 edge-guided 切好的两块 1x2 又并回一根 1x4。
  // `reseatDetachedLayers: false` 只关重铺、保留 repair，与旧行为一致。
  const postProcess = opts.repair !== false;
  const reseatEnabled = postProcess && opts.reseatDetachedLayers !== false;
  const reseatOpts = {
    X, Z, yPlates: Y,
    colorBuf,
    defaultColor,
    edgeGuided,
    externalEdgeGuide,
    bomInitial,
    bomAllowedParts: bomInitial ? new Set(bomInitial.keys()) : null,
    partStatus,
  };
  const reseatedFirst = reseatEnabled
    ? reseatDetachedLayers(parts, cat, voxelGrid, reseatOpts)
    : parts;
  const repairedParts = postProcess
    ? repairModelSeamsAndConnectivity(reseatedFirst, cat, { bomAllowedParts: bomInitial ? new Set(bomInitial.keys()) : null })
    : reseatedFirst;
  const finalParts = reseatEnabled
    ? reseatDetachedLayers(repairedParts, cat, voxelGrid, reseatOpts)
    : repairedParts;
  if (finalParts.length > 0) {
    const minY = Math.min(...finalParts.map((p) => p.at[1]));
    if (minY > 0) {
      for (const p of finalParts) p.at = [p.at[0], p.at[1] - minY, p.at[2]];
      for (const c of courses) c.y -= minY;
    }
  }

  let bomUsage = null;
  if (bomInitial) {
    const used = {};
    for (const p of finalParts) used[p.part] = (used[p.part] || 0) + 1;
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
        ? Math.round((matched / Math.max(totalProvided, finalParts.length)) * 1000) / 1000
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
    parts: finalParts,
  };

  let finalBricks = 0, finalPlates = 0, finalSlopes = 0;
  for (const p of finalParts) {
    const def = cat.parts?.[p.part];
    if (def?.kind === 'slope' || def?.kind === 'cslope') finalSlopes++;
    else if (def?.h === 1) finalPlates++;
    else finalBricks++;
  }

  // ── span 不变式：产物实测尺寸 vs 本次雕刻的目标网格尺寸 ────────────────────────
  // 这是**不经过任何面积归一**的绝对尺度口径（`diff` 的 IoU 会按掩膜面积缩放，
  // 均匀偏小的产物照样拿高分，见 convert/scale-gate.js 头注释里的实测证据）。
  // 把 gate 结果直接挂在 stats 上，下游（vh-diagnose 的候选审计 / CLI scaleGate）
  // 才能区分「尺度错在票选削掉」还是「尺度错在拟合吃掉边角」，不必反推。
  const builtSpan = computeModelSpan({ parts: finalParts }, cat);
  const targetSpan = { xStuds: X, zStuds: Z, yPlates: Y };
  const spanGate = evaluateScaleGate({
    label: 'visual-hull-span',
    reconstructed: builtSpan,
    expected: targetSpan,
  });

  const stats = {
    totalVoxels: voxelGrid.count(),
    totalParts: finalParts.length,
    brickCount: finalBricks,
    plateCount: finalPlates,
    slopeCount: finalSlopes,
    edgeGuided,
    spanInvariant: {
      built: { xStuds: builtSpan.xStuds, zStuds: builtSpan.zStuds, yPlates: builtSpan.yPlates },
      target: targetSpan,
      ok: spanGate.ok,
      reasons: spanGate.reasons,
    },
    ...(bomUsage ? { bomUsage } : {}),
  };

  return { parts: finalParts, model, courses, stats };
}
