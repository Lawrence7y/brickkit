// Phase 17-G —— 结构搜索端到端测试的合成控制：一面 `6x2x6` 同色砖墙的四张正交平视照片。
//
// 诚实声明：照片是本模块在 `.tmp` 里画的，不是实拍，也不构成任何准确率证据。
//  · 轮廓 = 该机位下长方体（6 格宽 × 2 格深 × 2 层砖高）的正投影矩形，掩膜只由这个矩形决定。
//  · 「对照照片」把**基线模型自己的真实接缝**画成 2px 黑线：每个格平面一条，只画在朝向相机的
//    外露面上（法线阈值为 0.35，与证据模块同口径）。位置全部来自几何尺寸与基线落位，
//    不来自任何真值答案或件号白名单。
//  · 「正例照片」= 对照照片 + 一条额外黑线，位置是**一次同层拆分**会新造出来的那条接缝。
//    拆分方案同样只按几何推导（底层、最大面积、被上层一整件跨缝压住的普通砖，沿长轴中点拆成
//    两半且两半都在目录里有普通砖），因此两份照片集的几何、轮廓、掩膜逐像素相同，
//    唯一变量就是「照片里到底有没有这条缝」。
//  · 全墙同色，不含圆件、斜面、SNOT 或锁件。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

import { mergeCatalogParts } from '../../src/core/core.js';
import { needsExactBoxCheck, partBoxes } from '../../src/core/collision/boxes.js';
import { CANONICAL_BY_SHAPE, readPartShape } from '../../src/core/convert/parts/part-catalog-index.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PLATE = 0.4;
export const DIMS = Object.freeze({ xStuds: 6, zStuds: 2, yPlates: 6 });
export const DIMS_STR = `${DIMS.xStuds}x${DIMS.zStuds}x${DIMS.yPlates}`;
export const W = 320, H = 320, MARGIN = 12;
export const AZIMUTHS = Object.freeze([0, 45, 90, 180, 270]);
export const photoId = (az) => `wall_${az}`;
export const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

export const CATALOG = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors,
};

export const photoSetOf = () => ({
  model: 'phase17g-synthetic-control',
  source: 'synthetic-control',
  photos: AZIMUTHS.map((az) => ({
    id: photoId(az), file: `${photoId(az)}.png`, kind: 'exterior',
    azimuth: az, elevation: 0, roll: 0, poseSource: 'declared', width: W, height: H,
  })),
});

/** 平视机位下长方体投影的横向格数：|W·cos| + |D·sin|（斜视也适用，顶视不留白边）。 */
const spanStuds = (az) => {
  const rad = (az * Math.PI) / 180;
  return Math.abs(DIMS.xStuds * Math.cos(rad)) + Math.abs(DIMS.zStuds * Math.sin(rad));
};
const PX_PER_STUD = Math.min(
  (W - 2 * MARGIN) / Math.max(DIMS.xStuds, DIMS.zStuds),
  (H - 2 * MARGIN) / (DIMS.yPlates * PLATE),
);
/** 该机位画出的轮廓矩形（像素）。 */
export const wallRect = (az) => {
  const w = spanStuds(az) * PX_PER_STUD, h = DIMS.yPlates * PLATE * PX_PER_STUD;
  return { x0: (W - w) / 2, y0: (H - h) / 2, w, h };
};

/** 零件 → 整数体素格（与证据模块同口径：半开世界区间向内取整）。 */
export function cellsOf(part) {
  const cells = [];
  // `Math.ceil(-1e-6)` 是 -0：格坐标一律归成 0，避免 -0 混进签名与比较。
  const lo = (v) => Math.ceil(v - 1e-6) + 0;
  for (const b of partBoxes(part, CATALOG.parts[part.part])) {
    for (let y = lo(b.y0); y < Math.floor(b.y1 + 1e-6); y++) {
      for (let z = lo(b.z0); z < Math.floor(b.z1 + 1e-6); z++) {
        for (let x = lo(b.x0); x < Math.floor(b.x1 + 1e-6); x++) cells.push([x, y, z]);
      }
    }
  }
  return cells;
}

/** 占地的整数格范围（`y1`/`x1`/`z1` 为开区间上界）。 */
export function footprintOf(part) {
  const cells = cellsOf(part);
  const axis = (i) => [Math.min(...cells.map((c) => c[i])), Math.max(...cells.map((c) => c[i])) + 1];
  const [x0, x1] = axis(0), [y0, y1] = axis(1), [z0, z1] = axis(2);
  return { x0, x1, y0, y1, z0, z1 };
}

