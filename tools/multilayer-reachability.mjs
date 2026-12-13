/**
 * @fileoverview Phase 19-F —— 离线诊断局部精确替换的几何可达性。
 *
 * ## 它回答什么
 * 在 19-D / 18-F 离线评测中出现零个 `allAddedExact` 时，本模块把「参考模型中的哪些普通砖板
 * 在 19-A 既有静态与物理约束下能够成组换回」做精确的离线诊断，区分：
 *   1. 原本已精确一致的不变件（含「仅颜色不同」的几何未变件）；
 *   2. 严格满足 19-A 静态规则且确为局部改动的最小闭合替换（`eligible === true`），并在内存中
 *      用既有 `validate` 双审计、外部接口守恒、零穿模、单连通、原告警无新增及 19-A 步序策略
 *      核实物理可行性（`physicalValid`）；
 *   3. 因何种具体约束被阻断（原件上锁/非普通、目标特殊/不在目录/不在索引、占据不符、
 *      基线多色/逐格颜色改变、非连通、超过 19-A 件数/XZ面积/Y跨度/体积/新增件预算、孤立件等）；
 *   4. 独立拆出「忽略参考色时的几何可达性（`noColor`）」与「颜色阻断（基线单色仅目标色异 vs
 *      基线跨色）」——绝不把粗略上界冒充可实施。
 *
 * ## 为什么「正体积重叠二部图连通分量」在严格整件替换下成立
 * 假设局部替换从基线移除子集 R、换入归零参考子集 A，并满足：
 *   · 严格整件替换（不可切割零件）、不变形（坐标与几何盒刚性保持）、不留残片（无空洞/穿模）。
 * 则替换前后的实体占据必须严格相等（vol(R) = vol(A) 且 ⋃B(R) = ⋃B(A)）。
 * 若基线件 m ∈ R 与归零参考件 t 有正体积三维重叠，则 t 必须进入 A（否则 t 在 m 内的体积
 * 既无法保留原件又会残留缺口或穿模）；对称地，若 t ∈ A 与基线件 m 有正体积重叠，则 m 必须
 * 进入 R（否则 t 与未移除的 m 发生三维穿模）。
 * 先排除原本已精确一致的 1 对 1 不变件（保持不动即已实现该参考件，等价于 19-A `pruneIdentical`），
 * 再在剩余基线件与参考件之间按正体积重叠求二部图连通分量，即得到唯一、极小的闭合替换单元：
 * 任何更小的非空真子集都必然留下残片或穿模，任何更大的闭合替换都是若干最小分量的并集。
 * 当基线与参考在整面墙/整层持续错缝时，重叠链会自动把整片锁进同一个大闭包，从而直接证明
 * 不存在更小的局部整件精确替换（而非搜索器漏搜）。
 *
 * ## 边界与隔离
 * - 纯同步、只读、确定性、零 I/O、不联网、不修改入参；
 * - 仅离线诊断消费，严禁导出可应用模型或完整零件列表，不参与生产生成、评分或排序；
 * - 不按模型名、样本名或候选 id 做任何特判。
 */
import { isDeepStrictEqual } from 'node:util';
import { boxesCollide, needsExactBoxCheck, partBoxes, unionBox } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { validate } from '../src/core/core.js';
import { partCenter, rotatedSize, ROTS, UPS } from '../src/core/geom/transforms.js';
import { normalizePose, STANDING_POSE } from '../src/core/part-pose.js';
import {
  contacts, localIds, noNewWarnings, protectedIds, usable, warningKeys,
} from '../src/core/convert/choices/local-search.js';
import { compareLocalParts } from './local-part-truth.mjs';

const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });
const SCALE = 1e6; // 与 local-part-truth / localToWorld 的 r6 同精度，整数运算避尾差。
const OVERLAP_EPS = 10; // 1e-5 格/片：过滤 r6 贴面 1-ULP 噪声，保留全部真实正体积重叠。

// 与 tools/multilayer-solver.mjs (19-A) 逐项对齐的静态预算常量。
export const REACHABILITY_LIMITS = Object.freeze({
  MAX_REGION_PARTS: 6,
  MAX_REGION_VOXELS: 72,
  MAX_REGION_XZ_AREA: 16,
  MAX_REGION_Y_SPAN: 6,
  MAX_COVER_PIECES: 10,
  MAX_ADDED_EXTRA: 4,
});

const PLAIN_NAME_19A = /^(Brick|Plate)\s+\d+\s*x\s*\d+(\s*x\s*\d+)?$/i;
const PLAIN_NAME_18F = /^(Brick|Plate|Tile)( Round)? \d+ x \d+( x \d+)?( Round)?( Open Stud)?$/i;
const DIRS_6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const ZERO_U = [0, 0, 0];

const METHODOLOGY = Object.freeze({
  normalization: '按参考模型有效实体 partBoxes 最小角 [minX, minY, minZ] 刚性平移归零到原网格（x/z 格、y 片，与 18-F 同口径，不旋转、不镜像）。',
  bipartiteClosure: '先排除原本已精确一致的 1 对 1 不变件；在剩余基线件与归零参考件间按真实三维 partBoxes 正体积重叠建二部图，连通分量即为严格整件替换、不变形、不留残片下的唯一最小闭合替换单元。',
  whyExact: '任何更小的非空真子集都会因正体积重叠而导致残片或与保留件穿模；任何更大的闭合替换都是若干最小分量的并集。整片持续错缝会把整片锁进大闭包，直接说明为何不存在更小的局部精确替换。',
  colorSeparation: 'eligible 严格遵循 19-A 静态规则（含逐格颜色守恒）；noColor 独立拆出忽略参考色后的几何可达性，并区分「基线单色仅目标色异（19-A 可在基线色下命中 18-F allAddedExact）」与「基线自身跨多色（连 19-A 区域构造都无法合并）」。',
  noModelExport: '物理可行性仅在内存中使用既有 validate 双审计、外部接口守恒、零穿模与原告警无新增核实，不导出任何可应用模型或零件列表。',
});

const cellKey = (x, y, z) => `${x},${y},${z}`;
const cleanInt = (n) => (Object.is(n, -0) ? 0 : n);
const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function units(v) {
  const n = Math.round(v * SCALE);
  if (!Number.isSafeInteger(n)) throw new RangeError(`坐标超出有效精度：${v}`);
  return n;
}

function isIntUnits(u) {
  return u % SCALE === 0;
}

function unitsToInt(u) {
  return cleanInt(u / SCALE);
}

