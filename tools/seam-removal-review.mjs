/**
 * @fileoverview Phase 18-E2 —— 重新铺砖时旧缝消失（`gone` 组）的独立视觉证据审查。
 *
 * ── 定位与接口 ──────────────────────────────────────────────────────────────
 * 同步纯函数 `reviewRemovedSeams({ model, candidate, grid, catalog, inspection })`：
 *   · 仅审阅 `inspection.groups` 中的 `change === 'gone'` 组（`new` 组交由其他模块）；
 *     若 `inspection` 合法且仅有 `new` 组、无 `gone` 组，返回
 *     `{ valid: true, score: 1, reason: 'no-removed-seams' }`。
 *   · 每条独立消失缝须各自满足：
 *       1. 零可靠反证：任何视角/外露面上一旦测出旧缝仍存在，立即否决；
 *       2. 清晰连续无缝：至少 2 个不同 `photoId` 且归一化 `|dot(dir1, dir2)| <= 0.9`
 *          的有效视角内，`measureSeamProfile` 实测连续平坦（`flat` 且达标）；
 *       3. 同一局部存在辨别能力的独立正对照（三层保守判定）：
 *            (a) 同向同面邻近已知不变同色真缝在同视角被 `measureSeamProfile` 检出为 `seam`；
 *                若同向同面邻近已知真缝可测却全部测平，则判定该视角在此处缺乏辨缝能力，
 *                拒绝退化到低频结构对照；
 *            (b) 邻近同面正交/层间已知不变同色真缝在同视角被检出为 `seam`；
 *            (c) 覆盖该旧缝的新件同一可见外露共面区域内，严格掩膜内部存在空间连贯的局部结构
 *                （非纯色、非随机噪声、非掩膜边缘、不跨层借纹理）。
 *   · 不允许跨组凑票；通过分取最弱组证据，拒绝一律 `score: 0` 并给出可解释 `reason`。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 * 同步、纯函数、不改入参、不读文件、无随机、无全局可变状态、兼容原型继承的 `view`、工作量有上限。
 */
import { PLATE } from '../src/core/core.js';
import { needsExactBoxCheck } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { seamMeasurement } from '../src/core/convert/choices/boundary-evidence.js';
import { measureSeamProfile } from './seam-profile.mjs';

const { partCells, ownership, seamDiff, groupSeams, seamFaces } = seamMeasurement;

// ───────────────────────── 物理与预算常量 ─────────────────────────
const MAX_NEW_UNITS = 96;
const MAX_GONE_UNITS = 48;
const WORK_BUDGET = 160000;
const PROFILE_WORK_COST = 240;

const MIN_VIEW_DIM = 8;
const MIN_ALPHA = 250;
const MIN_FACING = 0.35;
const NONCOLLINEAR_COS = 0.9;
const DIR_MATCH_COS = 0.999;
const RAY_STEP = 0.25;
const RAY_OFFSET = 0.06;

const MIN_FLAT_SCORE = 0.25;
const MIN_FLAT_UNIT_RATIO = 0.75;
const CONTROL_SEAM_MIN_SCORE = 0.50;
const LOCAL_RADIUS_STUDS = 3;
const LOCAL_RADIUS_PLATES = 3;
const MAX_CONTROL_PROBES = 12;
const LOCAL_STRUCTURE_MIN_DE = 2.5;
const LOCAL_STRUCTURE_SNR = 2.0;

const VALID_CHANGES = new Set(['new', 'gone']);
const VALID_OBS_STATES = new Set(['strong', 'flat', 'unclear', 'unusable']);
const NON_SEAM_UNCLEAR_REASONS = new Set([
  'bright-line', 'color-step', 'gradient-or-shadow', 'adjacent-line', 'offset-out-of-range',
]);
const FACE_NORMALS = Object.freeze({
  top: [0, 1, 0],
  'side-z-': [0, 0, -1],
  'side-z+': [0, 0, 1],
  'side-x-': [-1, 0, 0],
  'side-x+': [1, 0, 0],
});
const FAIL_PRIORITY = [
  'removed-seam-still-present',
  'unobserved-gone-seam',
  'not-flat-surface',
  'no-positive-control',
  'single-view-evidence',
  'collinear-views',
];

const SRGB_TO_LINEAR_LUT = Object.freeze(
  Array.from({ length: 256 }, (_, i) => {
    const v = i / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }),
);

// ───────────────────────── 基础数学与输出工具 ─────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const cellKey = (x, y, z) => `${x},${y},${z}`;
const unitKey = (u) => `${u.axis}|${u.plane}|${u.x},${u.y},${u.z}`;
const fin = (v) => typeof v === 'number' && Number.isFinite(v);

