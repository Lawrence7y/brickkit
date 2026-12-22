/**
 * Phase 42B: 精细三角面 CPU 正交光栅器（深度 / 遮挡 / 目标像素归属，固定基准取景）。
 *
 * 与 src/core/repair/visibility.js 的 box 投影**逐字同源**：
 *   · 相机 project 函数来自 createBaselineProjectionFrame(...).frame.project，固定不重算；
 *   · 三遍法归属：全局最近深度 → 达成计数（depthEps 容差）→ 唯一/并列结算；
 *   · 正交投影下深度对屏幕坐标仿射，重心插值精确；
 *   · 候选在整数偏移栅格上光栅化（[0,w)×[0,h) 采样逐位一致），越界像素**如实计数**而非裁切奖励；
 *   · 逆查表 warp 与 register-views.buildWarpTransformStep 的 scale/dx/dy/roll 完全对应，
 *     只做一次 roll（registration 已锁定，绝不重复加）。
 *
 * 本模块只处理「三角面数组 → 逐像素前景/归属/越界」；残差计分在 fine-part-evidence.js。
 * 纯函数、无 I/O、无网络、无输入修改。
 */

export const FINE_RASTER_LIMITS = Object.freeze({
  maxExpandedSide: 512,
  minResolution: 16,
  maxResolution: 256,
});

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * 把每个零件的世界三角面（米制格）投影到固定基准相机的屏幕三角形。
 * @returns {Float64Array[]} 每零件一个扁平数组，每 9 数 = (x0,y0,d0, x1,y1,d1, x2,y2,d2)
 */
function projectFineTriangles(items, project) {
  const out = [];
  for (const item of items) {
    const src = item.triangles;
    const dst = new Float64Array(src.length);
    for (let o = 0; o + 8 < src.length; o += 9) {
      const s0 = project(src[o], src[o + 1], src[o + 2]);
      const s1 = project(src[o + 3], src[o + 4], src[o + 5]);
      const s2 = project(src[o + 6], src[o + 7], src[o + 8]);
      dst[o] = s0[0]; dst[o + 1] = s0[1]; dst[o + 2] = s0[2];
      dst[o + 3] = s1[0]; dst[o + 4] = s1[1]; dst[o + 5] = s1[2];
      dst[o + 6] = s2[0]; dst[o + 7] = s2[1]; dst[o + 8] = s2[2];
    }
    out.push(dst);
  }
  return out;
}

/** 三角形填充器：重心坐标线性插值深度（正交投影精确），像素中心采样，带偏移栅格。 */
function fillFineTriangles(tris, w, h, cb, offX = 0, offY = 0) {
  const n = tris.length;
  const xHi = offX + w - 1;
  const yHi = offY + h - 1;
  for (let o = 0; o + 8 < n; o += 9) {
    const x0 = tris[o], y0 = tris[o + 1], z0 = tris[o + 2];
    const x1 = tris[o + 3], y1 = tris[o + 4], z1 = tris[o + 5];
    const x2 = tris[o + 6], y2 = tris[o + 7], z2 = tris[o + 8];
    if (![x0, y0, z0, x1, y1, z1, x2, y2, z2].every(isFiniteNum)) continue;
    const minPx = Math.max(offX, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(xHi, Math.floor(Math.max(x0, x1, x2)));
    const minPy = Math.max(offY, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(yHi, Math.floor(Math.max(y0, y1, y2)));
    if (minPx > maxPx || minPy > maxPy) continue;
    const det = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(det) < 1e-9) continue;
    const invDet = 1 / det;
    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5;
      const row = (py - offY) * w;
      for (let px = minPx; px <= maxPx; px++) {
        const cxP = px + 0.5;
        const t0 = ((x1 - cxP) * (y2 - cyP) - (y1 - cyP) * (x2 - cxP)) * invDet;
        const t1 = ((x2 - cxP) * (y0 - cyP) - (y2 - cyP) * (x0 - cxP)) * invDet;
        const t2 = 1 - t0 - t1;
        if (t0 >= -1e-4 && t1 >= -1e-4 && t2 >= -1e-4) {
          cb(row + (px - offX), t0 * z0 + t1 * z1 + t2 * z2);
        }
      }
    }
  }
}

