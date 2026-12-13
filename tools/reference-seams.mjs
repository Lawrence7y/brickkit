/**
 * @fileoverview Phase 18-F2｜参考结构砖缝标签与逐视角几何可见性（仅事后诊断）。
 *
 * 从参考模型 `truth` 的名义实体包围盒（`partBoxes`）一次性计算全局最小角 `origin`，
 * 统一平移到 18C 声明网格（禁止逐候选对齐），对任意 B1 缝单位给出纯几何标签
 * （`seam` / `solid` / `void` / `unknown`）及参考几何下的逐视角可见线段。
 * 不读照片像素、不读预测 `grid.get`、不参与候选选择。
 */
import { PLATE } from '../src/core/core.js';
import { isSnotLike, needsExactBoxCheck, partBoxes } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';

const EPS = 1e-5;
const VOL_EPS = 1e-4;
const ALIGN_TOL = 0.5 + 1e-6;
const SLAB_DEPTH = 0.05;
const RAY_OFFSET = 0.01;
const RAY_EPS = 1e-6;
const MIN_FACING = 0.35;
const MIN_SEG_PX = 1e-6;
const FRAME_EPS = 1e-6;
const SAMPLE_TS = Object.freeze([0.2, 0.5, 0.8]);

const SOLID_KINDS = new Set(['brick', 'plate', 'tile', 'snot', 'jumper', 'corner']);
const NON_RECT_NAME = /\b(round|curved|hole|open|cutout|arch|slope|wedge|cone|dome|dish|wheel|motor|leaf|leaves|plant|rotor|hinge|clip|handle|bar|fin|fins|notch|angled|bevel|octagonal|hexagonal|cylinder|quarter|half|technic|axle|pin|hook|ladder|fence|window|door|stair|turntable|propeller|wing|tail|cockpit|windscreen|mudguard|bracket|rail|grill|grille|louvre|louver|log|palisade|masonry|profile)\b/i;
const COMPLEX_PRIORITY = ['side-mounted-part', 'multi-part-cell', 'off-grid-part', 'partial-occupancy', 'non-rectangular-part'];

const cleanZero = (v) => (Math.abs(v) < 1e-12 ? 0 : v + 0);
const isIntBox = (b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every((v) => Math.abs(v - Math.round(v)) <= EPS);
const cellKey = (x, y, z) => `${x},${y},${z}`;
const identity = (t) => t;

function assertPositiveInt(name, v) {
  if (!Number.isSafeInteger(v) || v <= 0) {
    throw new TypeError(`${name} 必须是正整数，收到 ${JSON.stringify(v)}`);
  }
  return v;
}

function isSideMountedPart(part) {
  if (isSnotLike(part)) return true;
  if (part.pose && part.pose !== 'standing') return true;
  const rot = part.rot ?? 0;
  if (!Number.isFinite(Number(rot)) || Math.abs(rot / 90 - Math.round(rot / 90)) > 1e-6) return true;
  return false;
}

function classifyPartFidelity(part, def) {
  if (isSideMountedPart(part)) return { exact: false, reason: 'side-mounted-part' };
  if (!def || def.occupies === false || def.hollow || def.offGrid || def.recessed) {
    return { exact: false, reason: 'non-rectangular-part' };
  }
  if (!SOLID_KINDS.has(def.kind)) return { exact: false, reason: 'non-rectangular-part' };
  if (def.kind !== 'corner' && needsExactBoxCheck(def)) return { exact: false, reason: 'non-rectangular-part' };
  const shape = readPartShape(part.part, def);
  if (!shape) return { exact: false, reason: 'non-rectangular-part' };
  const caps = shape.capabilities ?? {};
  if (caps.bars || caps.clips || caps.wedge || caps.chiral) {
    return { exact: false, reason: 'non-rectangular-part' };
  }
  if (NON_RECT_NAME.test(def.name || '')) return { exact: false, reason: 'non-rectangular-part' };
  return { exact: true, reason: null };
}

function uniqueSorted(values) {
  values.sort((a, b) => a - b);
  const out = [];
  for (const v of values) {
    if (!out.length || v - out[out.length - 1] > 1e-9) out.push(v);
  }
  return out;
}

/** 精确计算一组轴对齐盒在单位格内的并集体积（避免多盒重叠时重复累加）。 */
function unionVolume3D(boxes) {
  if (!boxes.length) return 0;
  if (boxes.length === 1) {
    const b = boxes[0];
    return (b.x1 - b.x0) * (b.y1 - b.y0) * (b.z1 - b.z0);
  }
  const xs = uniqueSorted(boxes.flatMap((b) => [b.x0, b.x1]));
  const ys = uniqueSorted(boxes.flatMap((b) => [b.y0, b.y1]));
  const zs = uniqueSorted(boxes.flatMap((b) => [b.z0, b.z1]));
  let total = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    const mx = (xs[i] + xs[i + 1]) / 2, dx = xs[i + 1] - xs[i];
    for (let j = 0; j + 1 < ys.length; j++) {
      const my = (ys[j] + ys[j + 1]) / 2, dy = ys[j + 1] - ys[j];
      for (let k = 0; k + 1 < zs.length; k++) {
        const mz = (zs[k] + zs[k + 1]) / 2, dz = zs[k + 1] - zs[k];
        for (const b of boxes) {
          if (mx >= b.x0 && mx <= b.x1 && my >= b.y0 && my <= b.y1 && mz >= b.z0 && mz <= b.z1) {
            total += dx * dy * dz;
            break;
          }
        }
      }
    }
  }
  return total;
}