function cleanNum(v, digits = 4) {
  if (!Number.isFinite(v)) return 0;
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function fail(reason, details) {
  return details ? { valid: false, score: 0, reason, details } : { valid: false, score: 0, reason };
}

function normalizeDir(dir) {
  if (!dir || (!Array.isArray(dir) && !ArrayBuffer.isView(dir)) || dir.length < 3) return null;
  const x = dir[0], y = dir[1], z = dir[2];
  if (!fin(x) || !fin(y) || !fin(z)) return null;
  const n = Math.hypot(x, y, z);
  if (!(n > 1e-9)) return null;
  return [x / n, y / n, z / n];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function isVec2(v) {
  return Boolean(v) && (Array.isArray(v) || ArrayBuffer.isView(v))
    && v.length === 2 && fin(v[0]) && fin(v[1]);
}

function frameOk(frame) {
  if (!frame || typeof frame !== 'object') return false;
  if (!isVec2(frame.p0) || !isVec2(frame.p1) || !isVec2(frame.cross)) return false;
  return Math.hypot(frame.cross[0], frame.cross[1]) > 1e-9;
}

function deltaE(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function median(values) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) * 0.5;
}

function medianLab(labs) {
  return [
    median(labs.map((c) => c[0])),
    median(labs.map((c) => c[1])),
    median(labs.map((c) => c[2])),
  ];
}

function srgbToLinear(c) {
  if (Number.isInteger(c) && c >= 0 && c <= 255) return SRGB_TO_LINEAR_LUT[c];
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearRgbToLab(lr, lg, lb) {
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

// ───────────────────────── 输入与视图校验 ─────────────────────────

function changedParts(model, ids) {
  if (!Array.isArray(model?.parts) || !Array.isArray(ids) || !ids.length
    || ids.some((id) => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return null;
  const byId = new Map();
  for (const part of model.parts) {
    if (!part || typeof part !== 'object' || typeof part.id !== 'string' || !part.id.trim() || byId.has(part.id)) {
      return null;
    }
    byId.set(part.id, part);
  }
  if (!ids.every((id) => byId.has(id))) return null;
  return ids.map((id) => byId.get(id));
}

function isPlainPart(part, catalog) {
  if (!part || typeof part.part !== 'string') return false;
  const def = catalog.parts[part.part];
  const shape = def && readPartShape(part.part, def);
  if (!shape || !['brick', 'plate'].includes(shape.kind) || shape.h !== def.h
    || needsExactBoxCheck(def) || def.offGrid || def.occupies === false) return false;
  const caps = shape.capabilities ?? {};
  return !(caps.sideStuds || caps.bars || caps.clips || caps.wedge || caps.jumper || caps.chiral)
    && Array.isArray(part.at) && part.at.length === 3 && part.at.every(Number.isSafeInteger)
    && fin(Number(part.rot ?? 0)) && Number.isInteger((part.rot ?? 0) / 90) && fin(Number(part.color))
    && (part.up ?? '+y') === '+y' && !part.snot && !part.mount && !part.subassembly;
}

/** 兼容原型继承：直接读属性，不拷贝不校验 hasOwn。 */
function isValidView(view) {
  if (!view || typeof view !== 'object') return false;
  const { photoId, w, h, mask, colorImg, cam } = view;
  if (typeof photoId !== 'string' || !photoId.trim()) return false;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN_VIEW_DIM || h < MIN_VIEW_DIM) return false;
  if (!mask || typeof mask !== 'object' || mask.length !== w * h) return false;
  if (!colorImg || typeof colorImg !== 'object'
    || (colorImg.length !== w * h * 3 && colorImg.length !== w * h * 4)) return false;
  return normalizeDir(cam?.dir) !== null;
}

function collectViews(grid) {
  const views = new Map();
  for (const view of grid.colorViews) {
    if (!isValidView(view)) continue;
    const pid = view.photoId;
    if (!views.has(pid)) views.set(pid, view);
  }
  return views;
}

// ───────────────────────── 像素取样与射线遮挡 ─────────────────────────

function sampleInteriorLab(view, u, v, budget) {
  if (!fin(u) || !fin(v)) return null;
  const { w, h, mask, colorImg } = view;
  const stride = colorImg.length === w * h * 4 ? 4 : 3;
  const x0 = Math.floor(u), y0 = Math.floor(v);
  const fx = u - x0, fy = v - y0;
  const weights = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x0 + 1, y0, fx * (1 - fy)],
    [x0, y0 + 1, (1 - fx) * fy],
    [x0 + 1, y0 + 1, fx * fy],
  ];
  let lr = 0, lg = 0, lb = 0, wSum = 0;
  for (let i = 0; i < 4; i++) {
    const [px, py, wt] = weights[i];
    if (wt <= 1e-6) continue;
    if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
    const p = py * w + px;
    if (!(mask[p] > 0) || !(mask[p - 1] > 0) || !(mask[p + 1] > 0)
      || !(mask[p - w] > 0) || !(mask[p + w] > 0)) return null;
    const idx = p * stride;
    const r = colorImg[idx], g = colorImg[idx + 1], b = colorImg[idx + 2];
    if (!fin(r) || !fin(g) || !fin(b) || r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) return null;
    if (stride === 4) {
      const a = colorImg[idx + 3];
      if (!fin(a) || a < MIN_ALPHA || a > 255) return null;
    }
    lr += srgbToLinear(r) * wt;
    lg += srgbToLinear(g) * wt;
    lb += srgbToLinear(b) * wt;
    wSum += wt;
  }
  budget.work += 1;
  return wSum > 0 ? linearRgbToLab(lr / wSum, lg / wSum, lb / wSum) : null;
}

function isOccluded(point, normal, dir, solid, grid, budget) {
  const ox = point[0] + normal[0] * RAY_OFFSET;
  const oy = point[1] + normal[1] * RAY_OFFSET;
  const oz = point[2] + normal[2] * RAY_OFFSET;
  const maxSteps = Math.ceil((grid.xStuds + grid.yPlates * PLATE + grid.zStuds) / RAY_STEP) + 4;
  for (let k = 0; k <= maxSteps; k++) {
    const cx = Math.floor(ox + dir[0] * RAY_STEP * k);
    const cy = Math.floor((oy + dir[1] * RAY_STEP * k) / PLATE);
    const cz = Math.floor(oz + dir[2] * RAY_STEP * k);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= grid.xStuds || cy >= grid.yPlates || cz >= grid.zStuds) return false;
    budget.work += 1;
    if (solid(cx, cy, cz)) return true;
  }
  return false;
}

function facePixelFrame(grid, view, face, solid, budget) {
  if (budget.work > WORK_BUDGET) return null;
  const dir = normalizeDir(view.cam?.dir);
  if (!dir) return null;
  const { from, along, cross, normal } = face;
  if (!(dot3(normal, dir) >= MIN_FACING)) return null;
  for (const t of [0.2, 0.5, 0.8]) {
    const q = [from[0] + along[0] * t, from[1] + along[1] * t, from[2] + along[2] * t];
    if (isOccluded(q, normal, dir, solid, grid, budget) || budget.work > WORK_BUDGET) return null;
  }
  const project = (t, s) => {
    const pt = grid.projectVoxelToView(
      from[0] + along[0] * t + cross[0] * s,
      from[1] + along[1] * t + cross[1] * s,
      from[2] + along[2] * t + cross[2] * s,
      view, (n) => n,
    );
    return isVec2(pt) ? [pt[0], pt[1]] : null;
  };
  const p0 = project(0, 0), p1 = project(1, 0), a = project(0.5, -0.5), b = project(0.5, 0.5);
  if (!p0 || !p1 || !a || !b) return null;
  const du = b[0] - a[0], dv = b[1] - a[1];
  const area = (p1[0] - p0[0]) * dv - (p1[1] - p0[1]) * du;
  if (!fin(area) || Math.abs(area) <= 1e-9) return null;
  return { p0, p1, cross: [du, dv] };
}

/** 针对旧测为 strong 但宽剖面不可用（如贴近掩膜边缘）时的窄暗谷兜底反证核查。 */
function narrowDarkFallback(view, frame, budget) {
  const ax = frame.p1[0] - frame.p0[0], ay = frame.p1[1] - frame.p0[1];
  const crossLen = Math.hypot(frame.cross[0], frame.cross[1]);
  if (!(Math.hypot(ax, ay) >= 6) || !(crossLen >= 10)) return false;
  const ux = frame.cross[0] / crossLen, uy = frame.cross[1] / crossLen;
  const dips = [], flankSteps = [];
  for (const t of [0.25, 0.4, 0.5, 0.6, 0.75]) {
    const cu = frame.p0[0] + ax * t, cv = frame.p0[1] + ay * t;
    const c = sampleInteriorLab(view, cu, cv, budget);
    const l = sampleInteriorLab(view, cu - ux * 3, cv - uy * 3, budget);
    const r = sampleInteriorLab(view, cu + ux * 3, cv + uy * 3, budget);
    if (!c || !l || !r) continue;
    dips.push(Math.min(l[0] - c[0], r[0] - c[0]));
    flankSteps.push(deltaE(l, r));
  }
  return dips.length >= 3 && median(dips) >= 4.0 && median(flankSteps) <= 8.5;
}

// ───────────────────────── 局部已知真缝与局部结构正对照 ─────────────────────────

/** 仅在消失缝集合的局部包围盒内构建普通件占据表，保证大模型下开销有界。 */
function buildLocalOccupancy(parts, catalog, grid, region) {
  const occ = new Map();
  for (const part of parts) {
    if (!isPlainPart(part, catalog)) continue;
    const def = catalog.parts[part.part];
    const [sx, sz] = (part.rot ?? 0) % 180 ? [def.size[1], def.size[0]] : [def.size[0], def.size[1]];
    const [x0, y0, z0] = part.at;
    const x1 = x0 + sx, y1 = y0 + def.h, z1 = z0 + sz;
    if (x1 <= region.x0 || x0 >= region.x1 || y1 <= region.y0 || y0 >= region.y1
      || z1 <= region.z0 || z0 >= region.z1) continue;
    const cells = partCells(part, def, grid);
    if (!cells) continue;
    const info = { id: part.id, color: Number(part.color), x0, x1, y0, y1, z0, z1 };
    for (const [x, y, z] of cells) {
      if (x < region.x0 || x >= region.x1 || y < region.y0 || y >= region.y1
        || z < region.z0 || z >= region.z1) continue;
      const key = cellKey(x, y, z);
      occ.set(key, occ.has(key) ? null : info);
    }
  }
  return occ;
}

function groupBounds(units) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const u of units) {
    const ux1 = u.x + (u.axis === 'x' ? 2 : 1);
    const uz1 = u.z + (u.axis === 'z' ? 2 : 1);
    if (u.x < x0) x0 = u.x;
    if (ux1 > x1) x1 = ux1;
    if (u.y < y0) y0 = u.y;
    if (u.y + 1 > y1) y1 = u.y + 1;
    if (u.z < z0) z0 = u.z;
    if (uz1 > z1) z1 = uz1;
  }
  return { x0, x1, y0, y1, z0, z1 };
}

