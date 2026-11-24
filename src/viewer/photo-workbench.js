// BrickKit 照片对账与转换工作台纯算法与度量模块
// 运行于浏览器端，不依赖任何 Node.js 原生模块

import { analyzeRegionalInternalFit } from '../core/diff/regional-internal.js';
export { analyzeRegionalInternalFit };

export const COLOR_CLASS_NAMES = ['黑', '灰', '白', '红', '橙黄', '绿', '蓝', '紫', '粉'];

const srgbToLin = (c8) => {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
};

const labF = (t) => (t > 0.008856451679035631 ? Math.cbrt(t) : (903.2962962 * t + 16) / 116);

/** RGBA 原始字节 -> Float64Array 的 CIELAB（L=0..100，a/b 为真实有符号值，步长 3） */
export function rgbaToLab(rgba, n) {
  const lab = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = srgbToLin(rgba[i * 4]), g = srgbToLin(rgba[i * 4 + 1]), b = srgbToLin(rgba[i * 4 + 2]);
    const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
    const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
    const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
    const fx = labF(x), fy = labF(y), fz = labF(z);
    lab[i * 3] = 116 * fy - 16;
    lab[i * 3 + 1] = 500 * (fx - fy);
    lab[i * 3 + 2] = 200 * (fy - fz);
  }
  return lab;
}

/** Lab -> 粗色类索引（9 类：黑 灰 白 红 橙黄 绿 蓝 紫 粉） */
export function labColorClass(L, a, b) {
  const c = Math.sqrt(a * a + b * b);
  if (c < 10) return L < 25 ? 0 : L > 75 ? 2 : 1;
  const h = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
  if (h < 20 || h >= 336) return 8; // 粉
  if (h < 45) return 3; // 红
  if (h < 102) return 4; // 橙黄
  if (h < 195) return 5; // 绿
  if (h < 270) return 6; // 蓝
  if (h < 310) return L >= 55 && c < 45 ? 7 : 6; // 淡紫 vs 蓝
  return 7; // 紫
}

/** 整图 RGBA -> 粗色类索引数组 */
export function colorClassImage(rgba, n) {
  const lab = rgbaToLab(rgba, n);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = labColorClass(lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]);
  }
  return out;
}

/** Otsu 二值化阈值算法 */
export function otsu(hist, n) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, thr = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const between = wB * wF * Math.pow(sumB / wB - (sum - sumB) / wF, 2);
    if (between > best) {
      best = between;
      thr = t;
    }
  }
  return thr;
}

/** 自动提议主体框：取外带像素 Lab 众数色为背景基准 + Otsu 阈值 + 最大连通块 */
export function proposeSubject(rgba, w, h) {
  const n = w * h;
  const lab = rgbaToLab(rgba, n);
  const band = Math.max(6, Math.round(Math.min(w, h) * 0.05));
  const buckets = new Map();

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!(x < band || x >= w - band || y < band || y >= h - band)) continue;
      const i = y * w + x;
      const key =
        (((lab[i * 3] / 10) | 0) * 10000) +
        ((((lab[i * 3 + 1] + 128) / 10) | 0) * 100) +
        (((lab[i * 3 + 2] + 128) / 10) | 0);
      const b = buckets.get(key) || { n: 0, L: 0, a: 0, b: 0 };
      b.n++;
      b.L += lab[i * 3];
      b.a += lab[i * 3 + 1];
      b.b += lab[i * 3 + 2];
      buckets.set(key, b);
    }
  }

  const refs = [...buckets.values()]
    .sort((a, b) => b.n - a.n)
    .slice(0, 10)
    .filter((b) => b.n >= 4)
    .map((b) => [b.L / b.n, b.a / b.n, b.b / b.n]);

  if (!refs.length) refs.push([90, 0, 0]);

  const dist = new Float32Array(n);
  let maxD = 1;
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    for (const r of refs) {
      const dl = lab[i * 3] - r[0], da = lab[i * 3 + 1] - r[1], db = lab[i * 3 + 2] - r[2];
      const d = dl * dl + da * da + db * db;
      if (d < best) best = d;
    }
    dist[i] = Math.sqrt(best);
    if (dist[i] > maxD) maxD = dist[i];
  }

  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) {
    hist[Math.min(255, Math.round((dist[i] / maxD) * 255))]++;
  }
  const thr = (otsu(hist, n) / 255) * maxD;

  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (dist[i] > Math.max(12, thr)) fg[i] = 1;
  }

  // 连通分量分析：取最大前景连通块
  const vis = new Uint8Array(n);
  const q = new Int32Array(n);
  let maxCount = 0;
  let bestBBox = null;

  for (let i = 0; i < n; i++) {
    if (!fg[i] || vis[i]) continue;
    let head = 0, tail = 0;
    q[tail++] = i;
    vis[i] = 1;
    let minX = i % w, maxX = minX;
    let minY = (i / w) | 0, maxY = minY;
    let cnt = 0;

    while (head < tail) {
      const cur = q[head++];
      cnt++;
      const cx = cur % w, cy = (cur / w) | 0;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      if (cx > 0 && fg[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; q[tail++] = cur - 1; }
      if (cx < w - 1 && fg[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; q[tail++] = cur + 1; }
      if (cy > 0 && fg[cur - w] && !vis[cur - w]) { vis[cur - w] = 1; q[tail++] = cur - w; }
      if (cy < h - 1 && fg[cur + w] && !vis[cur + w]) { vis[cur + w] = 1; q[tail++] = cur + w; }
    }

    if (cnt > maxCount) {
      maxCount = cnt;
      bestBBox = { minX, minY, maxX, maxY };
    }
  }

  const round2 = (v) => Math.round(v * 100) / 100;
  if (!bestBBox || maxCount < n * 0.01) {
    return [0.08, 0.08, 0.84, 0.84];
  }

  const pad = 0.03;
  const x0 = Math.max(0, bestBBox.minX / w - pad);
  const y0 = Math.max(0, bestBBox.minY / h - pad);
  const x1 = Math.min(1, (bestBBox.maxX + 1) / w + pad);
  const y1 = Math.min(1, (bestBBox.maxY + 1) / h + pad);

  return [round2(x0), round2(y0), round2(Math.max(0.1, x1 - x0)), round2(Math.max(0.1, y1 - y0))];
}

/** 提取实拍照片前景掩膜（Uint8Array，1=前景，0=背景） */
/**
 * Farthest-point seeding + fast deterministic k-means clustering in Lab space
 * to isolate 1..k dominant background colors from a border/ring sample.
 */
export function extractMultiBgLabs(labsList, k = 3) {
  const n = labsList.length;
  if (!n) return [[90, 0, 0]];
  const cap = Math.min(k, n);
  const centers = [[labsList[0][0], labsList[0][1], labsList[0][2]]];

  // Farthest-point seeding
  const minD2 = new Float64Array(n).fill(Infinity);
  for (let c = 1; c < cap; c++) {
    const prev = centers[c - 1];
    let bestIdx = 0;
    let bestDist = -1;
    for (let i = 0; i < n; i++) {
      const p = labsList[i];
      const dl = p[0] - prev[0], da = p[1] - prev[1], db = p[2] - prev[2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < minD2[i]) minD2[i] = d2;
      if (minD2[i] > bestDist) {
        bestDist = minD2[i];
        bestIdx = i;
      }
    }
    if (bestDist < 18 * 18) break; // existing centers already cover samples well
    centers.push([labsList[bestIdx][0], labsList[bestIdx][1], labsList[bestIdx][2]]);
  }

  const m = centers.length;
  if (m === 1) {
    let sl = 0, sa = 0, sb = 0;
    for (let i = 0; i < n; i++) {
      sl += labsList[i][0]; sa += labsList[i][1]; sb += labsList[i][2];
    }
    return [[sl / n, sa / n, sb / n]];
  }

  const sumsL = new Float64Array(m);
  const sumsA = new Float64Array(m);
  const sumsB = new Float64Array(m);
  const counts = new Int32Array(m);

  for (let iter = 0; iter < 4; iter++) {
    sumsL.fill(0); sumsA.fill(0); sumsB.fill(0); counts.fill(0);
    for (let i = 0; i < n; i++) {
      const p = labsList[i];
      let bestC = 0, bestD2 = Infinity;
      for (let c = 0; c < m; c++) {
        const ref = centers[c];
        const dl = p[0] - ref[0], da = p[1] - ref[1], db = p[2] - ref[2];
        const d2 = dl * dl + da * da + db * db;
        if (d2 < bestD2) { bestD2 = d2; bestC = c; }
      }
      sumsL[bestC] += p[0]; sumsA[bestC] += p[1]; sumsB[bestC] += p[2];
      counts[bestC]++;
    }
    for (let c = 0; c < m; c++) {
      if (counts[c] > 0) {
        centers[c][0] = sumsL[c] / counts[c];
        centers[c][1] = sumsA[c] / counts[c];
        centers[c][2] = sumsB[c] / counts[c];
      }
    }
  }

  // Filter out tiny outlier clusters (< 4% of samples) as long as at least 1 remains
  const minCount = Math.max(1, Math.floor(n * 0.04));
  const kept = centers.filter((_, c) => counts[c] >= minCount);
  return kept.length ? kept : [centers[0]];
}

export function extractPhotoMask(rgba, w, h, subject = null, opts = {}) {
  const n = w * h;

  // 优先采用人工审核确认的前景二值掩膜（reviewed: true）
  const activePhoto = (typeof window !== 'undefined' && window.brickkit?.getActivePhoto)
    ? window.brickkit.getActivePhoto()
    : null;
  if (activePhoto?.maskData && (activePhoto.maskReviewed || activePhoto.foregroundMask?.reviewed)) {
    const pw = activePhoto.img?.naturalWidth || activePhoto.width || w;
    const ph = activePhoto.img?.naturalHeight || activePhoto.height || h;
    const mask = new Uint8Array(n);
    for (let y = 0; y < h; y++) {
      const srcY = Math.min(ph - 1, Math.floor(((y + 0.5) * ph) / h));
      const row = srcY * pw;
      const outRow = y * w;
      for (let x = 0; x < w; x++) {
        const srcX = Math.min(pw - 1, Math.floor(((x + 0.5) * pw) / w));
        mask[outRow + x] = activePhoto.maskData[row + srcX] ? 1 : 0;
      }
    }
    return { mask, w, h };
  }

  const lab = rgbaToLab(rgba, n);
  const mask = new Uint8Array(n);
  const bgClusters = Math.max(1, Math.min(4, opts.bgClusters ?? 3));

  const minRefDist2 = (refs, idx) => {
    const l = lab[idx * 3], a = lab[idx * 3 + 1], b = lab[idx * 3 + 2];
    let best = Infinity;
    for (let c = 0; c < refs.length; c++) {
      const r = refs[c];
      const dl = l - r[0], da = a - r[1], db = b - r[2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < best) best = d2;
    }
    return best;
  };

  if (subject && Array.isArray(subject) && subject.length === 4) {
    const [rx, ry, rw, rh] = subject;
    const x0 = Math.max(0, Math.round(rx * w));
    const y0 = Math.max(0, Math.round(ry * h));
    const x1 = Math.min(w - 1, Math.round((rx + rw) * w));
    const y1 = Math.min(h - 1, Math.round((ry + rh) * h));

    // 环带多背景采样（支持墙+桌面双/三背景聚类）
    const ring = Math.max(4, Math.round(Math.min(x1 - x0, y1 - y0) * 0.1));
    const ringSamples = [];
    for (let y = Math.max(0, y0 - ring); y <= Math.min(h - 1, y1 + ring); y++) {
      for (let x = Math.max(0, x0 - ring); x <= Math.min(w - 1, x1 + ring); x++) {
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) continue;
        const i = y * w + x;
        ringSamples.push([lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]]);
      }
    }
    const refs = extractMultiBgLabs(ringSamples, bgClusters);

    const t2 = 24 * 24;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * w + x;
        if (minRefDist2(refs, i) > t2) {
          mask[i] = 1;
        }
      }
    }
    return { mask, w, h };
  }

  // 无主体框时：四边多背景聚类 + flood-fill
  const bg = new Uint8Array(n);
  const queue = new Int32Array(n);
  const borderSamples = [];
  const collect = (i) => { borderSamples.push([lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]]); };
  for (let x = 0; x < w; x++) { collect(x); collect((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { collect(y * w); collect(y * w + w - 1); }
  const refs = extractMultiBgLabs(borderSamples, bgClusters);
  const t2 = 26 * 26;

  let qh = 0, qt = 0;
  const join = (i) => {
    if (bg[i]) return;
    if (minRefDist2(refs, i) <= t2) {
      bg[i] = 1;
      queue[qt++] = i;
    }
  };

  for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }

  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) join(i - 1);
    if (x < w - 1) join(i + 1);
    if (i >= w) join(i - w);
    if (i + w < n) join(i + w);
  }

  for (let i = 0; i < n; i++) mask[i] = bg[i] ? 0 : 1;
  return { mask, w, h };
}