function assertValidInputs({ model, truth, catalog, grid, index }) {
  if (!catalog?.parts || typeof catalog.parts !== 'object') {
    throw new TypeError('analyzeReachability 缺少 catalog.parts');
  }
  if (!Array.isArray(model?.parts) || model.parts.length === 0) {
    throw new TypeError('analyzeReachability 需要非空的 model.parts');
  }
  if (!Array.isArray(truth?.parts) || truth.parts.length === 0) {
    throw new TypeError('analyzeReachability 需要非空的 truth.parts');
  }
  if (!grid?.data || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || typeof grid.inBounds !== 'function') {
    throw new TypeError('analyzeReachability 需要有效的 grid（含 data/get/idx/inBounds）');
  }
  if (!['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)) {
    throw new TypeError('grid 的 xStuds / yPlates / zStuds 必须为正整数');
  }
  if (grid.data.length !== grid.xStuds * grid.yPlates * grid.zStuds) {
    throw new TypeError('grid.data 长度与三轴尺寸不符');
  }
  if (!index || !Array.isArray(index.variants) || typeof index.at !== 'function') {
    throw new TypeError('analyzeReachability 需要有效的 index（含 variants 与 at()）');
  }

  const checkPartList = (parts, label, requireInCatalog) => {
    const seen = new Set();
    for (const p of parts) {
      if (!p || typeof p !== 'object') throw new TypeError(`${label} 包含非对象零件`);
      const id = p.id;
      if (typeof id !== 'string' || !id.trim() || seen.has(id)) {
        throw new Error(`${label} 的 id 为空或重复：${String(id)}`);
      }
      seen.add(id);
      if (typeof p.part !== 'string' || !p.part.trim()) {
        throw new TypeError(`${label} 零件 ${id} 的 part 无效`);
      }
      if (requireInCatalog && (!Object.hasOwn(catalog.parts, p.part) || !catalog.parts[p.part])) {
        throw new Error(`${label} 零件 ${id} 的件号 ${p.part} 不在 catalog.parts 中`);
      }
      const { snot = 0, rot = 0, up = '+y' } = p;
      if (!Array.isArray(p.at) || p.at.length !== 3 || ![...p.at, snot].every(Number.isFinite)
        || !ROTS.includes(rot) || !UPS.includes(up)) {
        throw new TypeError(`${label} 零件 ${id} 的 at / snot / rot / up 无效`);
      }
    }
  };
  checkPartList(model.parts, 'model.parts', true);
  checkPartList(truth.parts, 'truth.parts', false);
}

/** 19-A 与 19-C 同口径的普通标准矩形砖板判据（砖 3 片 / 板 1 片、满顶凸点、满底孔、实体单盒）。 */
function makePlainChecker(catalog) {
  const cache = new Map();
  return (partId) => {
    if (cache.has(partId)) return cache.get(partId);
    const def = Object.hasOwn(catalog.parts, partId) ? catalog.parts[partId] : null;
    let ok = false;
    if (def && typeof def === 'object'
      && ((def.kind === 'brick' && def.h === 3) || (def.kind === 'plate' && def.h === 1))
      && !needsExactBoxCheck(def) && def.occupies !== false && !def.offGrid
      && Array.isArray(def.size) && def.size.length === 2
      && def.size.every((n) => Number.isInteger(n) && n > 0)
      && (!def.name || PLAIN_NAME_19A.test(String(def.name).trim().replace(/\s+/g, ' ')))
      && !(def.side || def.sideStuds || def.sideFaces || def.studCells || def.antistudCells
        || def.centerStuds || def.clips || def.bars || def.holes || def.pins
        || def.balls || def.sockets || def.chiralPair)) {
      const { studs, receptors } = partConnectors({ part: partId, at: [0, 0, 0] }, def);
      const boxes = partBoxes({ part: partId, at: [0, 0, 0], rot: 0 }, def);
      const [b] = boxes;
      const area = def.size[0] * def.size[1];
      const cellHoles = receptors.filter((r) => Number.isInteger(r.i) && r.i >= 0).length;
      ok = studs.length === area
        && studs.every((s) => s.kind === 'top')
        && receptors.every((r) => r.kind === 'antistud' || r.kind === 'axle')
        && cellHoles === area
        && boxes.length === 1
        && b.x0 === 0 && b.y0 === 0 && b.z0 === 0
        && b.x1 === def.size[0] && b.y1 === def.h && b.z1 === def.size[1];
    }
    cache.set(partId, ok);
    return ok;
  };
}

function isValidVariant(v, catalog, isPlain) {
  if (!v || typeof v !== 'object') return false;
  if (typeof v.part !== 'string' || !Object.hasOwn(catalog.parts, v.part)) return false;
  if (v.rot !== 0 && v.rot !== 90) return false;
  if (!Number.isInteger(v.w) || v.w <= 0 || !Number.isInteger(v.d) || v.d <= 0) return false;
  if (v.h !== 1 && v.h !== 3) return false;
  if (v.kind !== 'brick' && v.kind !== 'plate') return false;
  if (!isPlain(v.part)) return false;
  const def = catalog.parts[v.part];
  if (def.kind !== v.kind || def.h !== v.h) return false;
  const [rw, rd] = rotatedSize(def, v.rot);
  return rw === v.w && rd === v.d;
}

function collectProtected(model) {
  const locked = protectedIds(model);
  for (const m of model.mechanisms ?? []) {
    for (const g of m?.groups ?? []) {
      for (const id of Array.isArray(g) ? g : []) if (typeof id === 'string') locked.add(id);
    }
  }
  return locked;
}

/** 与 18-F `local-part-truth.mjs` 逐字一致的对称转角归一，用于精确不变件判定。 */
function plainRotation18F(def, rot) {
  if (!['brick', 'plate', 'tile', 'round'].includes(def.kind)
    || (def.name && !PLAIN_NAME_18F.test(def.name.trim().replace(/\s+/g, ' ')))
    || def.side || def.sideStuds || def.sideFaces || def.studCells || def.antistudCells || def.centerStuds
    || def.clips || def.bars || def.holes || def.pins || def.balls || def.sockets) return rot;
  return rot % (def.size[0] === def.size[1] ? 90 : 180);
}

function exactPartSignature(part, def, boxesU, originU) {
  if (!def || !boxesU.length) return null;
  const normalized = boxesU.map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1]).sort();
  const center = partCenter(part, def).map((v, i) => units(v) - originU[i]);
  const rot = part.rot ?? 0;
  return JSON.stringify([
    part.part,
    part.up ?? '+y',
    normalizePose(part.pose),
    plainRotation18F(def, rot),
    rotatedSize(def, rot),
    center,
    normalized,
  ]);
}

function boxesToUnits(boxes, originU) {
  const [ox, oy, oz] = originU;
  return boxes.map((b) => ({
    x0: units(b.x0) - ox,
    x1: units(b.x1) - ox,
    y0: units(b.y0) - oy,
    y1: units(b.y1) - oy,
    z0: units(b.z0) - oz,
    z1: units(b.z1) - oz,
  }));
}

function unionBoxU(boxesU) {
  if (!boxesU.length) return null;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxesU) {
    if (b.x0 < x0) x0 = b.x0; if (b.x1 > x1) x1 = b.x1;
    if (b.y0 < y0) y0 = b.y0; if (b.y1 > y1) y1 = b.y1;
    if (b.z0 < z0) z0 = b.z0; if (b.z1 > z1) z1 = b.z1;
  }
  return { x0, x1, y0, y1, z0, z1 };
}

function boxOverlapPositive(a, b) {
  return Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > OVERLAP_EPS
    && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > OVERLAP_EPS
    && Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0) > OVERLAP_EPS;
}

function partsOverlapPositive(a, b) {
  if (!a.aabbU || !b.aabbU || !boxOverlapPositive(a.aabbU, b.aabbU)) return false;
  for (const ba of a.boxesU) {
    for (const bb of b.boxesU) {
      if (boxOverlapPositive(ba, bb)) return true;
    }
  }
  return false;
}

