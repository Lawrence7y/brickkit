/**
 * @fileoverview A4 BrickKit 标定垫检测、单应性变换求解、绝对尺度/白平衡提取与前景掩膜分割。
 *
 * 与 `calibration-mat.js` 共用同一份 `getCalibrationMatMetadata()` 与 `FIDUCIAL_MATRICES`，
 * 不依赖 OpenCV/Python 外部二进制，纯 Node.js + sharp 即可完成四角标靶识别与毫米级投影标定。
 */

import fs from 'node:fs';
import { loadSharp, rgbaToLab, MASK_HEIGHT } from '../diff/mask-extract.js';
import { measureMaskComponents } from './mask-preflight.js';
import {
  getCalibrationMatMetadata,
  FIDUCIAL_MATRICES,
  STUD_PITCH_MM,
  A4_LANDSCAPE,
} from './calibration-mat.js';

// ── 平面单应性矩阵（3×3 行主序 [h0..h8]，h8 归一为 1） ─────────────────────────

function solveLinear8x8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let best = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > best) {
        best = v;
        pivot = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const diag = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-15) continue;
      for (let j = col; j <= n; j++) {
        M[r][j] -= factor * M[col][j];
      }
    }
  }
  return M.map((row) => row[n]);
}

function normalizePoints2D(pts) {
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= pts.length;
  cy /= pts.length;
  let meanDist = 0;
  for (const [x, y] of pts) {
    meanDist += Math.hypot(x - cx, y - cy);
  }
  meanDist /= pts.length;
  const s = meanDist > 1e-9 ? Math.SQRT2 / meanDist : 1;
  const T = [
    s, 0, -s * cx,
    0, s, -s * cy,
    0, 0, 1,
  ];
  const Tinv = [
    1 / s, 0, cx,
    0, 1 / s, cy,
    0, 0, 1,
  ];
  const norm = pts.map(([x, y]) => [s * (x - cx), s * (y - cy)]);
  return { norm, T, Tinv };
}

function mul3x3(A, B) {
  const C = new Array(9).fill(0);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      C[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    }
  }
  return C;
}

/**
 * 求解从 srcPts[i]=[x,y] 到 dstPts[i]=[u,v] 的平面单应矩阵 H（N >= 4）。
 * 采用 Hartley 归一化 + 最小二乘正规方程 + 8×8 高斯消元。
 *
 * @param {number[][]} srcPts
 * @param {number[][]} dstPts
 * @returns {number[]|null}
 */
export function solveHomography(srcPts, dstPts) {
  if (!Array.isArray(srcPts) || !Array.isArray(dstPts) || srcPts.length < 4 || srcPts.length !== dstPts.length) {
    return null;
  }
  const n = srcPts.length;
  const ns = normalizePoints2D(srcPts);
  const nd = normalizePoints2D(dstPts);

  const ATA = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const ATb = new Array(8).fill(0);

  const accumRow = (row, rhs) => {
    for (let i = 0; i < 8; i++) {
      const ri = row[i];
      if (ri === 0) continue;
      ATb[i] += ri * rhs;
      for (let j = i; j < 8; j++) {
        ATA[i][j] += ri * row[j];
      }
    }
  };

  for (let k = 0; k < n; k++) {
    const [x, y] = ns.norm[k];
    const [u, v] = nd.norm[k];
    accumRow([x, y, 1, 0, 0, 0, -u * x, -u * y], u);
    accumRow([0, 0, 0, x, y, 1, -v * x, -v * y], v);
  }
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < i; j++) ATA[i][j] = ATA[j][i];
  }

  const h8 = solveLinear8x8(ATA, ATb);
  if (!h8) return null;
  const Hnorm = [...h8, 1];
  const H = mul3x3(nd.Tinv, mul3x3(Hnorm, ns.T));
  if (!Number.isFinite(H[8]) || Math.abs(H[8]) < 1e-12) return null;
  const invScale = 1 / H[8];
  const out = H.map((v) => v * invScale);
  return out.every(Number.isFinite) ? out : null;
}

/**
 * 将点 (x, y) 通过单应矩阵 H 投影到目标平面。
 * @param {number[]} H
 * @param {number} x
 * @param {number} y
 * @returns {[number, number]}
 */
