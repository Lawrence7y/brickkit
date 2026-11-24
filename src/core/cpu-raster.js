/**
 * cpu-raster.js: Pure Node.js CPU orthographic rasterizer for Lego partBoxes.
 *
 * Eliminates excessive Playwright Chromium launches during:
 * - Camera pose sweeps (joint mode azimuth coarse sweep)
 * - Pose calibration (calibratePoses)
 * - Revision preview (photo-revise)
 *
 * Adheres strictly to BrickKit Three.js camera & coordinate conventions:
 * - Studs: 1 stud = 1.0 unit (X and Z)
 * - Plates: 1 plate = 0.4 unit (PLATE = 0.4, Y)
 * - az=0 looks from +z toward origin (model front) with -x on screen left, +x on screen right
 * - az=90 looks from +x
 * - az=180 looks from -z (back)
 * - el tilts vertically (+el looks downward from above)
 * - roll rotates screen image (clockwise)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { partBoxes, PLATE } from './core.js';
import {
  scaledShiftedIoU,
  aspectSim,
  maskAspect,
  cosineSim,
  rgbHistogram,
  maskCentroid,
  maskBBox,
  shiftedIoU,
  JOINT_W,
  jointScore,
  computePositionMetrics,
} from './diff.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let DEFAULT_COLORS = null;
function getDefaultColors() {
  if (!DEFAULT_COLORS) {
    try {
      const colorsPath = path.join(__dirname, '../../catalog/colors.json');
      if (fs.existsSync(colorsPath)) {
        DEFAULT_COLORS = JSON.parse(fs.readFileSync(colorsPath, 'utf8')).colors || {};
      } else {
        DEFAULT_COLORS = {};
      }
    } catch {
      DEFAULT_COLORS = {};
    }
  }
  return DEFAULT_COLORS;
}

export function hexToRgb(hex) {
  if (!hex || typeof hex !== 'string') return [200, 200, 200];
  const clean = hex.replace('#', '');
  if (clean.length === 6) {
    return [
      parseInt(clean.slice(0, 2), 16) || 0,
      parseInt(clean.slice(2, 4), 16) || 0,
      parseInt(clean.slice(4, 6), 16) || 0,
    ];
  }
  return [200, 200, 200];
}

export function padMaskLocal(m, w, h, W, H) {
  if (w === W && h === H) return m;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) {
    out.set(m.subarray(y * w, (y + 1) * w), y * W);
  }
  return out;
}

/**
 * Computes orthographic camera basis, world bounds, and world-to-pixel projection
 * matching BrickKit Three.js OrbitControls / contextFit() conventions.
 *
 * @param {object} model - Model with parts: [ { id, part, color, at: [x, y, z], rot, up, pose }, ... ]
 * @param {object} catalog - Parts catalog { parts, colors? }
 * @param {object} opts - { az=0, el=0, roll=0, w=160, h=160, pad=0.08 }
 * @returns {object|null} Projection descriptor or null if model has no drawable boxes
 */