/** 枚举与消失缝同局部的已知不变同色真缝（分平行与正交两类，按距离排序）。 */
function collectLocalInLayerControls(group, bounds, modelOcc, candOcc, grid, targetColor) {
  const parallel = [], perpendicular = [];
  const xStart = Math.max(0, bounds.x0 - LOCAL_RADIUS_STUDS);
  const xEnd = Math.min(grid.xStuds - 1, bounds.x1 + LOCAL_RADIUS_STUDS);
  const yStart = Math.max(0, bounds.y0 - LOCAL_RADIUS_PLATES);
  const yEnd = Math.min(grid.yPlates - 1, bounds.y1 + LOCAL_RADIUS_PLATES);
  const zStart = Math.max(0, bounds.z0 - LOCAL_RADIUS_STUDS);
  const zEnd = Math.min(grid.zStuds - 1, bounds.z1 + LOCAL_RADIUS_STUDS);
  const cy = (bounds.y0 + bounds.y1 - 1) * 0.5;
  const cx = (bounds.x0 + bounds.x1 - 1) * 0.5;
  const cz = (bounds.z0 + bounds.z1 - 1) * 0.5;

  for (let y = yStart; y <= yEnd; y++) {
    for (let z = zStart; z <= zEnd; z++) {
      for (let x = xStart; x <= xEnd; x++) {
        const kA = cellKey(x, y, z);
        const mA = modelOcc.get(kA), cA = candOcc.get(kA);
        if (!mA || !cA) continue;
        for (const axis of ['x', 'z']) {
          const nx = x + (axis === 'x' ? 1 : 0), nz = z + (axis === 'z' ? 1 : 0);
          if (nx >= grid.xStuds || nz >= grid.zStuds) continue;
          const kB = cellKey(nx, y, nz);
          const mB = modelOcc.get(kB), cB = candOcc.get(kB);
          if (!mB || !cB || mA.id === mB.id || cA.id === cB.id) continue;
          if (mA.color !== mB.color || cA.color !== cB.color) continue;
          const plane = axis === 'x' ? x + 1 : z + 1;
          const unit = { axis, plane, x, y, z };
          const sameColorBonus = mA.color === targetColor ? 0 : 100;
          if (axis === group.axis) {
            const pDist = Math.abs(plane - group.plane);
            if (pDist > LOCAL_RADIUS_STUDS) continue;
            const oDist = axis === 'x' ? Math.abs(z - cz) : Math.abs(x - cx);
            if (oDist > LOCAL_RADIUS_STUDS) continue;
            parallel.push({ unit, dist: sameColorBonus + pDist * 4 + Math.abs(y - cy) * 2 + oDist });
          } else {
            const dist = Math.abs(x - cx) + Math.abs(z - cz) + Math.abs(y - cy);
            if (dist > LOCAL_RADIUS_STUDS * 2) continue;
            perpendicular.push({ unit, dist: sameColorBonus + dist });
          }
        }
      }
    }
  }
  const cmp = (a, b) => a.dist - b.dist || a.unit.y - b.unit.y || a.unit.z - b.unit.z || a.unit.x - b.unit.x;
  parallel.sort(cmp);
  perpendicular.sort(cmp);
  return { parallel, perpendicular };
}