export function applyHomography(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  if (Math.abs(w) < 1e-12) return [NaN, NaN];
  return [
    (H[0] * x + H[1] * y + H[2]) / w,
    (H[3] * x + H[4] * y + H[5]) / w,
  ];
}

/**
 * 求 3×3 单应矩阵逆矩阵并归一到 inv[8]=1。
 * @param {number[]} H
 * @returns {number[]|null}
 */
export function invertHomography(H) {
  if (!Array.isArray(H) || H.length !== 9) return null;
  const [a, b, c, d, e, f, g, h, i] = H;
  const c00 = e * i - f * h;
  const c01 = -(d * i - f * g);
  const c02 = d * h - e * g;
  const c10 = -(b * i - c * h);
  const c11 = a * i - c * g;
  const c12 = -(a * h - b * g);
  const c20 = b * f - c * e;
  const c21 = -(a * f - c * d);
  const c22 = a * e - b * d;
  const det = a * c00 + b * c01 + c * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const inv = [
    c00 / det, c10 / det, c20 / det,
    c01 / det, c11 / det, c21 / det,
    c02 / det, c12 / det, c22 / det,
  ];
  if (Math.abs(inv[8]) < 1e-12) return null;
  const s = 1 / inv[8];
  return inv.map((v) => v * s);
}

/**
 * 计算单应矩阵重投影像素误差。
 * @param {number[]} H
 * @param {number[][]} srcPts
 * @param {number[][]} dstPts
 */
export function reprojectionErrorPx(H, srcPts, dstPts) {
  const perPoint = [];
  let sum = 0;
  let max = 0;
  for (let i = 0; i < srcPts.length; i++) {
    const [px, py] = applyHomography(H, srcPts[i][0], srcPts[i][1]);
    const err = Number.isFinite(px) && Number.isFinite(py)
      ? Math.hypot(px - dstPts[i][0], py - dstPts[i][1])
      : Infinity;
    perPoint.push(err);
    sum += err;
    if (err > max) max = err;
  }
  return {
    mean: srcPts.length ? sum / srcPts.length : 0,
    max,
    perPoint,
  };
}

// ── 几何与 4×4 标靶解码辅助 ───────────────────────────────────────────────────

function convexHull(points) {
  if (points.length <= 3) return points.slice();
  const pts = points.slice().sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function quadArea(p0, p1, p2, p3) {
  const s = (
    p0[0] * p1[1] - p1[0] * p0[1]
    + p1[0] * p2[1] - p2[0] * p1[1]
    + p2[0] * p3[1] - p3[0] * p2[1]
    + p3[0] * p0[1] - p0[0] * p3[1]
  );
  return 0.5 * Math.abs(s);
}

function fitQuadFromBoundary(boundaryPts) {
  let hull = convexHull(boundaryPts);
  if (hull.length < 4) return null;
  while (hull.length > 16) {
    let minTri = Infinity;
    let dropIdx = 0;
    const m = hull.length;
    for (let i = 0; i < m; i++) {
      const a = hull[(i - 1 + m) % m];
      const b = hull[i];
      const c = hull[(i + 1) % m];
      const tri = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
      if (tri < minTri) {
        minTri = tri;
        dropIdx = i;
      }
    }
    hull.splice(dropIdx, 1);
  }

  let bestArea = 0;
  let bestQuad = null;
  const m = hull.length;
  for (let a = 0; a < m - 3; a++) {
    for (let b = a + 1; b < m - 2; b++) {
      for (let c = b + 1; c < m - 1; c++) {
        for (let d = c + 1; d < m; d++) {
          const area = quadArea(hull[a], hull[b], hull[c], hull[d]);
          if (area > bestArea) {
            bestArea = area;
            bestQuad = [hull[a], hull[b], hull[c], hull[d]];
          }
        }
      }
    }
  }
  if (!bestQuad || bestArea < 40) return null;

  const cx = 0.25 * (bestQuad[0][0] + bestQuad[1][0] + bestQuad[2][0] + bestQuad[3][0]);
  const cy = 0.25 * (bestQuad[0][1] + bestQuad[1][1] + bestQuad[2][1] + bestQuad[3][1]);
  bestQuad.sort((p, q) => Math.atan2(p[1] - cy, p[0] - cx) - Math.atan2(q[1] - cy, q[0] - cx));
  return { quad: bestQuad, area: bestArea };
}

function sampleLum3x3(lum, w, h, fx, fy) {
  const ix = Math.round(fx);
  const iy = Math.round(fy);
  if (ix < 0 || ix >= w || iy < 0 || iy >= h) return 255;
  let sum = 0;
  let cnt = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const y = iy + dy;
    if (y < 0 || y >= h) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const x = ix + dx;
      if (x < 0 || x >= w) continue;
      sum += lum[y * w + x];
      cnt++;
    }
  }
  return cnt ? sum / cnt : 255;
}

