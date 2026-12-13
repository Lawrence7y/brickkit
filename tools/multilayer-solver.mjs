/**
 * Phase 19-A：实验性跨层多件局部重铺求解器。
 *
 * 从基线模型中未锁定、朝上（up=+y）、整数格对齐的普通标准砖板出发，按同色真实 6 邻接构造
 * 局部 3D 区域，使用外部注入的普通砖板目录索引 `index` 做有界 3D 精确覆盖（支持多件跨层、
 * 错缝改铺与砖板互换），并对每个独特成品按原有物理约束执行完整双审计判定。
 *
 * 纯同步、只读、确定性；不读取真值/参考/历史 out，不修改输入，不跳过物理校验。
 */
import { boxesCollide, needsExactBoxCheck, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { validate } from '../src/core/core.js';
import { rotatedSize } from '../src/core/geom/transforms.js';
import {
  contacts, localIds, noNewWarnings, protectedIds, usable, warningKeys,
} from '../src/core/convert/choices/local-search.js';

const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });
const MAX_LIMIT = 256;
const MAX_REGION_PARTS = 6;
const MAX_REGION_VOXELS = 72;
const MAX_REGION_XZ_AREA = 16;
const MAX_REGION_Y_SPAN = 6;
const MAX_NEIGHBORS = 6;
const REGION_NODE_BUDGET = 2400;
const REGION_SOLUTION_CAP = 24;
const PER_N_SOL_CAP = 4;
const MAX_COVER_PIECES = 10;
const MAX_ADDED_EXTRA = 4;
const PLAIN_NAME = /^(Brick|Plate)\s+\d+\s*x\s*\d+(\s*x\s*\d+)?$/i;
const DIRS_6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const SCHEDULES = new Set(['default', 'balanced']);
const BALANCED_CATEGORIES = Object.freeze(['multilayer-multi', 'vertical-small', 'lateral', 'single']);

const BASE_LIMITATIONS = Object.freeze([
  '仅搜索未锁定、朝上（up=+y）、整数格对齐的普通标准砖板（brick/plate），保留全部特殊件、SNOT件、锁件与被引用件。',
  `局部区域按同色真实6邻接构造，受限于单区≤${MAX_REGION_PARTS}件、XZ占地≤${MAX_REGION_XZ_AREA}格、Y跨度≤${MAX_REGION_Y_SPAN}片、体积≤${MAX_REGION_VOXELS}体素，不覆盖跨色重组或全局重构。`,
  '逐体素严格保持原始颜色与三维占据，不做外形增删（grow/trim）或引入斜砖/光面砖/异形件。',
  `每个区域受确定性节点预算（${REGION_NODE_BUDGET}）与单区方案上限（${REGION_SOLUTION_CAP}）约束，全局最多评估${MAX_LIMIT}个独特成品，超出时按跨区域轮转截断。`,
  '未引入照片证据或真值评分，所有独特成品（含物理无效者）均按原有物理与双审计约束独立判定后完整返回。',
]);

const cellKey = (x, y, z) => `${x},${y},${z}`;
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const byPos = (a, b) => a.y0 - b.y0 || a.z0 - b.z0 || a.x0 - b.x0 || byId(a, b);
const loInt = (v) => Math.ceil(v - 1e-6) + 0;
const hiInt = (v) => Math.floor(v + 1e-6);

function validInput(model, catalog, grid, index, limit, schedule) {
  if (schedule !== undefined && (typeof schedule !== 'string' || !SCHEDULES.has(schedule))) return false;
  if (!Array.isArray(model?.parts) || model.parts.length === 0) return false;
  if (!catalog?.parts || typeof catalog.parts !== 'object') return false;
  if (!grid?.data || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || typeof grid.inBounds !== 'function') return false;
  if (!['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)) return false;
  if (grid.data.length !== grid.xStuds * grid.yPlates * grid.zStuds) return false;
  if (!index || !Array.isArray(index.variants) || typeof index.at !== 'function') return false;
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0)) return false;
  return model.parts.every((p) => p && typeof p.id === 'string' && p.id.trim().length > 0
    && Object.hasOwn(catalog.parts, p.part) && catalog.parts[p.part]
    && Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite));
}

