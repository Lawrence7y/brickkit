/**
 * @fileoverview 三向包围盒反解、微扰机位标定与逐层轮廓切片分类。
 */

import fs from 'node:fs';
import path from 'node:path';
import { partBoxes } from '../core.js';
import { scoreCpuProjection } from '../cpu-raster.js';
import { rgbaToLab, extractPhotoMaskCached, scorePair, colorClass, labColorClass, COLOR_CLASS_NAMES, rotatePrepared } from '../diff.js';
import { angDist } from './subject.js';

// ------------------------------------------------------------------ 1) 三向 3D 包围盒比例反解
/**
 * 统计模型的真实三向物理跨度
 */
export function computeModelSpan(model, catalog) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (const p of model.parts || []) {
    const def = catalog.parts?.[p.part];
    if (!def) continue;
    for (const b of partBoxes(p, def)) {
      minX = Math.min(minX, b.x0);
      maxX = Math.max(maxX, b.x1);
      minY = Math.min(minY, b.y0);
      maxY = Math.max(maxY, b.y1);
      minZ = Math.min(minZ, b.z0);
      maxZ = Math.max(maxZ, b.z1);
    }
  }

  if (!Number.isFinite(minX)) {
    minX = maxX = minY = maxY = minZ = maxZ = 0;
  }

  const xStuds = +(maxX - minX).toFixed(2);
  const zStuds = +(maxZ - minZ).toFixed(2);
  const yPlates = +(maxY - minY).toFixed(1);
  const yStuds = +(yPlates * 0.4).toFixed(2); // 1 plate = 0.4 stud

  const xMm = +(xStuds * 8).toFixed(1);
  const zMm = +(zStuds * 8).toFixed(1);
  const yMm = +(yPlates * 3.2).toFixed(1);

  return {
    minX,
    maxX,
    minY,
    maxY,
    minZ,
    maxZ,
    xStuds,
    zStuds,
    yPlates,
    yStuds,
    xMm,
    zMm,
    yMm,
    aspect: {
      xy: yStuds > 0 ? +(xStuds / yStuds).toFixed(3) : 0,
      zy: yStuds > 0 ? +(zStuds / yStuds).toFixed(3) : 0,
      xz: zStuds > 0 ? +(xStuds / zStuds).toFixed(3) : 0,
    },
  };
}

function autocorrelationPitch1D(signal, lagMin, lagMax) {
  const N = signal.length;
  if (N < lagMin * 2 + 2 || lagMax <= lagMin) return null;
  let sum = 0;
  for (let i = 0; i < N; i++) sum += signal[i];
  const mean = sum / N;
  const s = new Float64Array(N);
  let totalSq = 0;
  for (let i = 0; i < N; i++) {
    s[i] = signal[i] - mean;
    totalSq += s[i] * s[i];
  }
  if (totalSq / N < 1e-6) return null;

  const hi = Math.min(lagMax, Math.floor(N / 2));
  if (hi <= lagMin + 1) return null;
  const R = new Float64Array(hi + 1);
  let maxR = -1;
  for (let lag = lagMin; lag <= hi; lag++) {
    let num = 0, e0 = 0, e1 = 0;
    const limit = N - lag;
    for (let i = 0; i < limit; i++) {
      const a = s[i], b = s[i + lag];
      num += a * b;
      e0 += a * a;
      e1 += b * b;
    }
    const r = (e0 > 1e-9 && e1 > 1e-9) ? num / Math.sqrt(e0 * e1) : 0;
    R[lag] = r;
    if (lag > lagMin && lag < hi && r > maxR) maxR = r;
  }
  if (maxR <= 0.25) return null;

  for (let lag = lagMin + 1; lag < hi; lag++) {
    const r = R[lag];
    if (!(r >= R[lag - 1] && r >= R[lag + 1] && (r > R[lag - 1] || r > R[lag + 1]))) continue;
    if (r <= 0.25 || r < maxR * 0.65) continue;
    const win = Math.max(2, Math.floor(lag * 0.45));
    let leftMin = Infinity, rightMin = Infinity;
    for (let k = Math.max(lagMin, lag - win); k < lag; k++) if (R[k] < leftMin) leftMin = R[k];
    for (let k = lag + 1; k <= Math.min(hi, lag + win); k++) if (R[k] < rightMin) rightMin = R[k];
    const trough = Math.max(leftMin, rightMin);
    const ratio = trough <= 0 ? Infinity : r / trough;
    // 显著性门槛：原为 1.15（要求峰明显高于两侧谷）。实测在低对比度/强低频趋势的真实掩膜上，
    // 真实凸点周期（底视 lag=16/17）的 ratio 只有 1.02，被 1.15 一刀切掉 → no-pitch → 尺度静默回退。
    // 因此放宽到 1.02，并用「relaxedProminence」标记这类临界峰，交由调用方决定是否再采信。
    if (ratio >= 1.02) {
      return {
        pitchPx: lag,
        confidence: +r.toFixed(3),
        prominenceRatio: Number.isFinite(ratio) ? +ratio.toFixed(3) : 999,
        ...(ratio < 1.15 ? { relaxedProminence: true } : {}),
      };
    }
  }
  return null;
}

/**
 * 一维信号高通（减移动平均）：去掉缓慢的亮度/掩膜趋势，只留周期成分。
 *
 * 为什么需要：真实底视掩膜的投影信号里，低频趋势让自相关整体缓慢衰减，
 * 峰谷比被压到 ~1.02（实测），凸点周期因此被判为"无周期性"。
 * 减去宽度为信号长度 1/4 的移动平均后，底视 z 向在 lag=16/17 处恢复到可辨识的局部极大。
 */
function highpassSignal(signal, windowFrac = 0.25) {
  const N = signal.length;
  const w = Math.max(3, Math.round(N * windowFrac));
  const out = new Float64Array(N);
  let acc = 0;
  for (let i = 0; i < N; i++) {
    acc += signal[i];
    if (i >= w) acc -= signal[i - w];
    const n = Math.min(i + 1, w);
    out[i] = signal[i] - acc / n;
  }
  return out;
}

/** 掩膜前景的像素 bbox（局部工具，和 photo-baseline 的 maskBBoxOf 同口径）。 */
function maskBBoxOf(mask, w, h) {
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { minX, minY, maxX, maxY, bw: maxX - minX + 1, bh: maxY - minY + 1 };
}

/** 可分离盒式均值模糊（边缘 clamp）。用于把 "局部均值" 当作低频背景减掉。 */
function boxBlurMean(src, w, h, r) {
  const out = new Float64Array(w * h);
  const tmp = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0, cnt = 0;
    for (let x = -r; x < w + r; x++) {
      const xi = x + r;
      if (xi < w) { acc += src[y * w + xi]; cnt++; }
      if (x - r - 1 >= 0) { acc -= src[y * w + x - r - 1]; cnt--; }
      if (x >= 0 && x < w) tmp[y * w + x] = cnt > 0 ? acc / cnt : 0;
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0, cnt = 0;
    for (let y = -r; y < h + r; y++) {
      const yi = y + r;
      if (yi < h) { acc += tmp[yi * w + x]; cnt++; }
      if (y - r - 1 >= 0) { acc -= tmp[(y - r - 1) * w + x]; cnt--; }
      if (y >= 0 && y < h) out[y * w + x] = cnt > 0 ? acc / cnt : 0;
    }
  }
  return out;
}

/**
 * pooledLinePitch：逐线（逐行 / 逐列）高通自相关的**加权投票聚合**，取代"先整行平均再自相关"。
 *
 * 为什么必须逐线：整行/整列先平均会把不同相位的凸点（直径 0.6 格、周期 1 格的圆形高光/阴影环）
 * 互相抵消——尤其当模型平面里存在多块不同 y 的砖面、阴影带或镂空孔洞时，行均值只剩低频趋势。
 * 逐线自相关保留每条线的相位信息，再按「方差 × 线长」加权投票，才能把基频重新聚起来。
 *
 * 每条线依次做：3 抽头平滑（抑制单像素锯齿）→ 移动平均高通（去掉缓慢亮度趋势）→ 归一化自相关
 * → 取带显著度（峰/两侧谷）的最高局部极大。聚合时按 lag 投票，输出众数周期与支持率。
 *
 * 全部参数显式、纯函数、无随机、无磁盘访问。
 *
 * @param {object} o
 * @param {Uint8Array} o.mask 前景掩膜（0/1）
 * @param {Float64Array} o.lum 与原图同尺寸的明度缓冲
 * @param {number} o.w 掩膜宽
 * @param {{minX:number,minY:number,maxX:number,maxY:number,bw:number,bh:number}} o.bb 前景 bbox
 * @param {'x'|'y'} o.axis 'x' = 逐行（列方向周期），'y' = 逐列（行方向周期）
 * @returns {{ok:boolean, pitchPx?:number, confidence?:number, support?:number,
 *   supportW?:number, runs:number, used:number, peaks?:Array<object>, reason?:string}}
 */
export function pooledLinePitch({
  mask, lum, w, bb, axis,
  minRun = 28, hpFrac = 0.30, smooth = 3, lagMin = 6,
  lagMaxCap = Infinity, rMin = 0.30, promMin = 1.05, maxLines = 96,
} = {}) {
  const len = axis === 'x' ? bb.bw : bb.bh;
  const outer = axis === 'x' ? bb.bh : bb.bw;
  const lagMax = Math.max(lagMin + 2, Math.min(Math.floor(len / 2), len - 8, Math.floor(lagMaxCap)));
  // 线抽样步长：只影响统计量的样本量，不影响任何单线判据（确定性 stride，与输入顺序无关）。
  const lineStride = Math.max(1, Math.ceil(outer / Math.max(1, maxLines)));
  const hist = new Map();
  let runs = 0, used = 0, totalW = 0;

  for (let o = 0; o < outer; o += lineStride) {
    const at = (t) => (axis === 'x'
      ? (bb.minY + o) * w + bb.minX + t
      : (bb.minY + t) * w + bb.minX + o);
    let s = 0;
    while (s < len) {
      if (!mask[at(s)]) { s++; continue; }
      let e = s;
      while (e < len && mask[at(e)]) e++;
      const n = e - s;
      runs++;
      if (n >= minRun) {
        let vals = new Float64Array(n);
        for (let i = 0; i < n; i++) vals[i] = lum[at(s + i)];
        if (smooth > 1) {
          const half = Math.floor(smooth / 2);
          const sm = new Float64Array(n);
          for (let i = 0; i < n; i++) {
            let a = 0, c = 0;
            for (let k = -half; k <= half; k++) {
              const j = i + k;
              if (j < 0 || j >= n) continue;
              a += vals[j]; c++;
            }
            sm[i] = a / c;
          }
          vals = sm;
        }
        const hw = Math.max(3, Math.round(n * hpFrac));
        const hp = new Float64Array(n);
        let acc = 0;
        for (let i = 0; i < n; i++) {
          acc += vals[i];
          if (i >= hw) acc -= vals[i - hw];
          hp[i] = vals[i] - acc / Math.min(i + 1, hw);
        }
        let mean = 0;
        for (let i = 0; i < n; i++) mean += hp[i];
        mean /= n;
        let sq = 0;
        for (let i = 0; i < n; i++) { const v = hp[i] - mean; sq += v * v; }
        const varv = sq / n;
        // 方差太低 = 纯色面（无凸点高光/阴影环）：这条线不投票，绝不从噪声里造峰。
        if (varv >= 0.05) {
          used++;
          const lim = Math.min(lagMax, n - 8);
          const R = new Float64Array(lim + 1).fill(NaN);
          for (let lag = lagMin; lag <= lim; lag++) {
            let num = 0, e0 = 0, e1 = 0;
            for (let i = 0; i + lag < n; i++) {
              const a = hp[i] - mean, b = hp[i + lag] - mean;
              num += a * b; e0 += a * a; e1 += b * b;
            }
            if (e0 > 1e-9 && e1 > 1e-9) R[lag] = num / Math.sqrt(e0 * e1);
          }
          let best = null;
          for (let lag = lagMin + 1; lag < lim; lag++) {
            const r = R[lag];
            if (!Number.isFinite(r) || r < rMin) continue;
            const L = Number.isFinite(R[lag - 1]) ? R[lag - 1] : -1;
            const Rt = Number.isFinite(R[lag + 1]) ? R[lag + 1] : -1;
            if (!(r >= L && r >= Rt) || (r === L && r === Rt)) continue;
            const win = Math.max(2, Math.round(lag * 0.30));
            let lo = 0, ro = 0;
            for (let k = Math.max(lagMin, lag - win); k < lag; k++) if (Number.isFinite(R[k])) lo = Math.max(lo, R[k]);
            for (let k = lag + 1; k <= Math.min(lim, lag + win); k++) if (Number.isFinite(R[k])) ro = Math.max(ro, R[k]);
            const trough = Math.max(lo, ro);
            const prom = r / (trough > 1e-6 ? trough : 1e-3);
            if (prom < promMin) continue;
            if (!best || r > best.r) best = { lag, r, prom };
          }
          if (best) {
            const wt = Math.sqrt(varv) * Math.sqrt(n);
            totalW += wt;
            const cur = hist.get(best.lag) || { count: 0, weight: 0, r: 0 };
            hist.set(best.lag, { count: cur.count + 1, weight: cur.weight + wt, r: Math.max(cur.r, best.r) });
          }
        }
      }
      s = e;
    }
  }

  if (!hist.size || used === 0) return { ok: false, reason: 'no-line-period', runs, used };
  const sorted = [...hist.entries()].sort((a, b) => b[1].weight - a[1].weight);
  const [modeLag, mode] = sorted[0];
  let support = 0, supportW = 0;
  for (const [lag, v] of hist) {
    if (Math.abs(lag - modeLag) <= 1) { support += v.count; supportW += v.weight; }
  }
  return {
    ok: true,
    pitchPx: modeLag,
    confidence: +mode.r.toFixed(4),
    support: +(support / used).toFixed(3),
    supportW: +(supportW / totalW).toFixed(3),
    runs,
    used,
    peaks: sorted.slice(0, 5).map(([lag, v]) => ({ lag, count: v.count, r: +v.r.toFixed(3) })),
  };
}