export function computeModelOrthoProjection(model, catalog, opts = {}) {
  const {
    az = 0,
    el = 0,
    roll = 0,
    w = 160,
    h = 160,
    pad = 0.08,
  } = opts;

  const colors = catalog?.colors || getDefaultColors();
  const parts = model?.parts || [];
  if (parts.length === 0) return null;

  const boxItems = [];
  const partBounds = [];
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let pi = 0; pi < parts.length; pi++) {
    const p = parts[pi];
    const def = catalog?.parts?.[p.part];
    if (!def || def.occupies === false) continue;

    let boxes;
    try {
      boxes = partBoxes(p, def);
    } catch {
      const [sx, sz] = def.size || [1, 1];
      const ph = def.h || 3;
      const x0 = p.at?.[0] ?? 0, y0 = p.at?.[1] ?? 0, z0 = p.at?.[2] ?? 0;
      boxes = [{ x0, x1: x0 + sx, y0, y1: y0 + ph, z0, z1: z0 + sz }];
    }

    const colCode = String(p.color ?? 71);
    const colDef = colors[colCode];
    const baseColor = colDef?.hex ? hexToRgb(colDef.hex) : [200, 200, 200];

    let pMinX = Infinity, pMaxX = -Infinity;
    let pMinY = Infinity, pMaxY = -Infinity;
    let pMinZ = Infinity, pMaxZ = -Infinity;

    for (const b of boxes) {
      const bx0 = b.x0;
      const bx1 = b.x1;
      const by0 = b.y0 * PLATE;
      const by1 = b.y1 * PLATE;
      const bz0 = b.z0;
      const bz1 = b.z1;

      if (bx0 < minX) minX = bx0;
      if (bx1 > maxX) maxX = bx1;
      if (by0 < minY) minY = by0;
      if (by1 > maxY) maxY = by1;
      if (bz0 < minZ) minZ = bz0;
      if (bz1 > maxZ) maxZ = bz1;

      if (bx0 < pMinX) pMinX = bx0;
      if (bx1 > pMaxX) pMaxX = bx1;
      if (by0 < pMinY) pMinY = by0;
      if (by1 > pMaxY) pMaxY = by1;
      if (bz0 < pMinZ) pMinZ = bz0;
      if (bz1 > pMaxZ) pMaxZ = bz1;

      boxItems.push({ bx0, bx1, by0, by1, bz0, bz1, baseColor, partId: p.id ?? `part_${pi}`, partNo: p.part });
    }

    if (pMinX !== Infinity) {
      partBounds.push({
        id: p.id ?? `part_${pi}`,
        part: p.part,
        minX: pMinX,
        maxX: pMaxX,
        minY: pMinY,
        maxY: pMaxY,
        minZ: pMinZ,
        maxZ: pMaxZ,
      });
    }
  }

  if (minX === Infinity) return null;

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;

  const clampedEl = Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el;
  const a = (az * Math.PI) / 180;
  const e = (clampedEl * Math.PI) / 180;

  const dir = [
    Math.sin(a) * Math.cos(e),
    Math.sin(e),
    Math.cos(a) * Math.cos(e),
  ];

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
  const w_axis = dir;

  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i++) {
    const kx = (i & 1) ? maxX : minX;
    const ky = (i & 2) ? maxY : minY;
    const kz = (i & 4) ? maxZ : minZ;
    const dx = kx - cx, dy = ky - cy, dz = kz - cz;
    const px = dx * u_axis[0] + dy * u_axis[1] + dz * u_axis[2];
    const py = dx * v_axis[0] + dy * v_axis[1] + dz * v_axis[2];
    hw = Math.max(hw, Math.abs(px));
    hh = Math.max(hh, Math.abs(py));
  }
  if (hw <= 1e-6) hw = 1;
  if (hh <= 1e-6) hh = 1;

  const ar = w / Math.max(1, h);
  if (ar > hw / hh) hw = hh * ar;
  else hh = hw / ar;

  hw *= (1 + pad);
  hh *= (1 + pad);

  function projectPoint(x, y, z) {
    const dx = x - cx, dy = y - cy, dz = z - cz;
    const xc = dx * u_axis[0] + dy * u_axis[1] + dz * u_axis[2];
    const yc = dx * v_axis[0] + dy * v_axis[1] + dz * v_axis[2];
    const depth = dx * w_axis[0] + dy * w_axis[1] + dz * w_axis[2];
    const ndcX = xc / hw;
    const ndcY = yc / hh;
    const sx = (ndcX + 1) * 0.5 * w;
    const sy = (1 - ndcY) * 0.5 * h;
    return [sx, sy, depth];
  }

  let fMinX = Infinity, fMaxX = -Infinity, fMinY = Infinity, fMaxY = -Infinity;
  for (const item of boxItems) {
    for (let i = 0; i < 8; i++) {
      const [sx, sy] = projectPoint(
        (i & 1) ? item.bx1 : item.bx0,
        (i & 2) ? item.by1 : item.by0,
        (i & 4) ? item.bz1 : item.bz0,
      );
      if (sx < fMinX) fMinX = sx;
      if (sx > fMaxX) fMaxX = sx;
      if (sy < fMinY) fMinY = sy;
      if (sy > fMaxY) fMaxY = sy;
    }
  }

  const pMinX = Math.max(0, Math.ceil(fMinX - 0.5));
  const pMaxX = Math.min(w - 1, Math.floor(fMaxX - 0.5));
  const pMinY = Math.max(0, Math.ceil(fMinY - 0.5));
  const pMaxY = Math.min(h - 1, Math.floor(fMaxY - 0.5));
  const projectedBBox = (pMinX <= pMaxX && pMinY <= pMaxY)
    ? { minX: pMinX, maxX: pMaxX, minY: pMinY, maxY: pMaxY }
    : null;

  return {
    w,
    h,
    az,
    el,
    roll,
    pad,
    hw,
    hh,
    center: [cx, cy, cz],
    u: u_axis,
    v: v_axis,
    w_axis,
    dir,
    bounds: {
      minX,
      maxX,
      minY,
      maxY,
      minZ,
      maxZ,
      minYPlates: minY / PLATE,
      maxYPlates: maxY / PLATE,
    },
    boxItems,
    partBounds,
    projectedBBox,
    project: projectPoint,
    projectStuds: (x, yPlates, z) => projectPoint(x, yPlates * PLATE, z),
  };
}