function makePlainChecker(catalog) {
  const cache = new Map();
  return (partId) => {
    if (cache.has(partId)) return cache.get(partId);
    const def = catalog.parts[partId];
    let ok = false;
    if (def && typeof def === 'object'
      && ((def.kind === 'brick' && def.h === 3) || (def.kind === 'plate' && def.h === 1))
      && !needsExactBoxCheck(def) && def.occupies !== false && !def.offGrid
      && Array.isArray(def.size) && def.size.length === 2
      && def.size.every((n) => Number.isInteger(n) && n > 0)
      && (!def.name || PLAIN_NAME.test(String(def.name).trim().replace(/\s+/g, ' ')))
      && !(def.side || def.sideStuds || def.sideFaces || def.studCells || def.antistudCells
        || def.centerStuds || def.clips || def.bars || def.holes || def.pins
        || def.balls || def.sockets || def.chiralPair)) {
      const { studs, receptors } = partConnectors({ part: partId, at: [0, 0, 0] }, def);
      const boxes = partBoxes({ part: partId, at: [0, 0, 0], rot: 0 }, def);
      const [b] = boxes;
      ok = studs.length === def.size[0] * def.size[1]
        && studs.every((s) => s.kind === 'top')
        && receptors.every((r) => r.kind === 'antistud' || r.kind === 'axle')
        && boxes.length === 1
        && b.x0 === 0 && b.y0 === 0 && b.z0 === 0
        && b.x1 === def.size[0] && b.y1 === def.h && b.z1 === def.size[1];
    }
    cache.set(partId, ok);
    return ok;
  };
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

function variantKey(v) {
  return `${v.part}|${v.rot}|${v.w}x${v.d}x${v.h}|${v.kind}`;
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

function identicalKey(part, catalog) {
  const def = catalog.parts[part.part];
  const [w, d] = rotatedSize(def, part.rot ?? 0);
  return `${part.part}|${w}x${d}x${def.h}|${part.at[0]},${part.at[1]},${part.at[2]}|${part.color}`;
}

function buildOccupancyAndGeometry(model, catalog) {
  const occ = new Map();
  const geometry = new Map();
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    const boxes = partBoxes(p, def);
    const conn = partConnectors(p, def);
    geometry.set(p.id, { id: p.id, boxes, ...conn });
    for (const b of boxes) {
      for (let y = loInt(b.y0); y < hiInt(b.y1); y++) {
        for (let z = loInt(b.z0); z < hiInt(b.z1); z++) {
          for (let x = loInt(b.x0); x < hiInt(b.x1); x++) {
            const k = cellKey(x, y, z);
            occ.set(k, occ.has(k) ? null : p.id);
          }
        }
      }
    }
  }
  return { occ, geometry };
}

function collectEligible(model, catalog, grid, locked, occ, isPlain) {
  const eligible = [];
  for (const p of model.parts) {
    if (locked.has(p.id) || !isPlain(p.part)) continue;
    if ((p.rot ?? 0) % 90 !== 0 || !Number.isSafeInteger(p.color)) continue;
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    const h = def.h;
    let clean = true;
    for (let y = y0; y < y0 + h && clean; y++) {
      for (let z = z0; z < z0 + d && clean; z++) {
        for (let x = x0; x < x0 + w && clean; x++) {
          if (!grid.inBounds(x, y, z) || occ.get(cellKey(x, y, z)) !== p.id) clean = false;
        }
      }
    }
    if (!clean) continue;
    eligible.push({
      part: p, id: p.id, def, color: p.color,
      x0, y0, z0, x1: x0 + w, y1: y0 + h, z1: z0 + d, w, d, h, vol: w * d * h,
    });
  }
  return eligible.sort(byPos);
}

function buildAdjacency(eligible, occ) {
  const byPartId = new Map(eligible.map((e) => [e.id, e]));
  const vert = new Map(eligible.map((e) => [e.id, []]));
  const lat = new Map(eligible.map((e) => [e.id, []]));
  for (const e of eligible) {
    const vSet = new Set(), lSet = new Set();
    for (let z = e.z0; z < e.z1; z++) {
      for (let x = e.x0; x < e.x1; x++) {
        for (const ny of [e.y0 - 1, e.y1]) {
          const nb = byPartId.get(occ.get(cellKey(x, ny, z)));
          if (nb && nb.id !== e.id && nb.color === e.color) vSet.add(nb);
        }
      }
    }
    for (let y = e.y0; y < e.y1; y++) {
      for (let z = e.z0; z < e.z1; z++) {
        for (const nx of [e.x0 - 1, e.x1]) {
          const nb = byPartId.get(occ.get(cellKey(nx, y, z)));
          if (nb && nb.id !== e.id && nb.color === e.color) lSet.add(nb);
        }
      }
      for (let x = e.x0; x < e.x1; x++) {
        for (const nz of [e.z0 - 1, e.z1]) {
          const nb = byPartId.get(occ.get(cellKey(x, y, nz)));
          if (nb && nb.id !== e.id && nb.color === e.color) lSet.add(nb);
        }
      }
    }
    vert.set(e.id, [...vSet].sort(byPos));
    lat.set(e.id, [...lSet].sort(byPos));
  }
  return { byPartId, vert, lat };
}

function regionStats(items) {
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity, vol = 0;
  const cols = new Set();
  for (const e of items) {
    if (e.x0 < xMin) xMin = e.x0;
    if (e.x1 > xMax) xMax = e.x1;
    if (e.y0 < yMin) yMin = e.y0;
    if (e.y1 > yMax) yMax = e.y1;
    if (e.z0 < zMin) zMin = e.z0;
    if (e.z1 > zMax) zMax = e.z1;
    vol += e.vol;
    for (let z = e.z0; z < e.z1; z++) for (let x = e.x0; x < e.x1; x++) cols.add(`${x},${z}`);
  }
  return { xMin, xMax, yMin, yMax, zMin, zMax, ySpan: yMax - yMin, vol, xzArea: cols.size };
}

function isPartExposed(e, occ, grid) {
  for (let y = e.y0; y < e.y1; y++) {
    for (let z = e.z0; z < e.z1; z++) {
      for (let x = e.x0; x < e.x1; x++) {
        for (const [dx, dy, dz] of DIRS_6) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (!grid.inBounds(nx, ny, nz) || !occ.has(cellKey(nx, ny, nz))) return true;
        }
      }
    }
  }
  return false;
}