const QUIET_SAMPLE_COORDS = (() => {
  const pts = [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      if (r >= 2 && r <= 5 && c >= 2 && c <= 5) continue;
      if ((r === 0 || r === 7 || c === 0 || c === 7) && ((r + c) % 2 === 0)) {
        pts.push([c + 0.5, r + 0.5]);
      }
    }
  }
  return pts;
})();

const UNIT_FIDUCIAL_CORNERS = [[0, 0], [8, 0], [8, 8], [0, 8]];

function decodeFiducialQuad(quad, lum, w, h, maxHamming) {
  let best = null;
  let secondDist = Infinity;

  for (let shift = 0; shift < 4; shift++) {
    const shifted = [
      quad[shift],
      quad[(shift + 1) % 4],
      quad[(shift + 2) % 4],
      quad[(shift + 3) % 4],
    ];
    const Hcell = solveHomography(UNIT_FIDUCIAL_CORNERS, shifted);
    if (!Hcell) continue;

    const quietVals = [];
    for (const [qx, qy] of QUIET_SAMPLE_COORDS) {
      const [px, py] = applyHomography(Hcell, qx, qy);
      quietVals.push(sampleLum3x3(lum, w, h, px, py));
    }
    quietVals.sort((a, b) => a - b);
    const quietMed = quietVals[quietVals.length >> 1];

    const inner = [];
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        const [px, py] = applyHomography(Hcell, c + 2.5, r + 2.5);
        inner.push(sampleLum3x3(lum, w, h, px, py));
      }
    }
    const sorted = inner.slice().sort((a, b) => a - b);
    const contrast = sorted[11] - sorted[3];
    const quietContrast = quietMed - sorted[3];
    if (contrast < 35 || quietContrast < 35) continue;

    const thr = 0.5 * (sorted[5] + sorted[9]);
    const bits = inner.map((v) => (v < thr ? 1 : 0));

    for (let id = 0; id < FIDUCIAL_MATRICES.length; id++) {
      const mat = FIDUCIAL_MATRICES[id];
      let dist = 0;
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          if (bits[r * 4 + c] !== mat[r][c]) dist++;
        }
      }
      if (!best || dist < best.dist || (dist === best.dist && contrast > best.contrast)) {
        if (best) secondDist = Math.min(secondDist, best.dist);
        best = { id, shift, dist, contrast, quietContrast, alignedCorners: shifted };
      } else if (dist < secondDist) {
        secondDist = dist;
      }
    }
  }

  if (!best) return null;
  if (best.dist > maxHamming) return null;
  if (secondDist < best.dist + 2) return null;
  return best;
}