export function maskCentroid(mask, w, h) {
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        sx += x; sy += y; n++;
      }
    }
  }
  return n ? { x: sx / n, y: sy / n, count: n } : null;
}

export function maskBBox(mask, w, h) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return minX === Infinity ? null : { minX, minY, maxX, maxY };
}

export function maskAspect(mask, w, h) {
  const b = maskBBox(mask, w, h);
  return b ? (b.maxX - b.minX + 1) / (b.maxY - b.minY + 1) : null;
}

export function aspectSim(a1, a2) {
  return a1 > 0 && a2 > 0 ? Math.min(a1, a2) / Math.max(a1, a2) : 0;
}

export function shiftedIoU(a, b, w, h, dx = 0, dy = 0) {
  let na = 0, nb = 0, inter = 0;
  for (let i = 0; i < a.length; i++) { na += a[i]; nb += b[i]; }
  if (!na || !nb) return 0;
  for (let y = 0; y < h; y++) {
    const by = y - dy;
    if (by < 0 || by >= h) continue;
    for (let x = 0; x < w; x++) {
      const bx = x - dx;
      if (bx < 0 || bx >= w) continue;
      if (a[y * w + x] && b[by * w + bx]) inter++;
    }
  }
  return inter / (na + nb - inter);
}

export function scaledShiftedIoU(a, b, w, h, ca, cb, s = 1) {
  let na = 0;
  for (let i = 0; i < a.length; i++) na += a[i];
  if (!na) return 0;

  const tb = new Uint8Array(w * h);
  let ntb = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const qx = Math.round(cb.x + (x - ca.x) / s), qy = Math.round(cb.y + (y - ca.y) / s);
      if (qx < 0 || qx >= w || qy < 0 || qy >= h) continue;
      if (b[qy * w + qx]) { tb[y * w + x] = 1; ntb++; }
    }
  }
  if (!ntb) return 0;

  let inter = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] && tb[i]) inter++;
  }
  return inter / (na + ntb - inter);
}

export function rgbHistogram(rgba, w, h, mask) {
  const hist = new Float64Array(64);
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      hist[(rgba[i * 4] >> 6) * 16 + (rgba[i * 4 + 1] >> 6) * 4 + (rgba[i * 4 + 2] >> 6)]++;
      n++;
    }
  }
  if (!n) return null;
  for (let i = 0; i < 64; i++) hist[i] /= n;
  return hist;
}

export function cosineSim(a, b) {
  if (!a || !b) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

function padMask(m, w, h, W, H) {
  if (w === W && h === H) return m;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) out.set(m.subarray(y * w, y * w + w), y * W);
  return out;
}

/** 16x16 色块网格结构相似度 */
export function gridStructureSim(A, B, { grid = 16 } = {}) {
  const W = Math.max(A.w, B.w), H = Math.max(A.h, B.h);
  const ma = padMask(A.mask, A.w, A.h, W, H), mb = padMask(B.mask, B.w, B.h, W, H);
  const ca = maskCentroid(ma, W, H), cb = maskCentroid(mb, W, H);
  if (!ca || !cb) return 0;

  let areaA = 0, areaB = 0;
  for (let i = 0; i < ma.length; i++) { areaA += ma[i]; areaB += mb[i]; }
  const scale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));

  const tb = new Uint8Array(W * H), tcb = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx < 0 || qx >= W || qy < 0 || qy >= H) continue;
      if (mb[qy * W + qx]) {
        tb[y * W + x] = 1;
        tcb[y * W + x] = B.classes[qy * B.w + qx];
      }
    }
  }

  const ba = maskBBox(ma, W, H), bb2 = maskBBox(tb, W, H);
  if (!ba || !bb2) return 0;

  const minX = Math.min(ba.minX, bb2.minX), minY = Math.min(ba.minY, bb2.minY);
  const spanX = Math.max(ba.maxX, bb2.maxX) - minX + 1, spanY = Math.max(ba.maxY, bb2.maxY) - minY + 1;
  const votesA = new Int32Array(COLOR_CLASS_NAMES.length), votesB = new Int32Array(COLOR_CLASS_NAMES.length);
  let match = 0, total = 0;

  for (let gy = 0; gy < grid; gy++) {
    const y0 = minY + Math.floor((gy * spanY) / grid), y1 = minY + Math.floor(((gy + 1) * spanY) / grid);
    for (let gx = 0; gx < grid; gx++) {
      const x0 = minX + Math.floor((gx * spanX) / grid), x1 = minX + Math.floor(((gx + 1) * spanX) / grid);
      votesA.fill(0); votesB.fill(0);
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = y * W + x;
          if (ma[i]) votesA[A.classes[y * A.w + x]]++;
          if (tb[i]) votesB[tcb[i]]++;
        }
      }
      const mode = (v) => {
        let best = -1, n = 0;
        for (let k = 0; k < v.length; k++) if (v[k] > n) { n = v[k]; best = k; }
        return best;
      };
      const clsA = mode(votesA), clsB = mode(votesB);
      if (clsA < 0 && clsB < 0) continue;
      total++;
      if (clsA >= 0 && clsA === clsB) match++;
    }
  }
  return total ? match / total : 0;
}

/** 5 段高度带宽度与色块对比诊断 */
export function diagnoseHeightBands(ma, mbTransformed, classesA, classesBTransformed, W, H) {
  const ba = maskBBox(ma, W, H), bb = maskBBox(mbTransformed, W, H);
  if (!ba || !bb) {
    return Array.from({ length: 5 }, (_, i) => ({
      band: `${i * 20}-${(i + 1) * 20}%`,
      name: ['顶 0-20%', '上部 20-40%', '中部 40-60%', '下部 60-80%', '底部 80-100%'][i],
      widthRatio: 1,
      status: 'ok',
      missingColors: [],
      extraColors: [],
      text: '暂无有效轮廓',
    }));
  }

  const yMin = Math.min(ba.minY, bb.minY);
  const yMax = Math.max(ba.maxY, bb.maxY);
  const totalH = Math.max(10, yMax - yMin + 1);
  const bandNames = ['顶 0-20%', '上部 20-40%', '中部 40-60%', '下部 60-80%', '底部 80-100%'];
  const bands = [];

  for (let k = 0; k < 5; k++) {
    const y0 = Math.floor(yMin + (k * totalH) / 5);
    const y1 = Math.floor(yMin + ((k + 1) * totalH) / 5);

    let countA = 0, countB = 0;
    const colorsA = new Int32Array(COLOR_CLASS_NAMES.length);
    const colorsB = new Int32Array(COLOR_CLASS_NAMES.length);

    let spanSumA = 0, rowsA = 0;
    let spanSumB = 0, rowsB = 0;

    for (let y = y0; y <= y1; y++) {
      let rMinA = W, rMaxA = -1;
      let rMinB = W, rMaxB = -1;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (ma[i]) {
          countA++;
          colorsA[classesA[i]]++;
          if (x < rMinA) rMinA = x;
          if (x > rMaxA) rMaxA = x;
        }
        if (mbTransformed[i]) {
          countB++;
          colorsB[classesBTransformed[i]]++;
          if (x < rMinB) rMinB = x;
          if (x > rMaxB) rMaxB = x;
        }
      }
      if (rMaxA >= rMinA) { spanSumA += rMaxA - rMinA + 1; rowsA++; }
      if (rMaxB >= rMinB) { spanSumB += rMaxB - rMinB + 1; rowsB++; }
    }

    const wA = rowsA ? spanSumA / rowsA : 0;
    const wB = rowsB ? spanSumB / rowsB : 0;
    const widthRatio = wA > 0 ? Math.round((wB / wA) * 100) / 100 : 1;

    let widthStatus = 'ok';
    let widthDesc = '宽度吻合';
    if (wA > 4 && widthRatio < 0.82) {
      widthStatus = 'narrow';
      widthDesc = `模型偏窄（约 ${Math.round((1 - widthRatio) * 100)}%）`;
    } else if (wA > 4 && widthRatio > 1.18) {
      widthStatus = 'wide';
      widthDesc = `模型偏宽（约 ${Math.round((widthRatio - 1) * 100)}%）`;
    }

    const missingColors = [];
    const extraColors = [];
    for (let c = 0; c < COLOR_CLASS_NAMES.length; c++) {
      const pctA = countA ? colorsA[c] / countA : 0;
      const pctB = countB ? colorsB[c] / countB : 0;
      if (pctA > 0.15 && pctB < 0.03) missingColors.push(COLOR_CLASS_NAMES[c]);
      if (pctB > 0.15 && pctA < 0.03) extraColors.push(COLOR_CLASS_NAMES[c]);
    }

    const parts = [widthDesc];
    if (missingColors.length) parts.push(`缺少 ${missingColors.join('/')}`);
    if (extraColors.length) parts.push(`多出 ${extraColors.join('/')}`);
    if (!missingColors.length && !extraColors.length) parts.push('配色一致');

    bands.push({
      band: `${k * 20}-${(k + 1) * 20}%`,
      name: bandNames[k],
      widthRatio,
      status: widthStatus,
      missingColors,
      extraColors,
      text: parts.join('；'),
    });
  }

  return bands;
}