/** 枚举与消失缝同侧面的邻近层间水平已知同色真缝。 */
function collectInterlayerControls(bounds, faceNames, modelOcc, candOcc, solid, grid, targetColor) {
  const out = [];
  const sideFaces = faceNames.filter((f) => f !== 'top');
  if (!sideFaces.length) return out;
  const yPlanes = [...new Set([bounds.y0, bounds.y1])].filter((yp) => yp > 0 && yp < grid.yPlates);
  const xStart = Math.max(0, bounds.x0 - 2), xEnd = Math.min(grid.xStuds - 1, bounds.x1 + 1);
  const zStart = Math.max(0, bounds.z0 - 2), zEnd = Math.min(grid.zStuds - 1, bounds.z1 + 1);
  const cx = (bounds.x0 + bounds.x1 - 1) * 0.5, cz = (bounds.z0 + bounds.z1 - 1) * 0.5;

  for (const faceName of sideFaces) {
    const normal = FACE_NORMALS[faceName];
    for (const yp of yPlanes) {
      for (let z = zStart; z <= zEnd; z++) {
        for (let x = xStart; x <= xEnd; x++) {
          const kLo = cellKey(x, yp - 1, z), kHi = cellKey(x, yp, z);
          const mLo = modelOcc.get(kLo), mHi = modelOcc.get(kHi);
          const cLo = candOcc.get(kLo), cHi = candOcc.get(kHi);
          if (!mLo || !mHi || !cLo || !cHi) continue;
          if (mLo.id === mHi.id || cLo.id === cHi.id) continue;
          if (mLo.color !== mHi.color || cLo.color !== cHi.color) continue;
          if (solid(x + normal[0], yp - 1, z + normal[2]) || solid(x + normal[0], yp, z + normal[2])) continue;
          const hSpan = Math.min(mLo.y1 - mLo.y0, mHi.y1 - mHi.y0);
          if (hSpan < 1) continue;
          const yWorld = yp * PLATE;
          const from = faceName === 'side-z+' ? [x, yWorld, z + 1]
            : faceName === 'side-z-' ? [x, yWorld, z]
              : faceName === 'side-x+' ? [x + 1, yWorld, z]
                : [x, yWorld, z];
          const along = faceName.startsWith('side-z') ? [1, 0, 0] : [0, 0, 1];
          const face = { face: faceName, normal, from, along, cross: [0, hSpan * PLATE, 0] };
          const sameColorBonus = mLo.color === targetColor ? 0 : 100;
          out.push({ face, dist: sameColorBonus + Math.abs(x - cx) + Math.abs(z - cz) });
        }
      }
    }
  }
  out.sort((a, b) => a.dist - b.dist);
  return out;
}

/**
 * 邻近有信息的局部结构正对照（Control C）：
 * 仅在覆盖该旧缝的新件（`added`）的同一可见外露共面内采样 5×5 网格，
 * 要求严格掩膜内部、空间连贯起伏显著（2×2 象限中位差或中心/外环中位差）且压过噪声。
 */