/** 描述单个零件（基线或归零参考），绝不将特殊件/部分格近似为直立整数实心件。 */
function describeItem(p, catalog, originU, isPlain, grid) {
  const inCatalog = Object.hasOwn(catalog.parts, p.part) && Boolean(catalog.parts[p.part]);
  const def = inCatalog ? catalog.parts[p.part] : null;
  let rawBoxes = [];
  if (def && def.occupies !== false) {
    if (!Array.isArray(def.size) || def.size.length !== 2
      || ![...def.size, def.h].every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error(`零件 ${p.part} 的目录尺寸无效`);
    }
    rawBoxes = partBoxes(p, def);
    if (!rawBoxes.length || rawBoxes.some((b) => !(b.x1 > b.x0 && b.y1 > b.y0 && b.z1 > b.z0))) {
      throw new Error(`零件 ${p.id} 没有有效实体盒`);
    }
  }
  const boxesU = boxesToUnits(rawBoxes, originU);
  const aabbU = unionBoxU(boxesU);
  const uprightStanding = (p.up ?? '+y') === '+y' && !p.snot
    && normalizePose(p.pose) === STANDING_POSE && ((p.rot ?? 0) % 90 === 0);
  const plainPart = inCatalog && isPlain(p.part);
  const plainUpright = plainPart && uprightStanding && boxesU.length === 1;

  let intBox = null;
  let inGrid = false;
  if (plainUpright) {
    const b = boxesU[0];
    if (isIntUnits(b.x0) && isIntUnits(b.x1) && isIntUnits(b.y0) && isIntUnits(b.y1)
      && isIntUnits(b.z0) && isIntUnits(b.z1)) {
      const [rw, rd] = rotatedSize(def, p.rot ?? 0);
      const x0 = unitsToInt(b.x0), x1 = unitsToInt(b.x1);
      const y0 = unitsToInt(b.y0), y1 = unitsToInt(b.y1);
      const z0 = unitsToInt(b.z0), z1 = unitsToInt(b.z1);
      if (x1 - x0 === rw && y1 - y0 === def.h && z1 - z0 === rd) {
        intBox = { x0, x1, y0, y1, z0, z1, w: rw, d: rd, h: def.h, vol: rw * rd * def.h };
        inGrid = x0 >= 0 && y0 >= 0 && z0 >= 0
          && x1 <= grid.xStuds && y1 <= grid.yPlates && z1 <= grid.zStuds;
      }
    }
  }

  const exactSig = exactPartSignature(p, def, boxesU, originU);
  return {
    id: p.id,
    part: p,
    def,
    inCatalog,
    occupies: Boolean(def && def.occupies !== false),
    rawBoxes,
    boxesU,
    aabbU,
    plainPart,
    plainUpright,
    intBox,
    inGrid,
    exactSig,
    validColor: Number.isSafeInteger(p.color),
  };
}

/** 构造整数体素归属图（同 19-A，冲突格与部分格记入占位，避免非独占件被误当独占整数体素）。 */
function buildOccupancyMap(items) {
  const occ = new Map();
  for (const item of items) {
    for (const b of item.boxesU) {
      const loX = Math.floor((b.x0 + OVERLAP_EPS) / SCALE);
      const hiX = Math.ceil((b.x1 - OVERLAP_EPS) / SCALE);
      const loY = Math.floor((b.y0 + OVERLAP_EPS) / SCALE);
      const hiY = Math.ceil((b.y1 - OVERLAP_EPS) / SCALE);
      const loZ = Math.floor((b.z0 + OVERLAP_EPS) / SCALE);
      const hiZ = Math.ceil((b.z1 - OVERLAP_EPS) / SCALE);
      for (let y = loY; y < hiY; y++) {
        for (let z = loZ; z < hiZ; z++) {
          for (let x = loX; x < hiX; x++) {
            const k = cellKey(x, y, z);
            if (!occ.has(k)) occ.set(k, item.id);
            else if (occ.get(k) !== item.id) occ.set(k, null);
          }
        }
      }
    }
  }
  return occ;
}

function hasCleanVoxelOwnership(item, occ) {
  if (!item.intBox || !item.inGrid) return false;
  const { x0, x1, y0, y1, z0, z1 } = item.intBox;
  for (let y = y0; y < y1; y++) {
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) {
        if (occ.get(cellKey(x, y, z)) !== item.id) return false;
      }
    }
  }
  return true;
}

function uniqueSortedCoords(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const out = [];
  for (const v of sorted) {
    if (!out.length || v - out[out.length - 1] > OVERLAP_EPS) out.push(v);
  }
  return out;
}

/**
 * 精确判定两组三维轴对齐盒并集是否占据完全相同的空间（含非整数/多盒/空腔/斜砖）。
 * 不把部分格或特殊件近似成直立整数体素。
 */
function boxesUnionEqual(boxesA, boxesB) {
  if (!boxesA.length && !boxesB.length) return true;
  if (!boxesA.length || !boxesB.length) return false;
  const uA = unionBoxU(boxesA);
  const uB = unionBoxU(boxesB);
  if (Math.abs(uA.x0 - uB.x0) > OVERLAP_EPS || Math.abs(uA.x1 - uB.x1) > OVERLAP_EPS
    || Math.abs(uA.y0 - uB.y0) > OVERLAP_EPS || Math.abs(uA.y1 - uB.y1) > OVERLAP_EPS
    || Math.abs(uA.z0 - uB.z0) > OVERLAP_EPS || Math.abs(uA.z1 - uB.z1) > OVERLAP_EPS) {
    return false;
  }
  const xs = uniqueSortedCoords([...boxesA, ...boxesB].flatMap((b) => [b.x0, b.x1]));
  const ys = uniqueSortedCoords([...boxesA, ...boxesB].flatMap((b) => [b.y0, b.y1]));
  const zs = uniqueSortedCoords([...boxesA, ...boxesB].flatMap((b) => [b.z0, b.z1]));
  const nx = xs.length - 1, ny = ys.length - 1, nz = zs.length - 1;
  if (nx <= 0 || ny <= 0 || nz <= 0) return false;
  if (nx * ny * nz > 200000) return false;

  const containsPoint = (boxes, x, y, z) => boxes.some((b) => (
    x > b.x0 && x < b.x1 && y > b.y0 && y < b.y1 && z > b.z0 && z < b.z1
  ));
  for (let iy = 0; iy < ny; iy++) {
    const my = (ys[iy] + ys[iy + 1]) / 2;
    for (let iz = 0; iz < nz; iz++) {
      const mz = (zs[iz] + zs[iz + 1]) / 2;
      for (let ix = 0; ix < nx; ix++) {
        const mx = (xs[ix] + xs[ix + 1]) / 2;
        if (containsPoint(boxesA, mx, my, mz) !== containsPoint(boxesB, mx, my, mz)) return false;
      }
    }
  }
  return true;
}

function collectPlainVoxels(items) {
  const map = new Map();
  let overlap = false;
  for (const item of items) {
    if (!item.intBox) return null;
    const { x0, x1, y0, y1, z0, z1 } = item.intBox;
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) {
          const k = cellKey(x, y, z);
          if (map.has(k)) overlap = true;
          map.set(k, item);
        }
      }
    }
  }
  return { map, overlap };
}

function isConnectedRemovedItems(items) {
  if (items.length <= 1) return true;
  if (items.some((it) => !it.intBox)) return false;
  const owner = new Map();
  for (const it of items) {
    const { x0, x1, y0, y1, z0, z1 } = it.intBox;
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) owner.set(cellKey(x, y, z), it.id);
      }
    }
  }
  const adj = new Map(items.map((it) => [it.id, new Set()]));
  for (const [k, id] of owner) {
    const [x, y, z] = k.split(',').map(Number);
    for (const [dx, dy, dz] of DIRS_6) {
      const nb = owner.get(cellKey(x + dx, y + dy, z + dz));
      if (nb && nb !== id) adj.get(id).add(nb);
    }
  }
  const seen = new Set([items[0].id]);
  const q = [items[0].id];
  while (q.length) {
    const cur = q.pop();
    for (const nb of adj.get(cur)) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
  }
  return seen.size === items.length;
}