function findBrightQuadCandidates(lum, sat, w, h, lumMin, satMax) {
  const n = w * h;
  const bin = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (lum[i] >= lumMin && sat[i] <= satMax) bin[i] = 1;
  }

  const minPixels = Math.max(60, Math.round(0.0005 * n));
  const maxPixels = Math.round(0.15 * n);
  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  const quads = [];

  for (let start = 0; start < n; start++) {
    if (!bin[start] || visited[start]) continue;
    let qh = 0;
    let qt = 0;
    visited[start] = 1;
    queue[qt++] = start;

    let minX = w;
    let maxX = -1;
    let minY = h;
    let maxY = -1;
    const boundary = [];

    while (qh < qt) {
      const idx = queue[qh++];
      const x = idx % w;
      const y = (idx - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      let isBorder = x === 0 || x === w - 1 || y === 0 || y === h - 1;
      if (!isBorder) {
        if (!bin[idx - 1] || !bin[idx + 1] || !bin[idx - w] || !bin[idx + w]) {
          isBorder = true;
        }
      }
      if (isBorder) boundary.push([x, y]);

      if (x > 0 && bin[idx - 1] && !visited[idx - 1]) { visited[idx - 1] = 1; queue[qt++] = idx - 1; }
      if (x < w - 1 && bin[idx + 1] && !visited[idx + 1]) { visited[idx + 1] = 1; queue[qt++] = idx + 1; }
      if (y > 0 && bin[idx - w] && !visited[idx - w]) { visited[idx - w] = 1; queue[qt++] = idx - w; }
      if (y < h - 1 && bin[idx + w] && !visited[idx + w]) { visited[idx + w] = 1; queue[qt++] = idx + w; }
    }

    if (qt < minPixels || qt > maxPixels) continue;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const aspect = bw / Math.max(1, bh);
    if (aspect < 0.45 || aspect > 2.2) continue;

    const fitted = fitQuadFromBoundary(boundary);
    if (!fitted) continue;
    const fillRatio = qt / Math.max(1, fitted.area);
    if (fillRatio < 0.45) continue;
    quads.push(fitted);
  }
  return quads;
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

function toBufferInput(photoBuf) {
  if (Buffer.isBuffer(photoBuf)) return photoBuf;
  if (typeof photoBuf === 'string') return fs.readFileSync(photoBuf);
  if (photoBuf instanceof Uint8Array) return Buffer.from(photoBuf);
  throw new Error('detectCalibrationMat：photoBuf 必须是 Buffer、Uint8Array 或文件路径');
}

function sampleReferencePatches(rgba, w, h, Hwork, meta) {
  const patches = [];
  let whitePatchRgb = null;
  let rgbGain = [1, 1, 1];

  for (const p of meta.referencePatches) {
    const [ox, oy] = p.originMm;
    const [pw, ph] = p.sizeMm;
    const rs = [];
    const gs = [];
    const bs = [];
    // 避开色块中央一行文字标签，取上下 25% 条带与多点中位数
    const yFracs = [0.16, 0.25, 0.75, 0.84];
    const xFracs = [0.18, 0.34, 0.5, 0.66, 0.82];
    for (const yf of yFracs) {
      for (const xf of xFracs) {
        const [px, py] = applyHomography(Hwork, ox + xf * pw, oy + yf * ph);
        const ix = Math.round(px);
        const iy = Math.round(py);
        if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
          const off = (iy * w + ix) * 4;
          rs.push(rgba[off]);
          gs.push(rgba[off + 1]);
          bs.push(rgba[off + 2]);
        }
      }
    }
    const observedRgb = rs.length
      ? [Math.round(medianOf(rs)), Math.round(medianOf(gs)), Math.round(medianOf(bs))]
      : null;
    patches.push({
      color: p.color,
      name: p.name,
      expectedHex: p.hex,
      observedRgb,
    });
    if (p.color === 15 && observedRgb) {
      whitePatchRgb = observedRgb;
      const [rw, gw, bw] = observedRgb;
      const avg = (rw + gw + bw) / 3;
      const clampGain = (g) => +Math.max(0.5, Math.min(2.0, g)).toFixed(4);
      if (avg > 10 && rw > 1 && gw > 1 && bw > 1) {
        rgbGain = [clampGain(avg / rw), clampGain(avg / gw), clampGain(avg / bw)];
      }
    }
  }

  return { whitePatchRgb, rgbGain, patches };
}