function measureLocalStructureControl(grid, view, flatHits, candOcc, solid, budget) {
  const dir = normalizeDir(view.cam?.dir);
  if (!dir) return null;
  let best = null;
  const tested = new Set();

  for (const hit of flatHits) {
    const faceName = hit.obs.face;
    const normal = FACE_NORMALS[faceName];
    if (!normal || !(dot3(normal, dir) >= MIN_FACING)) continue;
    const u = hit.obs.unit;
    const info = candOcc.get(cellKey(u.x, u.y, u.z));
    if (!info) continue;
    const patchKey = `${info.id}|${faceName}`;
    if (tested.has(patchKey)) continue;
    tested.add(patchKey);

    // 仅取该件在同一外露共面上的可见格范围，限制在旧缝 ±2 格局部内
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    const visibleCells = new Set();
    const xLo = Math.max(info.x0, u.x - 2), xHi = Math.min(info.x1, u.x + 3);
    const yLo = Math.max(info.y0, u.y - 2), yHi = Math.min(info.y1, u.y + 3);
    const zLo = Math.max(info.z0, u.z - 2), zHi = Math.min(info.z1, u.z + 3);

    const recordCell = (cx, cy, cz, aCoord, bCoord, worldCenter) => {
      if (solid(cx + normal[0], cy + normal[1], cz + normal[2])) return;
      if (isOccluded(worldCenter, normal, dir, solid, grid, budget)) return;
      visibleCells.add(`${aCoord},${bCoord}`);
      if (aCoord < u0) u0 = aCoord;
      if (aCoord + 1 > u1) u1 = aCoord + 1;
      if (bCoord < v0) v0 = bCoord;
      if (bCoord + 1 > v1) v1 = bCoord + 1;
    };

    if (faceName === 'top') {
      const y = info.y1 - 1;
      for (let z = zLo; z < zHi; z++) {
        for (let x = xLo; x < xHi; x++) {
          recordCell(x, y, z, x, z, [x + 0.5, info.y1 * PLATE, z + 0.5]);
        }
      }
    } else if (faceName === 'side-z+' || faceName === 'side-z-') {
      const z = faceName === 'side-z+' ? info.z1 - 1 : info.z0;
      const zw = faceName === 'side-z+' ? info.z1 : info.z0;
      for (let y = yLo; y < yHi; y++) {
        for (let x = xLo; x < xHi; x++) {
          recordCell(x, y, z, x, y, [x + 0.5, (y + 0.5) * PLATE, zw]);
        }
      }
    } else {
      const x = faceName === 'side-x+' ? info.x1 - 1 : info.x0;
      const xw = faceName === 'side-x+' ? info.x1 : info.x0;
      for (let y = yLo; y < yHi; y++) {
        for (let z = zLo; z < zHi; z++) {
          recordCell(x, y, z, z, y, [xw, (y + 0.5) * PLATE, z + 0.5]);
        }
      }
    }
    if (!visibleCells.size || budget.work > WORK_BUDGET) continue;

    const toWorld = (a, b) => {
      if (faceName === 'top') return [a, info.y1 * PLATE, b];
      if (faceName === 'side-z+') return [a, b * PLATE, info.z1];
      if (faceName === 'side-z-') return [a, b * PLATE, info.z0];
      if (faceName === 'side-x+') return [info.x1, b * PLATE, a];
      return [info.x0, b * PLATE, a];
    };
    const proj = (a, b) => {
      const w = toWorld(a, b);
      const p = grid.projectVoxelToView(w[0], w[1], w[2], view, (n) => n);
      return isVec2(p) ? p : null;
    };

    // 投影尺寸校验与内缩边距（防止双线性采样跨层或越界到相邻面）
    const p00 = proj(u0, v0), p10 = proj(u1, v0), p01 = proj(u0, v1);
    if (!p00 || !p10 || !p01) continue;
    const pxU = Math.hypot(p10[0] - p00[0], p10[1] - p00[1]);
    const pxV = Math.hypot(p01[0] - p00[0], p01[1] - p00[1]);
    if (!(pxU >= 10) || !(pxV >= 6)) continue;

    const spanU = u1 - u0, spanV = v1 - v0;
    const padU = Math.min(0.25, Math.max(0.14, 1.5 / pxU)) * spanU;
    const padV = Math.min(0.25, Math.max(0.14, 1.5 / pxV)) * spanV;
    const gridLabs = Array.from({ length: 5 }, () => new Array(5).fill(null));
    let validCount = 0;

    for (let r = 0; r < 5; r++) {
      const bv = v0 + padV + (spanV - 2 * padV) * (r / 4);
      for (let c = 0; c < 5; c++) {
        const au = u0 + padU + (spanU - 2 * padU) * (c / 4);
        if (!visibleCells.has(`${Math.floor(au)},${Math.floor(bv)}`)) continue;
        const pt = proj(au, bv);
        if (!pt) continue;
        const lab = sampleInteriorLab(view, pt[0], pt[1], budget);
        if (lab) {
          gridLabs[r][c] = lab;
          validCount++;
        }
      }
    }
    if (validCount < 16 || budget.work > WORK_BUDGET) continue;

    // 空间连贯对比度：4 个 3×3 象限中位差 + 中心 3×3 与外环中位差；
    // 用 4 邻拉普拉斯残差估计非连贯高频抖动（线性渐变残差为 0，随机噪点残差大）。
    const quadDefs = [[0, 0], [0, 2], [2, 0], [2, 2]];
    const quadMeds = [];
    for (const [r0, c0] of quadDefs) {
      const pts = [];
      for (let dr = 0; dr < 3; dr++) {
        for (let dc = 0; dc < 3; dc++) {
          if (gridLabs[r0 + dr][c0 + dc]) pts.push(gridLabs[r0 + dr][c0 + dc]);
        }
      }
      if (pts.length >= 4) quadMeds.push(medianLab(pts));
    }
    if (quadMeds.length < 3) continue;

    let quadSpread = 0;
    for (let i = 0; i < quadMeds.length; i++) {
      for (let j = i + 1; j < quadMeds.length; j++) {
        const d = deltaE(quadMeds[i], quadMeds[j]);
        if (d > quadSpread) quadSpread = d;
      }
    }
    const innerPts = [], outerPts = [], lapResiduals = [];
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        const lab = gridLabs[r][c];
        if (!lab) continue;
        if (r >= 1 && r <= 3 && c >= 1 && c <= 3) {
          innerPts.push(lab);
          const nbs = [gridLabs[r - 1][c], gridLabs[r + 1][c], gridLabs[r][c - 1], gridLabs[r][c + 1]].filter(Boolean);
          if (nbs.length === 4) {
            const avg = [0, 1, 2].map((k) => (nbs[0][k] + nbs[1][k] + nbs[2][k] + nbs[3][k]) * 0.25);
            lapResiduals.push(deltaE(lab, avg));
          }
        } else {
          outerPts.push(lab);
        }
      }
    }
    const centerVsOuter = innerPts.length >= 5 && outerPts.length >= 8
      ? deltaE(medianLab(innerPts), medianLab(outerPts))
      : 0;
    const coherentContrast = Math.max(quadSpread, centerVsOuter);
    const localJitter = lapResiduals.length ? 1.4826 * median(lapResiduals) : 0;
    const noiseFloor = Math.max(localJitter, hit.profile.diagnostics?.sliceNoiseL ?? 0, 0.5);
    if (coherentContrast >= LOCAL_STRUCTURE_MIN_DE && coherentContrast >= LOCAL_STRUCTURE_SNR * noiseFloor) {
      const score = 0.70 * (0.35 + 0.65 * clamp01((coherentContrast - LOCAL_STRUCTURE_MIN_DE) / 8.0));
      if (!best || score > best.score) {
        best = { ok: true, type: 'local-structure', score: cleanNum(score, 4) };
      }
    }
  }
  return best;
}

/**
 * 为单组消失缝在单视角内寻找独立局部正对照：
 * Control A（同向已知真缝）→ 反模糊门禁 → Control B（正交/层间已知真缝）→ Control C（同面局部结构）。
 */