function plainRegionMetrics(items) {
  let yMin = Infinity, yMax = -Infinity, vol = 0;
  const cols = new Set();
  for (const it of items) {
    if (!it.intBox) return null;
    const { x0, x1, y0, y1, z0, z1 } = it.intBox;
    if (y0 < yMin) yMin = y0;
    if (y1 > yMax) yMax = y1;
    vol += it.intBox.vol;
    for (let z = z0; z < z1; z++) {
      for (let x = x0; x < x1; x++) cols.add(`${x},${z}`);
    }
  }
  if (!items.length) return { yMin: 0, yMax: 0, ySpan: 0, vol: 0, xzArea: 0 };
  return { yMin, yMax, ySpan: yMax - yMin, vol, xzArea: cols.size };
}

/** 与 19-A `isCrossLayerChange` 同口径：同一 x/z 的上下相邻体素原归属「同件/异件」改变即跨层。 */
function isCrossLayerVoxels(oldMap, newMap) {
  for (const [k, oldA] of oldMap) {
    const [x, y, z] = k.split(',').map(Number);
    const upKey = cellKey(x, y + 1, z);
    const oldB = oldMap.get(upKey);
    if (!oldB) continue;
    const newA = newMap.get(k);
    const newB = newMap.get(upKey);
    if (!newA || !newB) continue;
    if ((oldA.id === oldB.id) !== (newA.id === newB.id)) return true;
  }
  return false;
}

/**
 * 与 19-G 约定的替换签名：
 *   JSON.stringify([removedIds.slice().sort(), addedKeys.sort()])
 *   addedKey = JSON.stringify([part, x0, y0, z0, x1, y1, z1, color])
 * 坐标取归零实体格单盒整数（y 为片），同形方向对称等价，省略新增 id。
 */
export function buildReplacementSignature(removedIds, truthItems, overrideColor = null) {
  const rem = removedIds.slice().sort(byStr);
  const addedKeys = truthItems.map((it) => {
    const { x0, y0, z0, x1, y1, z1 } = it.intBox;
    const color = overrideColor !== null ? overrideColor : it.part.color;
    return JSON.stringify([it.part.part, x0, y0, z0, x1, y1, z1, color]);
  }).sort(byStr);
  return JSON.stringify([rem, addedKeys]);
}

function assignSteps19A(coverSpecs, oldByVoxel, catalog) {
  return coverSpecs.map((p) => {
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    let minStep = Infinity;
    for (let y = y0; y < y0 + def.h; y++) {
      for (let z = z0; z < z0 + d; z++) {
        for (let x = x0; x < x0 + w; x++) {
          const old = oldByVoxel.get(cellKey(x, y, z));
          if (old && Number.isFinite(old.step) && old.step < minStep) minStep = old.step;
        }
      }
    }
    return { ...p, step: Number.isFinite(minStep) ? minStep : 1, status: 'inferred' };
  });
}

function replacementMap3D(added, removedParts, oldByVoxel, catalog) {
  const order = new Map(removedParts.map((p, i) => [p.id, i]));
  const back = new Map();
  for (const p of added) {
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    const counts = new Map();
    for (let y = y0; y < y0 + def.h; y++) {
      for (let z = z0; z < z0 + d; z++) {
        for (let x = x0; x < x0 + w; x++) {
          const old = oldByVoxel.get(cellKey(x, y, z));
          if (old) counts.set(old.id, (counts.get(old.id) ?? 0) + 1);
        }
      }
    }
    let bestId = null, bestCount = 0;
    for (const [oldId, count] of counts) {
      if (count > bestCount || (count === bestCount && order.get(oldId) < order.get(bestId))) {
        bestId = oldId;
        bestCount = count;
      }
    }
    if (bestId !== null) back.set(p.id, bestId);
  }
  return back;
}

/** 在内存中用 19-A 原物理验收口径核实（绝不放宽，绝不导出候选模型）。 */
function verifyPhysicalInMemory({
  model, catalog, removedItems, truthItems, variantByKey, overrideColor,
  existingIds, geometry, beforeWarnings,
}) {
  const removedParts = removedItems.map((it) => it.part);
  const oldByVoxel = new Map();
  for (const it of removedItems) {
    const { x0, x1, y0, y1, z0, z1 } = it.intBox;
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) oldByVoxel.set(cellKey(x, y, z), it.part);
      }
    }
  }

  const coverSpecs = truthItems.map((it) => {
    const { x0, y0, z0, w, d, h } = it.intBox;
    const v = variantByKey.get(`${it.part.part}|${w}x${d}x${h}`);
    const rot = v ? v.rot : ((it.part.rot ?? 0) % 180 === 90 ? 90 : 0);
    const color = overrideColor !== null ? overrideColor : it.part.color;
    return { part: it.part.part, color, at: [x0, y0, z0], rot };
  });

  const stepped = assignSteps19A(coverSpecs, oldByVoxel, catalog);
  const added = localIds(stepped, existingIds, { next: 1 });
  const removedSet = new Set(removedParts.map((p) => p.id));
  const rest = model.parts.filter((p) => !removedSet.has(p.id));
  const insertAt = model.parts.findIndex((p) => removedSet.has(p.id));
  const parts = rest.slice();
  parts.splice(insertAt, 0, ...added);
  const candidateModel = { ...model, parts };

  const outside = rest.map((p) => geometry.get(p.id));
  const reasons = new Set();

  if (added.some((p) => outside.some((q) => boxesCollide(partBoxes(p, catalog.parts[p.part]), q.boxes)))) {
    reasons.add('overlap');
  }
  const beforeContacts = contacts(removedParts, outside, catalog);
  const afterContacts = contacts(added, outside, catalog);
  if (afterContacts.size !== beforeContacts.size || [...beforeContacts].some((k) => !afterContacts.has(k))) {
    reasons.add('external-contacts-changed');
  }

  const report = validate(candidateModel, catalog, AUDIT);
  for (const e of report.errors) reasons.add(e.code);
  if (report.stats?.connectedComponents !== 1) reasons.add('disconnected');
  for (const w of report.warnings) {
    if (w.code !== 'format' && w.code !== 'step-order') reasons.add(w.code);
  }

  const back = replacementMap3D(added, removedParts, oldByVoxel, catalog);
  const afterWarnings = warningKeys(report, new Map(parts.map((p) => [p.id, p])), back);
  if (!noNewWarnings(afterWarnings, beforeWarnings)) {
    const hasNewBaselineWarning = [...afterWarnings.entries()].some(([key, n]) => {
      if (n <= (beforeWarnings.get(key) ?? 0)) return false;
      const [code] = JSON.parse(key);
      return code === 'step-order' || code === 'format';
    });
    if (hasNewBaselineWarning || reasons.size === 0) reasons.add('new-warning');
  }

  return {
    valid: reasons.size === 0,
    reasons: [...reasons].sort(byStr),
    // 仅供本模块内部立即交给 compareLocalParts 做反证，绝不对外暴露。
    _internalCandidate: {
      model: candidateModel,
      removedIds: removedParts.map((p) => p.id),
      addedIds: added.map((p) => p.id),
    },
  };
}