/**
 * 检测照片中的 BrickKit A4 标定垫，解算平面单应性矩阵、真实像素/凸点比例尺与参考色块白平衡。
 *
 * @param {Buffer|Uint8Array|string} photoBuf
 * @param {{ theme?: string, workHeight?: number, maxHamming?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function detectCalibrationMat(photoBuf, opts = {}) {
  const theme = opts.theme ?? 'neutral-gray';
  const workHeight = Number.isFinite(opts.workHeight) ? opts.workHeight : 800;
  const maxHamming = Number.isInteger(opts.maxHamming) ? opts.maxHamming : 1;

  const meta = getCalibrationMatMetadata({ theme });
  const rawBuf = toBufferInput(photoBuf);
  const sharp = await loadSharp();
  const oriented = await sharp(rawBuf).rotate().png().toBuffer({ resolveWithObject: true });
  const origW = oriented.info.width;
  const origH = oriented.info.height;

  const workH = Math.max(64, Math.min(origH, workHeight));
  const workW = Math.max(64, Math.round((origW * workH) / origH));
  const { data: rgba } = await sharp(oriented.data)
    .resize(workW, workH, { fit: 'fill' })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const n = workW * workH;
  const lum = new Float32Array(n);
  const sat = new Float32Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l;
    sat[i] = Math.max(r, g, b) - Math.min(r, g, b);
    hist[Math.min(255, Math.max(0, l | 0))]++;
  }

  let acc = 0;
  let p75 = 180;
  const target75 = n * 0.75;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target75) {
      p75 = v;
      break;
    }
  }

  const thresholds = [Math.max(175, Math.min(235, p75 + 25)), 155];
  const byId = new Map();
  for (let ti = 0; ti < thresholds.length; ti++) {
    const quads = findBrightQuadCandidates(lum, sat, workW, workH, thresholds[ti], 65);
    for (const q of quads) {
      const dec = decodeFiducialQuad(q.quad, lum, workW, workH, maxHamming);
      if (!dec) continue;
      const prev = byId.get(dec.id);
      const better = !prev
        || dec.dist < prev.dist
        || (dec.dist === prev.dist && ti < prev.thrIdx && dec.contrast >= prev.contrast * 0.85)
        || (dec.dist === prev.dist && ti === prev.thrIdx && dec.contrast > prev.contrast);
      if (better) {
        byId.set(dec.id, { ...dec, thrIdx: ti });
      }
    }
  }

  const matched = [...byId.values()].sort((a, b) => a.id - b.id);
  const scaleToOrigX = origW / workW;
  const scaleToOrigY = origH / workH;
  const fiducialsSummary = matched.map((m) => ({
    id: m.id,
    corner: meta.fiducials[m.id]?.corner ?? null,
    hammingDist: m.dist,
    contrast: +m.contrast.toFixed(1),
    cornersPx: m.alignedCorners.map(([x, y]) => [+(x * scaleToOrigX).toFixed(2), +(y * scaleToOrigY).toFixed(2)]),
  }));

  if (matched.length < 2) {
    return {
      ok: true,
      detected: false,
      reason: 'insufficient-fiducials',
      fiducialsFound: matched.length,
      fiducials: fiducialsSummary,
      imageSize: { w: origW, h: origH },
    };
  }

  const srcMm = [];
  const dstOrigPx = [];
  const dstWorkPx = [];
  for (const m of matched) {
    const fMeta = meta.fiducials[m.id];
    const [ox, oy] = fMeta.originMm;
    const s = fMeta.sizeMm;
    const mmCorners = [
      [ox, oy],
      [ox + s, oy],
      [ox + s, oy + s],
      [ox, oy + s],
    ];
    for (let i = 0; i < 4; i++) {
      srcMm.push(mmCorners[i]);
      dstWorkPx.push(m.alignedCorners[i]);
      dstOrigPx.push([
        m.alignedCorners[i][0] * scaleToOrigX,
        m.alignedCorners[i][1] * scaleToOrigY,
      ]);
    }
  }

  const Hmat = solveHomography(srcMm, dstOrigPx);
  const Hinv = Hmat ? invertHomography(Hmat) : null;
  const Hwork = solveHomography(srcMm, dstWorkPx);
  if (!Hmat || !Hinv || !Hwork) {
    return {
      ok: true,
      detected: false,
      reason: 'homography-singular',
      fiducialsFound: matched.length,
      fiducials: fiducialsSummary,
      imageSize: { w: origW, h: origH },
    };
  }

  const reproj = reprojectionErrorPx(Hmat, srcMm, dstOrigPx);
  const maxAllowedErr = Math.max(25, origW * 0.02);
  if (reproj.max > maxAllowedErr) {
    return {
      ok: true,
      detected: false,
      reason: 'high-reprojection-error',
      reprojectionError: { mean: +reproj.mean.toFixed(3), max: +reproj.max.toFixed(3) },
      fiducialsFound: matched.length,
      fiducials: fiducialsSummary,
      imageSize: { w: origW, h: origH },
    };
  }

  const cx = A4_LANDSCAPE.widthMm * 0.5;
  const cy = A4_LANDSCAPE.heightMm * 0.5;
  const p0 = applyHomography(Hmat, cx, cy);
  const px = applyHomography(Hmat, cx + STUD_PITCH_MM, cy);
  const py = applyHomography(Hmat, cx, cy + STUD_PITCH_MM);
  const pxPerStudX = Math.hypot(px[0] - p0[0], px[1] - p0[1]);
  const pxPerStudY = Math.hypot(py[0] - p0[0], py[1] - p0[1]);
  const pxPerStud = 0.5 * (pxPerStudX + pxPerStudY);
  const pxPerMm = pxPerStud / STUD_PITCH_MM;
  const matAngleDeg = +(Math.atan2(px[1] - p0[1], px[0] - p0[0]) * 180 / Math.PI).toFixed(2);
  const matOrientation = (((Math.round(matAngleDeg / 90) * 90) % 360) + 360) % 360;

  const g = meta.studGrid;
  const studGridQuadPx = [
    applyHomography(Hmat, g.originMm[0], g.originMm[1]),
    applyHomography(Hmat, g.endMm[0], g.originMm[1]),
    applyHomography(Hmat, g.endMm[0], g.endMm[1]),
    applyHomography(Hmat, g.originMm[0], g.endMm[1]),
  ].map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]);

  const whiteBalance = sampleReferencePatches(rgba, workW, workH, Hwork, meta);

  return {
    ok: true,
    detected: true,
    theme,
    fiducialsFound: matched.length,
    fiducials: fiducialsSummary,
    homography: Hmat,
    homographyInv: Hinv,
    reprojectionError: { mean: +reproj.mean.toFixed(3), max: +reproj.max.toFixed(3) },
    scale: {
      pxPerMm: +pxPerMm.toFixed(4),
      pxPerStud: +pxPerStud.toFixed(3),
      pxPerStudX: +pxPerStudX.toFixed(3),
      pxPerStudY: +pxPerStudY.toFixed(3),
      perspectiveRatio: +(pxPerStudX / Math.max(1e-6, pxPerStudY)).toFixed(4),
    },
    matOrientation,
    matAngleDeg,
    studGridQuadPx,
    whiteBalance,
    imageSize: { w: origW, h: origH },
  };
}

// ── 形态学去线与连通块过滤 ───────────────────────────────────────────────────

export function morphOpenClose3x3(src, w, h) {
  const n = w * h;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);

  const erode = (inp, dst) => {
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (
          inp[i] && inp[i - 1] && inp[i + 1]
          && inp[i - w] && inp[i + w]
          && inp[i - w - 1] && inp[i - w + 1]
          && inp[i + w - 1] && inp[i + w + 1]
        ) {
          dst[i] = 1;
        }
      }
    }
  };
  const dilate = (inp, dst) => {
    dst.fill(0);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        if (
          inp[i] || inp[i - 1] || inp[i + 1]
          || inp[i - w] || inp[i + w]
          || inp[i - w - 1] || inp[i - w + 1]
          || inp[i + w - 1] || inp[i + w + 1]
        ) {
          dst[i] = 1;
        }
      }
    }
  };

  // Opening: erode → dilate（清掉细网格线与文字标注）
  erode(src, tmp);
  dilate(tmp, out);
  // Closing: dilate → erode（补齐砖内小孔洞）
  dilate(out, tmp);
  erode(tmp, out);
  return out;
}

export function filterSignificantComponents(mask, w, h, minFrac = 0.02) {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const compSizes = [0];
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
    compSizes.push(qt);
  }

  let total = 0;
  let largestLabel = 0;
  let largestSize = 0;
  for (let l = 1; l <= label; l++) {
    total += compSizes[l];
    if (compSizes[l] > largestSize) {
      largestSize = compSizes[l];
      largestLabel = l;
    }
  }

  const out = new Uint8Array(n);
  if (!total) return out;
  const minKeep = Math.max(16, Math.round(total * minFrac));
  let keptAny = false;
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (l && compSizes[l] >= minKeep) {
      out[i] = 1;
      keptAny = true;
    }
  }
  if (!keptAny && largestLabel) {
    for (let i = 0; i < n; i++) {
      if (labels[i] === largestLabel) out[i] = 1;
    }
  }
  return out;
}

/**
 * 基于标定垫单应性映射与真实垫面颜色，在垫内区域提取干净的乐高模型前景掩膜。
 * 垫外桌面杂物、四角标靶、底边 50mm 标尺与参考色块全部被物理区域硬剔除。
 *
 * @param {Buffer|Uint8Array|string} photoBuf
 * @param {{ height?: number, theme?: string, matDetection?: object|null, labTol?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function extractMatForegroundMask(photoBuf, opts = {}) {
  const height = Number.isFinite(opts.height) ? opts.height : MASK_HEIGHT;
  const theme = opts.theme ?? 'neutral-gray';
  const labTol = Number.isFinite(opts.labTol) ? opts.labTol : 18;
  const rawBuf = toBufferInput(photoBuf);

  const mat = opts.matDetection || await detectCalibrationMat(rawBuf, { theme });
  if (!mat.detected) {
    return { ok: false, reason: mat.reason || 'mat-not-detected', mat };
  }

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
  const meta = getCalibrationMatMetadata({ theme });

  const sx = origW / w;
  const sy = origH / h;
  const Hinv = mat.homographyInv;
  const toMatMm = (px, py) => applyHomography(Hinv, px * sx, py * sy);

  const fidBoxes = meta.fiducials.map((f) => ({
    x0: f.originMm[0] - 3,
    y0: f.originMm[1] - 3,
    x1: f.originMm[0] + f.sizeMm + 3,
    y1: f.originMm[1] + f.sizeMm + 3,
  }));
  const inFiducial = (mx, my) => {
    for (const b of fidBoxes) {
      if (mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1) return true;
    }
    return false;
  };
  const rulerCutY = meta.ruler.startMm[1] - 5;
  const g = meta.studGrid;

  const matMx = new Float32Array(n);
  const matMy = new Float32Array(n);
  const validBgMask = new Uint8Array(n);
  const bgLs = [];
  const bgAs = [];
  const bgBs = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const [mx, my] = toMatMm(x, y);
      matMx[i] = mx;
      matMy[i] = my;
      if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
      if (mx < 0 || mx > A4_LANDSCAPE.widthMm || my < 0 || my > A4_LANDSCAPE.heightMm) continue;
      if (inFiducial(mx, my) || my >= rulerCutY) continue;

      // 优先取 studGrid 外围干净垫面环带作为背景样本，避开中间的乐高模型与细网格线
      const insideMatRing = mx >= 10 && mx <= A4_LANDSCAPE.widthMm - 10 && my >= 10 && my <= rulerCutY - 4;
      const outsideGrid = mx < g.originMm[0] - 3 || mx > g.endMm[0] + 3 || my < g.originMm[1] - 3 || my > g.endMm[1] + 3;
      if (insideMatRing && outsideGrid) {
        validBgMask[i] = 1;
        bgLs.push(lab[i * 3]);
        bgAs.push(lab[i * 3 + 1]);
        bgBs.push(lab[i * 3 + 2]);
      }
    }
  }

  // 若主体占满外圈导致外围环带采样不足，退回到标定垫内部全部非标靶区域取中位数
  if (bgLs.length < 32) {
    for (let i = 0; i < n; i++) {
      const mx = matMx[i];
      const my = matMy[i];
      if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
      if (mx >= 6 && mx <= A4_LANDSCAPE.widthMm - 6 && my >= 6 && my < rulerCutY && !inFiducial(mx, my)) {
        bgLs.push(lab[i * 3]);
        bgAs.push(lab[i * 3 + 1]);
        bgBs.push(lab[i * 3 + 2]);
      }
    }
  }

  const bgL = medianOf(bgLs);
  const bgA = medianOf(bgAs);
  const bgB = medianOf(bgBs);
  const tol2 = labTol * labTol;

  const rawMask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const mx = matMx[i];
    const my = matMy[i];
    if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
    if (mx < 0 || mx > A4_LANDSCAPE.widthMm || my < 0 || my > A4_LANDSCAPE.heightMm) continue;
    if (inFiducial(mx, my) || my >= rulerCutY) continue;

    const dl = lab[i * 3] - bgL;
    const da = lab[i * 3 + 1] - bgA;
    const db = lab[i * 3 + 2] - bgB;
    if (dl * dl + da * da + db * db > tol2) {
      rawMask[i] = 1;
    }
  }

  const cleaned = morphOpenClose3x3(rawMask, w, h);
  const mask = filterSignificantComponents(cleaned, w, h, 0.02);
  const comps = measureMaskComponents(mask, w, h);

  return {
    ok: true,
    mask,
    rgba,
    w,
    h,
    maskPath: 'calibration-mat',
    degraded: comps.total < 64,
    maskConfidence: comps.major,
    fgComponents: comps,
    mat,
  };
}