/**
 * Projects and rasterizes model boxes in orthographic projection onto binary mask & RGB.
 *
 * @param {object} model - Model with parts: [ { id, part, color, at: [x, y, z], rot, up, pose }, ... ]
 * @param {object} catalog - Parts catalog { parts, colors? }
 * @param {object} opts - { az=0, el=0, roll=0, w=160, h=160, pad=0.08, shading=true }
 * @returns {{ mask: Uint8Array, rgb: Uint8Array, rgba: Uint8Array, w: number, h: number, bbox: object, hw: number, hh: number }}
 */
export function projectModelBoxesOrtho(model, catalog, opts = {}) {
  const {
    az = 0,
    el = 0,
    roll = 0,
    w = 160,
    h = 160,
    pad = 0.08,
    shading = true,
  } = opts;

  const mask = new Uint8Array(w * h);
  const rgb = new Uint8Array(w * h * 3);
  const rgba = new Uint8Array(w * h * 4);
  const zBuffer = new Float32Array(w * h).fill(-Infinity);

  const proj = computeModelOrthoProjection(model, catalog, { az, el, roll, w, h, pad });
  if (!proj) {
    return { mask, rgb, rgba, w, h, bbox: null, hw: 1, hh: 1, project: null, center: null, u: null, v: null, bounds: null };
  }

  const { boxItems, hw, hh, center, u: u_axis, v: v_axis, dir, bounds, project: projectPoint } = proj;

  // Light vector for subtle directional shading
  const lightDir = [-0.348, 0.812, 0.464]; // normalized [-0.6, 1.4, 0.8]

  function rasterizeTriangle(p0, p1, p2, colR, colG, colB) {
    const [x0, y0, z0] = p0;
    const [x1, y1, z1] = p1;
    const [x2, y2, z2] = p2;

    const minPx = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(w - 1, Math.floor(Math.max(x0, x1, x2)));
    const minPy = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(h - 1, Math.floor(Math.max(y0, y1, y2)));

    if (minPx > maxPx || minPy > maxPy) return;

    const det = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(det) < 1e-9) return;
    const invDet = 1.0 / det;

    for (let py = minPy; py <= maxPy; py++) {
      const cyP = py + 0.5;
      const rowOffset = py * w;
      for (let px = minPx; px <= maxPx; px++) {
        const cxP = px + 0.5;
        const w0 = ((x1 - cxP) * (y2 - cyP) - (y1 - cyP) * (x2 - cxP)) * invDet;
        const w1 = ((x2 - cxP) * (y0 - cyP) - (y2 - cyP) * (x0 - cxP)) * invDet;
        const w2 = 1.0 - w0 - w1;

        if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
          const depth = w0 * z0 + w1 * z1 + w2 * z2;
          const idx = rowOffset + px;
          if (depth > zBuffer[idx]) {
            zBuffer[idx] = depth;
            mask[idx] = 1;
            const rgbIdx = idx * 3;
            rgb[rgbIdx] = colR;
            rgb[rgbIdx + 1] = colG;
            rgb[rgbIdx + 2] = colB;
            const rgbaIdx = idx * 4;
            rgba[rgbaIdx] = colR;
            rgba[rgbaIdx + 1] = colG;
            rgba[rgbaIdx + 2] = colB;
            rgba[rgbaIdx + 3] = 255;
          }
        }
      }
    }
  }

  // 4. Rasterize all front-facing faces of each box
  for (const item of boxItems) {
    const { bx0, bx1, by0, by1, bz0, bz1, baseColor } = item;

    // 6 faces: definition [normal, vertices]
    // Face normals:
    // +X (dir[0] > 0)
    if (dir[0] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, lightDir[0])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx1, by0, bz0);
      const v1 = projectPoint(bx1, by0, bz1);
      const v2 = projectPoint(bx1, by1, bz1);
      const v3 = projectPoint(bx1, by1, bz0);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
    // -X (-dir[0] > 0)
    if (-dir[0] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, -lightDir[0])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx0, by0, bz1);
      const v1 = projectPoint(bx0, by0, bz0);
      const v2 = projectPoint(bx0, by1, bz0);
      const v3 = projectPoint(bx0, by1, bz1);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
    // +Y (dir[1] > 0)
    if (dir[1] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, lightDir[1])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx0, by1, bz0);
      const v1 = projectPoint(bx1, by1, bz0);
      const v2 = projectPoint(bx1, by1, bz1);
      const v3 = projectPoint(bx0, by1, bz1);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
    // -Y (-dir[1] > 0)
    if (-dir[1] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, -lightDir[1])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx0, by0, bz1);
      const v1 = projectPoint(bx1, by0, bz1);
      const v2 = projectPoint(bx1, by0, bz0);
      const v3 = projectPoint(bx0, by0, bz0);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
    // +Z (dir[2] > 0)
    if (dir[2] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, lightDir[2])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx1, by0, bz1);
      const v1 = projectPoint(bx0, by0, bz1);
      const v2 = projectPoint(bx0, by1, bz1);
      const v3 = projectPoint(bx1, by1, bz1);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
    // -Z (-dir[2] > 0)
    if (-dir[2] > 1e-5) {
      const shade = shading
        ? 0.55 + 0.45 * Math.max(0, -lightDir[2])
        : 1.0;
      const cr = Math.min(255, Math.round(baseColor[0] * shade));
      const cg = Math.min(255, Math.round(baseColor[1] * shade));
      const cb = Math.min(255, Math.round(baseColor[2] * shade));
      const v0 = projectPoint(bx0, by0, bz0);
      const v1 = projectPoint(bx1, by0, bz0);
      const v2 = projectPoint(bx1, by1, bz0);
      const v3 = projectPoint(bx0, by1, bz0);
      rasterizeTriangle(v0, v1, v2, cr, cg, cb);
      rasterizeTriangle(v0, v2, v3, cr, cg, cb);
    }
  }

  // 5. Compute tight content bounding box in pixel and normalized coordinates
  let cMinX = Infinity, cMaxX = -Infinity, cMinY = Infinity, cMaxY = -Infinity;
  for (let y = 0; y < h; y++) {
    const rowOffset = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[rowOffset + x]) {
        if (x < cMinX) cMinX = x;
        if (x > cMaxX) cMaxX = x;
        if (y < cMinY) cMinY = y;
        if (y > cMaxY) cMaxY = y;
      }
    }
  }

  const bbox = cMinX === Infinity ? null : {
    minX: cMinX,
    maxX: cMaxX,
    minY: cMinY,
    maxY: cMaxY,
    normX0: +(cMinX / w).toFixed(4),
    normX1: +((cMaxX + 1) / w).toFixed(4),
    normY0: +(cMinY / h).toFixed(4),
    normY1: +((cMaxY + 1) / h).toFixed(4),
    aspect: +((cMaxX - cMinX + 1) / (cMaxY - cMinY + 1)).toFixed(4),
  };

  return {
    mask,
    rgb,
    rgba,
    w,
    h,
    bbox,
    hw,
    hh,
    project: projectPoint,
    projectStuds: proj.projectStuds,
    center,
    u: u_axis,
    v: v_axis,
    bounds,
    projectedBBox: proj.projectedBBox,
  };
}