function clipBox(a, b) {
  const x0 = Math.max(a.x0, b.x0), x1 = Math.min(a.x1, b.x1);
  const y0 = Math.max(a.y0, b.y0), y1 = Math.min(a.y1, b.y1);
  const z0 = Math.max(a.z0, b.z0), z1 = Math.min(a.z1, b.z1);
  if (x1 - x0 <= EPS || y1 - y0 <= EPS || z1 - z0 <= EPS) return null;
  return { x0, x1, y0, y1, z0, z1 };
}

function rayHitsBox(ox, oy, oz, dx, dy, dz, b) {
  let tMin = 0, tMax = Infinity;
  if (Math.abs(dx) <= 1e-12) {
    if (ox < b.x0 - RAY_EPS || ox > b.x1 + RAY_EPS) return false;
  } else {
    let t1 = (b.x0 - ox) / dx, t2 = (b.x1 - ox) / dx;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax + RAY_EPS) return false;
  }
  if (Math.abs(dy) <= 1e-12) {
    if (oy < b.y0 - RAY_EPS || oy > b.y1 + RAY_EPS) return false;
  } else {
    let t1 = (b.y0 - oy) / dy, t2 = (b.y1 - oy) / dy;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax + RAY_EPS) return false;
  }
  if (Math.abs(dz) <= 1e-12) {
    if (oz < b.z0 - RAY_EPS || oz > b.z1 + RAY_EPS) return false;
  } else {
    let t1 = (b.z0 - oz) / dz, t2 = (b.z1 - oz) / dz;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax + RAY_EPS) return false;
  }
  return tMax > RAY_EPS && tMin <= tMax + RAY_EPS;
}

function validGeometricViews(grid) {
  const seen = new Set();
  const out = [];
  for (const view of grid.colorViews) {
    if (!view || typeof view !== 'object') continue;
    const { photoId, w, h, cam } = view;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    if (!Number.isSafeInteger(w) || w <= 0 || !Number.isSafeInteger(h) || h <= 0) continue;
    if (!Array.isArray(cam?.dir) || cam.dir.length < 3) continue;
    const [dx, dy, dz] = cam.dir;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) continue;
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 1e-9)) continue;
    seen.add(photoId);
    out.push({ view, photoId, w, h, dir: [dx / len, dy / len, dz / len] });
  }
  return out;
}