/**
 * foldGridEvidence：把高通残差按 (p, p) 相位折叠到 G×G 格，检验"是不是真的二维凸点阵列"。
 *
 * 为什么不能只看 1D 周期：2×2 砖缝、条纹板、条纹阴影都能在某个方向上给出强周期，
 * 但都不是凸点阵列。凸点阵列在折叠后必须同时具备
 *   · 双轴性 `biax`：行主效应与列主效应都要显著（条纹只有一轴）；
 *   · 极性 `polarity`：格中心（凸点）/格环带（砖面）明暗差显著（凸点是凸起的圆台）；
 *   · 相干度 `coherence`：格均值方差占总方差的比例（相位锁定程度）。
 *
 * @returns {{coherence:number, contrast:number, biax:number, polarity:number}|null}
 */
function foldGridEvidence({ mask, lum, w, bb, p, G = 10, rFrac = 0.34, thetaDeg = 0 }) {
  // 折叠格数必须让每格至少 2px，否则 p 很小（9~12px）时格子落在亚像素上，统计量全是重采样噪声。
  const grid = Math.max(3, Math.min(G, Math.max(3, Math.floor(p / 2))));
  const r = Math.max(2, Math.round(p * rFrac));
  const th = (thetaDeg * Math.PI) / 180;
  const ct = Math.cos(th), st = Math.sin(th);
  const bw = bb.bw, bh = bb.bh;
  const pre = new Float64Array((bw + 1) * (bh + 1));
  for (let y = 0; y < bh; y++) {
    let rs = 0;
    for (let x = 0; x < bw; x++) {
      const i = (bb.minY + y) * w + bb.minX + x;
      rs += mask[i] ? lum[i] : 0;
      pre[(y + 1) * (bw + 1) + (x + 1)] = pre[y * (bw + 1) + (x + 1)] + rs;
    }
  }
  const boxMean = (x0, y0, x1, y1) => {
    const s = pre[(y1 + 1) * (bw + 1) + (x1 + 1)] - pre[y0 * (bw + 1) + (x1 + 1)]
      - pre[(y1 + 1) * (bw + 1) + x0] + pre[y0 * (bw + 1) + x0];
    return s / ((x1 - x0 + 1) * (y1 - y0 + 1));
  };
  const sum = new Float64Array(grid * grid);
  const cnt = new Float64Array(grid * grid);
  let s1 = 0, s2 = 0, total = 0;
  for (let y = 0; y < bh; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(bh - 1, y + r);
    for (let x = 0; x < bw; x++) {
      const i = (bb.minY + y) * w + bb.minX + x;
      if (!mask[i]) continue;
      const x0 = Math.max(0, x - r), x1 = Math.min(bw - 1, x + r);
      const v = lum[i] - boxMean(x0, y0, x1, y1);
      s1 += v; s2 += v * v; total++;
      // 折叠坐标可以绕图像原点旋转 theta：斜放（如 45°）的凸点阵列在图像轴上是 p√2 周期，
      // 只有沿晶格自身的两条主轴折叠才会重新变回 p。
      const u = x * ct + y * st;
      const vv = -x * st + y * ct;
      const ix = Math.min(grid - 1, Math.floor(((((u % p) + p) % p) / p) * grid));
      const iy = Math.min(grid - 1, Math.floor(((((vv % p) + p) % p) / p) * grid));
      const k = iy * grid + ix;
      sum[k] += v; cnt[k]++;
    }
  }
  if (total < grid * grid * 4) return null;
  const mean = s1 / total;
  const varT = s2 / total - mean * mean;
  if (!(varT > 0.05)) return null;
  const minCnt = Math.max(1, Math.round(0.3 * total / (grid * grid)));
  let n = 0, sw = 0, swm = 0;
  for (let k = 0; k < grid * grid; k++) if (cnt[k] >= minCnt) { n++; sw += cnt[k]; swm += sum[k]; }
  if (n < grid * grid * 0.9) return null;
  const wm = swm / sw;
  const M = new Float64Array(grid * grid).fill(NaN);
  let vb = 0, mn = Infinity, mx = -Infinity;
  for (let k = 0; k < grid * grid; k++) {
    if (cnt[k] < minCnt) continue;
    const m = sum[k] / cnt[k];
    M[k] = m;
    vb += cnt[k] * (m - wm) * (m - wm);
    if (m < mn) mn = m;
    if (m > mx) mx = m;
  }
  vb /= sw;
  const rowM = new Float64Array(grid).fill(NaN);
  const colM = new Float64Array(grid).fill(NaN);
  for (let i = 0; i < grid; i++) {
    let rs = 0, rc = 0, cs = 0, cc = 0;
    for (let j = 0; j < grid; j++) {
      const a = M[i * grid + j];
      if (Number.isFinite(a)) { rs += a; rc++; }
      const b = M[j * grid + i];
      if (Number.isFinite(b)) { cs += b; cc++; }
    }
    rowM[i] = rc ? rs / rc : NaN;
    colM[i] = cc ? cs / cc : NaN;
  }
  const varianceOf = (arr) => {
    const v = arr.filter((q) => Number.isFinite(q));
    if (v.length < 2) return 0;
    const m = v.reduce((a, b) => a + b, 0) / v.length;
    return v.reduce((a, b) => a + (b - m) * (b - m), 0) / v.length;
  };
  const vu = varianceOf(colM);
  const vv = varianceOf(rowM);
  const biax = Math.min(vu, vv) / Math.max(1e-12, Math.max(vu, vv));
  // 极性：凸点是"格中心亮、格环带暗"的固定模式，但折叠原点未知（照片里网格相对 bbox 有任意相位），
  // 因此对所有循环平移都试一遍，取最强的那次——这样极性判据与相位无关，只检验"是否存在中心-环带结构"。
  // 采样用双线性插值（而不是"落在格子里的那些格"）：p 很小时 grid 只有 3~5，
  // 若按离散格子判中心/环带，grid=4 时根本不存在中心格，极性会被恒判成 0，基频就会被误推到 2×。
  const sampleAt = (fx, fy) => {
    const x = fx * grid, y = fy * grid;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const tx = x - x0, ty = y - y0;
    const at = (i, j) => M[(((i % grid) + grid) % grid) * grid + (((j % grid) + grid) % grid)];
    const a = at(y0, x0), b = at(y0, x0 + 1), c = at(y0 + 1, x0), d = at(y0 + 1, x0 + 1);
    if (![a, b, c, d].every(Number.isFinite)) return NaN;
    return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
  };
  let bestPolarity = 0;
  const ringDirs = 8;
  const ringRadius = 0.5;                 // 单位 = 1 格
  const phaseSteps = Math.min(grid, 4);   // 相位搜索分辨率：每格 1 步
  for (let sy = 0; sy < phaseSteps; sy++) {
    for (let sx = 0; sx < phaseSteps; sx++) {
      const ox = sx / phaseSteps, oy = sy / phaseSteps;
      const centre = sampleAt(ox, oy);
      if (!Number.isFinite(centre)) continue;
      let ringSum = 0, ringCnt = 0;
      for (let k = 0; k < ringDirs; k++) {
        const a = (k / ringDirs) * 2 * Math.PI;
        const v = sampleAt(ox + ringRadius * Math.cos(a), oy + ringRadius * Math.sin(a));
        if (Number.isFinite(v)) { ringSum += v; ringCnt++; }
      }
      if (!ringCnt) continue;
      const pol = (centre - ringSum / ringCnt) / Math.sqrt(varT);
      if (Math.abs(pol) > Math.abs(bestPolarity)) bestPolarity = pol;
    }
  }
  return {
    grid,
    coherence: +Math.min(1, Math.sqrt(vb / varT)).toFixed(4),
    contrast: +((mx - mn) / Math.sqrt(varT)).toFixed(3),
    biax: +biax.toFixed(3),
    polarity: +bestPolarity.toFixed(3),
  };
}

/**
 * foldEvidenceTiled：把窗口切成最多 2×2 个子窗分别做折叠证据，并对子窗取中位数。
 *
 * 为什么需要：真实模型的不同城垛/砖面常常**相位错开半格**（running bond 错缝）。
 * 全局折叠会把两半的格子互相平均，双轴性（`biax`）直接塌到 0.03——但每一半自身仍然
 * 是完美的凸点阵列。因此先试整窗，整窗不通过再逐子窗取证：
 * 只要过半数子窗通过同一组门禁，就认定"这片区域里确实存在凸点阵列"。
 *
 * 这个口径仍然严格 fail-closed：纯噪声/条纹在每个子窗里都过不了极性门禁。
 */