function regionCategory(items) {
  if (items.length === 1) return 'single';
  let hasVert = false;
  for (let i = 0; i < items.length && !hasVert; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if ((a.y1 === b.y0 || b.y1 === a.y0)
        && a.x0 < b.x1 && b.x0 < a.x1 && a.z0 < b.z1 && b.z0 < a.z1) {
        hasVert = true;
        break;
      }
    }
  }
  if (!hasVert) return 'lateral';
  const sameFootprintPlates = items.every((e) => e.h === 1
    && e.x0 === items[0].x0 && e.x1 === items[0].x1
    && e.z0 === items[0].z0 && e.z1 === items[0].z1);
  return items.length === 2 || sameFootprintPlates ? 'vertical-small' : 'multilayer-multi';
}

function interleaveLists(lists) {
  const out = [];
  const cursors = lists.map(() => 0);
  let remaining = lists.reduce((sum, list) => sum + list.length, 0);
  while (remaining > 0) {
    for (let i = 0; i < lists.length; i++) {
      if (cursors[i] < lists[i].length) {
        out.push(lists[i][cursors[i]++]);
        remaining--;
      }
    }
  }
  return out;
}

// 平衡调度：仅基于几何空间（Y高度带 + XZ象限）、可见外露面、邻接类别与区域规模，
// 四类区域（多件跨层 / 竖向小块 / 同层侧向 / 单件）等权轮转，且交替首策略以兼顾跨缝与错缝。
function scheduleRegionsBalanced(regions, eligible, occ, grid) {
  if (!regions.length) return [];
  const exposedById = new Map(eligible.map((e) => [e.id, isPartExposed(e, occ, grid)]));
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
  for (const e of eligible) {
    if (e.x0 < xMin) xMin = e.x0;
    if (e.x1 > xMax) xMax = e.x1;
    if (e.y0 < yMin) yMin = e.y0;
    if (e.y1 > yMax) yMax = e.y1;
    if (e.z0 < zMin) zMin = e.z0;
    if (e.z1 > zMax) zMax = e.z1;
  }
  const yTotal = Math.max(1, yMax - yMin);
  const numBands = Math.min(6, Math.max(1, Math.ceil(yTotal / 3)));
  const midX = (xMin + xMax) / 2;
  const midZ = (zMin + zMax) / 2;

  const byCategory = new Map(BALANCED_CATEGORIES.map((c) => [c, Array.from({ length: numBands }, () => [[], [], [], []])]));
  for (const r of regions) {
    const category = regionCategory(r.items);
    const exposed = r.items.some((e) => exposedById.get(e.id));
    const cy = (r.yMin + r.yMax) / 2;
    const band = Math.min(numBands - 1, Math.max(0, Math.floor(((cy - yMin) / yTotal) * numBands)));
    const cx = (r.xMin + r.xMax) / 2;
    const cz = (r.zMin + r.zMax) / 2;
    const quad = (cx >= midX ? 1 : 0) + (cz >= midZ ? 2 : 0);
    byCategory.get(category)[band][quad].push({ ...r, category, exposed });
  }

  const cmpBalanced = (a, b) => Number(b.exposed) - Number(a.exposed)
    || a.items.length - b.items.length || a.vol - b.vol
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  const catLists = BALANCED_CATEGORIES.map((cat) => {
    const bandLists = byCategory.get(cat).map((quads) => {
      for (const q of quads) q.sort(cmpBalanced);
      return interleaveLists(quads);
    });
    const list = interleaveLists(bandLists);
    return list.map((r, idx) => ({ ...r, flipStrategy: idx % 2 === 1 }));
  });
  return interleaveLists(catLists);
}