/**
 * 浏览器端趋势分的权重，**必须与 `src/core/diff.js` 的 `JOINT_W` 逐字段相等**
 * （iou .45 / aspect .10 / color .05 / structure .22 / rawIou .18，合计 1）。
 * 页面分数只作趋势参考、不构成验收；导出这份常量是为了让测试能直接比对，避免再出现
 * 「页面沿用旧 sweep 权重而用户以为它是验收口径」的偏差。
 */
export const TREND_WEIGHTS = Object.freeze({ iou: 0.45, aspect: 0.10, color: 0.05, structure: 0.22, rawIou: 0.18 });

/** 浏览器端实拍 vs 模型对比核心计算 */
export function comparePhotoAndModel(photoData, modelData) {
  // photoData: { mask, rgba, w, h }
  // modelData: { mask, rgba, w, h }
  const W = Math.max(photoData.w, modelData.w);
  const H = Math.max(photoData.h, modelData.h);

  const ma = padMask(photoData.mask, photoData.w, photoData.h, W, H);
  const mb = padMask(modelData.mask, modelData.w, modelData.h, W, H);
  const ca = maskCentroid(ma, W, H), cb = maskCentroid(mb, W, H);

  let areaA = 0, areaB = 0;
  for (let i = 0; i < ma.length; i++) { areaA += ma[i]; areaB += mb[i]; }

  const scale = ca && cb ? Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB)))) : 1;
  const silhouetteIoURaw = ca && cb ? shiftedIoU(ma, mb, W, H, Math.round(ca.x - cb.x), Math.round(ca.y - cb.y)) : 0;
  const silhouetteIoU = ca && cb ? scaledShiftedIoU(ma, mb, W, H, ca, cb, scale) : 0;

  const aspA = maskAspect(photoData.mask, photoData.w, photoData.h) || 1;
  const aspB = maskAspect(modelData.mask, modelData.w, modelData.h) || 1;
  const bboxAspectSim = aspectSim(aspA, aspB);

  const histA = rgbHistogram(photoData.rgba, photoData.w, photoData.h, photoData.mask);
  const histB = rgbHistogram(modelData.rgba, modelData.w, modelData.h, modelData.mask);
  const colorSim = cosineSim(histA, histB);

  const classesA = colorClassImage(photoData.rgba, photoData.w * photoData.h);
  const classesB = colorClassImage(modelData.rgba, modelData.w * modelData.h);
  const structureSim = gridStructureSim(
    { mask: photoData.mask, classes: classesA, w: photoData.w, h: photoData.h },
    { mask: modelData.mask, classes: classesB, w: modelData.w, h: modelData.h }
  );

  // 与 src/core/diff.js 的 JOINT_W 逐字段一致（见 TREND_WEIGHTS）。
  // 旧实现沿用的是已废弃的 sweep 权重（0.35/0.15/0.20/0.20/0.10），会把「颜色权重是几何四倍」的错误口径
  // 展示给用户，且与基准 manifest 的 config.jointW 对不上（审查 W4 遗留）。这里只用常量，
  // 不改任何判定：页面分数本来就只作趋势参考，验收看会话闭环的 validate + diff 双门槛。
  const score =
    TREND_WEIGHTS.iou * silhouetteIoU +
    TREND_WEIGHTS.aspect * bboxAspectSim +
    TREND_WEIGHTS.color * colorSim +
    TREND_WEIGHTS.structure * structureSim +
    TREND_WEIGHTS.rawIou * silhouetteIoURaw;

  // 变换后的 model mask 与色类图，供 height bands 与可视化使用
  const mbTransformed = new Uint8Array(W * H);
  const classesBTransformed = new Uint8Array(W * H);
  const rgbaAPadded = new Uint8Array(W * H * 4);
  const rgbaBTransformed = new Uint8Array(W * H * 4);
  if (photoData.rgba && photoData.rgba.length >= photoData.w * photoData.h * 4) {
    for (let y = 0; y < photoData.h; y++) {
      const srcOff = y * photoData.w * 4;
      rgbaAPadded.set(photoData.rgba.subarray(srcOff, srcOff + photoData.w * 4), y * W * 4);
    }
  }
  if (ca && cb) {
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
        if (qx < 0 || qx >= modelData.w || qy < 0 || qy >= modelData.h) continue;
        const srcIdx = qy * modelData.w + qx;
        if (modelData.mask[srcIdx]) {
          const dstIdx = y * W + x;
          mbTransformed[dstIdx] = 1;
          classesBTransformed[dstIdx] = classesB[srcIdx];
          if (modelData.rgba && modelData.rgba.length > srcIdx * 4 + 3) {
            rgbaBTransformed[dstIdx * 4] = modelData.rgba[srcIdx * 4];
            rgbaBTransformed[dstIdx * 4 + 1] = modelData.rgba[srcIdx * 4 + 1];
            rgbaBTransformed[dstIdx * 4 + 2] = modelData.rgba[srcIdx * 4 + 2];
            rgbaBTransformed[dstIdx * 4 + 3] = modelData.rgba[srcIdx * 4 + 3];
          }
        }
      }
    }
  }

  const classesAPadded = new Uint8Array(W * H);
  for (let y = 0; y < photoData.h; y++) {
    classesAPadded.set(classesA.subarray(y * photoData.w, y * photoData.w + photoData.w), y * W);
  }

  const bands = diagnoseHeightBands(ma, mbTransformed, classesAPadded, classesBTransformed, W, H);
  const regionalFit = (photoData.rgba && modelData.rgba)
    ? analyzeRegionalInternalFit(rgbaAPadded, ma, rgbaBTransformed, mbTransformed, W, H, { rows: 3, cols: 3 })
    : { ok: false, reason: 'missing-rgba', regions: [], worstRegions: [] };

  return {
    score: Math.round(score * 1000) / 1000,
    iou: Math.round(silhouetteIoU * 1000) / 1000,
    rawIou: Math.round(silhouetteIoURaw * 1000) / 1000,
    aspectSim: Math.round(bboxAspectSim * 1000) / 1000,
    colorSim: Math.round(colorSim * 1000) / 1000,
    structureSim: Math.round(structureSim * 1000) / 1000,
    photoAspect: Math.round(aspA * 100) / 100,
    modelAspect: Math.round(aspB * 100) / 100,
    bands,
    regionalFit,
    alignedDiff: {
      ma,
      mb: mbTransformed,
      W,
      H,
      ca,
      cb,
      scale,
    },
  };
}

// ── 前景掩膜审核与涂抹（Mask Editor & Exporter）───────────────────────────────

function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = c ^ buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * 纯 JS 生成完全符合 external-photo-mask.js 规范的不透明纯黑白二值 PNG Buffer
 * （无第三方依赖，支持 Node 与浏览器无 DOM 环境）
 */
export function encodeBinaryPngBuffer(maskData, width, height) {
  const w = width, h = height;
  const scanlines = (typeof Buffer !== 'undefined' ? Buffer.alloc(h * (w + 1)) : new Uint8Array(h * (w + 1)));
  for (let y = 0; y < h; y++) {
    scanlines[y * (w + 1)] = 0;
    for (let x = 0; x < w; x++) {
      scanlines[y * (w + 1) + 1 + x] = maskData[y * w + x] ? 255 : 0;
    }
  }
  const adler = adler32(scanlines);
  const CHUNK_SIZE = 65535;
  const numBlocks = Math.ceil(scanlines.length / CHUNK_SIZE) || 1;
  const zlibBufs = [typeof Buffer !== 'undefined' ? Buffer.from([0x78, 0x01]) : new Uint8Array([0x78, 0x01])];

  for (let i = 0; i < numBlocks; i++) {
    const isLast = (i === numBlocks - 1);
    const start = i * CHUNK_SIZE;
    const end = Math.min(scanlines.length, start + CHUNK_SIZE);
    const len = end - start;
    const nlen = (~len) & 0xffff;
    const header = typeof Buffer !== 'undefined' ? Buffer.alloc(5) : new Uint8Array(5);
    header[0] = isLast ? 0x01 : 0x00;
    header[1] = len & 0xff; header[2] = (len >> 8) & 0xff;
    header[3] = nlen & 0xff; header[4] = (nlen >> 8) & 0xff;
    zlibBufs.push(header);
    zlibBufs.push(scanlines.subarray(start, end));
  }
  const adlerBuf = typeof Buffer !== 'undefined' ? Buffer.alloc(4) : new Uint8Array(4);
  adlerBuf[0] = (adler >> 24) & 0xff; adlerBuf[1] = (adler >> 16) & 0xff;
  adlerBuf[2] = (adler >> 8) & 0xff; adlerBuf[3] = adler & 0xff;
  zlibBufs.push(adlerBuf);

  const concat = (bufs) => {
    if (typeof Buffer !== 'undefined' && typeof Buffer.concat === 'function') return Buffer.concat(bufs);
    let total = 0; for (const b of bufs) total += b.length;
    const out = new Uint8Array(total);
    let off = 0; for (const b of bufs) { out.set(b, off); off += b.length; }
    return out;
  };
  const idatData = concat(zlibBufs);

  function chunk(type, d) {
    const len = d.length;
    const b = typeof Buffer !== 'undefined' ? Buffer.alloc(8 + len + 4) : new Uint8Array(8 + len + 4);
    b[0] = (len >> 24) & 0xff; b[1] = (len >> 16) & 0xff; b[2] = (len >> 8) & 0xff; b[3] = len & 0xff;
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.set(d, 8);
    const crc = crc32(b, 4, 8 + len);
    b[8 + len] = (crc >> 24) & 0xff; b[8 + len + 1] = (crc >> 16) & 0xff;
    b[8 + len + 2] = (crc >> 8) & 0xff; b[8 + len + 3] = crc & 0xff;
    return b;
  }

  const ihdr = typeof Buffer !== 'undefined' ? Buffer.alloc(13) : new Uint8Array(13);
  ihdr[0] = (w >> 24) & 0xff; ihdr[1] = (w >> 16) & 0xff; ihdr[2] = (w >> 8) & 0xff; ihdr[3] = w & 0xff;
  ihdr[4] = (h >> 24) & 0xff; ihdr[5] = (h >> 16) & 0xff; ihdr[6] = (h >> 8) & 0xff; ihdr[7] = h & 0xff;
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = typeof Buffer !== 'undefined' ? Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) : new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const empty = typeof Buffer !== 'undefined' ? Buffer.alloc(0) : new Uint8Array(0);

  return concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idatData), chunk('IEND', empty)]);
}