function foldEvidenceTiled({ mask, lum, w, bb, p, G, thetaDeg, gates }) {
  const whole = foldGridEvidence({ mask, lum, w, bb, p, G, thetaDeg });
  const passOf = (ev) => Boolean(ev)
    && ev.coherence >= gates.coherence && ev.contrast >= gates.contrast
    && ev.biax >= gates.biax && Math.abs(ev.polarity) >= gates.polarity;
  if (whole && passOf(whole)) return { ...whole, scope: 'whole', quadrants: 0, passing: 0 };
  // 子窗：2×2 等分（各至少 3 格宽，否则折叠无从谈起）
  if (bb.bw < 6 * p || bb.bh < 6 * p) {
    return whole ? { ...whole, scope: 'whole-failed', quadrants: 0, passing: 0 } : null;
  }
  const midX = Math.floor((bb.minX + bb.maxX) / 2);
  const midY = Math.floor((bb.minY + bb.maxY) / 2);
  const quads = [
    { minX: bb.minX, minY: bb.minY, maxX: midX, maxY: midY },
    { minX: midX + 1, minY: bb.minY, maxX: bb.maxX, maxY: midY },
    { minX: bb.minX, minY: midY + 1, maxX: midX, maxY: bb.maxY },
    { minX: midX + 1, minY: midY + 1, maxX: bb.maxX, maxY: bb.maxY },
  ].map((q) => ({ ...q, bw: q.maxX - q.minX + 1, bh: q.maxY - q.minY + 1 }));
  const evs = [];
  for (const q of quads) {
    const ev = foldGridEvidence({ mask, lum, w, bb: q, p, G, thetaDeg });
    if (ev) evs.push({ ...ev, passes: passOf(ev) });
  }
  if (evs.length < 2) return whole ? { ...whole, scope: 'whole-failed', quadrants: evs.length, passing: 0 } : null;
  const med = (key) => {
    const v = evs.map((e) => e[key]).sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const passing = evs.filter((e) => e.passes).length;
  const rep = evs.slice().sort((a, b) => b.coherence - a.coherence)[0];
  return {
    ...rep,
    grid: rep.grid,
    coherence: +med('coherence').toFixed(4),
    contrast: +med('contrast').toFixed(3),
    biax: +med('biax').toFixed(3),
    polarity: +med('polarity').toFixed(3),
    scope: 'quadrants',
    quadrants: evs.length,
    passing,
  };
}

/**
 * rotatedExtent：前景像素在**晶格主轴** (u, v) 上的跨度（像素）。
 *
 * 为什么不能直接用图像轴的 bbox：模型在照片里可能被拍歪。斜放 θ 的正方形底面的
 * 图像轴 bbox 是 N·p·(|cos θ| + |sin θ|)，θ=45° 时会虚胖 √2 倍，`bbox/period` 算出的格数
 * 因此没有物理意义（会凭空多出 40% 的格）。沿晶格自身两条主轴取 min/max 就与旋转无关：
 * 旋转坐标对齐后，跨度重新等于「格数 × 格距」。
 */
function rotatedExtent(mask, w, bb, thetaDeg) {
  const th = (thetaDeg * Math.PI) / 180;
  const ct = Math.cos(th), st = Math.sin(th);
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (let y = bb.minY; y <= bb.maxY; y++) {
    for (let x = bb.minX; x <= bb.maxX; x++) {
      if (!mask[y * w + x]) continue;
      const u = x * ct + y * st;
      const v = -x * st + y * ct;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
  }
  if (!Number.isFinite(uMin)) return null;
  return { u: uMax - uMin + 1, v: vMax - vMin + 1 };
}

/**
 * 双轴 2D 凸点阵列检测（任务 2 的严格口径）。
 *
 * 组合三道独立证据，任何一道不达标都 `reliable: false`——绝不把假峰吹成绝对尺度锚点：
 *   1. 逐线自相关聚合（`pooledLinePitch` × 2 轴）：X/Z 都要有可靠众数峰；
 *   2. 两轴周期必须各向同性（|pX/pZ − 1| ≤ 0.10），凸点阵列在正交图里必然是正方格；
 *   3. 2D 折叠（`foldGridEvidence`）必须给出双轴性 + 极性 + 相干度（排除砖缝/条纹/噪声）。
 * 另外做谐波抑制：若 `p/2` 与 `p` 的折叠相干度相当（≥0.90），或 1D 在 `p/2` 有强峰，
 * 视为"半周期更可能是基频"，改用半周期并把该决策显式写进回包。
 *
 * @param {object} maskInfo `{ mask, w, h, rgba, degraded? }`
 * @param {object} [opts]
 * @returns {{ok:boolean, reliable:boolean, pitchPx:number|null, pitchXPx:number|null,
 *   pitchZPx:number|null, xStuds:number|null, zStuds:number|null, confidence:number|null,
 *   source:string, axisEvidence:object, fold:object|null, reason?:string, reliabilityReason?:string}}
 */
export function estimateStudPitchPooled(maskInfo, opts = {}) {
  const { mask, w, h, rgba } = maskInfo || {};
  if (!mask || !w || !h) return { ok: false, reliable: false, reason: 'no-mask', pitchPx: null };
  if (maskInfo.degraded) return { ok: false, reliable: false, reason: 'degraded-mask', pitchPx: null };
  if (!rgba) return { ok: false, reliable: false, reason: 'no-rgba', pitchPx: null };
  const bb = maskBBoxOf(mask, w, h);
  if (!bb) return { ok: false, reliable: false, reason: 'empty-mask', pitchPx: null };
  if (bb.bw < 32 || bb.bh < 32) {
    return { ok: false, reliable: false, reason: 'bbox-too-small', pitchPx: null, bw: bb.bw, bh: bb.bh };
  }
  const lum = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    lum[i] = 0.2126 * rgba[i * 4] + 0.7152 * rgba[i * 4 + 1] + 0.0722 * rgba[i * 4 + 2];
  }
  const pitchMax = Math.min(opts.pitchMaxPx ?? 96, Math.floor(Math.min(bb.bw, bb.bh) / 2));
  const pitchMin = Math.max(5, opts.pitchMinPx ?? 6);
  const shared = {
    mask, lum, w, bb, minRun: 28, hpFrac: 0.30, smooth: 3,
    lagMin: pitchMin, lagMaxCap: pitchMax, rMin: 0.30, promMin: 1.05,
  };
  const x = pooledLinePitch({ ...shared, axis: 'x' });
  const z = pooledLinePitch({ ...shared, axis: 'y' });
  const axisEvidence = {
    x: { ok: x.ok, pitchPx: x.pitchPx ?? null, confidence: x.confidence ?? null, support: x.support ?? null, supportW: x.supportW ?? null, used: x.used, runs: x.runs, peaks: x.peaks ?? [], ...(x.reason ? { reason: x.reason } : {}) },
    z: { ok: z.ok, pitchPx: z.pitchPx ?? null, confidence: z.confidence ?? null, support: z.support ?? null, supportW: z.supportW ?? null, used: z.used, runs: z.runs, peaks: z.peaks ?? [], ...(z.reason ? { reason: z.reason } : {}) },
  };
  if (!x.ok || !z.ok) {
    return {
      ok: false, reliable: false, pitchPx: null, pitchXPx: null, pitchZPx: null,
      xStuds: null, zStuds: null, confidence: null, source: 'pooled-lines',
      axisEvidence, fold: null,
      reason: !x.ok ? `no-line-period-x:${x.reason}` : `no-line-period-z:${z.reason}`,
    };
  }
  // 两轴周期必须各自有实际支持率：少量线条的单峰不能代表整片凸点阵列。
  const minSupport = opts.minSupport ?? 0.20;
  if (x.support < minSupport || z.support < minSupport) {
    return {
      ok: true, reliable: false, pitchPx: null, pitchXPx: null, pitchZPx: null,
      xStuds: null, zStuds: null, confidence: null, source: 'pooled-lines',
      axisEvidence, fold: null,
      reliabilityReason: `low-line-support(x=${x.support},z=${z.support}<${minSupport})`,
    };
  }
  // 各向同性：凸点阵列在正交图里是正方格，两轴周期必须一致。
  const isotropy = Math.max(x.pitchPx, z.pitchPx) / Math.max(1e-6, Math.min(x.pitchPx, z.pitchPx));
  const isoAbs = Math.max(x.pitchPx, z.pitchPx) - Math.min(x.pitchPx, z.pitchPx);
  const isotropic = Math.abs(isotropy - 1) <= 0.10 || isoAbs <= 1.5;
  // 谐波抑制：p/2 若同样强 ⇒ 实际基频是半周期（凸点边缘冒充 1 格周期的典型陷阱）。
  const halfOf = (ev) => {
    const half = ev.peaks.find((q) => Math.abs(q.lag - ev.pitchPx / 2) <= 1);
    return half && half.r >= 0.85 * ev.confidence && half.count >= 0.5 * (ev.peaks[0]?.count ?? 1);
  };
  let pitchX = x.pitchPx;
  let pitchZ = z.pitchPx;
  let harmonicNote = null;
  if (halfOf(x) && halfOf(z)) {
    pitchX = Math.round(x.pitchPx / 2);
    pitchZ = Math.round(z.pitchPx / 2);
    harmonicNote = 'half-period-dominated';
  }
  const pitch = (pitchX + pitchZ) / 2;
  // 2D 折叠裁决：在「(周期倍数, 折叠角)」的组合里挑**第一个通过全部门禁**的候选。
  //
  // 次序必须是显式的优先级列表，而不是「取相干度最大」：折叠相干度天然随周期变大而升高
  // （2p 折叠同样把 p 晶格折进去、每格样本更多），按最大值选会系统性地把基频翻倍。
  //
  // 为什么需要角度：模型可能被拍歪。正方形晶格的图像轴投影周期在斜放 45° 时是 p√2，
  // 但沿晶格自身主轴（θ=±45°）折叠时又回到 p。因此
  //   · 轴对齐候选（θ=0，mult=1 / 0.5 / 2）排在最前；
  //   · 45° 候选（θ=±45°，mult=1 / 1/√2 / √2）排在其后：
  //     mult=1 覆盖"图像轴周期本来就是 p"的斜放，mult=1/√2 覆盖"图像轴读到 p√2"的斜放。
  // 其它任意角度（20°、30°…）在图像轴上不存在干净的整数/√2 关系，本实现不假装能测，
  // 它们会落到门禁失败里如实 fail-closed。
  const SQRT2 = Math.SQRT2;
  const FOLD_TRIALS = [
    { mult: 1, thetaDeg: 0 },
    { mult: 0.5, thetaDeg: 0 },
    { mult: 2, thetaDeg: 0 },
  ];
  const foldCandidates = [];
  const gates = {
    coherence: opts.minFoldCoherence ?? 0.30,
    contrast: opts.minFoldContrast ?? 1.20,
    biax: opts.minFoldBiax ?? 0.55,
    polarity: opts.minFoldPolarity ?? 0.30,
  };
  for (const { mult, thetaDeg } of (opts.foldTrials ?? FOLD_TRIALS)) {
    const p = pitch * mult;
    if (p < pitchMin || p > pitchMax) continue;
    const ev = foldEvidenceTiled({ mask, lum, w, bb, p, G: opts.foldGrid ?? 10, thetaDeg, gates });
    if (!ev) continue;
    const passes = ev.scope === 'whole'
      || (ev.scope === 'quadrants' && ev.passing >= Math.ceil(ev.quadrants / 2)
        && ev.coherence >= gates.coherence && ev.contrast >= gates.contrast
        && ev.biax >= gates.biax && Math.abs(ev.polarity) >= gates.polarity);
    foldCandidates.push({ p: +p.toFixed(2), mult, thetaDeg, ...ev, passes });
  }
  const fold = foldCandidates.find((c) => c.passes) || foldCandidates[0] || null;
  const foldOk = Boolean(fold && fold.passes);

  const chosenPitch = fold ? fold.p : pitch;
  const latticeAngle = fold ? fold.thetaDeg ?? 0 : 0;
  // 格数用**晶格主轴**上的跨度算，而不是图像轴 bbox：
  // 斜放时图像轴 bbox 会虚胖（45° 时 √2 倍），直接除周期就会凭空多出格数。
  const extent = rotatedExtent(mask, w, bb, latticeAngle) || { u: bb.bw, v: bb.bh };
  const xStuds = Math.max(2, Math.min(96, Math.round(extent.u / chosenPitch)));
  const zStuds = Math.max(2, Math.min(96, Math.round(extent.v / chosenPitch)));

  // 斜放歧义探测（只用于**否决**，从不用于采信）：
  // 模型被拍歪 45° 时，图像轴上的周期是 p√2，轴对齐折叠同样能得到很高的相干度
  // （相当于把晶格折成"每格两颗凸点"的超晶格），单看纹理无法区分。
  //   · 正方形底面：两种解释给出**相同的格数**（bbox = N·p√2，周期 = p√2，相除仍是 N），
  //     所以没有实际歧义，可以放心采信；
  //   · 长方形底面：45° 旋转后 bbox 变成一个正方形，与真·正方形底面在剪影上完全等价，
  //     两种解释给出不同格数（12×8 会被读成 10×10）。此时图像里没有任何信息能分辨，
  //     如实 fail-closed，绝不赌一个格数。
  let rotationProbe = null;
  if (fold && fold.passes) {
    const q = fold.p / SQRT2;
    if (q >= pitchMin && q <= pitchMax) {
      for (const thetaDeg of [45, -45]) {
        const ev = foldGridEvidence({ mask, lum, w, bb, p: q, G: opts.foldGrid ?? 10, thetaDeg });
        if (!ev) continue;
        const passes = ev.coherence >= gates.coherence && ev.contrast >= gates.contrast
          && ev.biax >= gates.biax && Math.abs(ev.polarity) >= gates.polarity;
        if (!passes || ev.coherence < fold.coherence * 0.90) continue;
        const altExtent = rotatedExtent(mask, w, bb, thetaDeg) || { u: bb.bw, v: bb.bh };
        const altX = Math.max(2, Math.min(96, Math.round(altExtent.u / q)));
        const altZ = Math.max(2, Math.min(96, Math.round(altExtent.v / q)));
        if (altX !== xStuds || altZ !== zStuds) {
          rotationProbe = {
            p: +q.toFixed(2), thetaDeg, coherence: ev.coherence, biax: ev.biax, polarity: ev.polarity,
            altCounts: { xStuds: altX, zStuds: altZ },
          };
          break;
        }
      }
    }
  }

  const bboxAspect = extent.u / extent.v;
  const studAspect = xStuds / zStuds;
  const aspectOk = Math.abs(bboxAspect - studAspect) / Math.max(1e-6, bboxAspect) <= 0.20;

  const base = {
    ok: true,
    pitchPx: +chosenPitch.toFixed(3),
    pitchXPx: +pitchX.toFixed(3),
    pitchZPx: +pitchZ.toFixed(3),
    xStuds,
    zStuds,
    confidence: Math.min(x.confidence, z.confidence),
    source: 'pooled-lines',
    isotropy: +isotropy.toFixed(3),
    latticeAngleDeg: latticeAngle,
    extent: { u: +extent.u.toFixed(1), v: +extent.v.toFixed(1) },
    axisEvidence,
    fold,
    bw: bb.bw,
    bh: bb.bh,
    ...(harmonicNote ? { harmonicWarning: `1D 两轴在 p/2 处同样成峰（${harmonicNote}）；已改用半周期` } : {}),
  };
  if (!isotropic) {
    return { ...base, reliable: false, reliabilityReason: 'anisotropic-periods' };
  }
  if (!aspectOk) {
    return { ...base, reliable: false, reliabilityReason: 'aspect-mismatch' };
  }
  if (!foldOk) {
    const why = !fold ? 'no-fold-evidence'
      : fold.biax < (opts.minFoldBiax ?? 0.55) ? 'single-axis-fold'
        : Math.abs(fold.polarity) < (opts.minFoldPolarity ?? 0.30) ? 'no-stud-polarity'
          : 'weak-fold-coherence';
    return { ...base, reliable: false, reliabilityReason: why };
  }
  // 旋转歧义：θ=±45°、p=pitch/√2 的折叠也过门禁 ⇒ 图像本身分不清「轴对齐格距 p」与
  // 「斜放 45° 的格距 p/√2」。两种解释的格数差 ~8%，不足以当物理锚点，如实拒绝。
  if (rotationProbe) {
    return { ...base, reliable: false, rotationProbe, reliabilityReason: 'lattice-rotation-ambiguous' };
  }
  return { ...base, reliable: true };
}

/**
 * 基于仰视/俯视正交掩膜的双轴 Stud Pitch 估计（供 dimsBase: 'xz' 与纯照片绝对尺度锚点使用）。
 *
 * 两级口径（Phase 12 包 B 升级，旧口径完整保留作回退）：
 *   1. **主路径 `pooled-lines`**：`estimateStudPitchPooled` 的逐线自相关聚合 + 2D 折叠证据。
 *      它是唯一会给出 `reliable: true` 的路径——因为只有它同时验证了
 *      「两轴独立周期 + 各向同性 + 2D 双轴性 + 凸点极性 + 相位锁定」。
 *   2. **回退路径 `legacy-projection`**：原整行/整列 1D 均值投影自相关。
 *      只在主路径明确报告 "no-line-period / no-rgba"（无纹理可测）时才跑，
 *      目的纯粹是保住历史行为（合成二值锯齿掩膜等没有 RGBA 的调用方），
 *      并且**永远不可能**被判定为 `reliable: true`（它没有 2D 凸点阵列证据）。
 *
 * @param {object} maskInfo `{ mask, w, h, rgba?, degraded? }`
 * @param {object} [opts] 透传给 `estimateStudPitchPooled`
 * @returns {object} 形状与旧实现兼容（`ok/reliable/pitchPx/xStuds/zStuds/confidence/source/...`），
 *   并额外带 `axisEvidence` / `fold` / `rearPath` 三个诊断字段。
 */
export function estimateStudPitch(maskInfo, opts = {}) {
  const pooled = estimateStudPitchPooled(maskInfo, opts);
  if (pooled.ok) return { ...pooled, pitchPath: 'pooled-lines' };
  // 主路径没拿到任何线条周期（无 RGBA / 前景全是单像素线 / 纹理完全缺失）：
  // 退回旧的一维投影口径，但明确标注它不是物理证据。
  const legacy = estimateStudPitchLegacy(maskInfo, opts);
  return {
    ...legacy,
    pitchPath: 'legacy-projection',
    reliable: false,
    ...(legacy.ok ? { reliabilityReason: legacy.reliabilityReason ?? 'legacy-projection-not-physical' } : {}),
    pooledReason: pooled.reason ?? null,
  };
}

/**
 * 旧口径：整行/整列 1D 均值投影自相关（含掩膜边缘、RGBA 均值、高通三重信号）。
 *
 * **Phase 12 包 B 后它不再是主路径**：整行平均会把不同相位的凸点周期互相抵消，
 * 在真实照片与 320px 降采样图上实测几乎恒为 `no-pitch`。保留它只为兼容
 * 「合成二值锯齿掩膜」这类没有 RGBA 的调用方，且其结论永不被当作可靠锚点。
 */
export function estimateStudPitchLegacy(maskInfo, opts = {}) {
  if (!maskInfo || !maskInfo.mask || !maskInfo.w || !maskInfo.h) {
    return { ok: false, reason: 'no-mask', pitchPx: null };
  }
  if (maskInfo.degraded) {
    return { ok: false, reason: 'degraded-mask', pitchPx: null };
  }
  const { mask, w, h, rgba } = maskInfo;
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return { ok: false, reason: 'empty-mask', pitchPx: null };
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  if (bw < 16 || bh < 16) return { ok: false, reason: 'bbox-too-small', pitchPx: null, bw, bh };

  const lagMin = Math.max(4, opts.minPitchPx ?? Math.floor(Math.min(bw, bh) / 48));
  const lagMax = Math.min(Math.floor(Math.max(bw, bh) / 2), opts.maxPitchPx ?? Math.floor(Math.min(bw, bh) / 2));

  const maskCol = new Float64Array(bw);
  const maskRow = new Float64Array(bh);
  const lumColSum = rgba ? new Float64Array(bw) : null;
  const lumRowSum = rgba ? new Float64Array(bh) : null;
  for (let dy = 0; dy < bh; dy++) {
    const y = minY + dy;
    const row = y * w;
    for (let dx = 0; dx < bw; dx++) {
      const i = row + minX + dx;
      if (!mask[i]) continue;
      maskCol[dx] += 1;
      maskRow[dy] += 1;
      if (rgba) {
        const o = i * 4;
        const lum = 0.2126 * rgba[o] + 0.7152 * rgba[o + 1] + 0.0722 * rgba[o + 2];
        lumColSum[dx] += lum;
        lumRowSum[dy] += lum;
      }
    }
  }

  const meanCol = rgba ? new Float64Array(bw) : null;
  const meanRow = rgba ? new Float64Array(bh) : null;
  if (rgba) {
    for (let dx = 0; dx < bw; dx++) meanCol[dx] = maskCol[dx] > 0 ? lumColSum[dx] / maskCol[dx] : 0;
    for (let dy = 0; dy < bh; dy++) meanRow[dy] = maskRow[dy] > 0 ? lumRowSum[dy] / maskRow[dy] : 0;
  }

  const cands = [];
  const trySig = (sig, axis, source) => {
    const hit = autocorrelationPitch1D(sig, lagMin, Math.min(lagMax, Math.floor(sig.length / 2)));
    if (hit) cands.push({ ...hit, axis, source });
  };
  trySig(maskCol, 'x', 'mask');
  trySig(maskRow, 'z', 'mask');
  if (rgba) {
    trySig(meanCol, 'x', 'rgba');
    trySig(meanRow, 'z', 'rgba');
    // 高通后再试一遍：真实照片的低频趋势会把峰谷比压到 ~1.02，原口径因此判成 no-pitch
    // （实测黄灰飞船底视：高通后 z 向在 lag=16/17 处恢复可辨识局部极大）。
    const hpCol = highpassSignal(meanCol);
    const hpRow = highpassSignal(meanRow);
    trySig(hpCol, 'x', 'rgba-highpass');
    trySig(hpRow, 'z', 'rgba-highpass');
  }
  if (!cands.length) return { ok: false, reason: 'no-pitch', pitchPx: null, bw, bh };

  cands.sort((a, b) => b.confidence - a.confidence);
  const byAxis = (axis) => cands.find((c) => c.axis === axis) || null;
  const xPeak = byAxis('x');
  const zPeak = byAxis('z');
  const best = cands[0];
  const independentAxes = Number(Boolean(xPeak)) + Number(Boolean(zPeak));
  let pX = xPeak?.pitchPx ?? best.pitchPx;
  let pZ = zPeak?.pitchPx ?? best.pitchPx;
  // A 2× relationship between the two image axes is a harmonic, not a physical
  // rectangular base. Use the longer period for both axes and expose the decision.
  // This prevents a half-period brick seam from becoming a false absolute anchor.
  let harmonicWarning = null;
  if (xPeak && zPeak) {
    const ratio = Math.max(pX, pZ) / Math.max(1e-6, Math.min(pX, pZ));
    if (Math.abs(ratio - 2) <= 0.25) {
      const harmonic = Math.max(pX, pZ);
      pX = harmonic;
      pZ = harmonic;
      harmonicWarning = `两轴周期呈 ${ratio.toFixed(2)}× 关系，疑似谐波；已采用较长周期`;
    }
  }
  const pitchPx = (pX + pZ) / 2;
  const axisSource = {
    x: xPeak ? 'own-peak' : 'isotropic-fallback',
    z: zPeak ? 'own-peak' : 'isotropic-fallback',
  };
  const xStuds = Math.max(2, Math.min(96, Math.round(bw / pX)));
  const zStuds = Math.max(2, Math.min(96, Math.round(bh / pZ)));
  const bboxAspect = bw / bh;
  const studAspect = xStuds / zStuds;
  if (Math.abs(bboxAspect - studAspect) / Math.max(1e-6, bboxAspect) > 0.20) {
    return { ok: false, reason: 'aspect-mismatch', pitchPx: +pitchPx.toFixed(3), bw, bh, axisSource };
  }
  const reliable = independentAxes === 2
    && Number(best.confidence) >= 0.30
    && !harmonicWarning
    && !best.relaxedProminence;
  return {
    ok: true,
    reliable,
    pitchPx: +pitchPx.toFixed(3),
    pitchXPx: +pX.toFixed(3),
    pitchZPx: +pZ.toFixed(3),
    xStuds,
    zStuds,
    confidence: best.confidence,
    source: best.source,
    axisSource,
    ...(independentAxes < 2 ? { reliabilityReason: 'single-axis-period' } : {}),
    ...(best.relaxedProminence ? { relaxedProminence: true } : {}),
    ...(harmonicWarning ? { harmonicWarning } : {}),
    bw,
    bh,
  };
}

/**
 * 根据实拍照片长宽比反解目标格数
 */
export function solveDimensions(modelSpan, photoAspects, opts = {}) {
  const rawBase = opts.dimsBase ?? opts.base ?? 'yPlates';
  // 'auto'：优先用「正交图凸点周期」定绝对尺度（xz 路径），拿不到可靠周期再回退 yPlates。
  // 纯照片默认入口用它——否则整机尺度会挂在一个与实物无关的基准高度上（实测把 15.7 格解成 22 格）。
  const wantsAuto = rawBase === 'auto';
  let base = wantsAuto ? 'xz' : (rawBase === 'bottom_xz' ? 'xz' : rawBase);
  const targetXY = photoAspects.targetXY ?? null;
  const targetZY = photoAspects.targetZY ?? null;
  const targetXZ = photoAspects.targetXZ ?? null;

  let targetXStuds = modelSpan.xStuds;
  let targetZStuds = modelSpan.zStuds;
  let targetYPlates = modelSpan.yPlates;
  let baseFallback = null;
  let studPitchEstimate = null;

  if (base === 'xz') {
    const hasExplicit = opts.baseWidth != null || opts.baseDepth != null;
    const orthoMask = opts.orthoMask ?? opts.bottomMask ?? opts.topMask ?? null;
    if (hasExplicit) {
      targetXStuds = opts.baseWidth != null
        ? +Number(opts.baseWidth).toFixed(2)
        : (targetXZ != null && targetXZ > 0 && opts.baseDepth != null
          ? +(Number(opts.baseDepth) * targetXZ).toFixed(2)
          : modelSpan.xStuds);
      targetZStuds = opts.baseDepth != null
        ? +Number(opts.baseDepth).toFixed(2)
        : (targetXZ != null && targetXZ > 0 ? +(targetXStuds / targetXZ).toFixed(2) : modelSpan.zStuds);
      if (targetXY != null && targetXY > 0) {
        targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
      } else if (targetZY != null && targetZY > 0) {
        targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
      }
    } else if (orthoMask) {
      if (orthoMask.degraded) {
        base = 'yPlates';
        baseFallback = 'degraded-ortho-mask';
      } else {
        studPitchEstimate = estimateStudPitch(orthoMask, opts);
        if (studPitchEstimate.ok) {
          targetXStuds = studPitchEstimate.xStuds;
          targetZStuds = studPitchEstimate.zStuds;
          // auto 的额外门槛：凸点解出的格数必须与「照片长宽比」自洽，且落在合理范围。
          // 否则宁可回退到 yPlates 并写明原因——绝不让一个坏尺度静默进入装配。
          if (wantsAuto) {
            const pitchOk = studPitchEstimate.reliable !== false
              && studPitchEstimate.confidence >= 0.30;
            const inRange = targetXStuds >= 3 && targetXStuds <= 96 && targetZStuds >= 3 && targetZStuds <= 96;
            const xzConsistent = targetXZ == null || targetXZ <= 0
              || Math.abs((targetXStuds / targetZStuds) / targetXZ - 1) <= 0.25;
            if (!pitchOk) { base = 'yPlates'; baseFallback = 'low-confidence-pitch'; }
            else if (!inRange) { base = 'yPlates'; baseFallback = 'implausible-stud-count'; }
            else if (!xzConsistent) { base = 'yPlates'; baseFallback = 'pitch-aspect-conflict'; }
          }
          if (base === 'xz') {
            if (targetXY != null && targetXY > 0) {
              targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
            } else if (targetZY != null && targetZY > 0) {
              targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
            }
          }
        } else {
          base = 'yPlates';
          baseFallback = 'no-pitch';
        }
      }
    } else if (targetXZ != null && targetXZ > 0 && !wantsAuto) {
      // 只有**显式** dimsBase:'xz' 才允许用「基准宽度 + 照片长宽比」这条弱路径。
      // auto 模式下它会把 X 钉在基准值（如 8 格）上，等于换了个名目的假设尺度，
      // 因此 auto 宁可回退 yPlates 并写明 no-xz-anchor。
      targetXStuds = modelSpan.xStuds;
      targetZStuds = +(targetXStuds / targetXZ).toFixed(2);
      if (targetXY != null && targetXY > 0) {
        targetYPlates = +((targetXStuds / targetXY) * 2.5).toFixed(1);
      } else if (targetZY != null && targetZY > 0) {
        targetYPlates = +((targetZStuds / targetZY) * 2.5).toFixed(1);
      }
    } else {
      base = 'yPlates';
      baseFallback = 'no-xz-anchor';
    }
  }

  if (base === 'yPlates') {
    const yStuds = modelSpan.yStuds;
    if (targetXY != null && yStuds > 0) {
      targetXStuds = +(yStuds * targetXY).toFixed(2);
    }
    if (targetZY != null && yStuds > 0) {
      targetZStuds = +(yStuds * targetZY).toFixed(2);
    } else if (targetXZ != null && targetXStuds > 0) {
      targetZStuds = +(targetXStuds / targetXZ).toFixed(2);
    }
  } else if (base !== 'xz') {
    // 以 xStuds 为基准
    const xStuds = modelSpan.xStuds;
    targetXStuds = xStuds;
    if (targetXY != null && targetXY > 0) {
      const yStuds = xStuds / targetXY;
      targetYPlates = +(yStuds * 2.5).toFixed(1);
      if (targetZY != null) {
        targetZStuds = +(yStuds * targetZY).toFixed(2);
      } else if (targetXZ != null) {
        targetZStuds = +(xStuds / targetXZ).toFixed(2);
      }
    } else if (targetXZ != null && targetXZ > 0) {
      targetZStuds = +(xStuds / targetXZ).toFixed(2);
    }
  }

  const deltaXStuds = +(targetXStuds - modelSpan.xStuds).toFixed(2);
  const deltaZStuds = +(targetZStuds - modelSpan.zStuds).toFixed(2);
  const deltaYPlates = +(targetYPlates - modelSpan.yPlates).toFixed(1);

  return {
    modelSpan,
    aspectRatios: {
      model: modelSpan.aspect,
      target: {
        xy: targetXY,
        zy: targetZY,
        xz: targetXZ,
      },
      sources: photoAspects.sources || {},
    },
    ...(studPitchEstimate ? { studPitchEstimate } : {}),
    targets: {
      base,
      ...(rawBase !== base ? { baseRequested: rawBase } : {}),
      ...(baseFallback ? { baseFallback } : {}),
      targetXStuds,
      targetZStuds,
      targetYPlates,
      deltaXStuds,
      deltaZStuds,
      deltaYPlates,
      targetXMm: +(targetXStuds * 8).toFixed(1),
      targetZMm: +(targetZStuds * 8).toFixed(1),
      targetYMm: +(targetYPlates * 3.2).toFixed(1),
    },
  };
}

// ------------------------------------------------------------------ 2) 机位偏差自动标定诊断
/**
 * 对照片进行微扰角度标定
 */
export async function calibratePoses(session, model, catalog, photos, photoDir, opts = {}) {
  const results = [];
  const sweepAzRange = opts.sweepAzRange || [-15, 0, 15];
  const sweepElRange = opts.sweepElRange || [0];
  const cpuPrefilter = opts.cpuPrefilter !== false && sweepAzRange.length > 3;

  for (const p of photos) {
    if (p.kind !== 'exterior' && p.kind !== 'top' && p.kind !== 'manual') continue;
    if (p.state && p.state !== 'closed') continue;

    const fullPath = path.isAbsolute(p.file) ? p.file : path.join(photoDir, p.file);
    if (!fs.existsSync(fullPath)) continue;

    const fileBuf = fs.readFileSync(fullPath);
    const declaredAz = p.azimuth ?? 0;
    const declaredEl = p.elevation ?? (p.kind === 'top' ? 88 : 0);
    const whiteRescue = Boolean(p.whiteRescue ?? opts.whiteRescue);
    const symmetricRescue = Boolean(p.symmetricRescue ?? opts.symmetricRescue ?? whiteRescue);

    let declaredScore = null;
    let bestScoreVal = -Infinity;
    let bestAz = declaredAz;
    let bestEl = declaredEl;

    let candidatePairs = [];
    for (const dAz of sweepAzRange) {
      for (const dEl of sweepElRange) {
        candidatePairs.push({ dAz, dEl });
      }
    }

    if (cpuPrefilter && catalog) {
      try {
        let maskInfo = await extractPhotoMaskCached(fileBuf, {
          subject: p.subject,
          foregroundMask: p.foregroundMask ?? null,
          dir: photoDir,
          height: 160,
          elevation: declaredEl,
          whiteRescue,
          symmetricRescue,
        });
        if (p.roll) maskInfo = rotatePrepared(maskInfo, p.roll);

        const scored = candidatePairs.map((c) => {
          const candAz = (declaredAz + c.dAz + 360) % 360;
          const candEl = Math.max(-90, Math.min(90, declaredEl + c.dEl));
          const cpu = scoreCpuProjection(maskInfo, model, catalog, {
            az: candAz,
            el: candEl,
            roll: 0,
            w: 160,
            h: 160,
          });
          return { ...c, score: cpu.silhouetteIoU ?? cpu.fastScore ?? 0 };
        });

        scored.sort((a, b) => b.score - a.score);
        const top = scored.filter((s) => !(s.dAz === 0 && s.dEl === 0)).slice(0, 3);
        candidatePairs = [{ dAz: 0, dEl: 0 }, ...top];
      } catch {
        // Fallback to full pairs
      }
    }

    for (const { dAz, dEl } of candidatePairs) {
      const candAz = (declaredAz + dAz + 360) % 360;
      const candEl = Math.max(-90, Math.min(90, declaredEl + dEl));
      const shotBuf = await session.shot({ az: candAz, el: candEl, w: 320, h: 320, ortho: true });
      const score = await scorePair(fileBuf, shotBuf, {
        height: 320,
        kind: p.kind,
        subject: p.subject ?? null,
        foregroundMask: p.foregroundMask ?? null,
        dir: photoDir,
        roll: p.roll ?? 0,
        fast: true,
        elevation: declaredEl,
        whiteRescue,
        symmetricRescue,
      });

      if (dAz === 0 && dEl === 0) {
        declaredScore = score;
      }
      if (score.jointScore > bestScoreVal) {
        bestScoreVal = score.jointScore;
        bestAz = candAz;
        bestEl = candEl;
      }
    }

    const decScoreVal = declaredScore ? declaredScore.jointScore : bestScoreVal;
    const scoreGain = +(bestScoreVal - decScoreVal).toFixed(3);
    const azDiff = angDist(bestAz, declaredAz);
    const needsCorrection = azDiff >= 15 && scoreGain >= 0.03;

    results.push({
      photoId: p.id,
      file: p.file,
      declared: { azimuth: declaredAz, elevation: declaredEl },
      calibrated: { azimuth: bestAz, elevation: bestEl },
      declaredScore: +decScoreVal.toFixed(3),
      bestScore: +bestScoreVal.toFixed(3),
      scoreGain,
      azDiff,
      needsCorrection,
      suggestion: needsCorrection
        ? `建议将照片 ${p.id} 机位修正为 az=${bestAz}°, el=${bestEl}°（得分提升 +${scoreGain}）`
        : null,
    });
  }

  return results;
}

// ------------------------------------------------------------------ 3) 逐层宽度剖面与颜色差异
/** 取单行掩膜的全部前景连通段宽度（像素），供 computeLayerProfile 记录剪影轮廓。
 *  只存宽度（而不是 {x0,x1,w} 对象）是为了控制 diagnose JSON 体积：分类器只需要「这一行有多少条
 *  独立竖柱、各自多宽」，左右边界已由 xLeft/xRight 单独给出。 */
function rowRunsOf(mask, w, y) {
  const runs = [];
  let s = -1;
  for (let x = 0; x <= w; x++) {
    const on = x < w && mask[y * w + x];
    if (on && s < 0) s = x;
    if (!on && s >= 0) {
      runs.push(x - s);
      s = -1;
    }
  }
  return runs;
}

function medianOf(list) {
  const a = [...list].filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return NaN;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** 过滤与主前景不连通的小块背景噪点（例如平视图上方桌面杂物/模糊键盘碎屑）。 */
export function filterMainForegroundMask(mask, w, h, { minComponentRatio = 0.025 } = {}) {
  if (!mask || !w || !h) return mask;
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const sizes = [0];
  let compCount = 0;
  let totalFg = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i] || labels[i]) continue;
    compCount++;
    const cid = compCount;
    let qh = 0, qt = 0;
    queue[qt++] = i;
    labels[i] = cid;
    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      if (x > 0 && mask[idx - 1] && !labels[idx - 1]) { labels[idx - 1] = cid; queue[qt++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] && !labels[idx + 1]) { labels[idx + 1] = cid; queue[qt++] = idx + 1; }
      if (idx >= w && mask[idx - w] && !labels[idx - w]) { labels[idx - w] = cid; queue[qt++] = idx - w; }
      if (idx + w < n && mask[idx + w] && !labels[idx + w]) { labels[idx + w] = cid; queue[qt++] = idx + w; }
    }
    sizes[cid] = qt;
    totalFg += qt;
  }
  if (compCount <= 1 || totalFg === 0) return mask;
  let maxCnt = 0;
  for (let cid = 1; cid <= compCount; cid++) {
    if (sizes[cid] > maxCnt) maxCnt = sizes[cid];
  }
  const thresh = totalFg * minComponentRatio;
  const keep = new Uint8Array(compCount + 1);
  let keptAll = true;
  for (let cid = 1; cid <= compCount; cid++) {
    if (sizes[cid] === maxCnt || sizes[cid] >= thresh) keep[cid] = 1;
    else keptAll = false;
  }
  if (keptAll) return mask;
  const cleaned = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (labels[i] && keep[labels[i]]) cleaned[i] = 1;
  }
  return cleaned;
}