function buildRegions(eligible, vert, lat) {
  const seen = new Set();
  const tiers = [[], [], []];
  const addRegion = (tier, rawItems) => {
    const uniq = [];
    const ids = new Set();
    for (const e of rawItems) {
      if (!e || ids.has(e.id)) continue;
      ids.add(e.id);
      uniq.push(e);
    }
    if (!uniq.length || uniq.length > MAX_REGION_PARTS) return false;
    const key = uniq.map((e) => e.id).sort().join(',');
    if (seen.has(key)) return false;
    const meta = regionStats(uniq);
    if (meta.vol > MAX_REGION_VOXELS || meta.ySpan > MAX_REGION_Y_SPAN || meta.xzArea > MAX_REGION_XZ_AREA) return false;
    seen.add(key);
    uniq.sort(byPos);
    tiers[tier].push({ key, items: uniq, ...meta });
    return true;
  };

  const neighborsOf = (id) => {
    const out = [], used = new Set();
    for (const nb of vert.get(id) ?? []) if (!used.has(nb.id)) { used.add(nb.id); out.push(nb); }
    for (const nb of lat.get(id) ?? []) if (!used.has(nb.id)) { used.add(nb.id); out.push(nb); }
    return out;
  };

  for (const seed of eligible) {
    const vList = (vert.get(seed.id) ?? []).slice(0, MAX_NEIGHBORS);
    const lList = (lat.get(seed.id) ?? []).slice(0, MAX_NEIGHBORS);

    // Tier 0a：垂直叠放薄板柱（如 3 片板 → 1 块砖）及与其相接的邻件
    if (seed.h === 1) {
      const stack = [seed];
      let cur = seed;
      while (stack.length < 3) {
        const up = (vert.get(cur.id) ?? []).find((nb) => nb.h === 1 && nb.y0 === cur.y1
          && nb.x0 === cur.x0 && nb.x1 === cur.x1 && nb.z0 === cur.z0 && nb.z1 === cur.z1);
        if (!up) break;
        stack.push(up);
        cur = up;
      }
      if (stack.length >= 2) {
        addRegion(0, stack);
        const stackIds = new Set(stack.map((e) => e.id));
        const adjSet = new Set();
        for (const s of stack) for (const nb of neighborsOf(s.id)) if (!stackIds.has(nb.id)) adjSet.add(nb);
        for (const nb of [...adjSet].sort(byPos).slice(0, 4)) addRegion(0, [...stack, nb]);
      }
    }

    // Tier 0b：两层 3-4 件交错块（如错缝墙块）与垂直 3 件柱
    for (const v of vList) {
      const pairIds = new Set([seed.id, v.id]);
      const thirdPool = [];
      const thirdSeen = new Set();
      for (const base of [seed, v]) {
        for (const nb of [...(lat.get(base.id) ?? []), ...(vert.get(base.id) ?? [])]) {
          if (pairIds.has(nb.id) || thirdSeen.has(nb.id)) continue;
          thirdSeen.add(nb.id);
          thirdPool.push(nb);
        }
      }
      for (const n2 of thirdPool.slice(0, MAX_NEIGHBORS)) {
        const tri = [seed, v, n2];
        const triIds = new Set(tri.map((e) => e.id));
        const touchCount = new Map();
        for (const m of tri) {
          for (const nb of neighborsOf(m.id)) {
            if (triIds.has(nb.id)) continue;
            touchCount.set(nb, (touchCount.get(nb) ?? 0) + 1);
          }
        }
        const fourths = [...touchCount.entries()]
          .filter(([, c]) => c >= 2)
          .sort((a, b) => b[1] - a[1] || byPos(a[0], b[0]))
          .slice(0, 3);
        for (const [n3] of fourths) addRegion(0, [...tri, n3]);
        addRegion(0, tri);
      }
    }

    // Tier 0c：垂直双件对
    for (const v of vList) addRegion(0, [seed, v]);

    // Tier 1：同层/侧向多件
    for (let i = 0; i < lList.length; i++) {
      addRegion(1, [seed, lList[i]]);
      for (let j = i + 1; j < lList.length && j < i + 3; j++) addRegion(1, [seed, lList[i], lList[j]]);
    }

    // Tier 2：单件区域
    addRegion(2, [seed]);
  }

  // 跨层级公平交错：以 3:1:1 比例混合「跨层多件 / 侧向多件 / 单件」，避免任一类垄断预算。
  const ordered = [];
  const cursors = [0, 0, 0];
  const weights = [3, 1, 1];
  while (cursors[0] < tiers[0].length || cursors[1] < tiers[1].length || cursors[2] < tiers[2].length) {
    for (let t = 0; t < 3; t++) {
      for (let k = 0; k < weights[t] && cursors[t] < tiers[t].length; k++) {
        ordered.push(tiers[t][cursors[t]++]);
      }
    }
  }
  return ordered;
}

function regionVoxels(region) {
  const voxels = [];
  for (const e of region.items) {
    for (let y = e.y0; y < e.y1; y++) {
      for (let z = e.z0; z < e.z1; z++) {
        for (let x = e.x0; x < e.x1; x++) {
          voxels.push({ x, y, z, key: cellKey(x, y, z), color: e.color, owner: e });
        }
      }
    }
  }
  voxels.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  return voxels;
}

function buildRegionOptions(region, voxels, catalog, index, allowedVariants, isPlain) {
  const n = voxels.length;
  const idxMap = new Map(voxels.map((v, i) => [v.key, i]));
  const cellSet = new Set(voxels.map((v) => v.key));
  const origKeys = new Set(region.items.map((e) => identicalKey(e.part, catalog)));
  const origSeamY = new Set();
  for (const v of voxels) {
    const upIdx = idxMap.get(cellKey(v.x, v.y + 1, v.z));
    if (upIdx !== undefined && voxels[upIdx].owner.id !== v.owner.id) origSeamY.add(v.y + 1);
  }

  let minVol = Infinity, maxVol = 0;
  const baseOptions = voxels.map((v) => {
    const raw = index.at({ x: v.x, y: v.y, z: v.z, cells: cellSet });
    const list = [];
    const dedupShape = new Set();
    for (const opt of Array.isArray(raw) ? raw : []) {
      if (!isValidVariant(opt, catalog, isPlain)) continue;
      if (!allowedVariants.has(variantKey(opt))) continue;
      const shapeSig = `${opt.part}|${opt.w}x${opt.d}x${opt.h}`;
      if (dedupShape.has(shapeSig)) continue;
      let mask = 0n, ok = true;
      for (let dy = 0; dy < opt.h && ok; dy++) {
        for (let dz = 0; dz < opt.d && ok; dz++) {
          for (let dx = 0; dx < opt.w && ok; dx++) {
            const ci = idxMap.get(cellKey(v.x + dx, v.y + dy, v.z + dz));
            if (ci === undefined || voxels[ci].color !== v.color) ok = false;
            else mask |= 1n << BigInt(ci);
          }
        }
      }
      if (!ok) continue;
      dedupShape.add(shapeSig);
      const vol = opt.w * opt.d * opt.h;
      if (vol < minVol) minVol = vol;
      if (vol > maxVol) maxVol = vol;
      const sig = `${opt.part}|${opt.w}x${opt.d}x${opt.h}|${v.x},${v.y},${v.z}|${v.color}`;
      const sameAsOrig = origKeys.has(sig);
      const kindChanged = opt.kind !== v.owner.def.kind;
      const crossesSeam = opt.h === 3 && (origSeamY.has(v.y + 1) || origSeamY.has(v.y + 2));
      const staggersXZ = !sameAsOrig && (opt.w !== v.owner.w || opt.d !== v.owner.d
        || v.x !== v.owner.x0 || v.z !== v.owner.z0);
      list.push({
        mask, vol, opt, sameAsOrig, kindChanged, crossesSeam, staggersXZ,
        spec: { part: opt.part, color: v.color, at: [v.x, v.y, v.z], rot: opt.rot },
      });
    }
    return list;
  });
  const maxSeamY = origSeamY.size ? Math.max(...origSeamY) : -1;
  return { n, idxMap, baseOptions, minVol, maxVol, hasSeam: origSeamY.size > 0, maxSeamY };
}