/** 一枚「普通件」：无挂载/侧装/活动语义，落位就是自身位置（与搜索器的锁定口径同向）。 */
export function plainPart(part) {
  const def = CATALOG.parts[part?.part];
  if (!def || !['brick', 'plate'].includes(def.kind)) return false;
  if (part.mount || part.snap || part.up !== undefined || part.snot || (part.status && part.status !== 'inferred')) return false;
  if (!Array.isArray(part.at) || !part.at.every(Number.isInteger) || (part.rot ?? 0) % 90 !== 0) return false;
  return !(Array.isArray(part.rootAt) && part.rootAt.some((v, i) => v !== part.at[i]));
}

const cellKey = (x, y, z) => `${x},${y},${z}`;
const FACE_NORMALS = {
  top: [0, 1, 0], 'side-z-': [0, 0, -1], 'side-z+': [0, 0, 1], 'side-x-': [-1, 0, 0], 'side-x+': [1, 0, 0],
};

function occupancy(parts) {
  const map = new Map();
  for (const part of parts) for (const [x, y, z] of cellsOf(part)) map.set(cellKey(x, y, z), part.id);
  return map;
}

/**
 * 模型里所有**真实**接缝在外露面上的线段：同层相邻两格归属不同件即为接缝，
 * 只画在该缝两侧的外露面（顶面 / 侧面）上。纯几何，不看照片、不看件号。
 */
export function seamSegments(model) {
  const occ = occupancy(model.parts);
  const solid = (x, y, z) => occ.has(cellKey(x, y, z));
  const segments = [];
  for (const [cell, owner] of occ) {
    const [x, y, z] = cell.split(',').map(Number);
    for (const axis of ['x', 'z']) {
      const nx = x + (axis === 'x' ? 1 : 0), nz = z + (axis === 'z' ? 1 : 0);
      const other = occ.get(cellKey(nx, y, nz));
      if (!other || other === owner) continue;
      const y0 = y * PLATE, y1 = (y + 1) * PLATE;
      const faces = [];
      if (!solid(x, y + 1, z) && !solid(nx, y + 1, nz)) {
        faces.push(axis === 'x'
          ? { face: 'top', from: [x + 1, y1, z], to: [x + 1, y1, z + 1] }
          : { face: 'top', from: [x, y1, z + 1], to: [x + 1, y1, z + 1] });
      }
      if (axis === 'x') {
        if (!solid(x, y, z - 1) && !solid(nx, y, z - 1)) faces.push({ face: 'side-z-', from: [x + 1, y0, z], to: [x + 1, y1, z] });
        if (!solid(x, y, z + 1) && !solid(nx, y, z + 1)) faces.push({ face: 'side-z+', from: [x + 1, y0, z + 1], to: [x + 1, y1, z + 1] });
      } else {
        if (!solid(x - 1, y, z) && !solid(x - 1, y, nz)) faces.push({ face: 'side-x-', from: [x, y0, z + 1], to: [x, y1, z + 1] });
        if (!solid(x + 1, y, z) && !solid(x + 1, y, nz)) faces.push({ face: 'side-x+', from: [x + 1, y0, z + 1], to: [x + 1, y1, z + 1] });
      }
      for (const f of faces) {
        segments.push({ axis, plane: axis === 'x' ? x + 1 : z + 1, ...f, normal: FACE_NORMALS[f.face] });
      }
    }
  }
  return segments;
}

const segmentKey = (s) => `${s.axis}|${s.plane}|${s.from.join(',')}|${s.to.join(',')}`;

/**
 * 普通砖目录（与 `local-search.js` 的 `plainShapes` 同口径）：只取已登记的规范形状、
 * 单盒、格点对齐的砖。取件号最小的那枚，仅用于指出接缝位置，不参与评分。
 */
const PLAIN_BRICKS = (() => {
  const out = new Map();
  for (const [key, id] of Object.entries(CANONICAL_BY_SHAPE)) {
    const def = CATALOG.parts[id], shape = readPartShape(id, def);
    if (!shape || shape.fullKey !== key || shape.kind !== 'brick' || def.h !== shape.h) continue;
    if (needsExactBoxCheck(def) || def.occupies === false || def.offGrid || !def.size.every(Number.isInteger)) continue;
    const [sx, sz] = def.size;
    const slot = `${sx}x${sz}x${def.h}`;
    if (!out.has(slot) || id < out.get(slot)) out.set(slot, id);
  }
  return out;
})();

function coverBrick(xLen, zLen, h) {
  return PLAIN_BRICKS.get(`${xLen}x${zLen}x${h}`) ?? null;
}

/**
 * 一次「同层拆分」的几何：取底层、最大面积、被上层**一整件跨缝压住**的普通砖，
 * 沿长轴中点把它拆成两半（两半都得能在目录里找到普通砖）。返回被拆件、新件、成品模型
 * 与这条新缝的几何。全部条件只来自落位与目录，不来自任何答案。
 */
