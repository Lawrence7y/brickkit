/**
 * @fileoverview 绿/蓝/灰纯色哑光纸及高反光乐高大底板前景掩膜提取（M2-chroma）。
 *
 * 针对真实拍摄中乐高大底板常见的「顶灯镜面反光泛白 + 凸点半边阴影」问题，
 * 在 CIELAB 色相-色度空间（hue + chroma）中区分「带残余绿/蓝底色的高亮反光」
 * 与「低色度纯白积木」，同时借助从边界与强底色锚点出发的连通洪泛，
 * 安全剥离反光斑并保护纯白、浅灰、红、黄等模型零件不被误吞。
 */

import fs from 'node:fs';
import { loadSharp, rgbaToLab, MASK_HEIGHT } from '../diff/mask-extract.js';
import { measureMaskComponents } from './mask-preflight.js';
import { morphOpenClose3x3 } from './calibration-mat-detect.js';

function angularDiffDeg(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

function circularMedianDeg(angles) {
  if (!angles.length) return 0;
  let sx = 0;
  let sy = 0;
  for (const deg of angles) {
    const rad = (deg * Math.PI) / 180;
    sx += Math.cos(rad);
    sy += Math.sin(rad);
  }
  const meanRad = Math.atan2(sy, sx);
  return ((meanRad * 180) / Math.PI + 360) % 360;
}

function toBufferInput(photoBuf) {
  if (Buffer.isBuffer(photoBuf)) return photoBuf;
  if (typeof photoBuf === 'string') return fs.readFileSync(photoBuf);
  if (photoBuf instanceof Uint8Array) return Buffer.from(photoBuf);
  throw new Error('extractChromaBaseplateMask：photoBuf 必须是 Buffer、Uint8Array 或文件路径');
}

function resolveBox(subject, w, h) {
  if (!Array.isArray(subject) || subject.length !== 4) {
    return { x0: 0, y0: 0, x1: w - 1, y1: h - 1, hasSubject: false };
  }
  const [nx, ny, nw, nh] = subject.map(Number);
  if (![nx, ny, nw, nh].every(Number.isFinite) || nw <= 0 || nh <= 0) {
    return { x0: 0, y0: 0, x1: w - 1, y1: h - 1, hasSubject: false };
  }
  const x0 = Math.max(0, Math.min(w - 2, Math.floor(nx * w)));
  const y0 = Math.max(0, Math.min(h - 2, Math.floor(ny * h)));
  const x1 = Math.max(x0 + 1, Math.min(w - 1, Math.ceil((nx + nw) * w) - 1));
  const y1 = Math.max(y0 + 1, Math.min(h - 1, Math.ceil((ny + nh) * h) - 1));
  return { x0, y0, x1, y1, hasSubject: true };
}

function collectBorderIndices(box, w, h) {
  const { x0, y0, x1, y1 } = box;
  const set = new Set();
  const ring = 2;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      if (x - x0 < ring || x1 - x < ring || y - y0 < ring || y1 - y < ring) {
        if (x >= 0 && x < w && y >= 0 && y < h) set.add(y * w + x);
      }
    }
  }
  return [...set];
}

function filterNoiseComponents(mask, w, h, minPixels) {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const sizes = [0];
  let label = 0;

  for (let start = 0; start < n; start++) {
    if (!mask[start] || labels[start]) continue;
    label++;
    let qh = 0;
    let qt = 0;
    labels[start] = label;
    queue[qt++] = start;
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) { labels[idx - 1] = label; queue[qt++] = idx - 1; }
      if (x < w - 1 && mask[idx + 1] && !labels[idx + 1]) { labels[idx + 1] = label; queue[qt++] = idx + 1; }
      if (idx >= w && mask[idx - w] && !labels[idx - w]) { labels[idx - w] = label; queue[qt++] = idx - w; }
      if (idx + w < n && mask[idx + w] && !labels[idx + w]) { labels[idx + w] = label; queue[qt++] = idx + w; }
    }
    sizes.push(qt);
  }

  let largestLabel = 0;
  let largestSize = 0;
  for (let l = 1; l <= label; l++) {
    if (sizes[l] > largestSize) {
      largestSize = sizes[l];
      largestLabel = l;
    }
  }

  const out = new Uint8Array(n);
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (l && sizes[l] >= minPixels) {
      out[i] = 1;
      kept++;
    }
  }
  if (!kept && largestLabel) {
    for (let i = 0; i < n; i++) {
      if (labels[i] === largestLabel) out[i] = 1;
    }
  }
  return out;
}