/**
 * 计算逐层几何宽度剖面与颜色分布差异
 */
export function computeLayerProfile(model, catalog, renderMaskInfo, photoMaskInfo, opts = {}) {
  const bands = opts.bands || 5;
  const modelSpan = opts.modelSpan || computeModelSpan(model, catalog);
  const totalPlates = modelSpan.maxY - modelSpan.minY;

  // 1. 提取渲染掩膜在每行的跨度
  let rTop = Infinity, rBot = -Infinity;
  const rRowWidths = [];
  if (renderMaskInfo) {
    const { mask, w, h } = renderMaskInfo;
    for (let y = 0; y < h; y++) {
      let l = Infinity, r = -1;
      for (let x = 0; x < w; x++) {
        if (mask[y * w + x]) {
          if (x < l) l = x;
          if (x > r) r = x;
        }
      }
      if (l <= r) {
        // xLeft/xRight 是给 P10「层带截面形状识别」用的剪影左右边界（像素坐标，与 w 同口径）；
        // 既有消费方只读 { y, w }，新增这两个键不改变任何既有字段的值。
        // runs 记录该行内所有前景连通段（px），用于识别「空腔中的独立细柱/芯柱」（圆砖判别）。
        rRowWidths.push({ y, xLeft: l, xRight: r, w: r - l + 1, runs: rowRunsOf(mask, w, y) });
        rTop = Math.min(rTop, y);
        rBot = Math.max(rBot, y);
      }
    }
  }

  // 2. 提取实拍照片掩膜在每行的跨度（先过滤 <2.5% 的孤立背景噪点）
  let pTop = Infinity, pBot = -Infinity;
  const pRowWidths = [];
  const cleanPhotoMask = photoMaskInfo ? filterMainForegroundMask(photoMaskInfo.mask, photoMaskInfo.w, photoMaskInfo.h) : null;
  if (photoMaskInfo && cleanPhotoMask) {
    const { w, h } = photoMaskInfo;
    for (let y = 0; y < h; y++) {
      let l = Infinity, r = -1;
      for (let x = 0; x < w; x++) {
        if (cleanPhotoMask[y * w + x]) {
          if (x < l) l = x;
          if (x > r) r = x;
        }
      }
      if (l <= r) {
        pRowWidths.push({ y, xLeft: l, xRight: r, w: r - l + 1, runs: rowRunsOf(cleanPhotoMask, w, y) });
        pTop = Math.min(pTop, y);
        pBot = Math.max(pBot, y);
      }
    }
  }

  const rH = rBot >= rTop ? rBot - rTop + 1 : 1;
  const pH = pBot >= pTop ? pBot - pTop + 1 : 1;

  const rMaxOverall = rRowWidths.length ? Math.max(...rRowWidths.map((o) => o.w)) : 1;
  const pMaxOverall = pRowWidths.length ? Math.max(...pRowWidths.map((o) => o.w)) : 1;

  // 3. 照片前景像素 Lab 转换（若提供了 RGBA）
  let pLab = null;
  if (photoMaskInfo?.rgba) {
    pLab = rgbaToLab(photoMaskInfo.rgba, photoMaskInfo.w * photoMaskInfo.h);
  }

  const profile = [];
  for (let k = 0; k < bands; k++) {
    const f0 = k / bands;
    const f1 = (k + 1) / bands;

    // 模型高度映射：+y 向上，故顶端是 maxY，底端是 minY
    const yHigh = +(modelSpan.maxY - f0 * totalPlates).toFixed(1);
    const yLow = +(modelSpan.maxY - f1 * totalPlates).toFixed(1);
    const yPlates = [yLow, yHigh];

    // 该层包含的模型零件
    const partIds = [];
    for (const p of model.parts || []) {
      const def = catalog.parts?.[p.part];
      if (!def) continue;
      const boxes = partBoxes(p, def);
      const inBand = boxes.some((b) => b.y0 < yHigh && b.y1 > yLow);
      if (inBand) partIds.push(p.id);
    }

    // 渲染相对宽度（最大行宽 & 层内均宽，用于识破“单层薄板伪装多层厚砖”）
    let rBandW = 0, rBandSum = 0, rBandRows = 0;
    if (renderMaskInfo) {
      const y0 = Math.round(rTop + f0 * rH);
      const y1 = Math.max(y0 + 1, Math.round(rTop + f1 * rH));
      for (const o of rRowWidths) {
        if (o.y >= y0 && o.y < y1) {
          rBandW = Math.max(rBandW, o.w);
          rBandSum += o.w;
          rBandRows++;
        }
      }
    }
    const modelRelWidth = +(rBandW / rMaxOverall).toFixed(3);
    const modelMeanRelWidth = +(rBandRows ? (rBandSum / rBandRows) / rMaxOverall : modelRelWidth).toFixed(3);

    // 实拍相对宽度（最大行宽 & 层内均宽）
    let pBandW = 0, pBandSum = 0, pBandRows = 0;
    if (photoMaskInfo) {
      const y0 = Math.round(pTop + f0 * pH);
      const y1 = Math.max(y0 + 1, Math.round(pTop + f1 * pH));
      for (const o of pRowWidths) {
        if (o.y >= y0 && o.y < y1) {
          pBandW = Math.max(pBandW, o.w);
          pBandSum += o.w;
          pBandRows++;
        }
      }
    }
    const photoRelWidth = +(pBandW / pMaxOverall).toFixed(3);
    const photoMeanRelWidth = +(pBandRows ? (pBandSum / pBandRows) / pMaxOverall : photoRelWidth).toFixed(3);

    const deltaStuds = +((photoRelWidth - modelRelWidth) * modelSpan.xStuds).toFixed(2);
    // 厚度/填充度失配：当层内最大宽度接近（如薄底板/局部支脚撑满最大宽），但层均宽相差显著时，
    // 直接暴露“实拍是多层厚砖（Brick），而模型只用了单层薄板（Plate）”的致命看图错误
    const thicknessMismatch = +(photoMeanRelWidth - modelMeanRelWidth).toFixed(3);

    // 模型在该层的零件颜色
    const modelColorSet = new Set();
    for (const pid of partIds) {
      const p = model.parts.find((x) => x.id === pid);
      if (!p) continue;
      const colDef = catalog.colors?.[p.color];
      if (colDef) {
        // 将颜色 hex/rgb 转换为粗色类
        let hex = colDef.hex || (colDef.value ? colDef.value.replace('#', '') : '808080');
        if (hex.startsWith('#')) hex = hex.slice(1);
        const r = parseInt(hex.slice(0, 2), 16) || 0;
        const g = parseInt(hex.slice(2, 4), 16) || 0;
        const b = parseInt(hex.slice(4, 6), 16) || 0;
        modelColorSet.add(colorClass(r, g, b));
      }
    }
    const modelColors = [...modelColorSet];

    // 实拍在该层的颜色分布
    const photoColors = [];
    const photoColorRatios = {};
    let photoDominantColor = null;
    if (pLab && photoMaskInfo && cleanPhotoMask) {
      const { w, h } = photoMaskInfo;
      const y0 = Math.round(pTop + f0 * pH);
      const y1 = Math.round(pTop + f1 * pH);
      const votes = new Int32Array(COLOR_CLASS_NAMES.length);
      let count = 0;
      for (let y = y0; y < y1 && y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (cleanPhotoMask[i]) {
            const cls = labColorClass(pLab[i * 3], pLab[i * 3 + 1], pLab[i * 3 + 2]);
            votes[cls]++;
            count++;
          }
        }
      }
      if (count > 0) {
        let domVotes = -1;
        for (let c = 0; c < COLOR_CLASS_NAMES.length; c++) {
          const ratio = votes[c] / count;
          photoColorRatios[COLOR_CLASS_NAMES[c]] = +ratio.toFixed(3);
          if (votes[c] > domVotes) { domVotes = votes[c]; photoDominantColor = COLOR_CLASS_NAMES[c]; }
          // 占比超过 8% 即视为该层显著颜色
          if (ratio >= 0.08) {
            photoColors.push(COLOR_CLASS_NAMES[c]);
          }
        }
      }
    }

    const missingColors = photoColors.filter((c) => !modelColors.includes(c));

    // 3.1) 剪影轮廓（P10 形状识别输入）：本带的逐行左右边界 + 连通段。
    //      与既有 deltaStuds 同口径换算成「格」：photoRelWidth * xStuds = 格数 ⇒ studsPerPx = xStuds / 全局最大行宽。
    //      rows 按像素 y 升序（模型顶 → 底），与既有字段一样只增不改。
    const bandSilhouette = (rows, top, height) => {
      if (!rows.length) return [];
      const y0 = Math.round(top + f0 * height);
      const y1 = Math.max(y0 + 1, Math.round(top + f1 * height));
      return rows
        .filter((o) => o.y >= y0 && o.y < y1)
        .map((o) => ({ y: o.y, xLeft: o.xLeft, xRight: o.xRight, w: o.w, runs: o.runs || [] }));
    };
    const silhouette = bandSilhouette(pRowWidths, pTop, pH);
    const modelSilhouette = bandSilhouette(rRowWidths, rTop, rH);
    const bandPlates = +(yHigh - yLow).toFixed(2);

    profile.push({
      band: k + 1,
      totalBands: bands,
      fromTopPct: +(f0 * 100).toFixed(1),
      toTopPct: +(f1 * 100).toFixed(1),
      yPlates,
      parts: partIds,
      photoRelWidth,
      modelRelWidth,
      photoMeanRelWidth,
      modelMeanRelWidth,
      thicknessMismatch,
      deltaStuds,
      photoColors,
      photoColorRatios,
      photoDominantColor,
      modelColors,
      missingColors,
      // ---- P10 新增字段（既有字段的值完全不变）----
      dPlates: bandPlates,
      studsPerPx: +(modelSpan.xStuds / (pMaxOverall || 1)).toFixed(6),
      xStuds: modelSpan.xStuds,
      silhouette,
      modelSilhouette,
    });
  }

  return profile;
}