function cmpOpt(a, b) {
  return a.opt.part < b.opt.part ? -1 : a.opt.part > b.opt.part ? 1 : a.opt.rot - b.opt.rot;
}

function* searchStrategy({ n, voxels, options, minVol, maxVol, minPieces, maxPieces, requireMode, maxSeamY, budget, localSeen, stats, traceRow }) {
  const fullMask = (1n << BigInt(n)) - 1n;
  const stack = [];
  let perNYielded = 0;
  let perNNodes = 0;
  function* visit(free, rem, left, start, hit) {
    if (budget.nodes <= 0 || perNNodes <= 0 || budget.yielded >= budget.solCap || perNYielded >= PER_N_SOL_CAP) return;
    if (rem === 0) {
      if (requireMode && !hit) return;
      const sig = stack.map((s) => `${s.part}@${s.at.join(',')}#${s.rot}`).sort().join(';');
      if (localSeen.has(sig)) return;
      localSeen.add(sig);
      budget.yielded++;
      perNYielded++;
      yield stack.slice();
      return;
    }
    if (left <= 0 || rem < left * minVol || rem > left * maxVol) return;
    let i = start;
    while (i < n && ((free >> BigInt(i)) & 1n) === 0n) i++;
    if (i >= n) return;
    // voxels 按 y 升序：若尚未跨过任何原砖缝且当前最低未覆体素已不低于最高原缝，则后续不可能再跨缝。
    if (requireMode === 'seam' && !hit && voxels[i].y >= maxSeamY) return;
    budget.nodes--;
    perNNodes--;
    stats.nodesExplored++;
    if (traceRow) traceRow.nodesExplored++;
    for (const item of options[i]) {
      if (budget.nodes <= 0 || perNNodes <= 0 || budget.yielded >= budget.solCap || perNYielded >= PER_N_SOL_CAP) return;
      if (item.vol > rem || (free & item.mask) !== item.mask) continue;
      if (requireMode === 'seam' && !hit && left === 1 && !item.crossesSeam) continue;
      stack.push(item.spec);
      const nextHit = hit || (requireMode === 'seam' ? item.crossesSeam : requireMode === 'kind' ? item.kindChanged : true);
      yield* visit(free ^ item.mask, rem - item.vol, left - 1, i + 1, nextHit);
      stack.pop();
    }
  }
  for (let pieces = minPieces; pieces <= maxPieces; pieces++) {
    if (budget.nodes <= 0 || budget.yielded >= budget.solCap) break;
    const remLevels = maxPieces - pieces + 1;
    perNNodes = Math.max(40, Math.floor(budget.nodes / remLevels));
    perNYielded = 0;
    yield* visit(fullMask, n, pieces, 0, false);
  }
}

function* regionCovers(region, catalog, index, allowedVariants, isPlain, stats, traceRow = null) {
  const voxels = regionVoxels(region);
  const built = buildRegionOptions(region, voxels, catalog, index, allowedVariants, isPlain);
  if (!built.n || !built.maxVol || !built.baseOptions[0].length) return;
  const minPieces = Math.max(1, Math.ceil(built.n / built.maxVol));
  const maxPieces = Math.min(MAX_COVER_PIECES, Math.max(region.items.length + MAX_ADDED_EXTRA, 6), built.n);
  if (minPieces > maxPieces) return;

  const sortBy = (cmp) => built.baseOptions.map((list) => list.slice().sort(cmp));
  const strategies = [];
  if (built.hasSeam) {
    strategies.push({
      requireMode: 'seam',
      options: sortBy((a, b) => Number(b.crossesSeam) - Number(a.crossesSeam)
        || Number(b.kindChanged) - Number(a.kindChanged)
        || Number(a.sameAsOrig) - Number(b.sameAsOrig)
        || b.vol - a.vol || cmpOpt(a, b)),
    });
  } else if (region.ySpan >= 3) {
    strategies.push({
      requireMode: 'kind',
      options: sortBy((a, b) => Number(b.kindChanged) - Number(a.kindChanged)
        || Number(a.sameAsOrig) - Number(b.sameAsOrig)
        || b.vol - a.vol || cmpOpt(a, b)),
    });
  }
  strategies.push({
    requireMode: null,
    options: sortBy((a, b) => Number(a.sameAsOrig) - Number(b.sameAsOrig)
      || Number(b.staggersXZ) - Number(a.staggersXZ)
      || b.vol - a.vol || b.opt.h - a.opt.h || cmpOpt(a, b)),
  });
  strategies.push({
    requireMode: null,
    options: sortBy((a, b) => b.vol - a.vol || Number(a.sameAsOrig) - Number(b.sameAsOrig) || cmpOpt(a, b)),
  });
  if (region.flipStrategy && strategies.length >= 2) {
    [strategies[0], strategies[1]] = [strategies[1], strategies[0]];
  }

  const localSeen = new Set();
  const perNodes = Math.max(1, Math.floor(REGION_NODE_BUDGET / strategies.length));
  const perSols = Math.max(1, Math.ceil(REGION_SOLUTION_CAP / strategies.length));
  const iters = strategies.map((s) => {
    const budget = { nodes: perNodes, yielded: 0, solCap: perSols };
    return {
      budget,
      done: false,
      iter: searchStrategy({
        n: built.n, voxels, options: s.options, minVol: built.minVol, maxVol: built.maxVol,
        minPieces, maxPieces, requireMode: s.requireMode, maxSeamY: built.maxSeamY, budget, localSeen, stats, traceRow,
      }),
    };
  });

  let active = iters.length;
  let totalYielded = 0;
  let hitCap = false;
  while (active > 0 && totalYielded < REGION_SOLUTION_CAP) {
    for (const slot of iters) {
      if (slot.done || totalYielded >= REGION_SOLUTION_CAP) continue;
      const step = slot.iter.next();
      if (step.done) {
        slot.done = true;
        active--;
        if (slot.budget.nodes <= 0 || slot.budget.yielded >= slot.budget.solCap) hitCap = true;
      } else {
        totalYielded++;
        if (traceRow) traceRow.yielded++;
        yield { region, voxels, cover: step.value };
      }
    }
  }
  if (hitCap || totalYielded >= REGION_SOLUTION_CAP) {
    stats.regionCapHits++;
    stats.budgetTruncated = true;
    if (traceRow) traceRow.hitCap = true;
  }
}