function computeFastColorGridSim(ma, rgbaA, mb, rgbaB, W, H, ca, cb, scale, grid = 16) {
  if (!rgbaA || !rgbaB || !ca || !cb) return null;
  const ba = maskBBox(ma, W, H);
  const tb = new Uint8Array(W * H);
  const tRgba = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const qx = Math.round(cb.x + (x - ca.x) / scale);
      const qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx >= 0 && qx < W && qy >= 0 && qy < H && mb[qy * W + qx]) {
        const di = y * W + x;
        const si = qy * W + qx;
        tb[di] = 1;
        tRgba[di * 4] = rgbaB[si * 4];
        tRgba[di * 4 + 1] = rgbaB[si * 4 + 1];
        tRgba[di * 4 + 2] = rgbaB[si * 4 + 2];
        tRgba[di * 4 + 3] = 255;
      }
    }
  }
  const bb2 = maskBBox(tb, W, H);
  if (!ba || !bb2) return 0;
  const minX = Math.min(ba.minX, bb2.minX);
  const minY = Math.min(ba.minY, bb2.minY);
  const spanX = Math.max(ba.maxX, bb2.maxX) - minX + 1;
  const spanY = Math.max(ba.maxY, bb2.maxY) - minY + 1;

  const bucketOf = (buf, idx4) => ((buf[idx4] >> 6) << 4) | ((buf[idx4 + 1] >> 6) << 2) | (buf[idx4 + 2] >> 6);
  const votesA = new Int32Array(64);
  const votesB = new Int32Array(64);
  let match = 0, total = 0;

  for (let gy = 0; gy < grid; gy++) {
    const y0 = minY + Math.floor(gy * spanY / grid);
    const y1 = Math.max(y0 + 1, minY + Math.floor((gy + 1) * spanY / grid));
    for (let gx = 0; gx < grid; gx++) {
      const x0 = minX + Math.floor(gx * spanX / grid);
      const x1 = Math.max(x0 + 1, minX + Math.floor((gx + 1) * spanX / grid));
      votesA.fill(0);
      votesB.fill(0);
      for (let y = y0; y < y1 && y < H; y++) {
        for (let x = x0; x < x1 && x < W; x++) {
          const i = y * W + x;
          if (ma[i]) votesA[bucketOf(rgbaA, i * 4)]++;
          if (tb[i]) votesB[bucketOf(tRgba, i * 4)]++;
        }
      }
      let bestA = -1, cntA = 0, bestB = -1, cntB = 0;
      for (let k = 0; k < 64; k++) {
        if (votesA[k] > cntA) { cntA = votesA[k]; bestA = k; }
        if (votesB[k] > cntB) { cntB = votesB[k]; bestB = k; }
      }
      if (bestA < 0 && bestB < 0) continue;
      total++;
      if (bestA >= 0 && bestA === bestB) match++;
    }
  }
  return total ? match / total : 0;
}