/**
 * 导出完全符合 external-photo-mask.js 规范的不透明纯黑白二值 PNG DataUrl
 * （RGB 255/255/255 前景，0/0/0 背景，alpha=255 全幅不透明）
 */
export function exportMaskPngDataUrl(maskData, width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(width, height);
    const data = imgData.data;
    const n = width * height;
    for (let i = 0; i < n; i++) {
      const v = maskData[i] ? 255 : 0;
      const idx = i * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255; // 严格不透明
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png');
  }

  // Node.js 或无 Canvas DOM 模式
  const pngBuf = encodeBinaryPngBuffer(maskData, width, height);
  const b64 = typeof Buffer !== 'undefined'
    ? Buffer.from(pngBuf).toString('base64')
    : btoa(String.fromCharCode(...pngBuf));
  return `data:image/png;base64,${b64}`;
}

function readU32BE(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function inflateStoredZlibFallback(zbytes) {
  // Parse uncompressed DEFLATE blocks (BTYPE=00) after 2-byte zlib CMF/FLG header
  let pos = 2;
  const outChunks = [];
  let total = 0;
  while (pos < zbytes.length - 4) {
    const hdr = zbytes[pos++];
    const bfinal = hdr & 1;
    const btype = (hdr >> 1) & 3;
    if (btype !== 0 || pos + 4 > zbytes.length) return null;
    const len = zbytes[pos] | (zbytes[pos + 1] << 8);
    pos += 4; // skip len + nlen
    if (pos + len > zbytes.length) return null;
    const slice = zbytes.subarray(pos, pos + len);
    outChunks.push(slice);
    total += slice.length;
    pos += len;
    if (bfinal) break;
  }
  const res = new Uint8Array(total);
  let off = 0;
  for (const c of outChunks) { res.set(c, off); off += c.length; }
  return res;
}

async function decompressZlibStream(zbytes) {
  if (typeof DecompressionStream === 'function' && typeof Response === 'function') {
    try {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      writer.write(zbytes);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch { /* fall through */ }
  }
  const stored = inflateStoredZlibFallback(zbytes);
  if (stored) return stored;
  throw new Error('无法解压 PNG IDAT 流');
}

export function resampleBinaryMaskNN(src, sw, sh, tw, th) {
  if (sw === tw && sh === th) return src;
  const dst = new Uint8Array(tw * th);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / th));
    const sRow = sy * sw;
    const dRow = y * tw;
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / tw));
      dst[dRow + x] = src[sRow + sx];
    }
  }
  return dst;
}

async function decodePngViaBrowserCanvas(bytes, targetW, targetH) {
  if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    throw new Error('当前环境缺少 PNG 解码器');
  }
  const blob = new Blob([bytes], { type: 'image/png' });
  const blobUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('PNG 图像解码失败'));
      el.src = blobUrl;
    });
    const w = targetW || img.naturalWidth || img.width;
    const h = targetH || img.naturalHeight || img.height;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      const lum = (data[o] + data[o + 1] + data[o + 2]) / 3;
      mask[i] = (lum >= 128 && data[o + 3] >= 128) ? 1 : 0;
    }
    return { mask, width: w, height: h };
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

/**
 * 将磁盘 / 网络 PNG 二值掩膜字节解码为 Uint8Array（0/1），支持浏览器与 Node 无原生依赖运行。
 */
export async function decodeBinaryPngMask(input, targetWidth = null, targetHeight = null) {
  const bytes = input instanceof Uint8Array
    ? input
    : new Uint8Array(input instanceof ArrayBuffer ? input : input.buffer);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 33 || sig.some((b, i) => bytes[i] !== b)) {
    throw new Error('无效 PNG 文件头');
  }

  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let plte = null;
  const idatParts = [];
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const len = readU32BE(bytes, pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      plte = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (!width || !height || !idatParts.length) {
    throw new Error('PNG 缺少 IHDR 或 IDAT 数据');
  }

  // Non-8-bit or Adam7 interlaced PNG: delegate to browser canvas decoder
  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsByType[colorType];
  if (!bpp || bitDepth !== 8 || interlace !== 0) {
    return decodePngViaBrowserCanvas(bytes, targetWidth, targetHeight);
  }

  let totalIdat = 0;
  for (const part of idatParts) totalIdat += part.length;
  const compressed = new Uint8Array(totalIdat);
  let off = 0;
  for (const part of idatParts) { compressed.set(part, off); off += part.length; }

  let raw;
  try {
    raw = await decompressZlibStream(compressed);
  } catch {
    return decodePngViaBrowserCanvas(bytes, targetWidth, targetHeight);
  }

  const stride = width * bpp;
  const rowSize = stride + 1;
  if (raw.length < rowSize * height) {
    return decodePngViaBrowserCanvas(bytes, targetWidth, targetHeight);
  }

  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * rowSize];
    const inOff = y * rowSize + 1;
    const outOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let i = 0; i < stride; i++) {
      const val = raw[inOff + i];
      const left = i >= bpp ? pixels[outOff + i - bpp] : 0;
      const up = y > 0 ? pixels[prevOff + i] : 0;
      const upLeft = (y > 0 && i >= bpp) ? pixels[prevOff + i - bpp] : 0;
      let rec;
      if (f === 0) rec = val;
      else if (f === 1) rec = (val + left) & 0xff;
      else if (f === 2) rec = (val + up) & 0xff;
      else if (f === 3) rec = (val + ((left + up) >> 1)) & 0xff;
      else if (f === 4) rec = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else rec = val;
      pixels[outOff + i] = rec;
    }
  }

  const srcMask = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    const pOff = i * bpp;
    let isFg = false;
    if (colorType === 0) {
      isFg = pixels[pOff] >= 128;
    } else if (colorType === 4) {
      isFg = pixels[pOff] >= 128 && pixels[pOff + 1] >= 128;
    } else if (colorType === 2) {
      isFg = (pixels[pOff] + pixels[pOff + 1] + pixels[pOff + 2]) >= 384;
    } else if (colorType === 6) {
      isFg = (pixels[pOff] + pixels[pOff + 1] + pixels[pOff + 2]) >= 384 && pixels[pOff + 3] >= 128;
    } else if (colorType === 3 && plte) {
      const idx = pixels[pOff] * 3;
      if (idx + 2 < plte.length) {
        isFg = (plte[idx] + plte[idx + 1] + plte[idx + 2]) >= 384;
      }
    }
    srcMask[i] = isFg ? 1 : 0;
  }

  const tw = targetWidth || width;
  const th = targetHeight || height;
  const finalMask = resampleBinaryMaskNN(srcMask, width, height, tw, th);
  return { mask: finalMask, width: tw, height: th };
}

export function resolveMaskFetchUrls(photo) {
  if (!photo) return [];
  const urls = [];
  const add = (u) => {
    if (!u || typeof u !== 'string') return;
    let norm = u.trim();
    if (!norm) return;
    if (!/^https?:|^data:|^\//.test(norm) && typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)) {
      norm = `/${norm}`;
    }
    if (!urls.includes(norm)) urls.push(norm);
  };
  add(photo.maskFile);
  add(photo.foregroundMask?.file);
  if (photo.id) add(`/masks/${encodeURIComponent(photo.id)}.png`);
  if (photo.file) {
    const stem = String(photo.file).replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    add(`/masks/${encodeURIComponent(stem)}.mask.png`);
  }
  return urls;
}

/**
 * 更新掩膜审核徽章（DOM 同步）
 */
export function updateMaskStatusBadge(reviewed, opts = {}) {
  if (typeof document === 'undefined') return;
  const badge = document.querySelector('#mask-status-badge');
  if (!badge) return;
  if (reviewed) {
    badge.textContent = '已审核掩膜 ✓';
    badge.className = 'sl-tag ok';
  } else if (opts?.pendingSync) {
    badge.textContent = '待同步（同步失败）';
    badge.className = 'sl-tag attn';
  } else {
    badge.textContent = '未审核/降级';
    badge.className = 'sl-tag attn';
  }
}

const rehydrateInFlight = new WeakMap();

/**
 * 异步回填已保存/已审核的外部掩膜 PNG 到 photo.maskData（Uint8Array）
 * 具备并发去重与编辑代际保护，避免慢响应覆盖用户交互式编辑或陈旧选中状态
 */