function pruneIdentical(group, cover, catalog) {
  const inCover = new Set(cover.map((p) => identicalKey(p, catalog)));
  const shared = new Set(group.map((e) => identicalKey(e.part, catalog)).filter((k) => inCover.has(k)));
  if (!shared.size) return { removed: group, cover };
  return {
    removed: group.filter((e) => !shared.has(identicalKey(e.part, catalog))),
    cover: cover.filter((p) => !shared.has(identicalKey(p, catalog))),
  };
}

function isConnectedRemoved(removed) {
  if (removed.length <= 1) return true;
  const owner = new Map();
  for (const e of removed) {
    for (let y = e.y0; y < e.y1; y++) {
      for (let z = e.z0; z < e.z1; z++) {
        for (let x = e.x0; x < e.x1; x++) owner.set(cellKey(x, y, z), e.id);
      }
    }
  }
  const adj = new Map(removed.map((e) => [e.id, new Set()]));
  for (const [k, id] of owner) {
    const [x, y, z] = k.split(',').map(Number);
    for (const [dx, dy, dz] of DIRS_6) {
      const nb = owner.get(cellKey(x + dx, y + dy, z + dz));
      if (nb && nb !== id) adj.get(id).add(nb);
    }
  }
  const seen = new Set([removed[0].id]);
  const q = [removed[0].id];
  while (q.length) {
    const cur = q.pop();
    for (const nb of adj.get(cur)) if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
  }
  return seen.size === removed.length;
}

function buildVoxelOwnerMap(parts, catalog) {
  const map = new Map();
  for (const p of parts) {
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    for (let y = y0; y < y0 + def.h; y++) {
      for (let z = z0; z < z0 + d; z++) {
        for (let x = x0; x < x0 + w; x++) map.set(cellKey(x, y, z), p);
      }
    }
  }
  return map;
}

function assignSteps(cover, oldByVoxel, catalog) {
  return cover.map((p) => {
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    let minStep = Infinity;
    for (let y = y0; y < y0 + def.h; y++) {
      for (let z = z0; z < z0 + d; z++) {
        for (let x = x0; x < x0 + w; x++) {
          const old = oldByVoxel.get(cellKey(x, y, z));
          if (old && old.step < minStep) minStep = old.step;
        }
      }
    }
    return { ...p, step: Number.isFinite(minStep) ? minStep : 1, status: 'inferred' };
  });
}

// 3D 体素重叠最多的原件作为告警回映射（含 Y 轴，避免单层 2D 映射把多层新件误映到别层原件）。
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

// 同一 x/z 的上下相邻体素原归属「相同/不同」发生改变即跨层（跨原砖缝或纵向拆层）。
function isCrossLayerChange(oldByVoxel, added, catalog) {
  const newByVoxel = buildVoxelOwnerMap(added, catalog);
  for (const [k, oldA] of oldByVoxel) {
    const [x, y, z] = k.split(',').map(Number);
    const upKey = cellKey(x, y + 1, z);
    const oldB = oldByVoxel.get(upKey);
    if (!oldB) continue;
    const newA = newByVoxel.get(k);
    const newB = newByVoxel.get(upKey);
    if (!newA || !newB) continue;
    if ((oldA.id === oldB.id) !== (newA.id === newB.id)) return true;
  }
  return false;
}

function evaluateCandidate({
  id, model, catalog, removedParts, cover, existingIds, geometry, beforeWarnings,
}) {
  const oldByVoxel = buildVoxelOwnerMap(removedParts, catalog);
  const stepped = assignSteps(cover, oldByVoxel, catalog);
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

  const crossLayer = isCrossLayerChange(oldByVoxel, added, catalog);
  return {
    id,
    kind: 'multilayer',
    model: candidateModel,
    removedIds: removedParts.map((p) => p.id),
    addedIds: added.map((p) => p.id),
    physical: { valid: reasons.size === 0, reasons: [...reasons] },
    crossLayer,
  };
}

