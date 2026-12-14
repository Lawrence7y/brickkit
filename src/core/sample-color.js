/**
 * @fileoverview 白平衡与区域取色器（T-I2 / W4.1）。
 * 支持通过参考白框（--wb-rect，如方格纸/白卡）估计并矫正环境色偏，
 * 在 CIELAB 感知空间匹配 catalog/colors.json，输出主导 sRGB/Lab 值、Top-3 LDraw 色号与纯度置信度。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// sharp 是 optionalDependencies：顶层静态 import 会让 `brickkit validate` 这类
// 纯 JSON 命令在未装 sharp 的机器上直接 ERR_MODULE_NOT_FOUND 崩掉。
// memoize 一次 import，避免每次取色重复解析。
let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch((e) => {
      throw new Error(`取色需要可选依赖 sharp：npm i sharp（${e.message}）`);
    });
  }
  return sharpPromise;
}

let DEFAULT_COLORS = null;
function getDefaultColors() {
  if (!DEFAULT_COLORS) {
    const p = path.join(__dirname, '../../catalog/colors.json');
    DEFAULT_COLORS = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')).colors || {}) : {};
  }
  return DEFAULT_COLORS;
}

export function srgbToLab(r, g, b) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lr = lin(r), lg = lin(g), lb = lin(b);
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function parseRectSpec(rectInput, imgW, imgH) {
  let vals;
  if (Array.isArray(rectInput)) {
    vals = rectInput.map(Number);
  } else if (typeof rectInput === 'string') {
    vals = rectInput.split(',').map((s) => Number(s.trim()));
  } else if (rectInput && typeof rectInput === 'object') {
    vals = [Number(rectInput.x), Number(rectInput.y), Number(rectInput.w), Number(rectInput.h)];
  } else {
    throw new Error('rect 格式非法，需为 x,y,w,h');
  }
  if (vals.length !== 4 || vals.some((v) => !Number.isFinite(v))) {
    throw new Error(`rect 必须包含 4 个有限数字 x,y,w,h，收到 ${JSON.stringify(rectInput)}`);
  }
  let [x, y, w, h] = vals;
  const isNormalized = vals.every((v) => v >= 0 && v <= 1) && w > 0 && h > 0 && imgW > 10 && imgH > 10
    && ((w <= 1 && h <= 1 && !Number.isInteger(w)) || (w <= 1 && h <= 1 && vals.some((v) => v > 0 && v < 1)));
  if (isNormalized) {
    x = Math.round(x * imgW);
    y = Math.round(y * imgH);
    w = Math.round(w * imgW);
    h = Math.round(h * imgH);
  } else {
    x = Math.round(x);
    y = Math.round(y);
    w = Math.round(w);
    h = Math.round(h);
  }
  const x0 = Math.max(0, Math.min(imgW - 1, x));
  const y0 = Math.max(0, Math.min(imgH - 1, y));
  const x1 = Math.max(x0 + 1, Math.min(imgW, x + Math.max(1, w)));
  const y1 = Math.max(y0 + 1, Math.min(imgH, y + Math.max(1, h)));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, x1, y1 };
}

function medianOfSorted(arr) {
  if (!arr.length) return 0;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function sampleRegionStats(rgba, imgW, rect) {
  const rs = [], gs = [], bs = [];
  for (let y = rect.y; y < rect.y1; y++) {
    for (let x = rect.x; x < rect.x1; x++) {
      const i = (y * imgW + x) * 4;
      if (rgba[i + 3] < 8) continue;
      rs.push(rgba[i]);
      gs.push(rgba[i + 1]);
      bs.push(rgba[i + 2]);
    }
  }
  if (!rs.length) {
    throw new Error(`采样区域 [${rect.x},${rect.y},${rect.w},${rect.h}] 内没有有效不透明像素`);
  }
  const sr = [...rs].sort((a, b) => a - b);
  const sg = [...gs].sort((a, b) => a - b);
  const sb = [...bs].sort((a, b) => a - b);
  return {
    count: rs.length,
    rs, gs, bs,
    medianRgb: [medianOfSorted(sr), medianOfSorted(sg), medianOfSorted(sb)],
  };
}

function estimateColorTempHint([rw, gw, bw]) {
  if (rw > bw * 1.12) return 'warm-cast';
  if (bw > rw * 1.12) return 'cool-cast';
  if (gw > Math.max(rw, bw) * 1.08) return 'green-cast';
  return 'neutral';
}

export function estimateWhiteBalanceGains(rgba, imgW, imgH, wbRect) {
  if (!wbRect) return { applied: false, source: 'none', refRgb: null, gains: [1, 1, 1], colorTempHint: 'uncalibrated' };
  const wbBox = parseRectSpec(wbRect, imgW, imgH);
  const wbStats = sampleRegionStats(rgba, imgW, wbBox);
  const [rw, gw, bw] = wbStats.medianRgb;
  const targetWhite = Math.max(220, Math.min(252, Math.max(rw, gw, bw, 240)));
  const clampGain = (g) => +Math.max(0.4, Math.min(2.5, g)).toFixed(4);
  const gains = [
    clampGain(targetWhite / Math.max(12, rw)),
    clampGain(targetWhite / Math.max(12, gw)),
    clampGain(targetWhite / Math.max(12, bw)),
  ];
  return {
    applied: true,
    source: 'wb-rect',
    wbRect: wbBox,
    refRgb: wbStats.medianRgb.map(Math.round),
    gains,
    colorTempHint: estimateColorTempHint(wbStats.medianRgb),
  };
}

export function matchLdrawColors(rgb, { colors = null, includeTransparent = false, topK = 3 } = {}) {
  const palette = colors || getDefaultColors();
  const [r, g, b] = rgb;
  const targetLab = srgbToLab(r, g, b);
  const candidates = [];
  for (const [idStr, entry] of Object.entries(palette)) {
    const colorId = Number(idStr);
    if (!Number.isFinite(colorId) || !entry) continue;
    if (!includeTransparent && entry.alpha != null && Number(entry.alpha) < 1) continue;
    const entryRgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgb(entry.hex);
    if (!entryRgb) continue;
    const [pL, pa, pb] = srgbToLab(entryRgb[0], entryRgb[1], entryRgb[2]);
    const deltaE = Math.hypot(targetLab[0] - pL, targetLab[1] - pa, targetLab[2] - pb);
    candidates.push({
      color: colorId,
      zh: entry.zh || `颜色 ${colorId}`,
      hex: entry.hex || null,
      rgb: entryRgb,
      deltaE: +deltaE.toFixed(2),
    });
  }
  candidates.sort((a, b2) => a.deltaE - b2.deltaE);
  return candidates.slice(0, Math.max(1, topK));
}

/**
 * 从照片Buffer或RGBA数据中采样指定区域并匹配 LDraw 颜色。
 */