// ------------------------------------------------------------------ 3.5) 层带截面形状识别（P10）
/**
 * 五类层带截面形状的候选零件表（顺序即优先级，首位为最推荐的替换件）。
 * interlocked-cross 不是单件而是 builder 原语，候选件留空、由 scaffold 注释给出 b.interlockedCross 调用。
 */
export const SHAPE_CANDIDATE_PARTS = {
  slope: ['3039', '3040', '3037', '85984'],
  cslope: ['11477', '15068', '61678'],
  'round-column': ['3062b', '3005'],
  'round-core': ['3941', '4032', '3003'],
  'interlocked-cross': [],
  box: [],
};

/** 形状的中文名（写进 scaffold 注释，避免生成器各处硬编码分支文案） */
export const SHAPE_LABELS = {
  slope: '线性斜坡',
  cslope: '凸弧斜坡',
  'round-column': '圆柱（1×1 圆砖立柱）',
  'round-core': '圆芯柱（2×2 圆砖）',
  'interlocked-cross': '交错咬合十字',
  box: '常规方块',
};

/** 屏幕右方向在世界坐标里的主轴（与 viewer 的 setView 同口径：dir=(sin a, ·, cos a)）。
 *  返回 { axis, sign }：沿屏幕向右移动时，世界 x/z 中哪个轴在增大、增大的方向。 */