function emptyStats(limit, reason, extraLimitations = []) {
  const stats = {
    limit,
    eligibleParts: 0,
    protectedParts: 0,
    regionsBuilt: 0,
    regionsVisited: 0,
    attempted: 0,
    valid: 0,
    invalid: 0,
    crossLayer: 0,
    validCrossLayer: 0,
    skippedUnchanged: 0,
    skippedDuplicate: 0,
    skippedDisconnectedEdit: 0,
    nodesExplored: 0,
    budgetTruncated: false,
    limitReached: false,
    regionCapHits: 0,
    baselineUsable: reason === null,
    rejected: reason ? { [reason]: 1 } : {},
    limitations: [...BASE_LIMITATIONS, ...extraLimitations],
  };
  return stats;
}

function candidateSignature(removedIds, addedParts, catalog) {
  const addedKeys = addedParts.map((p) => {
    const def = catalog.parts[p.part];
    const [w, d] = rotatedSize(def, p.rot ?? 0);
    const [x0, y0, z0] = p.at;
    return JSON.stringify([p.part, x0, y0, z0, x0 + w, y0 + def.h, z0 + d, p.color]);
  }).sort();
  return JSON.stringify([removedIds.slice().sort(), addedKeys]);
}

function makeRegionTrace(region, index, exposedById) {
  const ids = region.items.map((e) => e.id).slice().sort();
  return {
    index,
    ids,
    category: region.category ?? regionCategory(region.items),
    yMin: region.yMin,
    yMax: region.yMax,
    ySpan: region.ySpan,
    vol: region.vol,
    xzArea: region.xzArea,
    exposed: region.exposed ?? region.items.some((e) => exposedById.get(e.id)),
    visited: false,
    exhausted: false,
    hitCap: false,
    nodesExplored: 0,
    yielded: 0,
    attempted: 0,
    valid: 0,
    prunedToSmaller: 0,
    skippedUnchanged: 0,
    skippedDuplicate: 0,
    skippedDisconnectedEdit: 0,
    candidateIndices: [],
  };
}