function padRgbaLocal(rgba, w, h, W, H) {
  if (!rgba) return null;
  if (w === W && h === H) return rgba;
  const stride = rgba.length === w * h * 4 ? 4 : 3;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * stride;
      const di = (y * W + x) * 4;
      out[di] = rgba[si];
      out[di + 1] = rgba[si + 1];
      out[di + 2] = rgba[si + 2];
      out[di + 3] = stride === 4 ? rgba[si + 3] : 255;
    }
  }
  return out;
}

function rotateMaskAndRgbaLocal(mask, rgba, w, h, deg) {
  const k = ((Math.round(deg / 90) % 4) + 4) % 4;
  if (k === 0) return { mask, rgba, w, h };
  const [nw, nh] = k % 2 ? [h, w] : [w, h];
  const nmask = new Uint8Array(nw * nh);
  const nrgba = rgba ? new Uint8Array(nw * nh * 4) : null;
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let sx, sy;
      if (k === 1) { sx = y; sy = h - 1 - x; }
      else if (k === 2) { sx = w - 1 - x; sy = h - 1 - y; }
      else { sx = w - 1 - y; sy = x; }
      const si = sy * w + sx;
      const di = y * nw + x;
      nmask[di] = mask[si];
      if (nrgba && rgba) {
        nrgba[di * 4] = rgba[si * 4];
        nrgba[di * 4 + 1] = rgba[si * 4 + 1];
        nrgba[di * 4 + 2] = rgba[si * 4 + 2];
        nrgba[di * 4 + 3] = rgba[si * 4 + 3];
      }
    }
  }
  return { mask: nmask, rgba: nrgba, w: nw, h: nh };
}