function screenRightAxis(azDeg) {
  const a = ((Number(azDeg) || 0) * Math.PI) / 180;
  const rx = Math.cos(a);
  const rz = -Math.sin(a);
  if (Math.abs(rx) >= Math.abs(rz)) {
    return { axis: 'x', sign: rx >= 0 ? 1 : -1, diagonal: Math.abs(rx) - Math.abs(rz) < 0.2 };
  }
  return { axis: 'z', sign: rz >= 0 ? 1 : -1, diagonal: Math.abs(rz) - Math.abs(rx) < 0.2 };
}

/**
 * 顶/底正交掩膜的十字截面度量（旋转不变）。
 *
 * 判据来源：把前景的「径向最大半径」按极角展开后，十字截面的 45° 对角方向明显比 0/90° 主臂方向短，
 * 而方块/矩形/圆盘的对角与主臂几乎等长。为了避免照片里模型斜放 45° 导致误判，
 * 先用 4 阶傅里叶相位对齐主轴，再只在「相位 + k·90°」与「相位 + 45° + k·90°」两组方向取样。
 */
function orthoCrossMetrics(maskInfo) {
  if (!maskInfo || !maskInfo.mask || !maskInfo.w || !maskInfo.h) return null;
  const { mask, w, h } = maskInfo;
  let minX = w, maxX = -1, minY = h, maxY = -1, fg = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      fg++;
    }
  }
  if (!fg) return null;
  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  const S = 72;
  const R = Math.hypot(bw, bh) / 2 || 1;
  const maxR = new Float64Array(S);
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!mask[y * w + x]) continue;
      const dx = x - cx;
      const dy = y - cy;
      let a = Math.atan2(dy, dx);
      if (a < 0) a += 2 * Math.PI;
      const k = Math.min(S - 1, Math.floor((a / (2 * Math.PI)) * S));
      const r = Math.hypot(dx, dy) / R;
      if (r > maxR[k]) maxR[k] = r;
    }
  }
  const prof = Array.from(maxR);
  const positive = prof.filter((v) => v > 0);
  const floor = positive.length ? Math.min(...positive) : 0;
  for (let i = 0; i < S; i++) if (prof[i] <= 0) prof[i] = floor;
  const pmax = Math.max(...prof) || 1;
  const norm = prof.map((v) => v / pmax);

  // 4 阶傅里叶相位：“十字臂”所在方向的相位（臂最长的方向）
  let c4 = 0, s4 = 0;
  for (let i = 0; i < S; i++) {
    const t = ((i + 0.5) / S) * 2 * Math.PI;
    c4 += norm[i] * Math.cos(4 * t);
    s4 += norm[i] * Math.sin(4 * t);
  }
  const phase = Math.atan2(s4, c4) / 4;
  const atDeg = (deg) => {
    let a = ((deg * Math.PI) / 180) % (2 * Math.PI);
    if (a < 0) a += 2 * Math.PI;
    return norm[Math.min(S - 1, Math.floor((a / (2 * Math.PI)) * S))];
  };
  const armRatios = [0, 90, 180, 270].map((d) => atDeg((phase * 180) / Math.PI + d));
  const diagRatios = [45, 135, 225, 315].map((d) => atDeg((phase * 180) / Math.PI + d));
  const armRatio = medianOf(armRatios);
  const diagRatio = medianOf(diagRatios);

  const fillOf = (x0, y0, x1, y1) => {
    let f = 0, n = 0;
    for (let y = Math.max(minY, Math.round(y0)); y <= Math.min(maxY, Math.round(y1)); y++) {
      for (let x = Math.max(minX, Math.round(x0)); x <= Math.min(maxX, Math.round(x1)); x++) {
        n++;
        if (mask[y * w + x]) f++;
      }
    }
    return n ? f / n : 0;
  };
  const cw = Math.max(2, Math.round(bw * 0.16));
  const ch = Math.max(2, Math.round(bh * 0.16));
  const centerFill = fillOf(cx - cw / 2, cy - ch / 2, cx + cw / 2, cy + ch / 2);
  const kw = Math.max(2, Math.round(bw * 0.18));
  const kh = Math.max(2, Math.round(bh * 0.18));
  const cornerFill = medianOf([
    fillOf(minX, minY, minX + kw, minY + kh),
    fillOf(maxX - kw, minY, maxX, minY + kh),
    fillOf(minX, maxY - kh, minX + kw, maxY),
    fillOf(maxX - kw, maxY - kh, maxX, maxY),
  ]);

  return {
    bbox: { w: bw, h: bh },
    aspect: +(Math.min(bw, bh) / Math.max(bw, bh)).toFixed(3),
    bboxFill: +(fg / (bw * bh)).toFixed(3),
    centerFill: +centerFill.toFixed(3),
    cornerFill: +cornerFill.toFixed(3),
    armRatio: +armRatio.toFixed(3),
    diagRatio: +diagRatio.toFixed(3),
    diagToArm: +(diagRatio / (armRatio || 1)).toFixed(3),
  };
}