function runMultilayerSearch({ model, catalog, grid, index, limit = MAX_LIMIT, schedule, collectTrace = false } = {}) {
  const effectiveSchedule = schedule === undefined ? 'default' : schedule;
  const requestedLimit = limit === undefined ? MAX_LIMIT : limit;
  const clampedLimit = Number.isFinite(requestedLimit) && requestedLimit >= 0
    ? Math.min(MAX_LIMIT, Math.floor(requestedLimit)) : 0;
  const extraLimitations = [];
  if (Number.isFinite(requestedLimit) && requestedLimit > MAX_LIMIT) {
    extraLimitations.push(`请求上限 ${requestedLimit} 超过硬上限 ${MAX_LIMIT}，已截断为 ${MAX_LIMIT}。`);
  }

  const emptyTrace = (stats, regions = [], eligibleIds = [], protectedList = []) => ({
    schedule: SCHEDULES.has(effectiveSchedule) ? effectiveSchedule : String(effectiveSchedule),
    regions,
    signatures: [],
    candidateMeta: [],
    eligibleIds,
    protectedIds: protectedList,
    stats,
  });

  if (!validInput(model, catalog, grid, index, limit, schedule)) {
    const stats = emptyStats(clampedLimit, 'input-invalid', extraLimitations);
    return { candidates: [], stats, trace: collectTrace ? emptyTrace(stats) : null };
  }

  const baseline = validate(model, catalog, AUDIT);
  if (!usable(baseline, model)) {
    const stats = emptyStats(clampedLimit, 'baseline-unsafe', extraLimitations);
    return { candidates: [], stats, trace: collectTrace ? emptyTrace(stats) : null };
  }

  const isPlain = makePlainChecker(catalog);
  const allowedVariants = new Set();
  for (const v of index.variants) if (isValidVariant(v, catalog, isPlain)) allowedVariants.add(variantKey(v));

  const locked = collectProtected(model);
  const { occ, geometry } = buildOccupancyAndGeometry(model, catalog);
  const eligible = collectEligible(model, catalog, grid, locked, occ, isPlain);
  const { vert, lat } = buildAdjacency(eligible, occ);
  const rawRegions = buildRegions(eligible, vert, lat);
  const regions = effectiveSchedule === 'balanced'
    ? scheduleRegionsBalanced(rawRegions, eligible, occ, grid)
    : rawRegions;

  const stats = emptyStats(clampedLimit, null, extraLimitations);
  stats.eligibleParts = eligible.length;
  stats.protectedParts = locked.size;
  stats.regionsBuilt = regions.length;

  const exposedById = collectTrace ? new Map(eligible.map((e) => [e.id, isPartExposed(e, occ, grid)])) : null;
  const regionTraces = collectTrace ? regions.map((r, i) => makeRegionTrace(r, i, exposedById)) : null;
  const eligibleIds = collectTrace ? eligible.map((e) => e.id).sort() : null;
  const protectedList = collectTrace ? [...locked].sort() : null;

  if (!allowedVariants.size) {
    stats.limitations.push('注入索引 index.variants 中没有可用的普通标准砖板变体，未生成候选。');
    return { candidates: [], stats, trace: collectTrace ? emptyTrace(stats, regionTraces, eligibleIds, protectedList) : null };
  }
  if (clampedLimit === 0 || !regions.length) {
    if (clampedLimit === 0 && regions.length > 0) {
      stats.budgetTruncated = true;
      stats.limitReached = true;
    }
    return { candidates: [], stats, trace: collectTrace ? emptyTrace(stats, regionTraces, eligibleIds, protectedList) : null };
  }

  const existingIds = new Set(model.parts.map((p) => p.id));
  const beforeWarnings = warningKeys(baseline, new Map(model.parts.map((p) => [p.id, p])), new Map());
  const tasks = regions.map((region, idx) => {
    const traceRow = regionTraces ? regionTraces[idx] : null;
    return {
      visited: false,
      done: false,
      traceRow,
      iter: regionCovers(region, catalog, index, allowedVariants, isPlain, stats, traceRow),
    };
  });

  const candidates = [];
  const signatures = collectTrace ? [] : null;
  const candidateMeta = collectTrace ? [] : null;
  const seenCandidates = new Set();
  let active = tasks.length;

  // 跨区域轮转：每轮每个区域最多产出一个独特成品，避免前几个大区吞光全部预算。
  while (active > 0 && candidates.length < clampedLimit) {
    for (const task of tasks) {
      if (task.done) continue;
      if (candidates.length >= clampedLimit) {
        stats.limitReached = true;
        stats.budgetTruncated = true;
        break;
      }
      if (!task.visited) {
        task.visited = true;
        stats.regionsVisited++;
        if (task.traceRow) task.traceRow.visited = true;
      }
      let produced = false;
      while (!produced) {
        const step = task.iter.next();
        if (step.done) {
          task.done = true;
          active--;
          if (task.traceRow) task.traceRow.exhausted = true;
          break;
        }
        const { region, cover } = step.value;
        const kept = pruneIdentical(region.items, cover, catalog);
        if (!kept.removed.length) {
          stats.skippedUnchanged++;
          if (task.traceRow) task.traceRow.skippedUnchanged++;
          continue;
        }
        if (!isConnectedRemoved(kept.removed)) {
          stats.skippedDisconnectedEdit++;
          if (task.traceRow) task.traceRow.skippedDisconnectedEdit++;
          continue;
        }
        const removedParts = kept.removed.map((e) => e.part);
        const dedupKey = `${removedParts.map((p) => p.id).sort().join(',')}|${
          kept.cover.map((p) => identicalKey(p, catalog)).sort().join(';')
        }`;
        if (seenCandidates.has(dedupKey)) {
          stats.skippedDuplicate++;
          if (task.traceRow) task.traceRow.skippedDuplicate++;
          continue;
        }
        seenCandidates.add(dedupKey);

        const cand = evaluateCandidate({
          id: `ml-${candidates.length + 1}`,
          model, catalog, removedParts, cover: kept.cover, existingIds, geometry, beforeWarnings,
        });
        const candIdx = candidates.length;
        candidates.push(cand);
        stats.attempted++;
        if (cand.physical.valid) {
          stats.valid++;
          if (cand.crossLayer) stats.validCrossLayer++;
        } else {
          stats.invalid++;
          for (const r of cand.physical.reasons) stats.rejected[r] = (stats.rejected[r] ?? 0) + 1;
        }
        if (cand.crossLayer) stats.crossLayer++;
        if (collectTrace) {
          const addedParts = cand.model.parts.filter((p) => cand.addedIds.includes(p.id));
          signatures.push(candidateSignature(cand.removedIds, addedParts, catalog));
          const prunedFromLarger = cand.removedIds.length < task.traceRow.ids.length;
          task.traceRow.attempted++;
          if (cand.physical.valid) task.traceRow.valid++;
          if (prunedFromLarger) task.traceRow.prunedToSmaller++;
          task.traceRow.candidateIndices.push(candIdx);
          candidateMeta.push({
            id: cand.id,
            regionIndex: task.traceRow.index,
            regionIds: task.traceRow.ids,
            removedIds: cand.removedIds,
            prunedFromLarger,
            crossLayer: cand.crossLayer,
            valid: cand.physical.valid,
            reasons: cand.physical.reasons,
          });
        }
        produced = true;
      }
    }
  }

  if (candidates.length >= clampedLimit && active > 0) {
    stats.limitReached = true;
    stats.budgetTruncated = true;
  }
  const trace = collectTrace
    ? { schedule: effectiveSchedule, regions: regionTraces, signatures, candidateMeta, eligibleIds, protectedIds: protectedList, stats }
    : null;
  return { candidates, stats, trace };
}

/**
 * 纯同步跨层多件局部重铺候选生成与物理判定。
 * @param {{model:object, catalog:object, grid:object, index:{variants:Array, at:Function}, limit?:number, schedule?:'default'|'balanced'}} input
 * @returns {{candidates:Array, stats:object}}
 */
export function generateMultilayerCandidates(input = {}) {
  const { candidates, stats } = runMultilayerSearch({ ...input, collectTrace: false });
  return { candidates, stats };
}

/**
 * 纯同步无真值求解追踪：复用同一次真实求解，输出区域访问/尝试轨迹与逐候选确定性签名。
 * @param {{model:object, catalog:object, grid:object, index:{variants:Array, at:Function}, limit?:number, schedule?:'default'|'balanced'}} input
 * @returns {{schedule:string, regions:Array, signatures:string[], candidateMeta:Array, eligibleIds:string[], protectedIds:string[], stats:object}}
 */
export function traceMultilayerSearch(input = {}) {
  return runMultilayerSearch({ ...input, collectTrace: true }).trace;
}