export async function rehydratePhotoMask(photo, opts = {}) {
  if (!photo) return { ok: false, reason: 'no-photo' };
  if (photo._maskDirty && !opts.force) {
    updateMaskStatusBadge(false, { pendingSync: Boolean(photo._maskPendingSync) });
    return { ok: false, reason: 'dirty-local-edits', stale: true };
  }
  if (photo.maskData instanceof Uint8Array && photo.maskData.length > 0 && !opts.force) {
    updateMaskStatusBadge(photo.maskReviewed === true, { pendingSync: Boolean(photo._maskPendingSync) });
    return { ok: true, cached: true, mask: photo.maskData };
  }
  const hasRef = Boolean(photo.maskFile || photo.maskReviewed || photo.foregroundMask?.file || photo.foregroundMask?.reviewed);
  if (!hasRef) {
    updateMaskStatusBadge(false);
    return { ok: false, reason: 'no-mask-ref' };
  }

  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!fetchImpl) return { ok: false, reason: 'no-fetch' };

  const startVersion = photo._maskVersion || 0;
  const reqUrlKey = opts.url || null;
  const reqFetchKey = opts.fetchImpl || null;
  const inFlight = rehydrateInFlight.get(photo);
  if (
    inFlight
    && inFlight.version === startVersion
    && inFlight.url === reqUrlKey
    && inFlight.fetchImpl === reqFetchKey
  ) {
    return inFlight.promise;
  }

  const startMaskRef = photo.maskData;
  const startDirty = Boolean(photo._maskDirty);
  const isStale = () => (
    (photo._maskVersion || 0) !== startVersion
    || photo.maskData !== startMaskRef
    || (Boolean(photo._maskDirty) && !startDirty)
    || (typeof opts.isStillCurrent === 'function' && !opts.isStillCurrent(photo))
  );

  const taskPromise = (async () => {
    const urls = opts.url ? [opts.url] : resolveMaskFetchUrls(photo);
    const targetW = photo.img?.naturalWidth || photo.width || null;
    const targetH = photo.img?.naturalHeight || photo.height || null;

    for (const url of urls) {
      if (isStale()) return { ok: false, reason: 'stale-superseded', stale: true };
      try {
        const res = await fetchImpl(url, { cache: 'no-store' });
        if (isStale()) return { ok: false, reason: 'stale-superseded', stale: true };
        if (!res || !res.ok) continue;
        const ab = await res.arrayBuffer();
        if (isStale()) return { ok: false, reason: 'stale-superseded', stale: true };
        const decoded = await decodeBinaryPngMask(ab, targetW, targetH);
        if (isStale()) return { ok: false, reason: 'stale-superseded', stale: true };

        photo.maskData = decoded.mask;
        if (!photo.width) photo.width = decoded.width;
        if (!photo.height) photo.height = decoded.height;
        photo.maskReviewed = true;
        photo.degraded = false;
        photo._maskDirty = false;
        photo._maskPendingSync = false;
        photo._maskSyncError = null;
        photo._maskVersion = startVersion + 1;
        if (!photo.foregroundMask) {
          photo.foregroundMask = { file: url.replace(/^\//, ''), reviewed: true };
        } else {
          photo.foregroundMask.reviewed = true;
        }
        opts.onLoaded?.(photo, { url, width: decoded.width, height: decoded.height });
        return { ok: true, url, mask: decoded.mask, width: decoded.width, height: decoded.height };
      } catch {
        /* try next candidate URL */
      }
    }
    return { ok: false, reason: 'fetch-failed', urls };
  })();

  rehydrateInFlight.set(photo, {
    version: startVersion,
    url: reqUrlKey,
    fetchImpl: reqFetchKey,
    promise: taskPromise,
  });

  try {
    return await taskPromise;
  } finally {
    const current = rehydrateInFlight.get(photo);
    if (current && current.promise === taskPromise) {
      rehydrateInFlight.delete(photo);
    }
  }
}

function getPhotoPixelRgba(photo, pw, ph) {
  if (!photo) return null;
  if (photo.rgba && photo.rgba.length === pw * ph * 4) return photo.rgba;
  if (photo._cachedRgba && photo._cachedRgba.length === pw * ph * 4 && photo._cachedRgbaSrc === photo.img) {
    return photo._cachedRgba;
  }
  if (typeof document !== 'undefined' && photo.img && (photo.img.naturalWidth || photo.img.width)) {
    const c = document.createElement('canvas');
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext('2d');
    ctx.drawImage(photo.img, 0, 0, pw, ph);
    const data = ctx.getImageData(0, 0, pw, ph).data;
    photo._cachedRgba = data;
    photo._cachedRgbaSrc = photo.img;
    return data;
  }
  return null;
}

/**
 * 创建交互式前景掩膜控制器（含撤销/重做栈、多边形套索与容差魔棒）
 */
export function createMaskEditorController(opts = {}) {
  const getPhoto = opts.getPhoto || (() => (typeof window !== 'undefined' && window.brickkit?.getActivePhoto ? window.brickkit.getActivePhoto() : null));
  const getDisplayRect = opts.getDisplayRect || (() => (typeof window !== 'undefined' && window.brickkit?.photoState?.photoDisplayRect ? window.brickkit.photoState.photoDisplayRect : null));

  const MAX_HISTORY = Math.max(2, opts.maxHistory ?? 20);
  let mode = 'off'; // 'off' | 'brush' | 'eraser' | 'lasso' | 'wand'
  let brushSize = 20;
  let wandTolerance = 22;
  let toolAction = 'brush'; // 'brush' | 'eraser' for lasso & wand
  let isDrawing = false;
  let inStroke = false;
  let strokePushed = false;

  const undoStack = [];
  const redoStack = [];
  let historyPhotoRef = null;

  function ensurePhotoHistory(photo) {
    if (historyPhotoRef !== photo) {
      undoStack.length = 0;
      redoStack.length = 0;
      historyPhotoRef = photo;
      inStroke = false;
      strokePushed = false;
    }
  }

  function snapshotMask(photo) {
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    const buf = (photo.maskData && photo.maskData.length === pw * ph)
      ? new Uint8Array(photo.maskData)
      : new Uint8Array(pw * ph);
    return {
      mask: buf,
      reviewed: photo.maskReviewed === true,
      degraded: photo.degraded,
      width: pw,
      height: ph,
    };
  }

  function pushUndo(photo) {
    if (!photo) return;
    ensurePhotoHistory(photo);
    undoStack.push(snapshotMask(photo));
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
    opts.onHistoryChanged?.({ undo: undoStack.length, redo: redoStack.length });
  }

  function markEdited(photo) {
    photo.maskReviewed = false;
    photo._maskDirty = true;
    photo._maskPendingSync = false;
    photo._maskSyncError = null;
    photo._maskVersion = (photo._maskVersion || 0) + 1;
    opts.onMaskChanged?.(photo);
  }

  function undo(photo = getPhoto()) {
    if (!photo) return false;
    ensurePhotoHistory(photo);
    if (!undoStack.length) return false;
    redoStack.push(snapshotMask(photo));
    const snap = undoStack.pop();
    photo.maskData = snap.mask;
    photo.maskReviewed = snap.reviewed;
    photo._maskDirty = !snap.reviewed;
    photo._maskPendingSync = false;
    photo._maskSyncError = null;
    if (snap.degraded !== undefined) photo.degraded = snap.degraded;
    photo._maskVersion = (photo._maskVersion || 0) + 1;
    opts.onHistoryChanged?.({ undo: undoStack.length, redo: redoStack.length });
    opts.onMaskChanged?.(photo);
    return true;
  }

  function redo(photo = getPhoto()) {
    if (!photo) return false;
    ensurePhotoHistory(photo);
    if (!redoStack.length) return false;
    undoStack.push(snapshotMask(photo));
    const snap = redoStack.pop();
    photo.maskData = snap.mask;
    photo.maskReviewed = snap.reviewed;
    photo._maskDirty = !snap.reviewed;
    photo._maskPendingSync = false;
    photo._maskSyncError = null;
    if (snap.degraded !== undefined) photo.degraded = snap.degraded;
    photo._maskVersion = (photo._maskVersion || 0) + 1;
    opts.onHistoryChanged?.({ undo: undoStack.length, redo: redoStack.length });
    opts.onMaskChanged?.(photo);
    return true;
  }

  function beginStroke(photo = getPhoto()) {
    if (!photo) return;
    ensurePhotoHistory(photo);
    inStroke = true;
    strokePushed = false;
  }

  function endStroke() {
    inStroke = false;
    strokePushed = false;
  }

  function displayToImage(photo, displayX, displayY) {
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    const rect = getDisplayRect() || { x: 0, y: 0, w: pw, h: ph };
    if (!rect || rect.w <= 0 || rect.h <= 0) return null;
    return {
      x: ((displayX - rect.x) / rect.w) * pw,
      y: ((displayY - rect.y) / rect.h) * ph,
      pw,
      ph,
      rect,
    };
  }

  function initFromSubject(photo = getPhoto()) {
    if (!photo) return null;
    pushUndo(photo);
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    const mask = new Uint8Array(pw * ph);
    const sub = Array.isArray(photo.subject) && photo.subject.length === 4
      ? photo.subject
      : [0.1, 0.1, 0.8, 0.8];
    const [rx, ry, rw, rh] = sub;
    const x0 = Math.max(0, Math.floor(rx * pw));
    const y0 = Math.max(0, Math.floor(ry * ph));
    const x1 = Math.min(pw, Math.ceil((rx + rw) * pw));
    const y1 = Math.min(ph, Math.ceil((ry + rh) * ph));
    for (let y = y0; y < y1; y++) {
      const row = y * pw;
      for (let x = x0; x < x1; x++) {
        mask[row + x] = 1;
      }
    }
    photo.maskData = mask;
    markEdited(photo);
    return mask;
  }

  function clearMask(photo = getPhoto()) {
    if (!photo) return null;
    pushUndo(photo);
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    photo.maskData = new Uint8Array(pw * ph);
    markEdited(photo);
    return photo.maskData;
  }

  function paintStroke(photo, displayX, displayY, currentMode = mode, radius = brushSize) {
    if (!photo || currentMode === 'off') return;
    if (!inStroke || !strokePushed) {
      pushUndo(photo);
      if (inStroke) strokePushed = true;
    }
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    if (!photo.maskData || photo.maskData.length !== pw * ph) {
      photo.maskData = new Uint8Array(pw * ph);
    }
    const rect = getDisplayRect() || { x: 0, y: 0, w: pw, h: ph };
    if (!rect || rect.w <= 0 || rect.h <= 0) return;

    const px = Math.round(((displayX - rect.x) / rect.w) * pw);
    const py = Math.round(((displayY - rect.y) / rect.h) * ph);
    const pr = Math.max(1, Math.round((radius / rect.w) * pw));

    const fillVal = currentMode === 'brush' ? 1 : 0;
    for (let dy = -pr; dy <= pr; dy++) {
      for (let dx = -pr; dx <= pr; dx++) {
        if (dx * dx + dy * dy <= pr * pr) {
          const cx = px + dx, cy = py + dy;
          if (cx >= 0 && cx < pw && cy >= 0 && cy < ph) {
            photo.maskData[cy * pw + cx] = fillVal;
          }
        }
      }
    }
    markEdited(photo);
  }

  /**
   * 多边形套索光栅化：按扫描线奇偶规则填充/擦除闭合多边形区域
   * points: 图像坐标系下的 [{x,y} | [x,y], ...]（当 coordSpace === 'display' 时自动转图像坐标）
   */
  function applyPolygonLasso(photo = getPhoto(), points = [], fillMode = toolAction, coordSpace = 'image') {
    if (!photo || !Array.isArray(points) || points.length < 3) {
      return { ok: false, error: '多边形套索至少需要 3 个顶点' };
    }
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    const pts = points.map((p) => {
      const px = Array.isArray(p) ? p[0] : p.x;
      const py = Array.isArray(p) ? p[1] : p.y;
      if (coordSpace === 'display') {
        const mapped = displayToImage(photo, px, py);
        return mapped ? { x: mapped.x, y: mapped.y } : { x: px, y: py };
      }
      return { x: px, y: py };
    });

    pushUndo(photo);
    if (!photo.maskData || photo.maskData.length !== pw * ph) {
      photo.maskData = new Uint8Array(pw * ph);
    }

    let minY = ph - 1, maxY = 0;
    for (const p of pts) {
      if (p.y < minY) minY = Math.floor(p.y);
      if (p.y > maxY) maxY = Math.ceil(p.y);
    }
    minY = Math.max(0, minY);
    maxY = Math.min(ph - 1, maxY);

    const fillVal = fillMode === 'eraser' ? 0 : 1;
    let modified = 0;
    const m = pts.length;
    for (let y = minY; y <= maxY; y++) {
      const sy = y + 0.5;
      const xs = [];
      for (let i = 0; i < m; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % m];
        if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
          const x = a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y);
          xs.push(x);
        }
      }
      xs.sort((u, v) => u - v);
      const row = y * pw;
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
        const x1 = Math.min(pw - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = x0; x <= x1; x++) {
          photo.maskData[row + x] = fillVal;
          modified++;
        }
      }
    }
    markEdited(photo);
    return { ok: true, modifiedPixels: modified, mode: fillMode === 'eraser' ? 'eraser' : 'brush' };
  }

  /**
   * 容差魔棒工具：在 CIELAB 色彩空间按增量色差泛洪填充/擦除连通区域
   */
  function applyMagicWand(photo = getPhoto(), x, y, wandOpts = {}) {
    if (!photo) return { ok: false, error: '无活跃照片' };
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    let sx = Math.round(x);
    let sy = Math.round(y);
    if (wandOpts.coordSpace === 'display') {
      const mapped = displayToImage(photo, x, y);
      if (!mapped) return { ok: false, error: '无效显示区域坐标' };
      sx = Math.round(mapped.x);
      sy = Math.round(mapped.y);
    }
    if (sx < 0 || sx >= pw || sy < 0 || sy >= ph) {
      return { ok: false, error: '点击坐标超出图像范围' };
    }
    const rgba = wandOpts.rgba || getPhotoPixelRgba(photo, pw, ph);
    if (!rgba || rgba.length < pw * ph * 4) {
      return { ok: false, error: '缺少像素数据，无法执行魔棒采样' };
    }

    const tol = Math.max(1, Number(wandOpts.tolerance ?? wandTolerance) || 22);
    const tol2 = tol * tol;
    const fillMode = wandOpts.fillMode || wandOpts.mode || toolAction;
    const fillVal = (fillMode === 'eraser' || fillMode === 'erase-bg') ? 0 : 1;
    const contiguous = wandOpts.contiguous !== false;

    const lab = photo._cachedLab && photo._cachedLabSrc === rgba
      ? photo._cachedLab
      : (photo._cachedLabSrc = rgba, photo._cachedLab = rgbaToLab(rgba, pw * ph));

    const seedIdx = sy * pw + sx;
    const sL = lab[seedIdx * 3], sA = lab[seedIdx * 3 + 1], sB = lab[seedIdx * 3 + 2];

    pushUndo(photo);
    if (!photo.maskData || photo.maskData.length !== pw * ph) {
      photo.maskData = new Uint8Array(pw * ph);
    }

    let modified = 0;
    if (!contiguous) {
      const n = pw * ph;
      for (let i = 0; i < n; i++) {
        const dl = lab[i * 3] - sL, da = lab[i * 3 + 1] - sA, db = lab[i * 3 + 2] - sB;
        if (dl * dl + da * da + db * db <= tol2) {
          photo.maskData[i] = fillVal;
          modified++;
        }
      }
    } else {
      const n = pw * ph;
      const visited = new Uint8Array(n);
      const queue = new Int32Array(n);
      let qh = 0, qt = 0;
      visited[seedIdx] = 1;
      queue[qt++] = seedIdx;
      while (qh < qt) {
        const idx = queue[qh++];
        photo.maskData[idx] = fillVal;
        modified++;
        const px = idx % pw;
        const tryPush = (ni) => {
          if (visited[ni]) return;
          visited[ni] = 1;
          const dl = lab[ni * 3] - sL, da = lab[ni * 3 + 1] - sA, db = lab[ni * 3 + 2] - sB;
          if (dl * dl + da * da + db * db <= tol2) {
            queue[qt++] = ni;
          }
        };
        if (px > 0) tryPush(idx - 1);
        if (px < pw - 1) tryPush(idx + 1);
        if (idx >= pw) tryPush(idx - pw);
        if (idx + pw < n) tryPush(idx + pw);
      }
    }

    markEdited(photo);
    return { ok: true, pixels: modified, tolerance: tol, fillVal };
  }

  function resolveSyncTransport(syncOpts = {}) {
    if (syncOpts.offline === true || opts.offline === true) {
      return { mode: 'local', fetchImpl: null, reason: 'offline' };
    }
    const explicitFetch = syncOpts.fetchImpl || opts.fetchImpl;
    if (typeof explicitFetch === 'function') {
      return { mode: 'http', fetchImpl: explicitFetch };
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { mode: 'local', fetchImpl: null, reason: 'offline' };
    }
    const hasLoc = typeof location !== 'undefined' && location && typeof location.protocol === 'string';
    const proto = hasLoc ? location.protocol.toLowerCase() : '';
    if (proto === 'file:' || proto === 'data:' || proto === 'blob:') {
      return { mode: 'local', fetchImpl: null, reason: 'file-protocol' };
    }
    if (!hasLoc && typeof window === 'undefined') {
      return { mode: 'local', fetchImpl: null, reason: 'no-http-origin' };
    }
    if (typeof fetch === 'function') {
      return { mode: 'http', fetchImpl: fetch };
    }
    return { mode: 'local', fetchImpl: null, reason: 'no-fetch' };
  }

  async function confirmAndSync(photo = getPhoto(), syncOpts = {}) {
    if (!photo) return { ok: false, error: '无活跃照片' };
    const pw = photo.img?.naturalWidth || photo.width || 800;
    const ph = photo.img?.naturalHeight || photo.height || 600;
    if (!photo.maskData) {
      initFromSubject(photo);
    }
    let fg = 0;
    for (let i = 0; i < photo.maskData.length; i++) {
      if (photo.maskData[i]) fg++;
    }
    if (fg === 0) return { ok: false, error: '掩膜无任何前景像素' };
    if (fg === photo.maskData.length) return { ok: false, error: '掩膜无任何背景像素' };

    const dataUrl = exportMaskPngDataUrl(photo.maskData, pw, ph);
    const transport = resolveSyncTransport(syncOpts);

    // 离线 / file:// / 无会话服务端单机模式：仅做本地确认，不发 /api 请求以免 CORS 报错
    if (transport.mode === 'local') {
      photo.foregroundMask = {
        ...(photo.foregroundMask || {}),
        method: 'manual-brush',
        reviewed: true,
      };
      photo.maskReviewed = true;
      photo.degraded = false;
      photo._maskDirty = false;
      photo._maskPendingSync = false;
      photo._maskSyncError = null;
      photo._maskVersion = (photo._maskVersion || 0) + 1;
      opts.onMaskSaved?.(photo, { dataUrl, serverRes: null, localOnly: true, synced: false });
      return { ok: true, localOnly: true, synced: false, dataUrl, serverRes: null };
    }

    const markSyncFailed = (errMsg, status = null, serverRes = null) => {
      photo.maskReviewed = false;
      photo.maskSynced = false;
      photo.degraded = true;
      photo._maskDirty = true;
      photo._maskPendingSync = true;
      photo._maskSyncError = errMsg;
      photo.foregroundMask = {
        ...(photo.foregroundMask || {}),
        method: 'manual-brush',
        reviewed: false,
        pendingSync: true,
      };
      photo._maskVersion = (photo._maskVersion || 0) + 1;
      opts.onMaskSyncFailed?.(photo, { error: errMsg, status, serverRes, pendingSync: true });
      opts.onMaskChanged?.(photo);
      return { ok: false, error: errMsg, status, serverRes, pendingSync: true, synced: false };
    };

    const photoId = photo.file || photo.id;
    let res;
    try {
      res = await transport.fetchImpl(`/api/photos/${encodeURIComponent(photoId)}/mask`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          photoFile: photo.file || photo.id,
          pngDataUrl: dataUrl,
          subject: photo.subject,
          method: 'manual-brush',
        }),
      });
    } catch (err) {
      const reason = err?.message ? `网络异常：${err.message}` : '网络请求失败';
      return markSyncFailed(`掩膜同步失败（${reason}）`, null, null);
    }

    if (!res) {
      return markSyncFailed('掩膜同步失败（无服务器响应）', null, null);
    }

    let serverRes = null;
    if (typeof res.json === 'function') {
      try {
        serverRes = await res.json();
      } catch {
        serverRes = null;
      }
    }

    if (!res.ok) {
      const detail = serverRes?.error || res.statusText || `HTTP ${res.status || '未知状态'}`;
      return markSyncFailed(`掩膜同步失败（${detail}）`, res.status ?? null, serverRes);
    }

    if (!serverRes || serverRes.ok !== true) {
      const detail = serverRes?.error || '服务端返回格式异常（缺少 ok: true）';
      return markSyncFailed(`掩膜同步未确认（${detail}）`, res.status ?? null, serverRes);
    }

    photo.foregroundMask = {
      ...(photo.foregroundMask || {}),
      ...(serverRes.maskFile ? { file: serverRes.maskFile } : {}),
      ...(serverRes.sha256 ? { sha256: serverRes.sha256 } : {}),
      ...(serverRes.photoSha256 ? { photoSha256: serverRes.photoSha256 } : {}),
      method: serverRes.method || 'manual-brush',
      reviewed: true,
    };
    if (serverRes.maskFile) photo.maskFile = serverRes.maskFile;
    if (serverRes.sha256) photo.maskSha256 = serverRes.sha256;
    photo.maskReviewed = true;
    photo.maskSynced = true;
    photo.degraded = false;
    photo._maskDirty = false;
    photo._maskPendingSync = false;
    photo._maskSyncError = null;
    photo._maskVersion = (photo._maskVersion || 0) + 1;

    opts.onMaskSaved?.(photo, { dataUrl, serverRes, localOnly: false, synced: true });
    return { ok: true, localOnly: false, synced: true, dataUrl, serverRes };
  }

  return {
    get mode() { return mode; },
    setMode(m) {
      mode = (m === 'brush' || m === 'eraser' || m === 'lasso' || m === 'wand') ? m : 'off';
      if (mode === 'off') {
        isDrawing = false;
        inStroke = false;
        strokePushed = false;
      }
      opts.onModeChanged?.(mode);
    },
    get brushSize() { return brushSize; },
    setBrushSize(sz) {
      brushSize = Math.max(2, Math.min(120, Number(sz) || 20));
      opts.onBrushSizeChanged?.(brushSize);
    },
    get wandTolerance() { return wandTolerance; },
    setWandTolerance(t) {
      wandTolerance = Math.max(2, Math.min(80, Number(t) || 22));
      opts.onWandToleranceChanged?.(wandTolerance);
    },
    get toolAction() { return toolAction; },
    setToolAction(a) {
      toolAction = a === 'eraser' ? 'eraser' : 'brush';
      opts.onToolActionChanged?.(toolAction);
    },
    get isDrawing() { return isDrawing; },
    set isDrawing(val) { isDrawing = Boolean(val); },
    beginStroke,
    endStroke,
    undo,
    redo,
    canUndo: (photo = getPhoto()) => { ensurePhotoHistory(photo); return undoStack.length > 0; },
    canRedo: (photo = getPhoto()) => { ensurePhotoHistory(photo); return redoStack.length > 0; },
    historyDepth: (photo = getPhoto()) => { ensurePhotoHistory(photo); return { undo: undoStack.length, redo: redoStack.length }; },
    initFromSubject,
    clearMask,
    paintStroke,
    applyPolygonLasso,
    applyMagicWand,
    confirmAndSync,
  };
}