/** 构造基线与归零参考之间按正体积重叠的最小闭合连通分量。 */
function buildBipartiteComponents(remBase, remTruth) {
  const nB = remBase.length;
  const nT = remTruth.length;
  const adjB = Array.from({ length: nB }, () => []);
  const adjT = Array.from({ length: nT }, () => []);

  for (let i = 0; i < nB; i++) {
    const b = remBase[i];
    if (!b.aabbU) continue;
    for (let j = 0; j < nT; j++) {
      const t = remTruth[j];
      if (!t.aabbU) continue;
      if (partsOverlapPositive(b, t)) {
        adjB[i].push(j);
        adjT[j].push(i);
      }
    }
  }

  const seenB = new Uint8Array(nB);
  const seenT = new Uint8Array(nT);
  const raw = [];

  for (let i = 0; i < nB; i++) {
    if (seenB[i]) continue;
    const baseItems = [];
    const truthItems = [];
    const qb = [i];
    seenB[i] = 1;
    while (qb.length) {
      const bi = qb.pop();
      baseItems.push(remBase[bi]);
      for (const tj of adjB[bi]) {
        if (seenT[tj]) continue;
        seenT[tj] = 1;
        truthItems.push(remTruth[tj]);
        for (const bi2 of adjT[tj]) {
          if (!seenB[bi2]) { seenB[bi2] = 1; qb.push(bi2); }
        }
      }
    }
    raw.push({ baseItems, truthItems });
  }

  // 孤立参考件（与任何剩余基线件均无正体积交集）
  for (let j = 0; j < nT; j++) {
    if (seenT[j]) continue;
    seenT[j] = 1;
    raw.push({ baseItems: [], truthItems: [remTruth[j]] });
  }

  return raw;
}

function componentSortKey(c) {
  const allBoxes = [...c.baseItems.flatMap((x) => x.boxesU), ...c.truthItems.flatMap((x) => x.boxesU)];
  const u = unionBoxU(allBoxes);
  return {
    hasBox: u ? 0 : 1,
    y0: u ? u.y0 : Infinity,
    z0: u ? u.z0 : Infinity,
    x0: u ? u.x0 : Infinity,
    firstRem: c.baseItems.map((x) => x.id).sort(byStr)[0] ?? '',
    firstTruth: c.truthItems.map((x) => x.id).sort(byStr)[0] ?? '',
  };
}

function cmpCompKey(a, b) {
  return a.hasBox - b.hasBox
    || a.y0 - b.y0 || a.z0 - b.z0 || a.x0 - b.x0
    || byStr(a.firstRem, b.firstRem) || byStr(a.firstTruth, b.firstTruth);
}

/**
 * 同步诊断局部精确替换的几何可达性与物理可行性。
 *
 * @param {{ model:object, truth:object, catalog:object, grid:object, index:{variants:Array, at:Function} }} input
 * @returns {{ origin:number[], methodology:object, baseline:object, components:Array, stats:object }}
 */