function findPositiveControl(ctx) {
  const { grid, view, group, bounds, flatHits, modelOcc, candOcc, solid, targetColor, budget } = ctx;
  const flatFaces = [...new Set(flatHits.map((h) => h.obs.face))];
  const { parallel, perpendicular } = collectLocalInLayerControls(
    group, bounds, modelOcc, candOcc, grid, targetColor,
  );

  // Control A：同向同面已知不变同色真缝
  let probes = 0, parallelMeasured = 0, parallelFlat = 0;
  let bestParallel = null;
  for (const item of parallel) {
    if (probes >= MAX_CONTROL_PROBES || budget.work > WORK_BUDGET) break;
    const faces = seamFaces(item.unit, solid).filter((f) => flatFaces.includes(f.face));
    for (const face of faces) {
      if (probes >= MAX_CONTROL_PROBES || budget.work > WORK_BUDGET) break;
      const frame = facePixelFrame(grid, view, face, solid, budget);
      if (!frame) continue;
      probes++;
      budget.work += PROFILE_WORK_COST;
      const prof = measureSeamProfile({ view, frame });
      if (prof.state === 'unusable') continue;
      parallelMeasured++;
      if (prof.state === 'flat') parallelFlat++;
      if (prof.state === 'seam' && prof.score >= CONTROL_SEAM_MIN_SCORE) {
        if (!bestParallel || prof.score > bestParallel.score) {
          bestParallel = { ok: true, type: 'parallel-known-seam', score: cleanNum(prof.score, 4) };
        }
      }
    }
    if (bestParallel && bestParallel.score >= 0.7) return bestParallel;
  }
  if (bestParallel) return bestParallel;

  // 反模糊门禁：同向同面邻近已知真缝明确可测却全部测平，说明此视角在此处无法分辨同向砖缝。
  if (parallelMeasured > 0 && parallelFlat === parallelMeasured) {
    return { ok: false, reason: 'control-seam-unresolved' };
  }

  // Control B：正交同层或层间水平已知不变同色真缝
  let bestLocalSeam = null;
  let bProbes = 0;
  for (const item of perpendicular) {
    if (bProbes >= MAX_CONTROL_PROBES || budget.work > WORK_BUDGET) break;
    const faces = seamFaces(item.unit, solid).filter((f) => flatFaces.includes(f.face));
    for (const face of faces) {
      if (bProbes >= MAX_CONTROL_PROBES || budget.work > WORK_BUDGET) break;
      const frame = facePixelFrame(grid, view, face, solid, budget);
      if (!frame) continue;
      bProbes++;
      budget.work += PROFILE_WORK_COST;
      const prof = measureSeamProfile({ view, frame });
      if (prof.state === 'seam' && prof.score >= CONTROL_SEAM_MIN_SCORE) {
        const s = 0.85 * prof.score;
        if (!bestLocalSeam || s > bestLocalSeam.score) {
          bestLocalSeam = { ok: true, type: 'local-known-seam', score: cleanNum(s, 4) };
        }
      }
    }
    if (bestLocalSeam && bestLocalSeam.score >= 0.6) return bestLocalSeam;
  }
  const interlayers = collectInterlayerControls(bounds, flatFaces, modelOcc, candOcc, solid, grid, targetColor);
  for (const item of interlayers) {
    if (bProbes >= MAX_CONTROL_PROBES || budget.work > WORK_BUDGET) break;
    const frame = facePixelFrame(grid, view, item.face, solid, budget);
    if (!frame) continue;
    bProbes++;
    budget.work += PROFILE_WORK_COST;
    const prof = measureSeamProfile({ view, frame });
    if (prof.state === 'seam' && prof.score >= CONTROL_SEAM_MIN_SCORE) {
      const s = 0.85 * prof.score;
      if (!bestLocalSeam || s > bestLocalSeam.score) {
        bestLocalSeam = { ok: true, type: 'local-known-seam', score: cleanNum(s, 4) };
      }
    }
    if (bestLocalSeam && bestLocalSeam.score >= 0.6) return bestLocalSeam;
  }
  if (bestLocalSeam) return bestLocalSeam;

  // Control C：覆盖旧缝的新件同一可见外露共面内存在空间连贯局部结构
  const localStruct = measureLocalStructureControl(grid, view, flatHits, candOcc, solid, budget);
  if (localStruct) return localStruct;
  return { ok: false, reason: 'no-positive-control' };
}

// ───────────────────────── 非共线视角对选择 ─────────────────────────

function bestNonCollinearPair(supports) {
  let best = null;
  for (let i = 0; i < supports.length; i++) {
    for (let j = i + 1; j < supports.length; j++) {
      const a = supports[i], b = supports[j];
      if (a.photoId === b.photoId) continue;
      const absDot = Math.abs(dot3(a.dir, b.dir));
      if (!(absDot <= NONCOLLINEAR_COS)) continue;
      const minS = Math.min(a.score, b.score);
      const maxS = Math.max(a.score, b.score);
      if (!best || minS > best.minS || (minS === best.minS && (maxS > best.maxS
        || (maxS === best.maxS && absDot < best.absDot)))) {
        best = { pair: [a, b], minS, maxS, absDot };
      }
    }
  }
  return best;
}

// ───────────────────────── 主评估流程 ─────────────────────────

