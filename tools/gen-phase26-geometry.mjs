#!/usr/bin/env node
// Generate collision-only covers from the checked-in official LDraw mesh assets.
// Run from any directory: node tools/gen-phase26-geometry.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decodeGeomAsset } from '../src/viewer/geom-assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = path.join(ROOT, 'catalog/geom/index.json');
const OUT_PATH = path.join(ROOT, 'src/core/collision/phase26-geometry-data.js');
const STEP = 0.02; // stud; below the engine's 0.04-stud horizontal / vertical tolerance.
const IDS = Object.freeze([
  '4585', '42446', '28974a',
  '2494', '2529', '3762', '3854', '4133', '6237', '7757',
  '30045', '30046', '30321', '38320', '42509', '51266', '57895',
  '60601', '60602', '65066', '3855a', '3855b',
]);
const BRACKET_IDS = new Set(['4585', '42446', '28974a']);
const OCCUPIES_FALSE_IDS = new Set(IDS.filter((id) => !BRACKET_IDS.has(id)));

function round4(value) { return Math.round(value * 10000) / 10000; }

function collectTriangles(decoded) {
  const triangles = [];
  for (const values of Object.values(decoded.groups)) {
    for (let i = 0; i + 8 < values.length; i += 9) {
      triangles.push([
        [values[i], values[i + 1], values[i + 2]],
        [values[i + 3], values[i + 4], values[i + 5]],
        [values[i + 6], values[i + 7], values[i + 8]],
      ]);
    }
  }
  return triangles;
}

function meshBounds(triangles) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const tri of triangles) for (const point of tri) for (let axis = 0; axis < 3; axis += 1) {
    min[axis] = Math.min(min[axis], point[axis]);
    max[axis] = Math.max(max[axis], point[axis]);
  }
  return { min, max };
}

function mergeOccupancyToBoxes(cells, dims, origin, step) {
  const [nx, ny, nz] = dims;
  const at = (x, y, z) => cells[(x * ny + y) * nz + z] !== 0;
  const activeX = new Map();
  const boxes = [];

  for (let x = 0; x < nx; x += 1) {
    const rectangles = new Map();
    let activeY = new Map();
    for (let y = 0; y < ny; y += 1) {
      const runs = [];
      let start = -1;
      for (let z = 0; z <= nz; z += 1) {
        const filled = z < nz && at(x, y, z);
        if (filled && start < 0) start = z;
        if (!filled && start >= 0) { runs.push([start, z]); start = -1; }
      }
      const nextY = new Map();
      for (const [z0, z1] of runs) {
        const key = `${z0},${z1}`;
        const prior = activeY.get(key);
        nextY.set(key, prior ? { y0: prior.y0, y1: y + 1, z0, z1 } : { y0: y, y1: y + 1, z0, z1 });
      }
      for (const [key, rect] of activeY) if (!nextY.has(key)) rectangles.set(`${rect.y0},${rect.y1},${rect.z0},${rect.z1}`, rect);
      activeY = nextY;
    }
    for (const rect of activeY.values()) rectangles.set(`${rect.y0},${rect.y1},${rect.z0},${rect.z1}`, rect);

    const nextX = new Map();
    for (const [key, rect] of rectangles) {
      const prior = activeX.get(key);
      nextX.set(key, prior
        ? { x0: prior.x0, x1: x + 1, ...rect }
        : { x0: x, x1: x + 1, ...rect });
    }
    for (const [key, box] of activeX) if (!nextX.has(key)) boxes.push(box);
    activeX.clear();
    for (const [key, box] of nextX) activeX.set(key, box);
  }
  boxes.push(...activeX.values());

  return boxes.map((box) => [
    round4(origin[0] + box.x0 * step), round4(origin[0] + box.x1 * step),
    round4((origin[1] + box.y0 * step) / 0.4), round4((origin[1] + box.y1 * step) / 0.4),
    round4(origin[2] + box.z0 * step), round4(origin[2] + box.z1 * step),
  ]).sort((a, b) => a[0] - b[0] || a[2] - b[2] || a[4] - b[4] || a[1] - b[1] || a[3] - b[3] || a[5] - b[5]);
}