function resamplePhotoMaskForCpu(A, tw, th) {
  const sw = A.w, sh = A.h;
  if (sw === tw && sh === th) {
    return {
      mask: A.mask,
      rgba: A.rgba || null,
      w: sw,
      h: sh,
      hist: A.hist || (A.rgba ? rgbHistogram(A.rgba, sw, sh, A.mask) : null),
    };
  }
  const mask = new Uint8Array(tw * th);
  const rgba = A.rgba ? new Uint8Array(tw * th * 4) : null;
  const stride = A.rgba && A.rgba.length === sw * sh * 4 ? 4 : 3;
  for (let y = 0; y < th; y++) {
    const sy = Math.min(sh - 1, Math.floor((y + 0.5) * sh / th));
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(sw - 1, Math.floor((x + 0.5) * sw / tw));
      const si = sy * sw + sx;
      const di = y * tw + x;
      mask[di] = A.mask[si] ? 1 : 0;
      if (rgba && A.rgba) {
        rgba[di * 4] = A.rgba[si * stride];
        rgba[di * 4 + 1] = A.rgba[si * stride + 1];
        rgba[di * 4 + 2] = A.rgba[si * stride + 2];
        rgba[di * 4 + 3] = stride === 4 ? A.rgba[si * stride + 3] : 255;
      }
    }
  }
  const hist = rgba ? rgbHistogram(rgba, tw, th, mask) : (A.hist || null);
  return { mask, rgba, w: tw, h: th, hist };
}