/** 单个色带的截面形状识别（纯函数，不读文件、不渲染） @private */
function classifyLayerShapeUncached(band, opts) {
  const b = band || {};
  const yPlates = Array.isArray(b.yPlates) ? b.yPlates.map(Number) : null;
  const dPlates = Number.isFinite(opts.dPlates)
    ? opts.dPlates
    : (Number.isFinite(b.dPlates) ? b.dPlates
      : (yPlates && yPlates.length === 2 ? Math.abs(yPlates[1] - yPlates[0]) : 0));
  // 剪影宽度单位：像素 -> 格。调用方不给 studsPerPx 时视为「已在格单位」（合成数据/已归一化的调用方）。
  const scale = Number.isFinite(opts.studsPerPx)
    ? opts.studsPerPx
    : (Number.isFinite(b.studsPerPx) ? b.studsPerPx : 1);
  const sil = (Array.isArray(b.silhouette) ? b.silhouette : [])
    .filter((r) => r && Number.isFinite(Number(r.w)))
    .map((r) => ({
      y: Number(r.y),
      xLeft: Number(r.xLeft),
      xRight: Number(r.xRight),
      w: Number(r.w) * scale,
      runs: Array.isArray(r.runs)
        ? r.runs.map((q) => Number(typeof q === 'object' && q ? q.w : q) * scale).filter((v) => Number.isFinite(v))
        : null,
    }))
    .sort((p, q) => p.y - q.y);
  const xStuds = Number.isFinite(opts.xStuds) ? opts.xStuds : Number(b.xStuds);

  // 正交截面度量（可传原始 maskInfo，也可传已经算好的度量对象）
  let cross = null;
  if (opts.orthoMask) {
    cross = opts.orthoMask.mask ? orthoCrossMetrics(opts.orthoMask) : opts.orthoMask;
  } else if (b.crossSection) {
    cross = b.crossSection;
  }

  // ---- ① 十字截面：中心有核、四角留空、对角半径显著短于主臂
  //
  // 关键前置：正交图是**整模**的顶/底投影，只能代表被它正对着的那一层（顶视 → 最顶带，底视 → 最底带）。
  // 中间色带的截面在正交图里根本看不到，如果把它们也套用十字判据，会把一个正常的中段误判成十字。
  // 因此：
  //   · 调用方给了 opts.orthoBand 时，只有 b.band === orthoBand 才允许走十字分支；
  //   · 未给 orthoBand、但 band 自带 fromTopPct/toTopPct 时，只有最顶带或最底带才承认；
  //   · 两者都没有（调用方明确把「这一层的正交掩膜」直接传进来，如合成单测）时直接承认。
  let crossApplies = !!cross;
  if (crossApplies && Number.isFinite(opts.orthoBand)) {
    crossApplies = Number(b.band) === Number(opts.orthoBand);
  } else if (crossApplies) {
    const hasTopPct = Number.isFinite(b.fromTopPct);
    const hasBotPct = Number.isFinite(b.toTopPct);
    if (hasTopPct || hasBotPct) {
      const isTopBand = hasTopPct && Number(b.fromTopPct) <= 0.5;
      const isBottomBand = hasBotPct && Number(b.toTopPct) >= 99.5;
      crossApplies = isTopBand || isBottomBand;
    }
  }
  if (cross && Number.isFinite(cross.diagToArm) && crossApplies) {
    const solidCore = (cross.centerFill ?? 1) >= 0.8;
    const cornersEmpty = (cross.cornerFill ?? 0) <= 0.7;
    const diagShort = cross.diagToArm <= 0.68;
    const notSolidBox = (cross.bboxFill ?? 1) <= 0.8;
    const squarish = (cross.aspect ?? 1) >= 0.72;
    if (solidCore && cornersEmpty && diagShort && notSolidBox && squarish) {
      return {
        shapeHint: 'interlocked-cross',
        candidateParts: [],
        confidence: +Math.min(0.95, 0.55 + (0.68 - cross.diagToArm) * 1.2).toFixed(2),
        reason: `顶/底正交截面呈「中心核 + 四向悬臂」：中心填充 ${cross.centerFill}、四角填充 ${cross.cornerFill}、`
          + `对角/主臂半径比 ${cross.diagToArm}（≤0.68 即四角留空）、包围盒填充 ${cross.bboxFill}`
          + ' → 用 b.interlockedCross(...) 交替穿芯咬合，而不是实心铺满',
        crossSection: cross,
      };
    }
  }

  // ---- ② 斜坡族：层带足够高、自上而下单调变宽、总收缩量显著
  const stats = (() => {
    if (sil.length < 3) return null;
    const n = sil.length;
    const q = Math.max(1, Math.round(n * 0.2));
    // 剪影数组按像素 y 升序 = 从模型顶部到底部
    const topW = medianOf(sil.slice(0, q).map((r) => r.w));
    const botW = medianOf(sil.slice(-q).map((r) => r.w));
    const midW = medianOf(sil.slice(Math.floor(n * 0.4), Math.ceil(n * 0.6)).map((r) => r.w));
    const envW = Math.max(...sil.map((r) => r.w));
    let nonDecreasing = 0;
    for (let i = 0; i + 1 < n; i++) {
      if (sil[i + 1].w >= sil[i].w - 0.15) nonDecreasing++;
    }
    const monoRatio = nonDecreasing / Math.max(1, n - 1);
    const shrink = botW - topW;
    const midDev = midW - (topW + botW) / 2;
    // 线性拟合残差：真正沿高度线性收缩的斜坡，逐行宽度对 t 的直线拟合残差应很小。
    // 这一步把「中部鼓起的灯笼顶盖」这类非斜坡剪影排除掉（它们单调性不足、残差大）。
    let lineRms = NaN;
    if (n >= 4 && Number.isFinite(shrink) && shrink > 1e-6) {
      let st = 0, se = 0, stt = 0, ste = 0;
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1);
        const e = sil[i].w;
        st += t; se += e; stt += t * t; ste += t * e;
      }
      const den = n * stt - st * st;
      if (Math.abs(den) > 1e-9) {
        const slopeB = (n * ste - st * se) / den;
        const interceptA = (se - slopeB * st) / n;
        let acc = 0;
        for (let i = 0; i < n; i++) {
          const t = i / (n - 1);
          const r = sil[i].w - (interceptA + slopeB * t);
          acc += r * r;
        }
        lineRms = Math.sqrt(acc / n);
      }
    }
    // 单侧/双侧收缩：比较左右边界各自的内收量（缺少边界数据时为 NaN，由下游退回 symmetric）
    const leftTop = medianOf(sil.slice(0, q).map((r) => r.xLeft));
    const leftBot = medianOf(sil.slice(-q).map((r) => r.xLeft));
    const rightTop = medianOf(sil.slice(0, q).map((r) => r.xRight));
    const rightBot = medianOf(sil.slice(-q).map((r) => r.xRight));
    const insetLeft = (leftTop - leftBot) * scale;
    const insetRight = (rightBot - rightTop) * scale;
    return { topW, botW, midW, envW, monoRatio, shrink, midDev, lineRms, insetLeft, insetRight };
  })();

  if (stats && dPlates >= 2 && stats.shrink >= 0.8 && stats.monoRatio >= 0.9) {
    const shrink = stats.shrink;
    // 凸弧判据：中点宽度相对「首尾均值」的外凸量，按总收缩量归一化（线性 taper 该比值≈0）
    const convexTol = Math.max(0.25, 0.09 * shrink);
    // 线性判据：直线拟合残差相对收缩量足够小（台阶式收缩也会被当成线性斜坡，这是有意的）
    const linearResidTol = Math.max(0.12, 0.05 * shrink);
    const isLinear = Number.isFinite(stats.lineRms) && stats.lineRms <= linearResidTol;
    const shapeHint = !isLinear && stats.midDev > convexTol ? 'cslope' : 'slope';
    // 收缩方向：单侧内收 -> 该侧的世界方向；两侧都内收（或边界数据缺失）-> symmetric
    const insetL = stats.insetLeft;
    const insetR = stats.insetRight;
    const haveInsets = Number.isFinite(insetL) && Number.isFinite(insetR);
    const bothSides = !haveInsets || (insetL >= 0.4 * shrink && insetR >= 0.4 * shrink);
    let slopeDir;
    let dirNote = '';
    if (bothSides) {
      slopeDir = 'symmetric';
      dirNote = haveInsets ? '左右两侧同时向内收' : '缺少左右边界数据，按对称收缩处理';
    } else {
      const contractingLeft = insetL > insetR;
      const ax = screenRightAxis(opts.azimuth ?? b.azimuth ?? 0);
      // 屏幕左侧对应「屏幕向右」的负方向
      const dirSign = contractingLeft ? -ax.sign : ax.sign;
      slopeDir = (dirSign > 0 ? '+' : '-') + ax.axis;
      dirNote = `画面${contractingLeft ? '左' : '右'}侧向内收 → 世界 ${slopeDir}（机位 az=${opts.azimuth ?? b.azimuth ?? 0}°，`
        + `屏幕向右 = ${ax.sign > 0 ? '+' : '-'}${ax.axis}）`;
      if (ax.diagonal) dirNote += '；注意：该机位接近 45° 斜视，方向按投影主轴给出、需要人工复核';
    }
    const confidence = shapeHint === 'cslope'
      ? +(0.62 + Math.min(0.3, (stats.midDev / Math.max(0.3, shrink)) * 0.3)).toFixed(2)
      : +(0.62 + Math.min(0.3, (1 - stats.lineRms / Math.max(0.12, linearResidTol)) * 0.3)).toFixed(2);
    const sharpness = shapeHint === 'cslope'
      ? '中点明显外凸（凸弧）'
      : `中点≈首尾均值（线性/台阶，直线拟合残差 ${stats.lineRms.toFixed(2)} 格）`;
    return {
      shapeHint,
      slopeDir,
      candidateParts: [...SHAPE_CANDIDATE_PARTS[shapeHint]],
      confidence: Math.max(0.4, Math.min(0.99, Number.isFinite(confidence) ? confidence : 0.6)),
      reason: `${dPlates.toFixed(1)} 片高的色带自上而下由 ${stats.topW.toFixed(2)} 格增宽到 ${stats.botW.toFixed(2)} 格`
        + `（收缩 ${shrink.toFixed(2)} 格，单调变宽率 ${(stats.monoRatio * 100).toFixed(0)}%，${sharpness}，`
        + `midDev=${stats.midDev.toFixed(2)}）；${dirNote}`,
    };
  }

  // ---- ③ 圆砖族：细长（Δy ≥ 6 片）+ 周期 3 片的缩颈 或 多股细立柱（笼状）
  if (dPlates >= 6 && sil.length >= 6) {
    const narrowAll = [];
    for (const r of sil) {
      const list = r.runs && r.runs.length ? r.runs : [r.w];
      for (const v of list) if (Number.isFinite(v) && v > 0) narrowAll.push(v);
    }
    const envW = stats ? stats.envW : Math.max(...sil.map((r) => r.w));
    const slim = narrowAll.filter((v) => v <= Math.max(0.62 * envW, 0.62 * envW));
    const elementW = slim.length >= Math.max(4, Math.round(sil.length * 0.4)) ? medianOf(slim) : medianOf(narrowAll);
    // 每行的「细柱宽度」序列（取该行最细的连通段），用于周期 3 片缩颈折叠
    const series = [];
    for (const r of sil) {
      const list = r.runs && r.runs.length ? r.runs : [r.w];
      const v = Math.min(...list.filter((q) => Number.isFinite(q) && q > 0));
      if (Number.isFinite(v)) series.push({ y: r.y, w: v });
    }
    let neckDip = 0;
    let neckEta = 0;
    let rowsPerPlate = 0;
    if (series.length >= 6 && dPlates > 0) {
      rowsPerPlate = series.length / dPlates;
      const B = 12;
      const sums = new Array(B).fill(0);
      const cnt = new Array(B).fill(0);
      const y0 = series[0].y;
      for (const sp of series) {
        const plate = (sp.y - y0) / rowsPerPlate;
        let ph = plate % 3;
        if (ph < 0) ph += 3;
        const bin = Math.min(B - 1, Math.floor((ph / 3) * B));
        sums[bin] += sp.w;
        cnt[bin]++;
      }
      const means = sums.map((v, i) => (cnt[i] ? v / cnt[i] : NaN)).filter((v) => Number.isFinite(v));
      if (means.length >= 6) {
        // 注意：series 的元素是 { y, w } 对象，取方差必须用 v.w（写成 (v - grand) 会得到 NaN，
        // 让 η² 恒为 NaN 从而永远判不出缩颈 —— 这是最容易写错的一处）。
        const grand = series.reduce((acc, v) => acc + v.w, 0) / series.length;
        const between = means.reduce((acc, v) => acc + (v - grand) ** 2, 0) / means.length;
        const total = series.reduce((acc, v) => acc + (v.w - grand) ** 2, 0) / series.length;
        neckDip = Math.max(...means) - Math.min(...means);
        neckEta = total > 1e-9 ? between / total : 0;
      }
    }
    const multiRunRows = sil.filter((r) => Array.isArray(r.runs) && r.runs.length >= 2).length;
    const cage = multiRunRows >= Math.max(3, Math.round(sil.length * 0.5)) && elementW <= 0.62 * envW;
    // 缩颈判据：相位折叠后「层间方差 / 总方差」η² 高（波动确实以 3 片为周期），且峰谷差可达 0.05 格
    const necking = neckDip >= 0.05 && neckEta >= 0.25;
    if (necking || cage) {
      // 1×1 与 2×2 的分界：投影+抗锯齿后 1 格细柱实测可达 ~1.5-1.9 格（v10 立柱实测 1.83 格），故用 0.9/1.7 双阈值：
      // ≤0.9 明确是 1 格；1.7 以内按 1 格处理（细柱投影上界）；再往上按 2 格。
      const widthClass = elementW <= 1.7 ? 1 : elementW <= 2.9 ? 2 : Math.round(elementW);
      const isCore = widthClass >= 2;
      const shapeHint = isCore ? 'round-core' : 'round-column';
      const otherParts = isCore ? SHAPE_CANDIDATE_PARTS['round-column'] : SHAPE_CANDIDATE_PARTS['round-core'];
      const evidence = [];
      if (necking) evidence.push(`周期 3 片缩颈 ${neckDip.toFixed(2)} 格（η²=${neckEta.toFixed(2)}，每片 ${rowsPerPlate.toFixed(1)} 行）`);
      if (cage) evidence.push(`笼状细柱 ${multiRunRows}/${sil.length} 行含 ≥2 条独立竖柱（最细 ${elementW.toFixed(2)} 格 vs 外沿 ${envW.toFixed(2)} 格）`);
      const confidence = +Math.min(0.9, 0.5 + (necking ? 0.2 : 0) + (cage ? 0.15 : 0) + Math.min(0.1, Math.max(0, 2 - Math.abs(elementW - widthClass)) * 0.1)).toFixed(2);
      return {
        shapeHint,
        candidateParts: [...SHAPE_CANDIDATE_PARTS[shapeHint]],
        // 命中「笼状细柱」时往往同层既有 1×1 立柱又有 2×2 芯柱，把另一族作为次级候选一并给出
        extraCandidates: cage ? [...otherParts] : [],
        elementWidth: +elementW.toFixed(2),
        confidence,
        reason: `${dPlates.toFixed(1)} 片高的色带识别为 ${widthClass}×${widthClass} 竖直圆构件（实测细构件宽 ${elementW.toFixed(2)} 格）；`
          + evidence.join('；'),
      };
    }
  }

  // ---- ④ 其余：常规方块
  return {
    shapeHint: 'box',
    candidateParts: [],
    confidence: sil.length ? 0.5 : 0.3,
    reason: sil.length
      ? `${dPlates.toFixed(1)} 片高的色带剪影既无显著单调收缩（顶 ${(stats ? stats.topW : NaN).toFixed(2)} 格 / 底 ${(stats ? stats.botW : NaN).toFixed(2)} 格），也无细柱/缩颈特征，按常规方块铺砌`
      : '无剪影轮廓数据（未提供 silhouette），按常规方块铺砌',
  };
}