function rasterizeMesh(triangles, bounds, step) {
  const ranges = bounds.max.map((value, axis) => value - bounds.min[axis]);
  const scanAxis = ranges.indexOf(Math.max(...ranges));
  const crossAxes = [0, 1, 2].filter((axis) => axis !== scanAxis);
  const dims = ranges.map((range) => Math.max(1, Math.ceil(range / step)));
  const [nx, ny, nz] = dims;
  const cells = new Uint8Array(nx * ny * nz);
  const offset = (x, y, z) => (x * ny + y) * nz + z;
  const [uAxis, vAxis] = crossAxes;
  const areaEpsilon = 1e-12;
  const baryEpsilon = 1e-9;
  const mergeEpsilon = step * 0.15;

  for (let ui = 0; ui < dims[uAxis]; ui += 1) {
    const u = bounds.min[uAxis] + (ui + 0.5) * step;
    for (let vi = 0; vi < dims[vAxis]; vi += 1) {
      const v = bounds.min[vAxis] + (vi + 0.5) * step;
      const hits = [];
      for (const tri of triangles) {
        const a = tri[0], b = tri[1], c = tri[2];
        const au = a[uAxis], av = a[vAxis];
        const bu = b[uAxis], bv = b[vAxis];
        const cu = c[uAxis], cv = c[vAxis];
        const den = (bv - cv) * (au - cu) + (cu - bu) * (av - cv);
        if (Math.abs(den) <= areaEpsilon) continue;
        const wa = ((bv - cv) * (u - cu) + (cu - bu) * (v - cv)) / den;
        const wb = ((cv - av) * (u - cu) + (au - cu) * (v - cv)) / den;
        const wc = 1 - wa - wb;
        if (wa < -baryEpsilon || wb < -baryEpsilon || wc < -baryEpsilon
          || wa > 1 + baryEpsilon || wb > 1 + baryEpsilon || wc > 1 + baryEpsilon) continue;
        hits.push(wa * a[scanAxis] + wb * b[scanAxis] + wc * c[scanAxis]);
      }
      if (!hits.length) continue;
      hits.sort((a, b) => a - b);
      const unique = [];
      for (const hit of hits) if (!unique.length || Math.abs(hit - unique[unique.length - 1]) > mergeEpsilon) unique.push(hit);
      const intervals = [];
      for (let i = 0; i + 1 < unique.length; i += 2) intervals.push([unique[i], unique[i + 1]]);
      // Open or degenerate mesh edges still occupy their boundary voxel.
      if (unique.length % 2) intervals.push([unique[unique.length - 1] - step / 2, unique[unique.length - 1] + step / 2]);

      for (const [low, high] of intervals) {
        const d0 = Math.max(0, Math.floor((low - bounds.min[scanAxis]) / step));
        const d1 = Math.min(dims[scanAxis], Math.max(d0 + 1, Math.ceil((high - bounds.min[scanAxis]) / step)));
        for (let di = d0; di < d1; di += 1) {
          const indices = [0, 0, 0];
          indices[scanAxis] = di;
          indices[uAxis] = ui;
          indices[vAxis] = vi;
          cells[offset(indices[0], indices[1], indices[2])] = 1;
        }
      }
    }
  }

  return { cells, dims, boxes: mergeOccupancyToBoxes(cells, dims, bounds.min, step), voxelCount: cells.reduce((sum, value) => sum + value, 0) };
}

const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8')).parts;
const ldrawParts = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const output = {};
for (const id of IDS) {
  const def = ldrawParts[id];
  if (!def) throw new Error(`${id}: catalog/parts-ldraw.json に対象部品がありません`);
  if (BRACKET_IDS.has(id) && (Object.hasOwn(def, 'vH') || Object.hasOwn(def, 'dir'))) {
    throw new Error(`${id}: 支架 vH/dir 基线已变化，请重新审查后再生成`);
  }
  if (OCCUPIES_FALSE_IDS.has(id) && def.occupies !== false) {
    throw new Error(`${id}: occupies:false 基线已变化。请先重新确认任务边界与嵌窗语义`);
  }
  const assetPath = path.join(ROOT, 'catalog/geom', `${id}.bin.gz`);
  const compressed = fs.readFileSync(assetPath);
  const sha256 = crypto.createHash('sha256').update(compressed).digest('hex');
  if (sha256 !== index[id]?.sha256) throw new Error(`${id}: 压缩网格哈希与 catalog/geom/index.json 不一致`);
  const decoded = decodeGeomAsset(zlib.gunzipSync(compressed));
  if (!decoded || !decoded.triCount) throw new Error(`${id}: 网格不可解码或没有三角面`);
  const triangles = collectTriangles(decoded);
  const raster = rasterizeMesh(triangles, meshBounds(triangles), STEP);
  if (!raster.voxelCount || !raster.boxes.length) throw new Error(`${id}: 网格未生成碰撞体素`);
  output[id] = {
    sha256,
    triangles: decoded.triCount,
    voxelCount: raster.voxelCount,
    definition: {
      name: def.name,
      kind: def.kind,
      category: def.category,
      size: def.size,
      h: def.h,
      ldrawOrigin: def.ldrawOrigin,
      auto: def.auto,
      source: def.source,
      occupies: def.occupies,
    },
    boxes: raster.boxes,
  };
  process.stdout.write(`${id}: ${decoded.triCount} triangles -> ${raster.voxelCount} voxels / ${raster.boxes.length} boxes\n`);
}

const body = `// Generated by tools/gen-phase26-geometry.mjs from catalog/geom/*.bin.gz.\n// Coordinates are local studs; y box coordinates are converted to BrickKit plates.\nexport const PHASE26_GEOMETRY_STEP = ${STEP};\nexport const PHASE26_COLLISION_BOXES = Object.freeze(${JSON.stringify(output)});\n`;
fs.writeFileSync(OUT_PATH, body, 'utf8');
process.stdout.write(`Wrote ${path.relative(ROOT, OUT_PATH)} (${Buffer.byteLength(body)} bytes)\n`);