function inFrame(pt, w, h) {
  return pt[0] >= -FRAME_EPS && pt[0] <= w - 1 + FRAME_EPS
    && pt[1] >= -FRAME_EPS && pt[1] <= h - 1 + FRAME_EPS;
}

function parseUnit(unit) {
  if (!unit || typeof unit !== 'object') throw new TypeError('unit 必须是对象');
  const { axis, x, y, z, plane } = unit;
  if (axis !== 'x' && axis !== 'z') throw new TypeError(`unit.axis 必须是 'x' 或 'z'，收到 ${JSON.stringify(axis)}`);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) {
    throw new TypeError(`unit 的 x/y/z 必须是安全整数，收到 ${JSON.stringify({ x, y, z })}`);
  }
  const expectedPlane = axis === 'x' ? x + 1 : z + 1;
  if (plane !== undefined && plane !== expectedPlane) {
    throw new TypeError(`unit.plane 与 axis/坐标不一致：期望 ${expectedPlane}，收到 ${JSON.stringify(plane)}`);
  }
  return { axis, x, y, z, plane: expectedPlane };
}

/**
 * 构建参考结构的砖缝真值标签器与逐视角几何可见性投影器（同步、只读）。
 *
 * @param {object} input
 * @param {object} input.truth   参考模型 `{ parts: [...] }`
 * @param {object} input.catalog 零件目录 `{ parts: {...} }`
 * @param {{xStuds:number,zStuds:number,yPlates:number}} input.dims 18C 声明尺寸
 * @returns {{ origin: [number, number, number], labelUnit: (arg: { unit: object, grid: object }) => object }}
 */