export function scorePreparedMasksCpu(A, proj, opts = {}) {
  if (!A?.mask || !proj?.mask) {
    return {
      silhouetteIoU: 0,
      silhouetteIoURaw: 0,
      bboxAspectSim: 0,
      aspectSim: 0,
      colorSim: 0,
      structureSim: 0,
      positionSim: 0,
      peripheralIoU: 0,
      fastScore: 0,
      jointScore: 0,
      score: 0,
      scale: 1,
    };
  }

  const B = proj;
  const W = Math.max(A.w, B.w);
  const H = Math.max(A.h, B.h);

  const ma = (A.w === W && A.h === H) ? A.mask : padMaskLocal(A.mask, A.w, A.h, W, H);
  const mb = (B.w === W && B.h === H) ? B.mask : padMaskLocal(B.mask, B.w, B.h, W, H);

  const ca = maskCentroid(ma, W, H);
  const cb = maskCentroid(mb, W, H);

  let areaA = 0, areaB = 0;
  for (let i = 0; i < ma.length; i++) {
    if (ma[i]) areaA++;
    if (mb[i]) areaB++;
  }

  if (!ca || !cb || areaA === 0 || areaB === 0) {
    return {
      silhouetteIoU: 0,
      silhouetteIoURaw: 0,
      bboxAspectSim: 0,
      aspectSim: 0,
      colorSim: 0,
      structureSim: 0,
      positionSim: 0,
      peripheralIoU: 0,
      fastScore: 0,
      jointScore: 0,
      score: 0,
      scale: 1,
    };
  }

  const rawScale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));
  const silhouetteIoURaw = shiftedIoU(ma, mb, W, H, Math.round(ca.x - cb.x), Math.round(ca.y - cb.y));
  const silhouetteIoU = scaledShiftedIoU(ma, mb, W, H, ca, cb, rawScale);

  const aspA = maskAspect(A.mask, A.w, A.h);
  const aspB = maskAspect(B.mask, B.w, B.h);
  const bboxAspectSim = aspectSim(aspA, aspB);

  let colorSim = 0;
  const aHist = A.hist || (A.rgba ? rgbHistogram(A.rgba, A.w, A.h, A.mask) : null);
  if (aHist && B.rgba) {
    const bHist = rgbHistogram(B.rgba, B.w, B.h, B.mask);
    colorSim = cosineSim(aHist, bHist);
  }

  const pos = computePositionMetrics(ma, mb, W, H, ca, cb, rawScale, { grid: 16 });
  let colorGridSim = pos.positionSim;
  if (!opts.skipColorGrid && A.rgba && B.rgba) {
    const ra = padRgbaLocal(A.rgba, A.w, A.h, W, H);
    const rb = padRgbaLocal(B.rgba, B.w, B.h, W, H);
    const cg = computeFastColorGridSim(ma, ra, mb, rb, W, H, ca, cb, rawScale, 16);
    if (cg != null) colorGridSim = cg;
  }

  const structureSim = opts.structureMode === 'colorGrid'
    ? colorGridSim
    : (0.75 * pos.positionSim + 0.25 * colorGridSim);

  const jScore = jointScore({
    silhouetteIoU,
    silhouetteIoURaw,
    bboxAspectSim,
    colorSim,
    structureSim,
  });

  return {
    silhouetteIoU: +silhouetteIoU.toFixed(4),
    silhouetteIoURaw: +silhouetteIoURaw.toFixed(4),
    bboxAspectSim: +bboxAspectSim.toFixed(4),
    aspectSim: +bboxAspectSim.toFixed(4),
    colorSim: +colorSim.toFixed(4),
    structureSim: +structureSim.toFixed(4),
    positionSim: +pos.positionSim.toFixed(4),
    peripheralIoU: +pos.peripheralIoU.toFixed(4),
    fastScore: +jScore.toFixed(4),
    jointScore: +jScore.toFixed(4),
    score: +jScore.toFixed(4),
    scale: +rawScale.toFixed(4),
  };
}

/**
 * Rapidly scores a CPU orthographic projection of the model against a photo mask.
 * Matches diff.js JOINT_W formula strictly:
 *   0.45 * silhouetteIoU + 0.18 * silhouetteIoURaw + 0.22 * structureSim + 0.10 * bboxAspectSim + 0.05 * colorSim
 *
 * @param {object} photoMaskInfo - From extractPhotoMask or { mask, w, h, rgba?, hist? }
 * @param {object} model - Model object
 * @param {object} catalog - Catalog object
 * @param {object} opts - { az, el, roll, w, h, pad }
 */
export function scoreCpuProjection(photoMaskInfo, model, catalog, opts = {}) {
  const az = opts.az ?? photoMaskInfo?.azimuth ?? 0;
  const el = opts.el ?? photoMaskInfo?.elevation ?? 0;
  const roll = opts.roll ?? photoMaskInfo?.roll ?? 0;
  const w = opts.w ?? photoMaskInfo?.w ?? 160;
  const h = opts.h ?? photoMaskInfo?.h ?? 160;
  const pad = opts.pad ?? 0.08;

  const proj = projectModelBoxesOrtho(model, catalog, { az, el, roll, w, h, pad });
  const metrics = scorePreparedMasksCpu(photoMaskInfo, proj, opts);
  return { ...metrics, proj };
}

/**
 * Evaluates 480 pose combinations (24 az x 5 el x 4 roll) on CPU using rotated A-side masks
 * for sub-second candidate ranking before Playwright refinement.
 */