/**
 * 在固定基准取景框上光栅化一组零件的三角面。
 *
 * @param {{id:string, triangles:Float64Array}[]} items 世界三角面（米制格），id 与基线 ids 同序
 * @param {object} baselineFrame createBaselineProjectionFrame 的冻结返回值
 * @param {{allowExpand?:boolean}} opts
 * @returns {{w,h,offX,offY,rw,rh,owners:Int32Array,mask:Uint8Array,ids:string[],
 *   front:Int32Array,tiePixels:Int32Array,coverage:Int32Array,filled:number,
 *   degenerate:boolean,rasterBoundsExceeded:boolean,depthEps:number}}
 */
export function rasterizeFineView(items, baselineFrame, opts = {}) {
  if (!baselineFrame || typeof baselineFrame !== 'object') throw new TypeError('rasterizeFineView: 需要 baselineFrame');
  const frame = baselineFrame.frame;
  const project = frame && typeof frame.project === 'function' ? frame.project : null;
  if (!project) throw new TypeError('rasterizeFineView: baselineFrame.frame.project 缺失');
  const { w, h } = baselineFrame;
  if (!(Number.isInteger(w) && Number.isInteger(h) && w >= FINE_RASTER_LIMITS.minResolution && h >= FINE_RASTER_LIMITS.minResolution)) {
    throw new RangeError('rasterizeFineView: 取景框尺寸非法');
  }
  const allowExpand = opts.allowExpand === true;
  const depthEps = isFiniteNum(frame.depthEps) ? frame.depthEps : 1e-6;

  const tris = projectFineTriangles(items, project);
  const ids = items.map((it) => it.id);

  let minTriX = Infinity, maxTriX = -Infinity, minTriY = Infinity, maxTriY = -Infinity;
  for (const arr of tris) {
    for (let o = 0; o + 8 < arr.length; o += 9) {
      for (const [x, y] of [[arr[o], arr[o + 1]], [arr[o + 3], arr[o + 4]], [arr[o + 6], arr[o + 7]]]) {
        if (x < minTriX) minTriX = x;
        if (x > maxTriX) maxTriX = x;
        if (y < minTriY) minTriY = y;
        if (y > maxTriY) maxTriY = y;
      }
    }
  }

  let offX = 0, offY = 0, rw = w, rh = h;
  let rasterBoundsExceeded = false;
  const anyBounds = minTriX <= maxTriX && minTriY <= maxTriY;
  if (allowExpand && anyBounds) {
    const wantX0 = Math.min(0, Math.floor(minTriX));
    const wantX1 = Math.max(w - 1, Math.floor(maxTriX));
    const wantY0 = Math.min(0, Math.floor(minTriY));
    const wantY1 = Math.max(h - 1, Math.floor(maxTriY));
    const wantW = wantX1 - wantX0 + 1;
    const wantH = wantY1 - wantY0 + 1;
    if (wantW <= FINE_RASTER_LIMITS.maxExpandedSide) { offX = wantX0; rw = wantW; }
    else {
      rasterBoundsExceeded = true;
      const avail = Math.max(0, FINE_RASTER_LIMITS.maxExpandedSide - w);
      offX = -Math.floor(avail / 2); rw = w + avail;
    }
    if (wantH <= FINE_RASTER_LIMITS.maxExpandedSide) { offY = wantY0; rh = wantH; }
    else {
      rasterBoundsExceeded = true;
      const avail = Math.max(0, FINE_RASTER_LIMITS.maxExpandedSide - h);
      offY = -Math.floor(avail / 2); rh = h + avail;
    }
  } else if (anyBounds && (Math.floor(minTriX) < 0 || Math.floor(maxTriX) >= w || Math.floor(minTriY) < 0 || Math.floor(maxTriY) >= h)) {
    rasterBoundsExceeded = true;
  }

  const n = rw * rh;
  const owners = new Int32Array(n).fill(-1);
  const mask = new Uint8Array(n);
  const maxDepth = new Float32Array(n).fill(-Infinity);
  const achieveStamp = new Int32Array(n).fill(-1);
  const coverStamp = new Int32Array(n).fill(-1);
  const settleStamp = new Int32Array(n).fill(-1);
  const achieve = new Int32Array(n);
  const front = new Int32Array(tris.length);
  const tiePixels = new Int32Array(tris.length);
  const coverage = new Int32Array(tris.length);

  // ① 全局最近深度
  for (const t of tris) {
    fillFineTriangles(t, rw, rh, (i, d) => { if (d > maxDepth[i]) maxDepth[i] = d; }, offX, offY);
  }
  // ② 达成计数 + 覆盖
  for (let idx = 0; idx < tris.length; idx++) {
    fillFineTriangles(tris[idx], rw, rh, (i, d) => {
      if (achieveStamp[i] !== idx && d >= maxDepth[i] - depthEps) {
        achieveStamp[i] = idx;
        achieve[i] += 1;
      }
      if (coverStamp[i] !== idx) { coverStamp[i] = idx; coverage[idx] += 1; }
    }, offX, offY);
  }
  // ③ 结算：唯一达成者写入零件下标并计 front，多方达成写 -2 并列
  let filled = 0;
  for (let i = 0; i < n; i++) {
    if (maxDepth[i] > -Infinity) { filled += 1; mask[i] = 1; }
  }
  for (let idx = 0; idx < tris.length; idx++) {
    fillFineTriangles(tris[idx], rw, rh, (i, d) => {
      if (settleStamp[i] === idx) return;
      if (d < maxDepth[i] - depthEps) return;
      settleStamp[i] = idx;
      if (achieve[i] === 1) { front[idx] += 1; owners[i] = idx; }
      else { tiePixels[idx] += 1; owners[i] = -2; }
    }, offX, offY);
  }

  return {
    w, h, offX, offY, rw, rh,
    owners, mask, ids,
    front, tiePixels, coverage,
    filled,
    degenerate: filled === 0,
    rasterBoundsExceeded,
    depthEps,
  };
}