function evaluate(input) {
  if (!input || typeof input !== 'object') return fail('invalid-input');
  const { model, candidate, grid, catalog, inspection } = input;
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') {
    return fail('invalid-input');
  }
  if (!grid || typeof grid !== 'object' || typeof grid.get !== 'function'
    || typeof grid.idx !== 'function' || typeof grid.projectVoxelToView !== 'function'
    || !Array.isArray(grid.colorViews)
    || ![grid.xStuds, grid.yPlates, grid.zStuds].every((n) => Number.isSafeInteger(n) && n > 0)) {
    return fail('invalid-input');
  }
  if (!model || typeof model !== 'object' || !candidate || typeof candidate !== 'object') {
    return fail('invalid-input');
  }
  if (candidate.kind === 'grow' || candidate.kind === 'trim') return fail('occupancy-mismatch');

  const removed = changedParts(model, candidate.removedIds);
  const added = changedParts(candidate.model, candidate.addedIds);
  if (!removed || !added || added.some((p) => candidate.removedIds.includes(p.id))) {
    return fail('invalid-input');
  }
  const changed = [...removed, ...added];
  if (!changed.every((p) => isPlainPart(p, catalog))) return fail('not-plain-part');
  const first = removed[0], firstDef = catalog.parts[first.part];
  if (changed.some((p) => p.at[1] !== first.at[1] || catalog.parts[p.part].h !== firstDef.h)) {
    return fail('layer-mismatch');
  }
  if (changed.some((p) => catalog.parts[p.part].kind !== firstDef.kind)) return fail('kind-mismatch');
  if (changed.some((p) => Number(p.color) !== Number(first.color))) return fail('color-mismatch');

  const before = ownership(removed, catalog, grid);
  const after = ownership(added, catalog, grid);
  if (!before || !after) return fail('invalid-input');
  if (before.size !== after.size || [...before.keys()].some((k) => !after.has(k))) {
    return fail('occupancy-mismatch');
  }
  const { newSeams, goneSeams } = seamDiff(before, after);
  if (!newSeams.length && !goneSeams.length) return fail('no-structural-change');
  if (newSeams.length > MAX_NEW_UNITS || goneSeams.length > MAX_GONE_UNITS) return fail('budget-exceeded');

  // 校验 inspection 结构与真实几何归属差的一致性
  if (!inspection || typeof inspection !== 'object' || inspection.reason !== 'ok'
    || !Array.isArray(inspection.groups) || !inspection.groups.length) {
    return fail('invalid-inspection');
  }
  const expectedNew = new Map(groupSeams(newSeams, added).map((g) => [`new|${g.key}`, g]));
  const expectedGone = new Map(groupSeams(goneSeams, removed).map((g) => [`gone|${g.key}`, g]));
  const seenKeys = new Set();
  const rawGoneGroups = [];
  let newGroupCount = 0;

  for (const grp of inspection.groups) {
    if (!grp || typeof grp !== 'object' || typeof grp.key !== 'string' || !grp.key.trim()
      || seenKeys.has(grp.key) || !VALID_CHANGES.has(grp.change) || !Array.isArray(grp.observations)) {
      return fail('invalid-inspection');
    }
    seenKeys.add(grp.key);
    if (grp.change === 'new') {
      if (!expectedNew.has(grp.key)) return fail('invalid-inspection');
      if (grp.observations.some((o) => !o || typeof o !== 'object')) return fail('invalid-inspection');
      newGroupCount++;
    } else {
      const exp = expectedGone.get(grp.key);
      if (!exp) return fail('invalid-inspection');
      rawGoneGroups.push({ raw: grp, expected: exp });
    }
  }
  if (newGroupCount !== expectedNew.size || rawGoneGroups.length !== expectedGone.size) {
    return fail('invalid-inspection');
  }

  const views = collectViews(grid);
  if (!views.size) return fail('no-view-data');

  // 有合法 new 组、无 gone 组：直接通过
  if (!rawGoneGroups.length) {
    return { valid: true, score: 1, reason: 'no-removed-seams' };
  }

  const solid = (x, y, z) => x >= 0 && x < grid.xStuds && y >= 0 && y < grid.yPlates && z >= 0 && z < grid.zStuds
    && (grid.get(x, y, z) || before.has(cellKey(x, y, z)));

  // 局部包围盒并集（仅扫描消失缝周边 ±4 格，控制大模型开销）
  const region = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  const groupMeta = rawGoneGroups.map(({ raw, expected }) => {
    const b = groupBounds(expected.units);
    region.x0 = Math.min(region.x0, Math.max(0, b.x0 - LOCAL_RADIUS_STUDS - 1));
    region.x1 = Math.max(region.x1, Math.min(grid.xStuds, b.x1 + LOCAL_RADIUS_STUDS + 1));
    region.y0 = Math.min(region.y0, Math.max(0, b.y0 - LOCAL_RADIUS_PLATES - 1));
    region.y1 = Math.max(region.y1, Math.min(grid.yPlates, b.y1 + LOCAL_RADIUS_PLATES + 1));
    region.z0 = Math.min(region.z0, Math.max(0, b.z0 - LOCAL_RADIUS_STUDS - 1));
    region.z1 = Math.max(region.z1, Math.min(grid.zStuds, b.z1 + LOCAL_RADIUS_STUDS + 1));
    return { raw, expected, bounds: b, unitSet: new Set(expected.units.map(unitKey)) };
  });

  const modelOcc = buildLocalOccupancy(model.parts, catalog, grid, region);
  const candOcc = buildLocalOccupancy(candidate.model.parts, catalog, grid, region);
  const targetColor = Number(first.color);
  const budget = { work: 0 };
  const groupResults = [];

  // 逐组独立审查（不允许跨组凑票）
  for (const { raw, expected, bounds, unitSet } of groupMeta) {
    const byPhoto = new Map();
    for (const obs of raw.observations) {
      if (!obs || typeof obs !== 'object') return fail('invalid-inspection');
      const photoId = obs.photoId;
      if (typeof photoId !== 'string' || !photoId.trim()) return fail('invalid-inspection');
      const obsDir = normalizeDir(obs.dir);
      if (!obsDir || !VALID_OBS_STATES.has(obs.state)) return fail('invalid-inspection');
      const u = obs.unit;
      if (!u || typeof u !== 'object' || !unitSet.has(unitKey(u))) return fail('invalid-inspection');
      if (obs.state === 'unusable') {
        if (obs.frame !== null && obs.frame !== undefined) return fail('invalid-inspection');
        const view = views.get(photoId);
        if (view) {
          const vDir = normalizeDir(view.cam?.dir);
          if (!vDir || dot3(obsDir, vDir) < DIR_MATCH_COS) return fail('invalid-inspection');
        }
      } else {
        if (typeof obs.face !== 'string' || !FACE_NORMALS[obs.face] || !frameOk(obs.frame)) {
          return fail('invalid-inspection');
        }
        const view = views.get(photoId);
        if (!view) return fail('missing-view');
        const vDir = normalizeDir(view.cam?.dir);
        if (!vDir || dot3(obsDir, vDir) < DIR_MATCH_COS) return fail('invalid-inspection');
      }
      if (!byPhoto.has(photoId)) byPhoto.set(photoId, []);
      byPhoto.get(photoId).push(obs);
    }

    let refutedBy = null;
    let measurableViews = 0;
    let flatViews = 0;
    const supportingViews = [];
    const controlFailures = [];

    for (const [photoId, obsList] of byPhoto.entries()) {
      const view = views.get(photoId);
      const usableObs = obsList.filter((o) => o.state !== 'unusable');
      if (!usableObs.length || !view) continue;

      let viewMeasurable = 0;
      let hasDarkUnclear = false;
      const flatHits = [];

      for (const obs of usableObs) {
        budget.work += PROFILE_WORK_COST;
        if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
        const profile = measureSeamProfile({ view, frame: obs.frame });

        // 1) 反证优先：剖面直接检出窄暗缝
        if (profile.state === 'seam') {
          refutedBy = photoId;
          break;
        }
        // 2) 反证兜底：旧测为 strong 且新测未判平、存在实质暗谷（排除高光/色阶/邻线）
        if (obs.state === 'strong' && profile.state !== 'flat') {
          if (profile.state === 'unclear' && !NON_SEAM_UNCLEAR_REASONS.has(profile.reason)
            && (profile.diagnostics?.depthL ?? 0) >= 3.5) {
            refutedBy = photoId;
            break;
          }
          if (profile.state === 'unusable' && narrowDarkFallback(view, obs.frame, budget)) {
            refutedBy = photoId;
            break;
          }
        }
        // 3) 补充反证核查：同一段若有其他可见外露面，检查是否藏有旧缝
        for (const extraFace of seamFaces(obs.unit, solid)) {
          if (extraFace.face === obs.face) continue;
          const extraFrame = facePixelFrame(grid, view, extraFace, solid, budget);
          if (!extraFrame) continue;
          budget.work += PROFILE_WORK_COST;
          if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
          const extraProf = measureSeamProfile({ view, frame: extraFrame });
          if (extraProf.state === 'seam') {
            refutedBy = photoId;
            break;
          }
        }
        if (refutedBy) break;

        if (profile.state === 'unusable') continue;
        viewMeasurable++;
        if (profile.state === 'flat' && profile.score >= MIN_FLAT_SCORE) {
          flatHits.push({ obs, profile });
        } else if ((profile.diagnostics?.depthL ?? 0) >= 2.0) {
          hasDarkUnclear = true;
        }
      }

      if (refutedBy) break;
      if (!viewMeasurable) continue;
      measurableViews++;

      // 清晰连续无缝：无暗谷模糊段，且绝大部分可测段清晰平坦
      if (!flatHits.length || hasDarkUnclear || flatHits.length / viewMeasurable < MIN_FLAT_UNIT_RATIO) {
        continue;
      }
      flatViews++;
      const flatScore = Math.min(...flatHits.map((h) => h.profile.score));
      const control = findPositiveControl({
        grid, view, group: expected, bounds, flatHits, modelOcc, candOcc, solid, targetColor, budget,
      });
      if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
      if (!control.ok) {
        controlFailures.push({ photoId, reason: control.reason });
        continue;
      }
      const viewScore = clamp01(0.55 * flatScore + 0.45 * control.score);
      supportingViews.push({
        photoId,
        dir: normalizeDir(view.cam.dir),
        flatScore: cleanNum(flatScore, 4),
        controlType: control.type,
        controlScore: cleanNum(control.score, 4),
        score: cleanNum(viewScore, 4),
      });
    }

    if (refutedBy) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'removed-seam-still-present',
        supportingViews: [], refutedBy,
      });
      continue;
    }
    if (!measurableViews) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'unobserved-gone-seam',
        supportingViews: [], refutedBy: null,
      });
      continue;
    }
    if (!flatViews) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'not-flat-surface',
        supportingViews: [], refutedBy: null,
      });
      continue;
    }
    if (!supportingViews.length) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'no-positive-control',
        supportingViews: [], refutedBy: null, controlFailures,
      });
      continue;
    }
    if (supportingViews.length < 2) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'single-view-evidence',
        supportingViews, refutedBy: null,
      });
      continue;
    }
    const pair = bestNonCollinearPair(supportingViews);
    if (!pair) {
      groupResults.push({
        key: raw.key, valid: false, score: 0, reason: 'collinear-views',
        supportingViews, refutedBy: null,
      });
      continue;
    }
    const corroboration = clamp01(supportingViews.length / 3);
    const groupScore = cleanNum(clamp01(0.80 * pair.minS + 0.20 * corroboration), 4);
    groupResults.push({
      key: raw.key, valid: true, score: groupScore, reason: 'verified',
      supportingViews, refutedBy: null,
    });
  }

  const details = {
    goneGroups: groupResults.length,
    verifiedGroups: groupResults.filter((g) => g.valid).length,
    groups: groupResults.map((g) => ({
      key: g.key,
      valid: g.valid,
      reason: g.reason,
      score: g.score,
      supportingViews: g.supportingViews.map((v) => v.photoId),
      controlTypes: [...new Set(g.supportingViews.map((v) => v.controlType))].sort(),
      refutedBy: g.refutedBy,
    })),
  };

  const failed = groupResults.filter((g) => !g.valid);
  if (failed.length) {
    const failedReasons = new Set(failed.map((g) => g.reason));
    const reason = FAIL_PRIORITY.find((r) => failedReasons.has(r)) ?? failed[0].reason;
    return fail(reason, details);
  }

  const score = cleanNum(Math.min(...groupResults.map((g) => g.score)), 4);
  return { valid: true, score, reason: 'removed-seams-verified', details };
}

/**
 * 独立验证重新铺砖候选中每条消失旧缝（`gone` 组）的照片证据。
 *
 * @param {object} input
 * @param {object} input.model       基线模型（`replay.baseline`）
 * @param {object} input.candidate   `tools/candidate-replay.mjs` 产出的真实候选
 * @param {object} input.grid        带 `colorViews` 与 `projectVoxelToView` 的 `VoxelGrid`
 * @param {object} input.catalog     `{ parts }`
 * @param {object} input.inspection  `tools/seam-visibility.mjs` 的 `inspectCandidateSeams` 原始返回
 * @returns {{valid:boolean, score:number, reason:string, details?:object}}
 */
export function reviewRemovedSeams(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch {
    return fail('invalid-input');
  }
}