/**
 * classifyLayerShape：把一条 layerProfile 色带的剪影轮廓判成五类截面形状之一。
 *
 * 输入 band：
 *   { yPlates:[lo,hi], xStuds?, dPlates?, studsPerPx?, silhouette: [{ y, xLeft, xRight, w, runs? }], parts?, crossSection? }
 *   · silhouette 由 computeLayerProfile 产出：按像素 y 升序（模型顶 → 底），xLeft/xRight/w 为像素坐标/宽度，
 *     runs 为该行各前景连通段的像素宽度；若给了 studsPerPx（computeLayerProfile 会写）则换算成格，
 *     否则视为「已经以格为单位」（合成数据用）。
 *   · yPlates 提供层带高度，Δy < 2 片不可能构成斜坡、Δy < 6 片不可能构成多层圆砖立柱。
 * 输入 opts：
 *   { studsPerPx?, dPlates?, xStuds?, azimuth?, orthoMask? | crossSection? }
 *   · orthoMask 是顶/底正交照片的 maskInfo（{ mask, w, h }），也接受预先算好的度量对象。
 *
 * 返回 { shapeHint, slopeDir?, candidateParts: [...], extraCandidates?: [...], confidence, reason, ... }。
 * 判定顺序：十字截面 → 斜坡族 → 圆砖族 → 常规方块（越specific 越先判）。
 */
export function classifyLayerShape(band, opts = {}) {
  return classifyLayerShapeUncached(band || {}, opts || {});
}