export function splitCandidate(model) {
  const occ = occupancy(model.parts);
  const area = (p) => { const f = footprintOf(p); return (f.x1 - f.x0) * (f.z1 - f.z0); };
  const candidates = model.parts
    .filter((p) => plainPart(p) && footprintOf(p).y0 === 0
      && CATALOG.parts[p.part].kind === 'brick' && area(p) >= 4)
    .sort((a, b) => area(b) - area(a) || String(a.id).localeCompare(String(b.id)));

  for (const part of candidates) {
    const f = footprintOf(part), h = CATALOG.parts[part.part].h;
    for (const axis of ['x', 'z']) {
      const lo = axis === 'x' ? f.x0 : f.z0, hi = axis === 'x' ? f.x1 : f.z1;
      if (hi - lo < 2) continue;
      const plane = lo + Math.floor((hi - lo) / 2);
      // 压缝：缝两侧正上方的那一对格必须属于同一件（一整件扣住两半），逐条深度都成立。
      const rows = axis === 'x' ? f.z0 : f.x0, rowsEnd = axis === 'x' ? f.z1 : f.x1;
      const braces = new Set();
      let braced = true;
      for (let r = rows; r < rowsEnd && braced; r++) {
        const a = axis === 'x' ? occ.get(cellKey(plane - 1, f.y0 + h, r)) : occ.get(cellKey(r, f.y0 + h, plane - 1));
        const b = axis === 'x' ? occ.get(cellKey(plane, f.y0 + h, r)) : occ.get(cellKey(r, f.y0 + h, plane));
        if (!a || a !== b) braced = false;
        else braces.add(a);
      }
      if (!braced || !braces.size) continue;
      // 两半在 XZ 上各自的普通砖：[x 长, z 长]，落位 rot 0。
      const depth = axis === 'x' ? f.z1 - f.z0 : f.x1 - f.x0;
      const half = (xLen, zLen) => (axis === 'x' ? coverBrick(xLen, depth, h) : coverBrick(depth, xLen, h));
      const left = half(plane - lo), right = half(hi - plane);
      if (!left || !right) continue;
      const leftAt = (axis === 'x' ? [f.x0, f.y0, f.z0] : [f.x0, f.y0, f.z0]);
      const added = [
        { id: 'split-left', part: left, color: part.color, at: leftAt, rot: 0, step: part.step, status: 'inferred' },
        { id: 'split-right', part: right, color: part.color, rot: 0, step: part.step, status: 'inferred',
          at: (axis === 'x' ? [f.x0 + (plane - lo), f.y0, f.z0] : [f.x0, f.y0, f.z0 + (plane - lo)]) },
      ];
      const splitModel = { ...model, parts: model.parts.filter((p) => p !== part).concat(added) };
      const before = new Set(seamSegments(model).map(segmentKey));
      const fresh = seamSegments(splitModel).filter((s) => !before.has(segmentKey(s)));
      return { part, added, splitModel, plane, axis, braces: [...braces].sort(), seamSegments: fresh };
    }
  }
  return null;
}

function project(grid, view, point) {
  return grid.projectVoxelToView(point[0], point[1], point[2], view, (t) => t);
}

/**
 * 写一个完整照片目录：`photos.json` + 四张 PNG。
 * 轮廓矩形逐张相同；`segments` 里的接缝按各机位相机方向决定是否可见后才画。
 */
/** 只画轮廓矩形（无接缝）：先用它拿到基线与投影，再用 `writePhotoDir` 把接缝画回去。 */
export function writeSilhouetteDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photoSetOf(), null, 2));
  for (const az of AZIMUTHS) {
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    const rect = wallRect(az);
    ctx.fillStyle = 'rgb(255,255,255)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgb(150,150,150)';
    ctx.fillRect(rect.x0, rect.y0, rect.w, rect.h);
    fs.writeFileSync(path.join(dir, `${photoId(az)}.png`), canvas.toBuffer('image/png'));
  }
}

export function writePhotoDir(dir, { grid, segments }) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'photos.json'), JSON.stringify(photoSetOf(), null, 2));
  const views = grid.colorViews;
  for (const az of AZIMUTHS) {
    const rect = wallRect(az);
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(255,255,255)';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = 'rgb(150,150,150)';
    ctx.fillRect(rect.x0, rect.y0, rect.w, rect.h);
    const view = views.find((v) => v.photoId === photoId(az));
    const dir3 = view?.cam?.dir;
    if (view && Array.isArray(dir3)) {
      ctx.strokeStyle = 'rgb(0,0,0)';
      ctx.lineWidth = 2;
      for (const segment of segments) {
        const facing = segment.normal[0] * dir3[0] + segment.normal[1] * dir3[1] + segment.normal[2] * dir3[2];
        if (!(facing >= 0.35)) continue;
        const a = project(grid, view, segment.from), b = project(grid, view, segment.to);
        if (!a || !b || ![...a, ...b].every(Number.isFinite)) continue;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
    }
    fs.writeFileSync(path.join(dir, `${photoId(az)}.png`), canvas.toBuffer('image/png'));
  }
}