export function createSeamReference({ truth, catalog, dims } = {}) {
  if (!truth || typeof truth !== 'object' || !Array.isArray(truth.parts) || !truth.parts.length) {
    throw new TypeError('truth.parts 必须是非空数组');
  }
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') {
    throw new TypeError('catalog 必须是包含 parts 的目录对象');
  }
  if (!dims || typeof dims !== 'object') {
    throw new TypeError('dims 必须是 { xStuds, zStuds, yPlates }');
  }
  const xStuds = assertPositiveInt('dims.xStuds', dims.xStuds);
  const zStuds = assertPositiveInt('dims.zStuds', dims.zStuds);
  const yPlates = assertPositiveInt('dims.yPlates', dims.yPlates);

  const rawParts = [];
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;

  for (let i = 0; i < truth.parts.length; i++) {
    const p = truth.parts[i];
    if (!p || typeof p.part !== 'string' || !catalog.parts[p.part]) {
      throw new TypeError(`truth.parts[${i}] 缺少目录中的有效零件定义：${JSON.stringify(p?.part)}`);
    }
    const def = catalog.parts[p.part];
    if (def.occupies === false) continue;
    const boxes = partBoxes(p, def);
    if (!Array.isArray(boxes)) throw new TypeError(`truth.parts[${i}] 的 partBoxes 返回异常`);
    const cleanBoxes = [];
    for (const b of boxes) {
      if (!b || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) {
        throw new TypeError(`truth.parts[${i}] 的包围盒含非有限值`);
      }
      if (b.x1 - b.x0 <= EPS || b.y1 - b.y0 <= EPS || b.z1 - b.z0 <= EPS) continue;
      if (b.x0 < minX) minX = b.x0; if (b.x1 > maxX) maxX = b.x1;
      if (b.y0 < minY) minY = b.y0; if (b.y1 > maxY) maxY = b.y1;
      if (b.z0 < minZ) minZ = b.z0; if (b.z1 > maxZ) maxZ = b.z1;
      cleanBoxes.push({ x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, z0: b.z0, z1: b.z1 });
    }
    if (!cleanBoxes.length) continue;
    const fidelity = classifyPartFidelity(p, def);
    rawParts.push({ partIdx: i, exact: fidelity.exact, nonExactReason: fidelity.reason, rawBoxes: cleanBoxes });
  }

  if (minX === Infinity) {
    throw new Error('truth 没有任何实体包围盒（partBoxes 全空）');
  }

  const spanX = maxX - minX, spanY = maxY - minY, spanZ = maxZ - minZ;
  if (Math.abs(spanX - xStuds) > ALIGN_TOL
    || Math.abs(spanY - yPlates) > ALIGN_TOL
    || Math.abs(spanZ - zStuds) > ALIGN_TOL) {
    throw new RangeError(
      `truth 名义包围盒尺寸 [${spanX.toFixed(3)}, ${spanY.toFixed(3)}, ${spanZ.toFixed(3)}] 与声明 dims ` +
      `[${xStuds}, ${yPlates}, ${zStuds}] 不对齐`
    );
  }

  const ox = cleanZero(minX), oy = cleanZero(minY), oz = cleanZero(minZ);
  const partByIdx = new Map();
  const cellMap = new Map();
  const allWorldBoxes = [];

  for (const item of rawParts) {
    let allInt = true;
    const shifted = [];
    for (const b of item.rawBoxes) {
      const gb = {
        x0: b.x0 - ox, x1: b.x1 - ox,
        y0: b.y0 - oy, y1: b.y1 - oy,
        z0: b.z0 - oz, z1: b.z1 - oz,
      };
      if (!isIntBox(gb)) allInt = false;
      shifted.push(gb);
    }
    const exact = item.exact && allInt;
    const nonExactReason = item.exact ? (allInt ? null : 'off-grid-part') : item.nonExactReason;
    partByIdx.set(item.partIdx, { exact, nonExactReason });
    for (const gb of shifted) {
      allWorldBoxes.push({
        x0: gb.x0, x1: gb.x1,
        y0: gb.y0 * PLATE, y1: gb.y1 * PLATE,
        z0: gb.z0, z1: gb.z1,
      });
      const cx0 = Math.floor(gb.x0 + EPS), cx1 = Math.ceil(gb.x1 - EPS) - 1;
      const cy0 = Math.floor(gb.y0 + EPS), cy1 = Math.ceil(gb.y1 - EPS) - 1;
      const cz0 = Math.floor(gb.z0 + EPS), cz1 = Math.ceil(gb.z1 - EPS) - 1;
      for (let cy = cy0; cy <= cy1; cy++) {
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            const key = cellKey(cx, cy, cz);
            let list = cellMap.get(key);
            if (!list) { list = []; cellMap.set(key, list); }
            list.push({ partIdx: item.partIdx, box: gb });
          }
        }
      }
    }
  }

  const cellCache = new Map();
  function inspectCell(cx, cy, cz) {
    const key = cellKey(cx, cy, cz);
    if (cellCache.has(key)) return cellCache.get(key);
    const outOfBounds = cx < 0 || cx >= xStuds || cy < 0 || cy >= yPlates || cz < 0 || cz >= zStuds;
    const entries = cellMap.get(key);
    if (!entries || !entries.length) {
      const res = { kind: 'empty', outOfBounds };
      cellCache.set(key, res);
      return res;
    }
    const cellBox = { x0: cx, x1: cx + 1, y0: cy, y1: cy + 1, z0: cz, z1: cz + 1 };
    const byPart = new Map();
    for (const { partIdx, box } of entries) {
      const clipped = clipBox(box, cellBox);
      if (!clipped) continue;
      let list = byPart.get(partIdx);
      if (!list) { list = []; byPart.set(partIdx, list); }
      list.push(clipped);
    }
    let res;
    if (!byPart.size) {
      res = { kind: 'empty', outOfBounds };
    } else if (byPart.size > 1) {
      res = { kind: 'complex', reason: 'multi-part-cell' };
    } else {
      const [[partIdx, clips]] = byPart.entries();
      const vol = unionVolume3D(clips);
      const info = partByIdx.get(partIdx);
      if (!info.exact) {
        res = {
          kind: 'complex',
          reason: info.nonExactReason === 'side-mounted-part'
            ? 'side-mounted-part'
            : (vol < 1 - VOL_EPS ? 'partial-occupancy' : info.nonExactReason),
        };
      } else if (vol < 1 - VOL_EPS) {
        res = { kind: 'complex', reason: 'partial-occupancy' };
      } else {
        res = { kind: 'full', partIdx };
      }
    }
    cellCache.set(key, res);
    return res;
  }

  function slabHasMaterial(x0, x1, y0, y1, z0, z1) {
    const slab = { x0, x1, y0, y1, z0, z1 };
    const cx0 = Math.floor(x0 + EPS), cx1 = Math.ceil(x1 - EPS) - 1;
    const cy0 = Math.floor(y0 + EPS), cy1 = Math.ceil(y1 - EPS) - 1;
    const cz0 = Math.floor(z0 + EPS), cz1 = Math.ceil(z1 - EPS) - 1;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const entries = cellMap.get(cellKey(cx, cy, cz));
          if (!entries) continue;
          for (const { box } of entries) {
            if (clipBox(box, slab)) return true;
          }
        }
      }
    }
    return false;
  }

  function exposedFaces(axis, x, y, z) {
    const dx = axis === 'x' ? 1 : 0, dz = axis === 'z' ? 1 : 0;
    const wy0 = y * PLATE, wy1 = (y + 1) * PLATE;
    const faces = [];
    if (!slabHasMaterial(x, x + 1, y + 1, y + 1 + SLAB_DEPTH, z, z + 1)
      && !slabHasMaterial(x + dx, x + dx + 1, y + 1, y + 1 + SLAB_DEPTH, z + dz, z + dz + 1)) {
      faces.push(axis === 'x'
        ? { face: 'top', normal: [0, 1, 0], from: [x + 1, wy1, z], to: [x + 1, wy1, z + 1] }
        : { face: 'top', normal: [0, 1, 0], from: [x, wy1, z + 1], to: [x + 1, wy1, z + 1] });
    }
    if (axis === 'x') {
      if (!slabHasMaterial(x, x + 1, y, y + 1, z - SLAB_DEPTH, z)
        && !slabHasMaterial(x + 1, x + 2, y, y + 1, z - SLAB_DEPTH, z)) {
        faces.push({ face: 'side-z-', normal: [0, 0, -1], from: [x + 1, wy0, z], to: [x + 1, wy1, z] });
      }
      if (!slabHasMaterial(x, x + 1, y, y + 1, z + 1, z + 1 + SLAB_DEPTH)
        && !slabHasMaterial(x + 1, x + 2, y, y + 1, z + 1, z + 1 + SLAB_DEPTH)) {
        faces.push({ face: 'side-z+', normal: [0, 0, 1], from: [x + 1, wy0, z + 1], to: [x + 1, wy1, z + 1] });
      }
    } else {
      if (!slabHasMaterial(x - SLAB_DEPTH, x, y, y + 1, z, z + 1)
        && !slabHasMaterial(x - SLAB_DEPTH, x, y, y + 1, z + 1, z + 2)) {
        faces.push({ face: 'side-x-', normal: [-1, 0, 0], from: [x, wy0, z + 1], to: [x, wy1, z + 1] });
      }
      if (!slabHasMaterial(x + 1, x + 1 + SLAB_DEPTH, y, y + 1, z, z + 1)
        && !slabHasMaterial(x + 1, x + 1 + SLAB_DEPTH, y, y + 1, z + 1, z + 2)) {
        faces.push({ face: 'side-x+', normal: [1, 0, 0], from: [x + 1, wy0, z + 1], to: [x + 1, wy1, z + 1] });
      }
    }
    return faces;
  }

  function segmentOccluded(face, dir) {
    const { from, to, normal } = face;
    for (const t of SAMPLE_TS) {
      const rx = from[0] + (to[0] - from[0]) * t + normal[0] * RAY_OFFSET;
      const ry = from[1] + (to[1] - from[1]) * t + normal[1] * RAY_OFFSET;
      const rz = from[2] + (to[2] - from[2]) * t + normal[2] * RAY_OFFSET;
      for (const b of allWorldBoxes) {
        if (rayHitsBox(rx, ry, rz, dir[0], dir[1], dir[2], b)) return true;
      }
    }
    return false;
  }

  const unitCache = new Map();
  function classifyUnit(axis, x, y, z) {
    const key = `${axis}|${x}|${y}|${z}`;
    if (unitCache.has(key)) return unitCache.get(key);
    const dx = axis === 'x' ? 1 : 0, dz = axis === 'z' ? 1 : 0;
    const a = inspectCell(x, y, z);
    const b = inspectCell(x + dx, y, z + dz);
    let out;
    if (a.kind === 'empty' || b.kind === 'empty') {
      const reason = (a.outOfBounds || b.outOfBounds)
        ? 'out-of-bounds'
        : (a.kind === 'empty' && b.kind === 'empty' ? 'empty-both-sides' : 'missing-side');
      out = { label: 'void', reason, faces: [] };
    } else if (a.kind === 'complex' || b.kind === 'complex') {
      const reasons = [a.reason, b.reason].filter(Boolean);
      const reason = COMPLEX_PRIORITY.find((r) => reasons.includes(r)) ?? 'non-rectangular-part';
      out = { label: 'unknown', reason, faces: [] };
    } else {
      const label = a.partIdx === b.partIdx ? 'solid' : 'seam';
      const reason = label === 'solid' ? 'same-part' : 'distinct-parts';
      out = { label, reason, faces: exposedFaces(axis, x, y, z) };
    }
    unitCache.set(key, out);
    return out;
  }

  function labelUnit({ unit, grid } = {}) {
    const { axis, x, y, z } = parseUnit(unit);
    if (!grid || typeof grid !== 'object'
      || !Array.isArray(grid.colorViews)
      || typeof grid.projectVoxelToView !== 'function') {
      throw new TypeError('grid 必须提供 colorViews 数组和 projectVoxelToView 函数');
    }
    const { label, reason, faces } = classifyUnit(axis, x, y, z);
    if ((label !== 'seam' && label !== 'solid') || !faces.length) {
      return { label, reason, visibleIn: [], segments: [] };
    }
    const views = validGeometricViews(grid);
    const visibleSet = new Set();
    const visibleIn = [];
    const segments = [];
    for (const { view, photoId, w, h, dir } of views) {
      for (const face of faces) {
        const facing = face.normal[0] * dir[0] + face.normal[1] * dir[1] + face.normal[2] * dir[2];
        if (!(facing >= MIN_FACING)) continue;
        if (segmentOccluded(face, dir)) continue;
        let p0, p1;
        try {
          p0 = grid.projectVoxelToView(face.from[0], face.from[1], face.from[2], view, identity);
          p1 = grid.projectVoxelToView(face.to[0], face.to[1], face.to[2], view, identity);
        } catch {
          continue;
        }
        if (!Array.isArray(p0) || p0.length < 2 || !Array.isArray(p1) || p1.length < 2) continue;
        if (!Number.isFinite(p0[0]) || !Number.isFinite(p0[1]) || !Number.isFinite(p1[0]) || !Number.isFinite(p1[1])) continue;
        const q0 = [cleanZero(p0[0]), cleanZero(p0[1])];
        const q1 = [cleanZero(p1[0]), cleanZero(p1[1])];
        if (!inFrame(q0, w, h) || !inFrame(q1, w, h)) continue;
        if (!(Math.hypot(q1[0] - q0[0], q1[1] - q0[1]) > MIN_SEG_PX)) continue;
        segments.push({ photoId, face: face.face, p0: q0, p1: q1 });
        if (!visibleSet.has(photoId)) {
          visibleSet.add(photoId);
          visibleIn.push(photoId);
        }
      }
    }
    return { label, reason, visibleIn, segments };
  }

  return { origin: [ox, oy, oz], labelUnit };
}