/**
 * 动态挂载「前景掩膜审核与涂抹」控制条至 #active-photo-panel
 */
export function initMaskEditor() {
  if (typeof document === 'undefined') return null;
  const panel = document.querySelector('#active-photo-panel');
  if (!panel || document.querySelector('#mask-editor-bar')) return null;

  const bar = document.createElement('div');
  bar.id = 'mask-editor-bar';
  bar.className = 'card';
  bar.style.cssText = 'margin-top:14px;padding:10px 12px;background:var(--soft,#f5f5f7);border-radius:8px;';
  bar.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
      <h3 style="margin:0;font-size:13px;font-weight:600;">前景掩膜审核与涂抹</h3>
      <span id="mask-status-badge" class="sl-tag attn" style="font-size:11px;">未审核/降级</span>
    </div>
    <p class="sub hint" style="font-size:12px;margin:0 0 8px;">涂抹、套索或魔棒保留前景，确认后生成二值 PNG 并同步至会话解除降权。</p>
    <div class="file-actions" style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
      <button id="btn-mask-init" class="btn small" type="button">从主体框初始化掩膜</button>
      <button id="btn-mask-brush" class="btn small" type="button">画笔(+) 保留</button>
      <button id="btn-mask-eraser" class="btn small" type="button">橡皮(-) 擦除</button>
      <button id="btn-mask-lasso" class="btn small" type="button">多边形套索</button>
      <button id="btn-mask-wand" class="btn small" type="button">魔棒</button>
      <button id="btn-mask-undo" class="btn small" type="button" disabled>撤销</button>
      <button id="btn-mask-redo" class="btn small" type="button" disabled>重做</button>
      <button id="btn-mask-clear" class="btn small" type="button">清空</button>
    </div>
    <div class="angle-row" style="display:flex;align-items:center;gap:8px;margin-bottom:6px;">
      <span class="sub" style="font-size:12px;white-space:nowrap;">画笔大小</span>
      <input type="range" id="mask-brush-size" aria-label="画笔大小" min="4" max="80" value="20" style="flex:1;">
      <span id="val-mask-brush-size" class="val-num" style="font-size:12px;min-width:32px;">20px</span>
    </div>
    <div class="angle-row" id="mask-wand-row" style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
      <span class="sub" style="font-size:12px;white-space:nowrap;">魔棒容差</span>
      <input type="range" id="mask-wand-tolerance" aria-label="魔棒容差" min="4" max="60" value="22" style="flex:1;">
      <span id="val-mask-wand-tolerance" class="val-num" style="font-size:12px;min-width:32px;">22</span>
      <button id="btn-mask-tool-action" class="btn small" type="button" title="切换魔棒/套索填充或擦除" style="font-size:11px;padding:2px 6px;">模式:+保留</button>
    </div>
    <button id="btn-mask-confirm" class="btn small primary" style="width:100%;font-weight:600;" type="button">确认掩膜并同步(Reviewed)</button>
    <p id="mask-editor-msg" class="sub hint" style="font-size:12px;margin:6px 0 0;line-height:1.4;" hidden></p>
  `;
  panel.appendChild(bar);

  const overlay = document.querySelector('#photo-overlay');
  let maskCanvas = document.querySelector('#photo-mask-canvas');
  if (overlay && !maskCanvas) {
    maskCanvas = document.createElement('canvas');
    maskCanvas.id = 'photo-mask-canvas';
    maskCanvas.setAttribute('aria-label', '前景掩膜编辑画布');
    maskCanvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2;';
    const subBox = document.querySelector('#subject-box');
    if (subBox) overlay.insertBefore(maskCanvas, subBox);
    else overlay.appendChild(maskCanvas);
  } else if (maskCanvas && !maskCanvas.getAttribute('aria-label')) {
    maskCanvas.setAttribute('aria-label', '前景掩膜编辑画布');
  }

  function isMaskWorkspaceVisible() {
    if (typeof document === 'undefined') return false;
    if (document.body?.classList?.contains('shot')) return false;
    const view = document.body?.dataset?.view;
    if (view && view !== 'display') return false;
    const view3d = document.querySelector('#view3d');
    if (view3d && view3d.hidden) return false;
    const activeOverlay = document.querySelector('#photo-overlay');
    if (activeOverlay && activeOverlay.hidden) return false;
    return true;
  }

  function getActive() {
    return window.brickkit?.getActivePhoto ? window.brickkit.getActivePhoto() : null;
  }

  // 离屏 Canvas 缓存：仅在掩膜引用、版本号或照片尺寸变化时重建像素缓冲
  let offscreenCanvas = null;
  let cachedPhotoRef = null;
  let cachedMaskRef = null;
  let cachedMaskVersion = -1;
  let cachedW = 0;
  let cachedH = 0;

  let lassoDisplayPoints = [];

  function syncOffscreenMask(photo, pw, ph) {
    const ver = photo._maskVersion || 0;
    if (
      offscreenCanvas
      && cachedPhotoRef === photo
      && cachedMaskRef === photo.maskData
      && cachedMaskVersion === ver
      && cachedW === pw
      && cachedH === ph
    ) {
      return offscreenCanvas;
    }
    if (!offscreenCanvas) offscreenCanvas = document.createElement('canvas');
    if (offscreenCanvas.width !== pw || offscreenCanvas.height !== ph) {
      offscreenCanvas.width = pw;
      offscreenCanvas.height = ph;
    }
    const offCtx = offscreenCanvas.getContext('2d');
    const imgData = offCtx.createImageData(pw, ph);
    const d = imgData.data;
    const mask = photo.maskData;
    const n = Math.min(pw * ph, mask.length);
    for (let i = 0; i < n; i++) {
      if (mask[i]) {
        const o = i * 4;
        d[o] = 0;
        d[o + 1] = 220;
        d[o + 2] = 100;
        d[o + 3] = 115; // 45% 不透明翠绿
      }
    }
    offCtx.putImageData(imgData, 0, 0);
    cachedPhotoRef = photo;
    cachedMaskRef = photo.maskData;
    cachedMaskVersion = ver;
    cachedW = pw;
    cachedH = ph;
    return offscreenCanvas;
  }

  function renderMaskCanvas() {
    if (!maskCanvas) return;
    const stage = document.querySelector('#stage');
    const W = Math.max(1, Math.round(stage?.clientWidth || 800));
    const H = Math.max(1, Math.round(stage?.clientHeight || 600));
    if (maskCanvas.width !== W || maskCanvas.height !== H) {
      maskCanvas.width = W; maskCanvas.height = H;
    }
    const ctx = maskCanvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);

    if (!isMaskWorkspaceVisible()) {
      lassoDisplayPoints = [];
      return;
    }

    const photo = getActive();
    const rect = window.brickkit?.photoState?.photoDisplayRect;
    if (photo && photo.maskData && rect && rect.w > 0 && rect.h > 0) {
      const pw = photo.img?.naturalWidth || photo.width || 800;
      const ph = photo.img?.naturalHeight || photo.height || 600;
      const off = syncOffscreenMask(photo, pw, ph);
      ctx.drawImage(off, rect.x, rect.y, rect.w, rect.h);
    }

    if (lassoDisplayPoints.length > 0) {
      ctx.save();
      ctx.strokeStyle = '#ff9500';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(lassoDisplayPoints[0].x, lassoDisplayPoints[0].y);
      for (let i = 1; i < lassoDisplayPoints.length; i++) {
        ctx.lineTo(lassoDisplayPoints[i].x, lassoDisplayPoints[i].y);
      }
      ctx.stroke();
      for (let i = 0; i < lassoDisplayPoints.length; i++) {
        const p = lassoDisplayPoints[i];
        ctx.fillStyle = i === 0 ? '#ff3b30' : '#ffffff';
        ctx.beginPath();
        ctx.arc(p.x, p.y, i === 0 ? 5 : 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  function updateStatus(reviewed, photoArg = getActive()) {
    updateMaskStatusBadge(reviewed, { pendingSync: Boolean(photoArg?._maskPendingSync) });
  }

  function showMsg(txt, type = 'hint') {
    const msg = document.querySelector('#mask-editor-msg');
    if (!msg) return;
    if (!txt) { msg.hidden = true; msg.textContent = ''; return; }
    msg.hidden = false;
    msg.textContent = txt;
    msg.style.color = type === 'risk' ? 'var(--risk,#e0483a)' : type === 'ok' ? 'var(--positive,#2ea043)' : 'var(--text2,#86868b)';
  }

  const btnBrush = document.querySelector('#btn-mask-brush');
  const btnEraser = document.querySelector('#btn-mask-eraser');
  const btnLasso = document.querySelector('#btn-mask-lasso');
  const btnWand = document.querySelector('#btn-mask-wand');
  const btnUndo = document.querySelector('#btn-mask-undo');
  const btnRedo = document.querySelector('#btn-mask-redo');
  const btnToolAction = document.querySelector('#btn-mask-tool-action');

  function syncHistoryButtons(depth) {
    const d = depth || controller.historyDepth(getActive());
    if (btnUndo) btnUndo.disabled = d.undo === 0;
    if (btnRedo) btnRedo.disabled = d.redo === 0;
  }

  function highlightModeButtons(m) {
    const pairs = [
      [btnBrush, 'brush'],
      [btnEraser, 'eraser'],
      [btnLasso, 'lasso'],
      [btnWand, 'wand'],
    ];
    for (const [btn, target] of pairs) {
      if (!btn) continue;
      if (m === target) {
        btn.style.borderColor = 'var(--accent,#0071E3)';
        btn.style.fontWeight = '700';
      } else {
        btn.style.borderColor = '';
        btn.style.fontWeight = '';
      }
    }
  }

  const controller = createMaskEditorController({
    getPhoto: getActive,
    getDisplayRect: () => window.brickkit?.photoState?.photoDisplayRect,
    onHistoryChanged: (d) => syncHistoryButtons(d),
    onMaskChanged: (p) => {
      syncHistoryButtons();
      renderMaskCanvas();
      updateStatus(p.maskReviewed === true, p);
    },
    onModeChanged: (m) => {
      if (m !== 'lasso') lassoDisplayPoints = [];
      highlightModeButtons(m);
      if (m === 'lasso') {
        showMsg('多边形套索：依次点击顶点，双击或点回起点闭合区域，Esc 取消');
      } else if (m === 'wand') {
        showMsg('魔棒：点击颜色相似区域即可一键选区/擦除');
      }
      if (!maskCanvas) return;
      if (m === 'off' || !isMaskWorkspaceVisible()) {
        maskCanvas.style.pointerEvents = 'none';
        maskCanvas.style.cursor = 'default';
      } else {
        maskCanvas.style.pointerEvents = 'auto';
        maskCanvas.style.cursor = 'crosshair';
      }
      renderMaskCanvas();
    },
    onBrushSizeChanged: (sz) => {
      const slider = document.querySelector('#mask-brush-size');
      const valEl = document.querySelector('#val-mask-brush-size');
      if (slider) slider.value = String(sz);
      if (valEl) valEl.textContent = `${sz}px`;
    },
    onWandToleranceChanged: (t) => {
      const slider = document.querySelector('#mask-wand-tolerance');
      const valEl = document.querySelector('#val-mask-wand-tolerance');
      if (slider) slider.value = String(t);
      if (valEl) valEl.textContent = String(t);
    },
    onToolActionChanged: (a) => {
      if (btnToolAction) btnToolAction.textContent = a === 'eraser' ? '模式:-擦除' : '模式:+保留';
    },
    onMaskSaved: (p, { serverRes, localOnly }) => {
      renderMaskCanvas();
      updateStatus(true, p);
      showMsg(
        serverRes
          ? '掩膜已审核并同步至会话！'
          : (localOnly ? '掩膜已本地确认（Reviewed，离线/单机模式未同步服务）' : '掩膜已确认（Reviewed）'),
        'ok'
      );
      if (typeof window !== 'undefined' && window.brickkit?.compareActivePhoto) {
        try { window.brickkit.compareActivePhoto(); } catch { /* ignore */ }
      }
    },
    onMaskSyncFailed: (p, { error }) => {
      renderMaskCanvas();
      updateStatus(false, p);
      showMsg(`${error || '掩膜同步失败'}（当前为待同步状态，请检查后重试）`, 'risk');
    },
  });

  const btnInit = document.querySelector('#btn-mask-init');
  const btnClear = document.querySelector('#btn-mask-clear');
  const btnConfirm = document.querySelector('#btn-mask-confirm');
  const brushSlider = document.querySelector('#mask-brush-size');
  const wandSlider = document.querySelector('#mask-wand-tolerance');

  btnInit?.addEventListener('click', () => {
    controller.initFromSubject();
    showMsg('已从主体框初始化前景区域（未审核，确认后生效）');
  });

  btnBrush?.addEventListener('click', () => {
    controller.setMode(controller.mode === 'brush' ? 'off' : 'brush');
  });

  btnEraser?.addEventListener('click', () => {
    controller.setMode(controller.mode === 'eraser' ? 'off' : 'eraser');
  });

  btnLasso?.addEventListener('click', () => {
    controller.setMode(controller.mode === 'lasso' ? 'off' : 'lasso');
  });

  btnWand?.addEventListener('click', () => {
    controller.setMode(controller.mode === 'wand' ? 'off' : 'wand');
  });

  btnUndo?.addEventListener('click', () => {
    if (controller.undo()) showMsg('已撤销上一步掩膜编辑');
  });

  btnRedo?.addEventListener('click', () => {
    if (controller.redo()) showMsg('已重做掩膜编辑');
  });

  btnToolAction?.addEventListener('click', () => {
    controller.setToolAction(controller.toolAction === 'brush' ? 'eraser' : 'brush');
  });

  btnClear?.addEventListener('click', () => {
    controller.clearMask();
    showMsg('已清空掩膜');
  });

  brushSlider?.addEventListener('input', (e) => {
    controller.setBrushSize(e.target.value);
  });

  wandSlider?.addEventListener('input', (e) => {
    controller.setWandTolerance(e.target.value);
  });

  btnConfirm?.addEventListener('click', async () => {
    const res = await controller.confirmAndSync();
    if (!res.ok) {
      updateStatus(false, getActive());
      showMsg(res.pendingSync ? `${res.error || '掩膜同步失败'}（待同步，请重试）` : (res.error || '确认掩膜失败'), 'risk');
    }
  });

  function commitLasso() {
    if (lassoDisplayPoints.length >= 3) {
      const pts = lassoDisplayPoints.slice();
      lassoDisplayPoints = [];
      controller.applyPolygonLasso(getActive(), pts, controller.toolAction, 'display');
      showMsg(`多边形套索已应用（${pts.length} 顶点）`);
    } else {
      lassoDisplayPoints = [];
      renderMaskCanvas();
    }
  }

  if (maskCanvas) {
    maskCanvas.addEventListener('mousedown', (e) => {
      if (controller.mode === 'off' || !isMaskWorkspaceVisible()) return;
      if (controller.mode === 'lasso') {
        if (lassoDisplayPoints.length >= 3) {
          const p0 = lassoDisplayPoints[0];
          const dx = e.offsetX - p0.x, dy = e.offsetY - p0.y;
          if (dx * dx + dy * dy <= 10 * 10) {
            commitLasso();
            return;
          }
        }
        lassoDisplayPoints.push({ x: e.offsetX, y: e.offsetY });
        renderMaskCanvas();
        return;
      }
      if (controller.mode === 'wand') {
        const res = controller.applyMagicWand(getActive(), e.offsetX, e.offsetY, { coordSpace: 'display' });
        if (!res.ok) showMsg(res.error || '魔棒操作失败', 'risk');
        else showMsg(`魔棒选区完成（${res.pixels} 像素）`);
        return;
      }
      controller.beginStroke(getActive());
      controller.isDrawing = true;
      controller.paintStroke(getActive(), e.offsetX, e.offsetY);
    });
    maskCanvas.addEventListener('dblclick', () => {
      if (controller.mode === 'lasso' && isMaskWorkspaceVisible()) commitLasso();
    });
    maskCanvas.addEventListener('mousemove', (e) => {
      if ((controller.mode !== 'brush' && controller.mode !== 'eraser') || !controller.isDrawing) return;
      controller.paintStroke(getActive(), e.offsetX, e.offsetY);
    });
    window.addEventListener('mouseup', () => {
      if (controller.isDrawing) {
        controller.isDrawing = false;
        controller.endStroke();
      }
    });
  }

  function isEditableElement(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(el.isContentEditable);
  }

  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
    if (!isMaskWorkspaceVisible()) return;
    const activePanel = document.querySelector('#active-photo-panel');
    if (activePanel && activePanel.hidden) return;
    const wbBody = document.querySelector('#photo-workbench-body');
    if (wbBody && wbBody.hidden) return;
    if (!getActive()) return;

    const key = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    if ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'z') {
      if (e.shiftKey) {
        if (controller.redo()) {
          e.preventDefault();
          e.stopPropagation();
          showMsg('已重做掩膜编辑');
        }
      } else if (controller.undo()) {
        e.preventDefault();
        e.stopPropagation();
        showMsg('已撤销上一步掩膜编辑');
      }
    } else if (controller.mode === 'lasso') {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        commitLasso();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        lassoDisplayPoints = [];
        renderMaskCanvas();
      }
    }
  }, true);

  // 绑定全局对象
  if (typeof window !== 'undefined' && window.brickkit) {
    window.brickkit.maskEditor = controller;
    window.brickkit.renderMaskCanvas = renderMaskCanvas;
    window.brickkit.updateMaskStatusBadge = updateMaskStatusBadge;
    window.brickkit.syncMaskHistoryButtons = () => syncHistoryButtons();
  }

  return controller;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initMaskEditor());
  } else {
    setTimeout(() => initMaskEditor(), 0);
  }
}