export function preFilterPosesCpu(photoMaskInfo, model, catalog, opts = {}) {
  const w = opts.width ?? opts.w ?? 96;
  const h = opts.height ?? opts.h ?? 96;
  const els = opts.elevations ?? [-10, 0, 15, 30, 45];
  const azStep = opts.azStep ?? 15;
  const rolls = opts.rolls ?? [0, 90, 180, 270];
  const pad = opts.pad ?? 0.08;
  const maxCandidates = opts.maxCandidates ?? 20000;
  const t0 = Date.now();

  if (typeof azStep !== 'number' || !Number.isFinite(azStep) || azStep <= 0) {
    throw new RangeError(`preFilterPosesCpu: azStep 必须是大于 0 的有限数字（收到 ${azStep}）`);
  }
  if (opts.elStep != null && (typeof opts.elStep !== 'number' || !Number.isFinite(opts.elStep) || opts.elStep <= 0)) {
    throw new RangeError(`preFilterPosesCpu: elStep 必须是大于 0 的有限数字（收到 ${opts.elStep}）`);
  }
  if (!Array.isArray(els) || els.some((el) => typeof el !== 'number' || !Number.isFinite(el))) {
    throw new TypeError('preFilterPosesCpu: elevations 必须是有限数字数组');
  }
  if (!Array.isArray(rolls) || rolls.some((r) => typeof r !== 'number' || !Number.isFinite(r))) {
    throw new TypeError('preFilterPosesCpu: rolls 必须是有限数字数组');
  }
  if (typeof maxCandidates !== 'number' || !Number.isFinite(maxCandidates) || maxCandidates <= 0) {
    throw new RangeError(`preFilterPosesCpu: maxCandidates 必须是大于 0 的有限数字（收到 ${maxCandidates}）`);
  }

  const azCount = Math.floor((360 - 1e-12) / azStep) + 1;
  const totalCandidates = els.length * azCount * rolls.length;
  if (!Number.isFinite(azCount) || azCount > maxCandidates || totalCandidates > maxCandidates) {
    throw new RangeError(
      `preFilterPosesCpu: 候选姿态数过多（azStep=${azStep}, azCount=${azCount}, total=${totalCandidates} > maxCandidates=${maxCandidates}）`,
    );
  }

  if (!photoMaskInfo?.mask) return { candidates: [], topPoses: [], durationMs: 0 };

  const baseA = resamplePhotoMaskForCpu(photoMaskInfo, w, h);
  // Pre-rotate A by inverse roll (-roll) once per roll angle instead of rotating 120 projections 4 times.
  const rotatedAByRoll = rolls.map((roll) => {
    const invDeg = (360 - (roll % 360)) % 360;
    const rot = rotateMaskAndRgbaLocal(baseA.mask, baseA.rgba, w, h, invDeg);
    return {
      roll,
      prepared: { ...rot, hist: baseA.hist },
    };
  });

  const candidates = [];
  for (const el of els) {
    for (let ai = 0; ai < azCount; ai++) {
      const az = ai * azStep;
      const proj = projectModelBoxesOrtho(model, catalog, { az, el, roll: 0, w, h, pad });
      for (const { roll, prepared } of rotatedAByRoll) {
        const m = scorePreparedMasksCpu(prepared, proj, { skipColorGrid: true });
        candidates.push({
          az,
          el,
          roll,
          iou: m.silhouetteIoU,
          silhouetteIoU: m.silhouetteIoU,
          silhouetteIoURaw: m.silhouetteIoURaw,
          bboxAspectSim: m.bboxAspectSim,
          colorSim: m.colorSim,
          structureSim: m.structureSim,
          positionSim: m.positionSim,
          peripheralIoU: m.peripheralIoU,
          jointScore: m.jointScore,
          score: m.jointScore,
          method: 'cpu-approx',
        });
      }
    }
  }

  candidates.sort((a, b) => (b.jointScore - a.jointScore) || (b.silhouetteIoU - a.silhouetteIoU));
  return {
    candidates,
    top: candidates.slice(0, opts.topK ?? 8),
    durationMs: Date.now() - t0,
  };
}