export function analyzeReachability({ model, truth, catalog, grid, index } = {}) {
  assertValidInputs({ model, truth, catalog, grid, index });

  // 1) 按参考实体 partBoxes 最小角确定归零原点（x/z 格、y 片，同 18-F，不旋转不镜像）。
  const truthRawBoxes = [];
  let allTruthInCatalog = true;
  for (const p of truth.parts) {
    const def = Object.hasOwn(catalog.parts, p.part) ? catalog.parts[p.part] : null;
    if (!def) { allTruthInCatalog = false; continue; }
    if (def.occupies === false) continue;
    if (!Array.isArray(def.size) || def.size.length !== 2
      || ![...def.size, def.h].every((v) => Number.isFinite(v) && v > 0)) {
      throw new Error(`参考件 ${p.part} 的目录尺寸无效`);
    }
    const boxes = partBoxes(p, def);
    if (!boxes.length || boxes.some((b) => !(b.x1 > b.x0 && b.y1 > b.y0 && b.z1 > b.z0))) {
      throw new Error(`参考件 ${p.id} 没有有效实体盒`);
    }
    truthRawBoxes.push(...boxes);
  }
  const truthUnion = unionBox(truthRawBoxes);
  if (!truthUnion) throw new Error('truth 没有有效实体，无法确定网格原点');
  const originU = [units(truthUnion.x0), units(truthUnion.y0), units(truthUnion.z0)];
  const origin = originU.map((u) => cleanInt(u / SCALE));
  const truthSpanU = [
    units(truthUnion.x1) - originU[0],
    units(truthUnion.y1) - originU[1],
    units(truthUnion.z1) - originU[2],
  ];

  // 2) 19-A 同口径的普通件判据、目录索引过滤、受保护件集合与基线静态/物理状态。
  const isPlain = makePlainChecker(catalog);
  const variantByKey = new Map();
  for (const v of index.variants) {
    if (!isValidVariant(v, catalog, isPlain)) continue;
    const k = `${v.part}|${v.w}x${v.d}x${v.h}`;
    if (!variantByKey.has(k)) variantByKey.set(k, v);
  }

  const locked = collectProtected(model);
  const baseItems = model.parts.map((p) => describeItem(p, catalog, ZERO_U, isPlain, grid));
  const truthItems = truth.parts.map((p) => describeItem(p, catalog, originU, isPlain, grid));
  const baseOcc = buildOccupancyMap(baseItems);
  const truthOcc = buildOccupancyMap(truthItems);

  const baselineReport = validate(model, catalog, AUDIT);
  const baselineUsable = usable(baselineReport, model);
  const baselineIssues = [];
  if (!baselineReport.ok) {
    for (const e of baselineReport.errors) baselineIssues.push(`error:${e.code}`);
  }
  if (baselineReport.stats?.connectedComponents !== 1) {
    baselineIssues.push(`connectedComponents:${baselineReport.stats?.connectedComponents ?? 'unknown'}`);
  }
  for (const w of baselineReport.warnings) {
    if (w.code !== 'format' && w.code !== 'step-order') baselineIssues.push(`warning:${w.code}`);
    if (w.code === 'format' && model.format !== undefined) baselineIssues.push('warning:format');
  }

  const geometry = new Map();
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    geometry.set(p.id, { id: p.id, boxes: partBoxes(p, def), ...partConnectors(p, def) });
  }
  const existingIds = new Set(model.parts.map((p) => p.id));
  const beforeWarnings = warningKeys(baselineReport, new Map(model.parts.map((p) => [p.id, p])), new Map());

  // 3) 先排除原本已精确一致的 1 对 1 不变件（先配同色精确一致，再配仅色异的精确几何一致）。
  const truthByExactSig = new Map();
  for (const t of truthItems) {
    if (!t.exactSig) continue;
    if (!truthByExactSig.has(t.exactSig)) truthByExactSig.set(t.exactSig, []);
    truthByExactSig.get(t.exactSig).push(t);
  }
  const matchedBase = new Set();
  const matchedTruth = new Set();
  const exactUnchangedPairs = [];
  const exactColorOnlyPairs = [];

  for (const b of baseItems) {
    if (!b.exactSig) continue;
    const pool = truthByExactSig.get(b.exactSig);
    if (!pool) continue;
    const sameColor = pool.find((t) => !matchedTruth.has(t.id) && t.part.color === b.part.color);
    if (sameColor) {
      matchedBase.add(b.id);
      matchedTruth.add(sameColor.id);
      exactUnchangedPairs.push({ baseItems: [b], truthItems: [sameColor], kind: 'exact-unchanged' });
    }
  }
  for (const b of baseItems) {
    if (matchedBase.has(b.id) || !b.exactSig) continue;
    const pool = truthByExactSig.get(b.exactSig);
    if (!pool) continue;
    const diffColor = pool.find((t) => !matchedTruth.has(t.id));
    if (diffColor) {
      matchedBase.add(b.id);
      matchedTruth.add(diffColor.id);
      exactColorOnlyPairs.push({ baseItems: [b], truthItems: [diffColor], kind: 'exact-color-only' });
    }
  }

  // 4) 剩余基线件与参考件按真实三维正体积重叠构二部图，求最小闭合连通分量。
  const remainingBase = baseItems.filter((b) => !matchedBase.has(b.id));
  const remainingTruth = truthItems.filter((t) => !matchedTruth.has(t.id));
  const bipartiteGroups = buildBipartiteComponents(remainingBase, remainingTruth)
    .map((g) => ({ ...g, kind: 'changed' }));

  const allGroups = [...exactUnchangedPairs, ...exactColorOnlyPairs, ...bipartiteGroups]
    .map((g) => ({ ...g, _sort: componentSortKey(g) }))
    .sort((a, b) => cmpCompKey(a._sort, b._sort));

  // 5) 逐分量按 19-A 静态规则归因 + 对 eligible（以及仅色阻断分量）做内存物理验证。
  const components = [];
  const internalEligibleForOracle = [];
  const internalNoColorForOracle = [];

  for (let idx = 0; idx < allGroups.length; idx++) {
    const group = allGroups[idx];
    const compId = `comp-${idx + 1}`;
    const bList = group.baseItems.slice().sort((a, b) => byStr(a.id, b.id));
    const tList = group.truthItems.slice().sort((a, b) => byStr(a.id, b.id));
    const removedIds = bList.map((b) => b.id);
    const truthIds = tList.map((t) => t.id);

    const bMetrics = bList.every((b) => b.intBox) ? plainRegionMetrics(bList) : null;
    const tMetrics = tList.every((t) => t.intBox) ? plainRegionMetrics(tList) : null;
    const metrics = {
      removedCount: bList.length,
      truthCount: tList.length,
      removedVoxels: bMetrics ? bMetrics.vol : null,
      truthVoxels: tMetrics ? tMetrics.vol : null,
      xzArea: bMetrics ? bMetrics.xzArea : (tMetrics ? tMetrics.xzArea : null),
      ySpan: bMetrics ? bMetrics.ySpan : (tMetrics ? tMetrics.ySpan : null),
      addedDelta: tList.length - bList.length,
    };

    if (group.kind === 'exact-unchanged') {
      components.push({
        id: compId,
        removedIds,
        truthIds,
        eligible: false,
        physicalValid: null,
        physicalReasons: [],
        reasons: ['exact-unchanged'],
        crossLayer: false,
        signature: null,
        metrics,
        noColor: {
          geometryEligible: false,
          monochromeBaseline: true,
          colorBlockedOnly: false,
          baselineMulticolor: false,
          truthColorMismatch: false,
          physicalValid: null,
          physicalReasons: [],
          reasons: ['exact-unchanged'],
          baselineColorSignature: null,
        },
        partMatchSummary: { exactPartCount: 1, exactPartColorCount: 1 },
        oracleVerified: null,
      });
      continue;
    }

    if (group.kind === 'exact-color-only') {
      components.push({
        id: compId,
        removedIds,
        truthIds,
        eligible: false,
        physicalValid: null,
        physicalReasons: [],
        reasons: ['exact-part-unchanged', 'voxel-color-changed'],
        crossLayer: false,
        signature: null,
        metrics,
        noColor: {
          geometryEligible: false,
          monochromeBaseline: true,
          colorBlockedOnly: false,
          baselineMulticolor: false,
          truthColorMismatch: true,
          physicalValid: null,
          physicalReasons: [],
          reasons: ['exact-part-unchanged'],
          baselineColorSignature: null,
        },
        partMatchSummary: { exactPartCount: 1, exactPartColorCount: 0 },
        oracleVerified: null,
      });
      continue;
    }

    // 变更分量：逐项独立检测所有非颜色与颜色阻断理由。
    const geomReasons = new Set();
    const colorReasons = new Set();

    if (bList.length === 0) {
      geomReasons.add('isolated-truth');
      geomReasons.add('occupancy-mismatch');
    }
    if (tList.length === 0) {
      geomReasons.add('isolated-baseline');
      geomReasons.add('occupancy-mismatch');
    }

    // 基线侧检查
    let allBasePlainClean = bList.length > 0;
    for (const b of bList) {
      if (locked.has(b.id)) geomReasons.add('baseline-protected');
      if (!b.plainUpright) {
        geomReasons.add('baseline-not-plain');
        allBasePlainClean = false;
      } else if (!b.intBox || !b.inGrid || !hasCleanVoxelOwnership(b, baseOcc)) {
        geomReasons.add('baseline-off-grid');
        allBasePlainClean = false;
      }
      if (!b.validColor) colorReasons.add('baseline-invalid-color');
    }

    // 参考目标侧检查
    let allTruthPlainClean = tList.length > 0;
    for (const t of tList) {
      if (!t.inCatalog) {
        geomReasons.add('target-not-in-catalog');
        allTruthPlainClean = false;
        continue;
      }
      if (!t.occupies || !t.plainUpright) {
        geomReasons.add('target-special');
        allTruthPlainClean = false;
        continue;
      }
      if (!t.intBox || !t.inGrid || !hasCleanVoxelOwnership(t, truthOcc)) {
        geomReasons.add('target-off-grid');
        allTruthPlainClean = false;
        continue;
      }
      const vKey = `${t.part.part}|${t.intBox.w}x${t.intBox.d}x${t.intBox.h}`;
      if (!variantByKey.has(vKey)) {
        geomReasons.add('target-not-in-index');
      }
      if (!t.validColor) colorReasons.add('target-invalid-color');
    }

    // 精确三维占据守恒检查（对直立整数体素走精确体素集，对非整数/多盒/特殊件走精确 3D 盒并集）
    let occupancyEqual = false;
    let baseVoxelMap = null;
    let truthVoxelMap = null;
    if (bList.length > 0 && tList.length > 0) {
      if (allBasePlainClean && allTruthPlainClean) {
        const bv = collectPlainVoxels(bList);
        const tv = collectPlainVoxels(tList);
        if (bv && tv && !bv.overlap && !tv.overlap && bv.map.size === tv.map.size) {
          occupancyEqual = true;
          for (const k of bv.map.keys()) {
            if (!tv.map.has(k)) { occupancyEqual = false; break; }
          }
        }
        if (occupancyEqual) {
          baseVoxelMap = bv.map;
          truthVoxelMap = tv.map;
        }
      } else {
        const boxesB = bList.flatMap((b) => b.boxesU);
        const boxesT = tList.flatMap((t) => t.boxesU);
        occupancyEqual = boxesUnionEqual(boxesB, boxesT);
      }
      if (!occupancyEqual) geomReasons.add('occupancy-mismatch');
    }

    // 若占据守恒且目标皆为普通件，再用注入的 index.at({x,y,z,cells}) 复核（防止受限 index 放行）。
    if (occupancyEqual && allTruthPlainClean && truthVoxelMap) {
      const cellSet = new Set(truthVoxelMap.keys());
      for (const t of tList) {
        const { x0, y0, z0, w, d, h } = t.intBox;
        const vKey = `${t.part.part}|${w}x${d}x${h}`;
        if (!variantByKey.has(vKey)) continue;
        const fits = index.at({ x: x0, y: y0, z: z0, cells: cellSet });
        const matched = Array.isArray(fits) && fits.some((opt) => (
          isValidVariant(opt, catalog, isPlain)
          && opt.part === t.part.part && opt.w === w && opt.d === d && opt.h === h
        ));
        if (!matched) geomReasons.add('target-not-in-index');
      }
    }

    // 6-邻接连通检查（与 19-A isConnectedRemoved 同口径）
    if (bList.length > 1 && allBasePlainClean) {
      if (!isConnectedRemovedItems(bList)) geomReasons.add('removed-disconnected');
    }

    // 19-A 区域规模与新增件预算检查
    if (bList.length > REACHABILITY_LIMITS.MAX_REGION_PARTS) {
      geomReasons.add('exceeds-region-parts');
    }
    if (bMetrics) {
      if (bMetrics.xzArea > REACHABILITY_LIMITS.MAX_REGION_XZ_AREA) geomReasons.add('exceeds-region-xz-area');
      if (bMetrics.ySpan > REACHABILITY_LIMITS.MAX_REGION_Y_SPAN) geomReasons.add('exceeds-region-y-span');
      if (bMetrics.vol > REACHABILITY_LIMITS.MAX_REGION_VOXELS) geomReasons.add('exceeds-region-voxels');
    }
    if (bList.length > 0 && tList.length > 0) {
      const volCap = bMetrics ? bMetrics.vol : Infinity;
      const maxPieces = Math.min(
        REACHABILITY_LIMITS.MAX_COVER_PIECES,
        Math.max(bList.length + REACHABILITY_LIMITS.MAX_ADDED_EXTRA, 6),
        volCap,
      );
      if (tList.length > maxPieces) geomReasons.add('exceeds-added-budget');
    }

    // 颜色检查：区分「基线跨多色（连 19-A 区域都无法合入）」与「基线单色但参考色不同（19-A 可在基线色下命中件号）」
    const baseColors = new Set(bList.map((b) => b.part.color));
    const monochromeBaseline = bList.length > 0 && baseColors.size === 1 && bList.every((b) => b.validColor);
    const baselineMulticolor = bList.length > 0 && baseColors.size > 1;
    let truthColorMismatch = false;

    if (baselineMulticolor) {
      colorReasons.add('baseline-multicolor');
      colorReasons.add('voxel-color-changed');
    }
    if (occupancyEqual && baseVoxelMap && truthVoxelMap) {
      for (const [k, bItem] of baseVoxelMap) {
        const tItem = truthVoxelMap.get(k);
        if (tItem && bItem.part.color !== tItem.part.color) {
          truthColorMismatch = true;
          colorReasons.add('voxel-color-changed');
          break;
        }
      }
    } else if (bList.length > 0 && tList.length > 0) {
      for (const b of bList) {
        for (const t of tList) {
          if (partsOverlapPositive(b, t) && b.part.color !== t.part.color) {
            truthColorMismatch = true;
            colorReasons.add('voxel-color-changed');
            break;
          }
        }
        if (truthColorMismatch) break;
      }
    }

    const crossLayer = (occupancyEqual && baseVoxelMap && truthVoxelMap)
      ? isCrossLayerVoxels(baseVoxelMap, truthVoxelMap)
      : null;

    const allReasons = [...new Set([...geomReasons, ...colorReasons])].sort(byStr);
    const geomReasonList = [...geomReasons].sort(byStr);
    const eligible = allReasons.length === 0;
    const geometryEligible = geomReasonList.length === 0;
    const colorBlockedOnly = !eligible && geometryEligible;

    // 对 eligible 输出 19-G 替换签名，并仅在内存中核实物理可行性。
    let signature = null;
    let physicalValid = null;
    let physicalReasons = [];
    if (eligible) {
      signature = buildReplacementSignature(removedIds, tList);
      if (!baselineUsable) {
        physicalValid = null;
        physicalReasons = ['baseline-unsafe'];
      } else {
        const check = verifyPhysicalInMemory({
          model, catalog, removedItems: bList, truthItems: tList, variantByKey,
          overrideColor: null, existingIds, geometry, beforeWarnings,
        });
        physicalValid = check.valid;
        physicalReasons = check.reasons;
        internalEligibleForOracle.push({ compIndex: components.length, ...check._internalCandidate });
      }
    }

    // noColor 诊断：当仅因颜色被阻断时，独立评估在忽略参考色时的物理可行性与基线单色签名。
    let noColorPhysicalValid = null;
    let noColorPhysicalReasons = [];
    let baselineColorSignature = null;
    if (colorBlockedOnly) {
      const overrideColor = monochromeBaseline ? [...baseColors][0] : null;
      if (monochromeBaseline) {
        baselineColorSignature = buildReplacementSignature(removedIds, tList, overrideColor);
      }
      if (!baselineUsable) {
        noColorPhysicalValid = null;
        noColorPhysicalReasons = ['baseline-unsafe'];
      } else {
        const check = verifyPhysicalInMemory({
          model, catalog, removedItems: bList, truthItems: tList, variantByKey,
          overrideColor, existingIds, geometry, beforeWarnings,
        });
        noColorPhysicalValid = check.valid;
        noColorPhysicalReasons = check.reasons;
        internalNoColorForOracle.push({ compIndex: components.length, ...check._internalCandidate });
      }
    }

    components.push({
      id: compId,
      removedIds,
      truthIds,
      eligible,
      physicalValid,
      physicalReasons,
      reasons: allReasons,
      crossLayer,
      signature,
      metrics,
      noColor: {
        geometryEligible,
        monochromeBaseline,
        colorBlockedOnly,
        baselineMulticolor,
        truthColorMismatch,
        physicalValid: eligible ? physicalValid : noColorPhysicalValid,
        physicalReasons: eligible ? physicalReasons.slice() : noColorPhysicalReasons,
        reasons: geomReasonList,
        baselineColorSignature: eligible ? signature : baselineColorSignature,
      },
      partMatchSummary: { exactPartCount: 0, exactPartColorCount: 0 },
      oracleVerified: null,
    });
  }

  // 6) 用 18-F `compareLocalParts` 固定框架对内存候选做独立反证（仅记录标量布尔与计数，不泄漏模型）。
  const canRunOracle = allTruthInCatalog
    && truthSpanU.every((u) => u > 0 && isIntUnits(u))
    && truth.parts.every((p) => Number.isSafeInteger(p.color))
    && model.parts.every((p) => Number.isSafeInteger(p.color));

  let oracleSummary = {
    checked: false,
    originMatches18F: null,
    eligibleChecked: 0,
    eligibleAllAddedExact: 0,
    eligibleAllColorExact: 0,
    noColorChecked: 0,
    noColorAllAddedExact: 0,
    noColorAllColorExact: 0,
    discrepancies: [],
  };

  if (canRunOracle) {
    const dims = {
      xStuds: unitsToInt(truthSpanU[0]),
      yPlates: unitsToInt(truthSpanU[1]),
      zStuds: unitsToInt(truthSpanU[2]),
    };
    const oracleCands = [
      ...internalEligibleForOracle.map((c) => ({
        id: `elig:${c.compIndex}`, model: c.model, removedIds: c.removedIds, addedIds: c.addedIds,
      })),
      ...internalNoColorForOracle.map((c) => ({
        id: `nocolor:${c.compIndex}`, model: c.model, removedIds: c.removedIds, addedIds: c.addedIds,
      })),
    ];
    const cmp = compareLocalParts({
      replay: { baseline: model, candidates: oracleCands },
      truth,
      catalog,
      dims,
    });
    const originMatches18F = isDeepStrictEqual(cmp.origin, origin);
    oracleSummary.checked = true;
    oracleSummary.originMatches18F = originMatches18F;
    const rowById = new Map(cmp.rows.map((r) => [r.id, r]));

    for (const c of internalEligibleForOracle) {
      const r = rowById.get(`elig:${c.compIndex}`);
      const allColorExact = r.addedCount > 0 && r.addedColorMatches === r.addedCount;
      oracleSummary.eligibleChecked++;
      if (r.allAddedExact) oracleSummary.eligibleAllAddedExact++;
      if (allColorExact) oracleSummary.eligibleAllColorExact++;
      components[c.compIndex].oracleVerified = {
        allAddedExact: r.allAddedExact,
        allColorExact,
        netMatches: r.netMatches,
      };
      if (!r.allAddedExact || !allColorExact) {
        oracleSummary.discrepancies.push({
          componentId: components[c.compIndex].id,
          kind: 'eligible',
          allAddedExact: r.allAddedExact,
          allColorExact,
        });
      }
    }
    for (const c of internalNoColorForOracle) {
      const r = rowById.get(`nocolor:${c.compIndex}`);
      const allColorExact = r.addedCount > 0 && r.addedColorMatches === r.addedCount;
      oracleSummary.noColorChecked++;
      if (r.allAddedExact) oracleSummary.noColorAllAddedExact++;
      if (allColorExact) oracleSummary.noColorAllColorExact++;
      components[c.compIndex].oracleVerified = {
        allAddedExact: r.allAddedExact,
        allColorExact,
        netMatches: r.netMatches,
      };
      if (!r.allAddedExact) {
        oracleSummary.discrepancies.push({
          componentId: components[c.compIndex].id,
          kind: 'noColor',
          allAddedExact: r.allAddedExact,
          allColorExact,
        });
      }
    }
  }

  // 7) 汇总统计：严格区分「精确可达且物理可行」「仅颜色阻断（基线单色 vs 基线跨色）」「几何/规则阻断」。
  const byReason = {};
  const byPhysicalReason = {};
  let exactUnchanged = 0;
  let exactGeometryColorOnly = 0;
  let isolatedBaselineComponents = 0;
  let isolatedTruthComponents = 0;
  let eligible = 0;
  let eligiblePhysicalValid = 0;
  let eligiblePhysicalInvalid = 0;
  let eligiblePhysicalUnverified = 0;
  let eligibleCrossLayer = 0;
  let eligiblePhysicalValidCrossLayer = 0;
  let eligibleTruthParts = 0;
  let eligiblePhysicalValidTruthParts = 0;
  let geometryEligible = 0;
  let colorBlockedOnly = 0;
  let colorBlockedMonochromeBaseline = 0;
  let colorBlockedMonochromePhysicalValid = 0;
  let colorBlockedBaselineMulticolor = 0;
  let colorBlockedBaselineMulticolorPhysicalValid = 0;

  const truthPartsBreakdown = {
    total: truth.parts.length,
    exactUnchanged: 0,
    exactGeometryColorOnly: 0,
    inEligiblePhysicalValid: 0,
    inEligiblePhysicalInvalid: 0,
    inEligiblePhysicalUnverified: 0,
    inColorBlockedMonochrome: 0,
    inColorBlockedMulticolor: 0,
    inGeometricOrRuleBlocked: 0,
    inIsolatedTruth: 0,
  };

  for (const c of components) {
    for (const r of c.reasons) byReason[r] = (byReason[r] ?? 0) + 1;
    for (const r of c.physicalReasons) byPhysicalReason[r] = (byPhysicalReason[r] ?? 0) + 1;

    if (c.reasons.includes('exact-unchanged')) {
      exactUnchanged++;
      truthPartsBreakdown.exactUnchanged += c.truthIds.length;
      continue;
    }
    if (c.reasons.includes('exact-part-unchanged')) {
      exactGeometryColorOnly++;
      truthPartsBreakdown.exactGeometryColorOnly += c.truthIds.length;
      continue;
    }
    if (c.truthIds.length === 0) isolatedBaselineComponents++;
    if (c.removedIds.length === 0) {
      isolatedTruthComponents++;
      truthPartsBreakdown.inIsolatedTruth += c.truthIds.length;
      continue;
    }
    if (c.noColor.geometryEligible) geometryEligible++;
    if (c.eligible) {
      eligible++;
      eligibleTruthParts += c.truthIds.length;
      if (c.crossLayer === true) eligibleCrossLayer++;
      if (c.physicalValid === true) {
        eligiblePhysicalValid++;
        eligiblePhysicalValidTruthParts += c.truthIds.length;
        if (c.crossLayer === true) eligiblePhysicalValidCrossLayer++;
        truthPartsBreakdown.inEligiblePhysicalValid += c.truthIds.length;
      } else if (c.physicalValid === false) {
        eligiblePhysicalInvalid++;
        truthPartsBreakdown.inEligiblePhysicalInvalid += c.truthIds.length;
      } else {
        eligiblePhysicalUnverified++;
        truthPartsBreakdown.inEligiblePhysicalUnverified += c.truthIds.length;
      }
    } else if (c.noColor.colorBlockedOnly) {
      colorBlockedOnly++;
      if (c.noColor.monochromeBaseline) {
        colorBlockedMonochromeBaseline++;
        if (c.noColor.physicalValid === true) colorBlockedMonochromePhysicalValid++;
        truthPartsBreakdown.inColorBlockedMonochrome += c.truthIds.length;
      } else {
        colorBlockedBaselineMulticolor++;
        if (c.noColor.physicalValid === true) colorBlockedBaselineMulticolorPhysicalValid++;
        truthPartsBreakdown.inColorBlockedMulticolor += c.truthIds.length;
      }
    } else {
      truthPartsBreakdown.inGeometricOrRuleBlocked += c.truthIds.length;
    }
  }

  const sortedMap = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => byStr(a, b)));

  const eligibleBasePlainCount = baseItems.filter((b) => (
    !locked.has(b.id) && b.plainUpright && b.validColor && hasCleanVoxelOwnership(b, baseOcc)
  )).length;

  const stats = {
    baselineParts: model.parts.length,
    truthParts: truth.parts.length,
    exactUnchanged,
    exactGeometryColorOnly,
    totalComponents: components.length,
    changedComponents: components.length - exactUnchanged,
    isolatedBaselineComponents,
    isolatedTruthComponents,
    eligible,
    eligiblePhysicalValid,
    eligiblePhysicalInvalid,
    eligiblePhysicalUnverified,
    eligibleCrossLayer,
    eligiblePhysicalValidCrossLayer,
    eligibleTruthParts,
    eligiblePhysicalValidTruthParts,
    geometryEligible,
    colorBlockedOnly,
    colorBlockedMonochromeBaseline,
    colorBlockedMonochromePhysicalValid,
    colorBlockedBaselineMulticolor,
    colorBlockedBaselineMulticolorPhysicalValid,
    byReason: sortedMap(byReason),
    byPhysicalReason: sortedMap(byPhysicalReason),
    truthPartsBreakdown,
    oracle: oracleSummary,
    notes: [
      'eligible 表示满足 19-A 静态规则（含逐格颜色守恒）且确为局部改动，不要求 19-A 启发式搜索实际访问。',
      'geometryEligible / colorBlockedOnly 为忽略参考色时的几何可达诊断，不得冒充满足 19-A 颜色约束的可实施替换。',
      'colorBlockedMonochromeBaseline 表示基线该闭包本身为单色、仅与参考色号不同：19-A 可在保持基线色前提下换回精确参考件号（18-F allAddedExact=true 但 colorMatch=false）。',
      'colorBlockedBaselineMulticolor 表示基线该闭包跨越多种颜色：19-A 沿同色 6 邻接构造区域且单件同色，因此连件号级精确换回也被颜色阻断。',
    ],
    limitations: [
      '仅做固定归零坐标系（不旋转、不镜像）下的严格整件替换诊断，不评估旋转/镜像对齐或外形增删（grow/trim）。',
      '仅评估 19-A 普通直立整数格砖板集合与单区预算上限，不覆盖斜砖、光面砖、圆件、SNOT 或跨区多步组合替换。',
      '不读取照片证据或视觉评分，physicalValid=true 仅代表满足结构物理与双审计约束，不代表生产选择器应当采纳。',
    ],
  };

  return {
    origin,
    methodology: METHODOLOGY,
    baseline: {
      usable: baselineUsable,
      reasons: baselineIssues,
      parts: model.parts.length,
      eligiblePlainParts: eligibleBasePlainCount,
      protectedParts: locked.size,
    },
    components,
    stats,
  };
}