/**
 * 逆查表：把光栅栅格按 registration 的 2D 相似变换映射到照片像素网格。
 * 与 correction-evidence.warpBaselineExact 同构，但支持候选的偏移栅格。
 * @returns {{owners:Int32Array, mask:Uint8Array, inFrameFg:number}}
 */
export function warpFineRaster(raster, warpStep, w, h) {
  const { ux, vx, uy, vy, sxBase, syBase } = warpStep;
  const { offX, offY, rw, rh, owners: rOwners, mask: rMask } = raster;
  const owners = new Int32Array(w * h).fill(-1);
  const mask = new Uint8Array(w * h);
  let inFrameFg = 0;
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - offX;
      const ly = sy - offY;
      if (lx >= 0 && lx < rw && ly >= 0 && ly < rh) {
        const rIdx = ly * rw + lx;
        owners[row + x] = rOwners[rIdx];
        if (rMask[rIdx]) { mask[row + x] = 1; inFrameFg += 1; }
      }
      sxF += ux;
      syF += uy;
    }
  }
  return { owners, mask, inFrameFg };
}

/**
 * 正向统计光栅前景像素映射到照片画布之外的数量（防裁切奖励）。
 * 与 correction-evidence.countOffCanvasPixels 同构；targetIdxSet 用于只统计目标件的越界。
 * @returns {{offRaster:number, offPhoto:number, targetOffPhoto:number}}
 */
export function countFineOffCanvas(raster, warpStep, w, h, targetIdxSet = null) {
  const { offX, offY, rw, rh, mask, owners } = raster;
  const { cx, cy, cosR, sinR, scale, dx, dy } = warpStep;
  let offRaster = 0;
  let targetOffRaster = 0;
  for (let ly = 0; ly < rh; ly++) {
    const sy = offY + ly;
    const dmy = sy + 0.5 - cy;
    const row = ly * rw;
    const basePx = cx - sinR * dmy;
    const basePy = cy + cosR * dmy;
    for (let lx = 0; lx < rw; lx++) {
      const rIdx = row + lx;
      if (!mask[rIdx]) continue;
      const dmx = offX + lx + 0.5 - cx;
      const px = (basePx + cosR * dmx) * scale + dx;
      const py = (basePy + sinR * dmx) * scale + dy;
      if (px < 0 || px >= w || py < 0 || py >= h) {
        offRaster += 1;
        const o = owners[rIdx];
        if (o === -2 || (o >= 0 && targetIdxSet && targetIdxSet.has(o))) targetOffRaster += 1;
      }
    }
  }
  const scale2 = scale * scale;
  return {
    offRaster,
    offPhoto: Math.round(offRaster * scale2),
    targetOffPhoto: Math.round(targetOffRaster * scale2),
  };
}

/** 计算二值掩膜的 1px 4 邻接边界（含背景侧），用于离散不确定性带。 */
export function fineMaskBoundary(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const v = mask[idx];
      if ((x > 0 && mask[idx - 1] !== v) || (x + 1 < w && mask[idx + 1] !== v)
        || (y > 0 && mask[idx - w] !== v) || (y + 1 < h && mask[idx + w] !== v)) {
        out[idx] = 1;
      }
    }
  }
  return out;
}