export async function samplePhotoColor({
  photoPath = null,
  imageBuffer = null,
  rgba = null,
  w = null,
  h = null,
  rect,
  wbRect = null,
  colors = null,
  includeTransparent = false,
  topK = 3,
} = {}) {
  let buf = rgba;
  let imgW = w;
  let imgH = h;
  if (!buf) {
    const rawBuf = imageBuffer || (photoPath ? fs.readFileSync(photoPath) : null);
    if (!rawBuf) throw new Error('samplePhotoColor 需要 photoPath / imageBuffer / rgba 之一');
    const sharp = await loadSharp();
    const decoded = await sharp(rawBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    buf = new Uint8Array(decoded.data);
    imgW = decoded.info.width;
    imgH = decoded.info.height;
  }
  if (!rect) throw new Error('缺少采样区域 rect (x,y,w,h)');

  const targetRect = parseRectSpec(rect, imgW, imgH);
  const wbInfo = estimateWhiteBalanceGains(buf, imgW, imgH, wbRect);
  const gains = wbInfo.gains;

  const stats = sampleRegionStats(buf, imgW, targetRect);
  const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
  const corrR = stats.rs.map((v) => clampByte(v * gains[0]));
  const corrG = stats.gs.map((v) => clampByte(v * gains[1]));
  const corrB = stats.bs.map((v) => clampByte(v * gains[2]));

  const medR = Math.round(medianOfSorted([...corrR].sort((a, b) => a - b)));
  const medG = Math.round(medianOfSorted([...corrG].sort((a, b) => a - b)));
  const medB = Math.round(medianOfSorted([...corrB].sort((a, b) => a - b)));
  const dominantRgb = [medR, medG, medB];
  const dominantHex = `#${dominantRgb.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  const dominantLab = srgbToLab(medR, medG, medB).map((v) => +v.toFixed(2));

  let distSum = 0;
  const sampleStep = Math.max(1, Math.floor(corrR.length / 400));
  let sampledN = 0;
  for (let i = 0; i < corrR.length; i += sampleStep) {
    const [L, a, b] = srgbToLab(corrR[i], corrG[i], corrB[i]);
    distSum += Math.hypot(L - dominantLab[0], a - dominantLab[1], b - dominantLab[2]);
    sampledN++;
  }
  const meanLabSpread = sampledN ? distSum / sampledN : 0;
  const purity = +Math.max(0, Math.min(1, 1 - meanLabSpread / 40)).toFixed(3);

  const top = matchLdrawColors(dominantRgb, { colors, includeTransparent, topK }).map((c) => {
    const matchScore = Math.max(0, Math.min(1, Math.exp(-c.deltaE / 28)));
    return {
      ...c,
      confidence: +((0.7 * matchScore + 0.3 * purity)).toFixed(3),
    };
  });

  const bestDeltaE = top[0]?.deltaE ?? 99;
  const overallConfidence = +Math.max(0, Math.min(1, purity * Math.exp(-bestDeltaE / 35))).toFixed(3);

  return {
    ok: true,
    image: { width: imgW, height: imgH },
    rect: targetRect,
    pixelCount: stats.count,
    whiteBalance: wbInfo,
    rawMedianRgb: stats.medianRgb.map(Math.round),
    srgb: dominantRgb,
    hex: dominantHex,
    lab: dominantLab,
    purity,
    confidence: overallConfidence,
    topMatches: top,
  };
}