/**
 * 基于色相-色度与抗高光泛白洪泛，从纯色绿/蓝/灰哑光背景或高反光乐高大底板中提取前景掩膜。
 *
 * @param {Buffer|Uint8Array|string} photoBuf
 * @param {{ height?: number, chromaColor?: 'auto'|'green'|'blue'|'gray',
 *           subject?: number[]|null, hueToleranceDeg?: number, minChroma?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function extractChromaBaseplateMask(photoBuf, opts = {}) {
  const height = Number.isFinite(opts.height) ? opts.height : MASK_HEIGHT;
  const chromaColor = String(opts.chromaColor || 'auto').toLowerCase();
  const hueToleranceDeg = Number.isFinite(opts.hueToleranceDeg) ? opts.hueToleranceDeg : 28;
  const minChroma = Number.isFinite(opts.minChroma) ? opts.minChroma : 14;
  if (!['auto', 'green', 'blue', 'gray'].includes(chromaColor)) {
    throw new Error(`extractChromaBaseplateMask：未知 chromaColor ${chromaColor}（可选 auto / green / blue / gray）`);
  }

  const rawBuf = toBufferInput(photoBuf);
  const sharp = await loadSharp();
  const oriented = await sharp(rawBuf).rotate().png().toBuffer({ resolveWithObject: true });
  const origW = oriented.info.width;
  const origH = oriented.info.height;
  const w = Math.max(1, Math.round((origW / origH) * height));
  const h = height;
  const { data: rgba } = await sharp(oriented.data)
    .resize(w, h, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const n = w * h;
  const lab = rgbaToLab(rgba, n);
  const L = new Float32Array(n);
  const C = new Float32Array(n);
  const hue = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lab[i * 3];
    const a = lab[i * 3 + 1];
    const b = lab[i * 3 + 2];
    L[i] = l;
    C[i] = Math.hypot(a, b);
    hue[i] = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  }

  const box = resolveBox(opts.subject ?? null, w, h);
  const borderIdx = collectBorderIndices(box, w, h);

  let resolvedMode = chromaColor;
  let bgL = 50;
  let bgC = 0;
  let bgHue = 0;
  let bgA = 0;
  let bgB = 0;

  if (chromaColor === 'green' || chromaColor === 'blue') {
    const seedHue = chromaColor === 'green' ? 145 : 260;
    const matchLs = [];
    const matchCs = [];
    const matchHues = [];
    for (const idx of borderIdx) {
      if (C[idx] >= minChroma && angularDiffDeg(hue[idx], seedHue) <= 55) {
        matchLs.push(L[idx]);
        matchCs.push(C[idx]);
        matchHues.push(hue[idx]);
      }
    }
    if (matchHues.length >= 8) {
      bgL = medianOf(matchLs);
      bgC = medianOf(matchCs);
      bgHue = circularMedianDeg(matchHues);
    } else {
      bgL = chromaColor === 'green' ? 46 : 40;
      bgC = 45;
      bgHue = seedHue;
    }
  } else if (chromaColor === 'auto') {
    const chromIdx = borderIdx.filter((i) => C[i] >= minChroma);
    if (chromIdx.length >= Math.max(8, Math.round(borderIdx.length * 0.30))) {
      const bins = new Int32Array(24);
      for (const idx of chromIdx) {
        const b = Math.min(23, Math.floor(hue[idx] / 15));
        bins[b]++;
      }
      let bestBin = 0;
      for (let b = 1; b < 24; b++) {
        if (bins[b] > bins[bestBin]) bestBin = b;
      }
      const centerHue = (bestBin + 0.5) * 15;
      const clusterIdx = chromIdx.filter((i) => angularDiffDeg(hue[i], centerHue) <= 30);
      const useIdx = clusterIdx.length ? clusterIdx : chromIdx;
      bgL = medianOf(useIdx.map((i) => L[i]));
      bgC = medianOf(useIdx.map((i) => C[i]));
      bgHue = circularMedianDeg(useIdx.map((i) => hue[i]));
      if (bgHue >= 85 && bgHue <= 200) resolvedMode = 'green';
      else if (bgHue > 200 && bgHue <= 315) resolvedMode = 'blue';
      else resolvedMode = 'chromatic';
    } else {
      resolvedMode = 'gray';
    }
  }

  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qh = 0;
  let qt = 0;

  if (box.hasSubject) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) {
          bg[y * w + x] = 1;
        }
      }
    }
  }

  if (resolvedMode === 'gray') {
    const neutralIdx = borderIdx.filter((i) => C[i] < 14);
    const sampleIdx = neutralIdx.length >= 16 ? neutralIdx : borderIdx;
    bgL = medianOf(sampleIdx.map((i) => L[i]));
    bgA = medianOf(sampleIdx.map((i) => lab[i * 3 + 1]));
    bgB = medianOf(sampleIdx.map((i) => lab[i * 3 + 2]));

    const isGrayBg = (i) => {
      const dl = L[i] - bgL;
      const da = lab[i * 3 + 1] - bgA;
      const db = lab[i * 3 + 2] - bgB;
      if (dl * dl + da * da + db * db <= 20 * 20) return true;
      return C[i] <= 12 && Math.abs(dl) <= 26 && Math.hypot(da, db) <= 12;
    };

    for (const idx of borderIdx) {
      if (!bg[idx] && isGrayBg(idx)) {
        bg[idx] = 1;
        queue[qt++] = idx;
      }
    }
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      const tryPush = (ni) => {
        if (!bg[ni] && isGrayBg(ni)) {
          bg[ni] = 1;
          queue[qt++] = ni;
        }
      };
      if (x > box.x0) tryPush(idx - 1);
      if (x < box.x1) tryPush(idx + 1);
      if (y > box.y0) tryPush(idx - w);
      if (y < box.y1) tryPush(idx + w);
    }
  } else {
    const isStrongBg = (i) => C[i] >= minChroma && angularDiffDeg(hue[i], bgHue) <= hueToleranceDeg;
    // 抗反光分支：高光泛白区域明度拉高但仍带底板残余色相（C >= 5.5 排除了纯白/中性灰乐高件）
    const isGlareBg = (i) => (
      L[i] >= bgL + 8
      && C[i] >= 5.5
      && angularDiffDeg(hue[i], bgHue) <= hueToleranceDeg + 16
    );
    const inBox = (x, y) => x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1;

    for (const idx of borderIdx) {
      if (!bg[idx] && (isStrongBg(idx) || isGlareBg(idx))) {
        bg[idx] = 1;
        queue[qt++] = idx;
      }
    }
    for (let y = box.y0; y <= box.y1; y++) {
      const row = y * w;
      for (let x = box.x0; x <= box.x1; x++) {
        const idx = row + x;
        if (!bg[idx] && isStrongBg(idx)) {
          bg[idx] = 1;
          queue[qt++] = idx;
        }
      }
    }

    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      const tryPush = (nx, ny, ni) => {
        if (!inBox(nx, ny) || bg[ni]) return;
        if (isStrongBg(ni) || isGlareBg(ni)) {
          bg[ni] = 1;
          queue[qt++] = ni;
        }
      };
      if (x > box.x0) tryPush(x - 1, y, idx - 1);
      if (x < box.x1) tryPush(x + 1, y, idx + 1);
      if (y > box.y0) tryPush(x, y - 1, idx - w);
      if (y < box.y1) tryPush(x, y + 1, idx + w);
    }
  }

  const rawMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!bg[i]) rawMask[i] = 1;
  }

  const cleaned = morphOpenClose3x3(rawMask, w, h);
  const minKeep = Math.max(16, Math.round(0.005 * n));
  const mask = filterNoiseComponents(cleaned, w, h, minKeep);
  const comps = measureMaskComponents(mask, w, h);

  return {
    ok: true,
    mask,
    rgba,
    w,
    h,
    maskPath: `chroma-baseplate:${resolvedMode}`,
    degraded: comps.total < 64 || comps.main < 0.4,
    maskConfidence: comps.major,
    fgComponents: comps,
    chromaModel: {
      mode: resolvedMode,
      bgL: +bgL.toFixed(2),
      bgC: +bgC.toFixed(2),
      bgHue: +bgHue.toFixed(2),
    },
  };
}
