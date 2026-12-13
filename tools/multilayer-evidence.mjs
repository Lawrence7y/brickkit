/**
 * @fileoverview Phase 19-B —— 多视角照片普通砖板多件改铺证据评分与保守选择器。
 *
 * ── 定位与接口 ──────────────────────────────────────────────────────────────
 * 同步纯函数 `export function selectMultilayer({ model, catalog, grid, candidates })`：
 *   · 每个候选是相对基线 `model` 的独立替换：
 *     `{ id, kind: 'multilayer', model, removedIds, addedIds, physical: { valid, reasons }, crossLayer }`
 *   · 返回 `{ selectedId: string | null, rows: Array<{ id, eligible, score, reason, crossLayer, evidence }> }`：
 *     - `rows` 与 `candidates` 同序一一对应，只含 JSON 标量与简短统计，不含像素、网格或完整模型；
 *     - `score` 恒为有限数 `[0, 1]`，不可选时恒为 `0`；
 *     - 仅允许选择 `physical.valid === true` 且具备充分可分辨视觉证据的候选，最多选一个，`null` 为弃权。
 *
 * ── 核心证据原则 ────────────────────────────────────────────────────────────
 *  1. **等占据 / 等色 / 等凸点约束不可重复加分**：
 *     用 `partBoxes`（`x,z` 为格、`y` 为片）计算改动前后体素占据、逐格颜色与外露顶凸点。
 *     改铺保持占据与颜色时，外轮廓、色块和凸点与基线完全一致（不可区分），对分数贡献严格为 `0`；
 *     仅当违反占据/颜色/凸点约束时作否决，绝不给无区分度约束加基础分。
 *  2. **完整三维接缝差分（覆盖跨层水平缝 `y` 与竖缝 `x/z`）**：
 *     严格区分 `PLATE = 0.4` 格/片单位；水平缝仅在朝向相机的外露侧面投影，垂直跨度按同件连续外露层厚
 *     裁剪（上限 2.5 片 = 1 格），确保不跨过相邻水平缝或前景掩膜边缘，且叠加亚片级偏移门禁（≤0.35 片）。
 *  3. **真实可见性与窄暗缝像素实测**：
 *     面法线朝向（≥0.35）+ 3D 体素射线遮挡（含沿缝与两侧肩部，按 `PLATE` 换算 `y`）+ 复用
 *     `tools/seam-profile.mjs` 的线性光双线性 CIELAB 窄暗谷与平行对照检测（天然排除色阶、宽阴影、邻线与掩膜边缘）。
 *  4. **独立多视角非共线举证、强反证一票否决、多缝不互借**：
 *     - 每条新增缝须自己获得 ≥2 个不同 `photoId` 且非共线（单位方向 `|dot| ≤ 0.9`）的可靠窄缝测量；
 *       任意视角测成清晰平坦即否决（与支持并存时报 `view-conflict`，否则 `new-seam-flat-refuted`）。
 *     - 消失缝任意视角仍检出窄暗缝即强反证否决（`removed-real-seam`）；严禁以无纹理/纯色平坦为消失缝背书，
 *       仅当同一视角在同模型近邻同色既有缝或本候选新缝上实测到可靠窄暗缝（具备分辨率/对比度鉴别力）且消失缝
 *       本身清晰平坦、并集齐 ≥2 个不同 `photoId` 非共线视角时才算证实。
 *  5. **优先跨层水平缝、兼顾竖缝、确定性排序与工作量封顶**：
 *     所有循环与测量均受硬预算约束；触顶直接保守拒绝（`budget-exceeded`），绝不截断后假通过。
 *     不读文件、不改入参、无随机、无全局可变状态、不按候选 id 或机位名偏置打分。
 */

import { PLATE } from '../src/core/core.js';
import { needsExactBoxCheck, partBoxes } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { measureSeamProfile } from './seam-profile.mjs';

// ───────────────────────── 硬上限与物理判据常数 ─────────────────────────
const MAX_CANDIDATES = 256;
const MAX_VIEWS = 8;
const MAX_NEW_UNITS = 128;
const MAX_GONE_UNITS = 96;
const MAX_PROBE_UNITS = 12;
const PER_CANDIDATE_BUDGET = 160000;
const TOTAL_WORK_BUDGET = MAX_CANDIDATES * PER_CANDIDATE_BUDGET;
const PROFILE_WORK_COST = 400;

const MIN_FACING = 0.35;
const NONCOLLINEAR_COS = 0.9;
const MIN_INDEPENDENT_VIEWS = 2;
const RELIABLE_SEAM_SCORE = 0.5;
const RELIABLE_FLAT_SCORE = 0.45;
const MAX_OFFSET_FRAC_OF_UNIT = 0.35;  // 谷心偏离预测缝平面不得超过 0.35 片（水平缝）或 0.35 格（竖缝）
const MAX_Y_SPAN_PLATES = 2.5;         // 水平缝垂直跨度上限：2.5 片 = 1.0 格
const MAX_VERTICAL_RUN_PLATES = 3;     // 竖缝在侧面的连续同件合并上限（标准砖高 3 片）
const MAX_HORIZ_MERGE_STUDS = 3;       // 水平缝极度透视缩短时的连续同件合并上限

const RAY_STEP = 0.25;
const RAY_OFFSET = 0.06;
const PLAIN_KINDS = Object.freeze(['brick', 'plate']);
const PROBE_RADIUS = 4;

const FACE_NORMALS = Object.freeze({
  top: Object.freeze([0, 1, 0]),
  'side-z-': Object.freeze([0, 0, -1]),
  'side-z+': Object.freeze([0, 0, 1]),
  'side-x-': Object.freeze([-1, 0, 0]),
  'side-x+': Object.freeze([1, 0, 0]),
});

const SIDE_SPECS = Object.freeze([
  Object.freeze({ face: 'side-z-', nx: 0, nz: -1 }),
  Object.freeze({ face: 'side-z+', nx: 0, nz: 1 }),
  Object.freeze({ face: 'side-x-', nx: -1, nz: 0 }),
  Object.freeze({ face: 'side-x+', nx: 1, nz: 0 }),
]);

/** 拒绝原因严重度优先级：强反证优先于不充分/不可见。 */
const GROUP_REASON_PRIORITY = Object.freeze([
  'removed-real-seam',
  'view-conflict',
  'new-seam-flat-refuted',
  'gone-seam-unprovable',
  'collinear-views',
  'insufficient-independent-views',
  'occluded-seam',
  'unseen-seam',
  'unclear-seam',
]);

// ───────────────────────── 基础工具函数 ─────────────────────────

const cellKey = (x, y, z) => `${x},${y},${z}`;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function cleanScore(v) {
  if (!Number.isFinite(v)) return 0;
  const clamped = clamp01(v);
  const rounded = Math.round(clamped * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function unitVec3(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const x = dir[0], y = dir[1], z = dir[2];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const n = Math.hypot(x, y, z);
  if (!(n > 1e-9)) return null;
  return [x / n, y / n, z / n];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function emptyEvidence(constraints = null) {
  return {
    newHorizontal: 0,
    newVertical: 0,
    goneHorizontal: 0,
    goneVertical: 0,
    supportedGroups: 0,
    totalGroups: 0,
    independentViews: 0,
    refutedGroups: 0,
    constraints: constraints ?? {
      occupancyEqual: false,
      colorEqual: false,
      studsEqual: false,
    },
  };
}

function makeRow(id, eligible, score, reason, crossLayer, evidence) {
  return {
    id,
    eligible: Boolean(eligible),
    score: eligible ? cleanScore(score) : 0,
    reason,
    crossLayer: Boolean(crossLayer),
    evidence: evidence ?? emptyEvidence(),
  };
}

// ───────────────────────── 输入与目录/体素校验 ─────────────────────────

function gridShapeOk(grid) {
  return Boolean(grid)
    && typeof grid.get === 'function'
    && typeof grid.idx === 'function'
    && Number.isSafeInteger(grid.xStuds) && grid.xStuds > 0
    && Number.isSafeInteger(grid.yPlates) && grid.yPlates > 0
    && Number.isSafeInteger(grid.zStuds) && grid.zStuds > 0;
}

function extractUsableViews(grid) {
  if (!gridShapeOk(grid)) return [];
  if (!Array.isArray(grid.colorViews) || typeof grid.projectVoxelToView !== 'function') return [];
  const picked = [];
  const seen = new Set();
  for (const view of grid.colorViews) {
    if (!view || typeof view !== 'object') continue;
    const { photoId, w, h, mask, colorImg, cam } = view;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) continue;
    if (!mask || mask.length !== w * h) continue;
    if (!colorImg || (colorImg.length !== w * h * 3 && colorImg.length !== w * h * 4)) continue;
    const dir = unitVec3(cam?.dir);
    if (!dir) continue;
    seen.add(photoId);
    picked.push({ view, photoId, dir });
    if (picked.length >= MAX_VIEWS) break;
  }
  return picked;
}

function indexModelParts(model) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts)) return null;
  const byId = new Map();
  for (const p of model.parts) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id.trim()) return null;
    if (byId.has(p.id)) return null;
    byId.set(p.id, p);
  }
  return byId;
}

function uniqueStringIds(ids) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) return null;
    seen.add(id);
  }
  return seen;
}

function sameRetainedPart(a, b) {
  if (!a || !b || a.id !== b.id || a.part !== b.part) return false;
  if (Number(a.color) !== Number(b.color)) return false;
  if (Number(a.rot ?? 0) !== Number(b.rot ?? 0)) return false;
  if ((a.up ?? '+y') !== (b.up ?? '+y')) return false;
  if (!Array.isArray(a.at) || !Array.isArray(b.at) || a.at.length !== 3 || b.at.length !== 3) return false;
  return a.at[0] === b.at[0] && a.at[1] === b.at[1] && a.at[2] === b.at[2];
}

function isPlainBrickOrPlate(part, catalog) {
  if (!part || typeof part.part !== 'string') return false;
  const def = catalog.parts[part.part];
  if (!def) return false;
  const shape = readPartShape(part.part, def);
  if (!shape || !PLAIN_KINDS.includes(shape.kind) || shape.h !== def.h) return false;
  const caps = shape.capabilities ?? {};
  if (caps.sideStuds || caps.bars || caps.clips || caps.wedge || caps.jumper || caps.chiral) return false;
  if (needsExactBoxCheck(def) || def.offGrid || def.occupies === false) return false;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isSafeInteger)) return false;
  const rot = part.rot ?? 0;
  if (!Number.isFinite(Number(rot)) || Math.abs(rot / 90 - Math.round(rot / 90)) > 1e-6) return false;
  if (!Number.isFinite(Number(part.color))) return false;
  if ((part.up ?? '+y') !== '+y' || part.snot || part.mount || part.subassembly) return false;
  if (part.pose && part.pose !== 'standing') return false;
  return true;
}

/**
 * 以 `partBoxes`（x,z 为格，y 为片）落盘整数体素格。越出网格或非有限坐标返回 `null`。
 */
function partVoxelCells(part, def, grid) {
  let boxes;
  try {
    boxes = partBoxes(part, def);
  } catch {
    return null;
  }
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const cells = [];
  for (const b of boxes) {
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
    if (b.x0 < -1e-6 || b.y0 < -1e-6 || b.z0 < -1e-6
      || b.x1 > grid.xStuds + 1e-6 || b.y1 > grid.yPlates + 1e-6 || b.z1 > grid.zStuds + 1e-6) {
      return null;
    }
    const x0 = Math.max(0, Math.ceil(b.x0 - 1e-6));
    const x1 = Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(b.y0 - 1e-6));
    const y1 = Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(b.z0 - 1e-6));
    const z1 = Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6));
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) cells.push([x, y, z]);
      }
    }
  }
  return cells;
}

/** 构造体素归属与逐格颜色表；同格重复占用或越界返回 `null`。 */
function buildOwnershipMap(parts, catalog, grid) {
  const map = new Map();
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    const def = catalog.parts[part.part];
    const cells = partVoxelCells(part, def, grid);
    if (!cells || !cells.length) return null;
    const color = Number(part.color);
    for (const [x, y, z] of cells) {
      const k = cellKey(x, y, z);
      if (map.has(k)) return null;
      map.set(k, { idx, part, def, color, x, y, z });
    }
  }
  return map;
}

/** 收集未改动保留件的体素表（用于完整遮挡与近邻同色基准缝探测）。 */
function buildRetainedMap(parts, catalog, grid) {
  const map = new Map();
  for (let idx = 0; idx < parts.length; idx++) {
    const part = parts[idx];
    const def = catalog.parts?.[part.part];
    if (!def) continue;
    let boxes;
    try {
      boxes = partBoxes(part, def);
    } catch {
      continue;
    }
    const color = Number(part.color);
    for (const b of boxes) {
      if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) continue;
      const x0 = Math.max(0, Math.ceil(b.x0 - 1e-6));
      const x1 = Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6));
      const y0 = Math.max(0, Math.ceil(b.y0 - 1e-6));
      const y1 = Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6));
      const z0 = Math.max(0, Math.ceil(b.z0 - 1e-6));
      const z1 = Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6));
      for (let y = y0; y < y1; y++) {
        for (let z = z0; z < z1; z++) {
          for (let x = x0; x < x1; x++) {
            const k = cellKey(x, y, z);
            if (!map.has(k)) map.set(k, { idx, part, def, color, x, y, z });
          }
        }
      }
    }
  }
  return map;
}

/** 计算给定零件集合在实心环境下的外露顶凸点集合（用于核对凸点约束是否可区分）。 */
function exposedTopStuds(ownerMap, solid) {
  const studs = new Set();
  for (const entry of ownerMap.values()) {
    const { x, y, z, def, part } = entry;
    // 只在零件顶层检查外露顶凸点
    const topY = part.at[1] + def.h;
    if (y + 1 !== topY) continue;
    if (def.tile || def.noTopStuds || def.studs === 0 || def.centerStuds) continue;
    if (solid(x, y + 1, z)) continue;
    studs.add(cellKey(x, topY, z));
  }
  return studs;
}

function sameStringSet(a, b) {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

// ───────────────────────── 三维接缝差分（覆盖 x / z 竖缝与 y 水平缝）─────────────────────────

/**
 * 在等占据体素集合上比较改动前后的三维接缝，覆盖 `x` / `z`（竖缝）与 `y`（跨层水平缝）。
 * 同时收集同色既有基准缝（含改动区内部既有缝与改动区↔保留件边界缝），供消失缝鉴别力对照。
 */
function seamDiff3D(beforeMap, afterMap, retainedMap) {
  const entries = [...beforeMap.values()].sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
  const newSeams = [];
  const goneSeams = [];
  const baselineSeams = [];
  const seenBase = new Set();

  const pushBaseline = (axis, x, y, z, plane, aKey, bKey) => {
    const sig = `${axis}|${plane}|${x},${y},${z}`;
    if (seenBase.has(sig)) return;
    seenBase.add(sig);
    baselineSeams.push({ axis, x, y, z, plane, aKey, bKey });
  };

  for (const cell of entries) {
    const { x, y, z, color } = cell;
    const k = cellKey(x, y, z);
    const oa = beforeMap.get(k).idx;
    const aa = afterMap.get(k).idx;

    const dirs = [
      ['x', x + 1, y, z, x + 1],
      ['z', x, y, z + 1, z + 1],
      ['y', x, y + 1, z, y + 1],
    ];
    for (const [axis, nx, ny, nz, plane] of dirs) {
      const nk = cellKey(nx, ny, nz);
      const nbBefore = beforeMap.get(nk);
      const nbAfter = afterMap.get(nk);
      if (nbBefore && nbAfter) {
        const ob = nbBefore.idx;
        const ab = nbAfter.idx;
        const seamBefore = oa !== ob;
        const seamAfter = aa !== ab;
        if (seamAfter && !seamBefore) {
          newSeams.push({ axis, x, y, z, plane, a: aa, b: ab });
        } else if (seamBefore && !seamAfter) {
          goneSeams.push({ axis, x, y, z, plane, a: oa, b: ob });
        } else if (seamBefore && seamAfter && nbBefore.color === color) {
          pushBaseline(axis, x, y, z, plane, `in:${oa}`, `in:${ob}`);
        }
      } else {
        // 改动区 ↔ 保留件的正向边界：改动前后必然都是缝，若同色则作为可靠局部基准缝对照
        const ret = retainedMap.get(nk);
        if (ret && ret.color === color) {
          pushBaseline(axis, x, y, z, plane, `in:${aa}`, `ret:${ret.idx}`);
        }
      }
    }

    // 反向边界（保留件在 -x / -z / -y 一侧，改动件在正向一侧）
    const backDirs = [
      ['x', x - 1, y, z, x],
      ['z', x, y, z - 1, z],
      ['y', x, y - 1, z, y],
    ];
    for (const [axis, px, py, pz, plane] of backDirs) {
      const pk = cellKey(px, py, pz);
      if (beforeMap.has(pk)) continue;
      const ret = retainedMap.get(pk);
      if (ret && ret.color === color) {
        pushBaseline(axis, px, py, pz, plane, `ret:${ret.idx}`, `in:${aa}`);
      }
    }
  }

  return { newSeams, goneSeams, baselineSeams };
}

function groupSeams3D(units, parts, change) {
  const groups = new Map();
  for (const unit of units) {
    const a = Math.min(unit.a, unit.b);
    const b = Math.max(unit.a, unit.b);
    const key = `${change}|${unit.axis}|${unit.plane}|${a}|${b}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        change,
        axis: unit.axis,
        plane: unit.plane,
        isHorizontal: unit.axis === 'y',
        a,
        b,
        parts: [parts[a]?.id ?? `#${a}`, parts[b]?.id ?? `#${b}`],
        units: [],
      };
      groups.set(key, group);
    }
    group.units.push(unit);
  }
  return [...groups.values()];
}

// ───────────────────────── 外露面、PLATE 几何、遮挡射线与投影窗口 ─────────────────────────

/**
 * 水平缝（axis === 'y'）在某个外露侧面上，沿 ±y 方向保持同件且外露无凸起遮挡的净空片数。
 * 返回值裁剪到 `[1, MAX_Y_SPAN_PLATES]`，使 `measureSeamProfile` 的 ±0.70*cross 采样永不越过
 * 邻近水平缝或上下模型轮廓边缘。
 */
function horizontalClearSpanPlates(unit, ownerMap, solid, grid, nx, nz) {
  const { x, y, z } = unit;
  const below = ownerMap.get(cellKey(x, y, z));
  const above = ownerMap.get(cellKey(x, y + 1, z));
  if (!below || !above) return 1;

  let clearBelow = 0;
  for (let dy = 0; dy < 3; dy++) {
    const cy = y - dy;
    if (cy < 0) break;
    const e = ownerMap.get(cellKey(x, cy, z));
    if (!e || e.idx !== below.idx) break;
    if (solid(x + nx, cy, z + nz)) break;
    clearBelow++;
  }

  let clearAbove = 0;
  for (let dy = 0; dy < 3; dy++) {
    const cy = y + 1 + dy;
    if (cy >= grid.yPlates) break;
    const e = ownerMap.get(cellKey(x, cy, z));
    if (!e || e.idx !== above.idx) break;
    if (solid(x + nx, cy, z + nz)) break;
    clearAbove++;
  }

  return Math.min(Math.max(1, clearBelow), Math.max(1, clearAbove), MAX_Y_SPAN_PLATES);
}

/** 基准缝（可能跨越改动区与保留件）在某个侧面的垂直净空片数。 */
function baselineHorizontalSpanPlates(unit, afterMap, retainedMap, solid, grid, nx, nz) {
  const { x, y, z } = unit;
  const ownerAt = (cy) => {
    const k = cellKey(x, cy, z);
    const a = afterMap.get(k);
    if (a) return `in:${a.idx}`;
    const r = retainedMap.get(k);
    if (r) return `ret:${r.idx}`;
    return null;
  };
  const belowId = ownerAt(y);
  const aboveId = ownerAt(y + 1);
  if (!belowId || !aboveId) return 1;

  let clearBelow = 0;
  for (let dy = 0; dy < 3; dy++) {
    const cy = y - dy;
    if (cy < 0 || ownerAt(cy) !== belowId || solid(x + nx, cy, z + nz)) break;
    clearBelow++;
  }
  let clearAbove = 0;
  for (let dy = 0; dy < 3; dy++) {
    const cy = y + 1 + dy;
    if (cy >= grid.yPlates || ownerAt(cy) !== aboveId || solid(x + nx, cy, z + nz)) break;
    clearAbove++;
  }
  return Math.min(Math.max(1, clearBelow), Math.max(1, clearAbove), MAX_Y_SPAN_PLATES);
}

/** 返回单个接缝单位在实心模型上的所有外露面几何（世界坐标，y 已乘 `PLATE`）。 */
function unitExposedFaces(unit, solid, grid, spanFn) {
  const { axis, x, y, z } = unit;
  const faces = [];

  if (axis === 'y') {
    const seamY = (y + 1) * PLATE;
    for (const { face, nx, nz } of SIDE_SPECS) {
      if (solid(x + nx, y, z + nz) || solid(x + nx, y + 1, z + nz)) continue;
      const spanPlates = spanFn(unit, nx, nz);
      const cross = [0, spanPlates * PLATE, 0];
      if (face === 'side-z-') {
        faces.push({ face, normal: FACE_NORMALS[face], from: [x, seamY, z], along: [1, 0, 0], cross, spanUnits: spanPlates });
      } else if (face === 'side-z+') {
        faces.push({ face, normal: FACE_NORMALS[face], from: [x, seamY, z + 1], along: [1, 0, 0], cross, spanUnits: spanPlates });
      } else if (face === 'side-x-') {
        faces.push({ face, normal: FACE_NORMALS[face], from: [x, seamY, z], along: [0, 0, 1], cross, spanUnits: spanPlates });
      } else {
        faces.push({ face, normal: FACE_NORMALS[face], from: [x + 1, seamY, z], along: [0, 0, 1], cross, spanUnits: spanPlates });
      }
    }
    return faces;
  }

  // 竖缝（x 或 z 轴）
  const dx = axis === 'x' ? 1 : 0;
  const dz = axis === 'z' ? 1 : 0;
  const cross = axis === 'x' ? [1, 0, 0] : [0, 0, 1];
  const y0 = y * PLATE;
  const topY = (y + 1) * PLATE;
  const alongY = [0, PLATE, 0];

  if (!solid(x, y + 1, z) && !solid(x + dx, y + 1, z + dz)) {
    faces.push(axis === 'x'
      ? { face: 'top', normal: FACE_NORMALS.top, from: [x + 1, topY, z], along: [0, 0, 1], cross, spanUnits: 1 }
      : { face: 'top', normal: FACE_NORMALS.top, from: [x, topY, z + 1], along: [1, 0, 0], cross, spanUnits: 1 });
  }
  if (axis === 'x') {
    if (!solid(x, y, z - 1) && !solid(x + 1, y, z - 1)) {
      faces.push({ face: 'side-z-', normal: FACE_NORMALS['side-z-'], from: [x + 1, y0, z], along: alongY, cross, spanUnits: 1 });
    }
    if (!solid(x, y, z + 1) && !solid(x + 1, y, z + 1)) {
      faces.push({ face: 'side-z+', normal: FACE_NORMALS['side-z+'], from: [x + 1, y0, z + 1], along: alongY, cross, spanUnits: 1 });
    }
  } else {
    if (!solid(x - 1, y, z) && !solid(x - 1, y, z + 1)) {
      faces.push({ face: 'side-x-', normal: FACE_NORMALS['side-x-'], from: [x, y0, z + 1], along: alongY, cross, spanUnits: 1 });
    }
    if (!solid(x + 1, y, z) && !solid(x + 1, y, z + 1)) {
      faces.push({ face: 'side-x+', normal: FACE_NORMALS['side-x+'], from: [x + 1, y0, z + 1], along: alongY, cross, spanUnits: 1 });
    }
  }
  return faces;
}

/** 3D 体素射线遮挡：沿单位相机方向步进，按 `PLATE` 换算 `y`，遇实体体素即遮挡。 */
function rayOccluded(px, py, pz, normal, uDir, solid, grid, budget) {
  const ox = px + normal[0] * RAY_OFFSET;
  const oy = py + normal[1] * RAY_OFFSET;
  const oz = pz + normal[2] * RAY_OFFSET;
  const maxSteps = Math.ceil((grid.xStuds + grid.yPlates * PLATE + grid.zStuds) / RAY_STEP) + 4;
  for (let k = 0; k <= maxSteps; k++) {
    const rx = ox + uDir[0] * RAY_STEP * k;
    const ry = oy + uDir[1] * RAY_STEP * k;
    const rz = oz + uDir[2] * RAY_STEP * k;
    const cx = Math.floor(rx);
    const cy = Math.floor(ry / PLATE);
    const cz = Math.floor(rz);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= grid.xStuds || cy >= grid.yPlates || cz >= grid.zStuds) {
      return false;
    }
    budget.work += 1;
    if (budget.work > budget.limit) return null;
    if (solid(cx, cy, cz)) return true;
  }
  return false;
}

/** 检查接缝外露面片段（沿缝 3 点 + 中点两侧肩部各 1 点）是否被前景实体遮挡。 */
function faceSegmentOccluded(faceSpec, uDir, solid, grid, budget) {
  const { from, along, cross, normal } = faceSpec;
  const probes = [
    [0.2, 0],
    [0.5, 0],
    [0.8, 0],
    [0.5, -0.35],
    [0.5, 0.35],
  ];
  for (const [t, s] of probes) {
    const px = from[0] + along[0] * t + cross[0] * s;
    const py = from[1] + along[1] * t + cross[1] * s;
    const pz = from[2] + along[2] * t + cross[2] * s;
    const hit = rayOccluded(px, py, pz, normal, uDir, solid, grid, budget);
    if (hit === null) return null;  // budget exceeded
    if (hit) return true;
  }
  return false;
}

/** 将外露面片段投影为 `measureSeamProfile` 所需的 `{ p0, p1, cross }` 像素窗口与单位跨度像素。 */
function projectFaceFrame(grid, view, faceSpec) {
  const { from, along, cross, spanUnits } = faceSpec;
  const proj = (t, s) => {
    const x = from[0] + along[0] * t + cross[0] * s;
    const y = from[1] + along[1] * t + cross[1] * s;
    const z = from[2] + along[2] * t + cross[2] * s;
    const uv = grid.projectVoxelToView(x, y, z, view, (n) => n);
    if (!Array.isArray(uv) || uv.length < 2 || !Number.isFinite(uv[0]) || !Number.isFinite(uv[1])) return null;
    return [uv[0], uv[1]];
  };
  let p0, p1, a, b;
  try {
    p0 = proj(0, 0);
    p1 = proj(1, 0);
    a = proj(0.5, -0.5);
    b = proj(0.5, 0.5);
  } catch {
    return null;
  }
  if (!p0 || !p1 || !a || !b) return null;
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const alongPx = Math.hypot(ax, ay);
  const du = b[0] - a[0];
  const dv = b[1] - a[1];
  const area = ax * dv - ay * du;
  if (!(alongPx > 1e-6) || !Number.isFinite(area) || Math.abs(area) <= 1e-6) return null;
  const crossPerpPx = Math.abs(area) / alongPx;
  const unitStepPx = crossPerpPx / Math.max(1, spanUnits);
  return { frame: { p0, p1, cross: [du, dv] }, alongPx, crossPerpPx, unitStepPx };
}

/**
 * 调用 `measureSeamProfile` 并施加亚片/亚格定位门禁：
 * 即使 `cross` 跨度为多片（如 2.5 片），实测缝心偏离预测平面仍不得超过 0.35 片，
 * 防止把邻层（差 1 片）的真实缝误认成当前层。
 */
function evaluateProjectedSegment(view, projected, budget) {
  budget.work += PROFILE_WORK_COST;
  if (budget.work > budget.limit) return { state: 'budget', score: 0, reason: 'budget-exceeded' };
  const profile = measureSeamProfile({ view, frame: projected.frame });
  if (profile.state === 'seam') {
    const maxOffset = MAX_OFFSET_FRAC_OF_UNIT * projected.unitStepPx;
    if (!Number.isFinite(profile.offsetPx) || Math.abs(profile.offsetPx) > maxOffset + 1e-6) {
      return { state: 'unclear', score: 0, reason: 'offset-exceeds-layer-tolerance' };
    }
  }
  return profile;
}

// ───────────────────────── 组×视角实测（含侧面连续合并与逐单位聚合）─────────────────────────

/**
 * 收集某组在某视角下通过朝向与遮挡筛选的可见片段：
 *  · 竖缝在侧面上把同 `(face, x, z)` 的连续可见片（最多 3 片）合并为整段砖边，
 *    避免 1 片过短（<6px）且让端点留白落在真正砖顶/砖底；
 *  · 水平缝默认按 1 格独立实测（兼顾透视精度与局部阴影隔离），若单格因大斜角过短
 *    则退回合并同面连续可见格（最多 3 格）。
 */
function measureGroupInView(group, viewEntry, solid, grid, spanFn, budget) {
  const { view, dir } = viewEntry;
  const visibleByUnit = [];
  let sawOccluded = false;
  let sawGrazing = false;
  let sawAnyFace = false;

  for (let uIdx = 0; uIdx < group.units.length; uIdx++) {
    const unit = group.units[uIdx];
    const faces = unitExposedFaces(unit, solid, grid, spanFn);
    if (!faces.length) continue;
    sawAnyFace = true;
    const unitFaces = [];
    for (const faceSpec of faces) {
      const facing = dot3(faceSpec.normal, dir);
      if (!(facing >= MIN_FACING)) {
        sawGrazing = true;
        continue;
      }
      const occ = faceSegmentOccluded(faceSpec, dir, solid, grid, budget);
      if (occ === null) return { status: 'budget' };
      if (occ) {
        sawOccluded = true;
        continue;
      }
      unitFaces.push(faceSpec);
    }
    if (unitFaces.length) visibleByUnit.push({ uIdx, unit, faces: unitFaces });
  }

  if (!visibleByUnit.length) {
    if (sawOccluded) return { status: 'unseen', why: 'occluded-seam' };
    if (sawGrazing || sawAnyFace) return { status: 'unseen', why: 'unseen-seam' };
    return { status: 'unseen', why: 'unseen-seam' };
  }

  // 构建待测任务：竖缝侧面合并连续可见 y 片，其余保持逐单位
  const tasks = [];
  if (!group.isHorizontal) {
    // 1) 顶面逐单位保留
    for (const entry of visibleByUnit) {
      const topFace = entry.faces.find((f) => f.face === 'top');
      if (topFace) tasks.push({ unitKey: `u:${entry.uIdx}`, faceSpec: topFace });
    }
    // 2) 侧面按 (face, x, z) 合并连续可见 y 片（每段至多 3 片）
    const sideBuckets = new Map();
    for (const entry of visibleByUnit) {
      for (const f of entry.faces) {
        if (f.face === 'top') continue;
        const bKey = `${f.face}|${entry.unit.x}|${entry.unit.z}`;
        if (!sideBuckets.has(bKey)) sideBuckets.set(bKey, []);
        sideBuckets.get(bKey).push({ y: entry.unit.y, uIdx: entry.uIdx, faceSpec: f });
      }
    }
    for (const items of sideBuckets.values()) {
      items.sort((a, b) => a.y - b.y);
      let i = 0;
      while (i < items.length) {
        let j = i + 1;
        while (j < items.length && items[j].y === items[j - 1].y + 1 && (j - i) < MAX_VERTICAL_RUN_PLATES) {
          j++;
        }
        const runLen = j - i;
        const first = items[i].faceSpec;
        const merged = {
          ...first,
          along: [0, runLen * PLATE, 0],
        };
        tasks.push({ unitKey: `run:${first.face}:${items[i].uIdx}`, faceSpec: merged });
        i = j;
      }
    }
  } else {
    // 水平缝：优先逐格；仅当单格投影长度 < 6px 时尝试合并同面同净空的连续可见格
    const shortBuckets = new Map();
    for (const entry of visibleByUnit) {
      for (const f of entry.faces) {
        const proj = projectFaceFrame(grid, view, f);
        if (proj && proj.alongPx >= 6) {
          tasks.push({ unitKey: `u:${entry.uIdx}`, faceSpec: f, projected: proj });
        } else {
          const bKey = `${f.face}|${entry.unit.y}|${f.spanUnits}`;
          if (!shortBuckets.has(bKey)) shortBuckets.set(bKey, []);
          shortBuckets.get(bKey).push({
            coord: (f.face === 'side-z-' || f.face === 'side-z+') ? entry.unit.x : entry.unit.z,
            uIdx: entry.uIdx,
            faceSpec: f,
          });
        }
      }
    }
    for (const items of shortBuckets.values()) {
      items.sort((a, b) => a.coord - b.coord);
      let i = 0;
      while (i < items.length) {
        let j = i + 1;
        while (j < items.length && items[j].coord === items[j - 1].coord + 1 && (j - i) < MAX_HORIZ_MERGE_STUDS) {
          j++;
        }
        const runLen = j - i;
        const first = items[i].faceSpec;
        const merged = {
          ...first,
          along: [first.along[0] * runLen, first.along[1] * runLen, first.along[2] * runLen],
        };
        tasks.push({ unitKey: `hrun:${first.face}:${items[i].uIdx}`, faceSpec: merged });
        i = j;
      }
    }
  }

  // 按 unitKey 聚合同一单位上可能同时可见的多个面（如斜视下顶面+侧面，或角位两相邻侧面）
  const perUnit = new Map();
  for (const task of tasks) {
    const projected = task.projected ?? projectFaceFrame(grid, view, task.faceSpec);
    if (!projected) continue;
    const res = evaluateProjectedSegment(view, projected, budget);
    if (res.state === 'budget') return { status: 'budget' };
    if (res.state === 'unusable') continue;
    let bucket = perUnit.get(task.unitKey);
    if (!bucket) {
      bucket = { seamScore: -1, flatScore: -1, anySeam: false, anyFlat: false, anyUnclear: false };
      perUnit.set(task.unitKey, bucket);
    }
    if (res.state === 'seam') {
      bucket.anySeam = true;
      if (res.score > bucket.seamScore) bucket.seamScore = res.score;
    } else if (res.state === 'flat') {
      bucket.anyFlat = true;
      if (res.score > bucket.flatScore) bucket.flatScore = res.score;
    } else {
      bucket.anyUnclear = true;
    }
  }

  if (!perUnit.size) return { status: 'unseen', why: sawOccluded ? 'occluded-seam' : 'unseen-seam' };

  let reliableSeamUnits = 0;
  let anySeamUnits = 0;
  let flatUnits = 0;
  let bestReliableSeam = 0;
  let bestFlat = 0;

  for (const u of perUnit.values()) {
    if (u.anySeam) anySeamUnits++;
    if (u.anySeam && u.seamScore >= RELIABLE_SEAM_SCORE) {
      reliableSeamUnits++;
      if (u.seamScore > bestReliableSeam) bestReliableSeam = u.seamScore;
    } else if (u.anyFlat) {
      flatUnits++;
      if (u.flatScore > bestFlat) bestFlat = u.flatScore;
    }
  }

  if (group.change === 'new') {
    // 若同视角里部分单位清晰平坦，说明并非贯通该对积木的真实砖缝：保守按平坦反证/冲突处理
    if (flatUnits > 0 && reliableSeamUnits > 0) return { status: 'conflict' };
    if (flatUnits > 0) return { status: 'flat', score: bestFlat };
    if (reliableSeamUnits > 0) return { status: 'seam', score: bestReliableSeam };
    return { status: 'unclear' };
  }

  // gone 缝：任一可见单位检出窄暗缝即强反证（原缝仍在）；否则需清晰平坦且无 seam 检出
  if (anySeamUnits > 0) return { status: 'seam', score: Math.max(bestReliableSeam, RELIABLE_SEAM_SCORE) };
  if (flatUnits > 0 && bestFlat >= RELIABLE_FLAT_SCORE) return { status: 'flat', score: bestFlat };
  return { status: 'unclear' };
}

/**
 * 检验该视角在近邻同色既有基准缝上是否确实能分辨窄暗缝（鉴别力对照）。
 * 防止无纹理/低对比度/糊图把任何缺失纹理都当成「消失缝被证实平坦」。
 */
function probeBaselineControlInView(viewEntry, goneGroups, baselineSeams, afterMap, retainedMap, solid, grid, budget) {
  if (!baselineSeams.length) return { ok: false, score: 0, budgetHit: false };
  // 优先探测与消失缝同轴且空间邻近的同色既有缝
  const scoredProbes = [];
  for (const unit of baselineSeams) {
    let minDist = Infinity;
    let sameAxis = false;
    for (const g of goneGroups) {
      for (const gu of g.units) {
        const d = Math.abs(unit.x - gu.x) + Math.abs(unit.y - gu.y) + Math.abs(unit.z - gu.z);
        if (d < minDist) {
          minDist = d;
          sameAxis = unit.axis === g.axis;
        }
      }
    }
    if (minDist <= PROBE_RADIUS * 3) {
      scoredProbes.push({ unit, sameAxis: sameAxis ? 0 : 1, minDist });
    }
  }
  scoredProbes.sort((a, b) => a.sameAxis - b.sameAxis || a.minDist - b.minDist
    || a.unit.y - b.unit.y || a.unit.z - b.unit.z || a.unit.x - b.unit.x);

  const { view, dir } = viewEntry;
  const limit = Math.min(MAX_PROBE_UNITS, scoredProbes.length);
  const spanFn = (u, nx, nz) => baselineHorizontalSpanPlates(u, afterMap, retainedMap, solid, grid, nx, nz);

  const baseByKey = new Set(baselineSeams.map((u) => `${u.axis}|${u.plane}|${u.x},${u.y},${u.z}|${u.aKey}|${u.bKey}`));

  for (let i = 0; i < limit; i++) {
    const unit = scoredProbes[i].unit;
    const faces = unitExposedFaces(unit, solid, grid, spanFn);
    for (const faceSpec of faces) {
      if (!(dot3(faceSpec.normal, dir) >= MIN_FACING)) continue;
      let spec = faceSpec;
      if (unit.axis !== 'y' && faceSpec.face !== 'top') {
        let run = 1;
        while (run < MAX_VERTICAL_RUN_PLATES) {
          const ny = unit.y + run;
          if (!baseByKey.has(`${unit.axis}|${unit.plane}|${unit.x},${ny},${unit.z}|${unit.aKey}|${unit.bKey}`)) break;
          const nextFaces = unitExposedFaces({ ...unit, y: ny }, solid, grid, spanFn);
          if (!nextFaces.some((f) => f.face === faceSpec.face)) break;
          run++;
        }
        if (run > 1) spec = { ...faceSpec, along: [0, run * PLATE, 0] };
      }
      const occ = faceSegmentOccluded(spec, dir, solid, grid, budget);
      if (occ === null) return { ok: false, score: 0, budgetHit: true };
      if (occ) continue;
      const projected = projectFaceFrame(grid, view, spec);
      if (!projected) continue;
      const res = evaluateProjectedSegment(view, projected, budget);
      if (res.state === 'budget') return { ok: false, score: 0, budgetHit: true };
      if (res.state === 'seam' && res.score >= RELIABLE_SEAM_SCORE) {
        return { ok: true, score: res.score, budgetHit: false };
      }
    }
  }
  return { ok: false, score: 0, budgetHit: false };
}

// ───────────────────────── 非共线独立多视角配对与单候选评审 ─────────────────────────

/**
 * 寻找最优非共线独立视角对（不同 `photoId` 且 `|dot(uDirA, uDirB)| ≤ 0.9`）。
 * 返回 `{ pair: [a, b], score: min(a.score, b.score) }` 或 `null`。
 */
function bestNonCollinearPair(supports) {
  let best = null;
  for (let i = 0; i < supports.length; i++) {
    for (let j = i + 1; j < supports.length; j++) {
      const a = supports[i], b = supports[j];
      if (a.photoId === b.photoId) continue;
      if (Math.abs(dot3(a.dir, b.dir)) > NONCOLLINEAR_COS + 1e-9) continue;
      const pairScore = Math.min(a.score, b.score);
      if (!best || pairScore > best.score) {
        best = { pair: [a, b], score: pairScore };
      }
    }
  }
  return best;
}

function evaluateCandidate({ candidate, index, modelParts, catalog, grid, views, totalBudget }) {
  const id = candidate && typeof candidate.id === 'string' && candidate.id.trim()
    ? candidate.id
    : `candidate-${index + 1}`;
  const declaredCrossLayer = Boolean(candidate?.crossLayer);
  const reject = (reason, extra = {}) => ({
    row: makeRow(id, false, 0, reason, extra.crossLayer ?? declaredCrossLayer, extra.evidence),
    rank: null,
  });

  if (!candidate || typeof candidate !== 'object') return reject('invalid-candidate');
  if (candidate.physical?.valid !== true) return reject('physical-invalid');
  if (candidate.kind !== 'multilayer') return reject('kind-not-multilayer');
  if (!modelParts || !catalog?.parts || !gridShapeOk(grid)) return reject('invalid-input');

  const candParts = indexModelParts(candidate.model);
  const removedIdSet = uniqueStringIds(candidate.removedIds);
  const addedIdSet = uniqueStringIds(candidate.addedIds);
  if (!candParts || !removedIdSet || !addedIdSet) return reject('invalid-input');

  const removed = [];
  for (const rid of removedIdSet) {
    const p = modelParts.get(rid);
    if (!p) return reject('invalid-input');
    removed.push(p);
  }
  const added = [];
  for (const aid of addedIdSet) {
    const p = candParts.get(aid);
    if (!p) return reject('invalid-input');
    added.push(p);
  }

  // 核对未宣布变动的保留件集合在改动前后完全一致，避免隐藏修改
  const retainedParts = [];
  for (const [pid, part] of modelParts.entries()) {
    if (removedIdSet.has(pid)) continue;
    if (addedIdSet.has(pid)) return reject('invalid-input');
    const afterPart = candParts.get(pid);
    if (!sameRetainedPart(part, afterPart)) return reject('invalid-input');
    retainedParts.push(part);
  }
  if (retainedParts.length + added.length !== candParts.size) return reject('invalid-input');

  // 只评审普通矩形砖 / 板改铺
  if (!removed.every((p) => isPlainBrickOrPlate(p, catalog))
    || !added.every((p) => isPlainBrickOrPlate(p, catalog))) {
    return reject('not-plain-part');
  }

  const beforeMap = buildOwnershipMap(removed, catalog, grid);
  const afterMap = buildOwnershipMap(added, catalog, grid);
  if (!beforeMap || !afterMap) return reject('invalid-input');

  // ── 约束核对 1：体素占据（外轮廓）────────────────────────────────────────
  const occupancyEqual = beforeMap.size === afterMap.size
    && [...beforeMap.keys()].every((k) => afterMap.has(k));
  if (!occupancyEqual) {
    return reject('occupancy-mismatch', {
      evidence: emptyEvidence({ occupancyEqual: false, colorEqual: false, studsEqual: false }),
    });
  }

  // ── 约束核对 2：逐格颜色 ─────────────────────────────────────────────────
  let colorEqual = true;
  for (const [k, bEntry] of beforeMap.entries()) {
    if (afterMap.get(k).color !== bEntry.color) {
      colorEqual = false;
      break;
    }
  }
  if (!colorEqual) {
    return reject('color-mismatch', {
      evidence: emptyEvidence({ occupancyEqual: true, colorEqual: false, studsEqual: false }),
    });
  }

  // 构造完整实心体素查询（含网格体素、保留件与改动区）
  const retainedMap = buildRetainedMap(retainedParts, catalog, grid);
  const solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= grid.xStuds || y >= grid.yPlates || z >= grid.zStuds) return false;
    if (grid.get(x, y, z)) return true;
    const k = cellKey(x, y, z);
    return beforeMap.has(k) || retainedMap.has(k);
  };

  // ── 约束核对 3：外露顶凸点（等占据普通砖板通常一致，一致时不加分）──────────
  const beforeStuds = exposedTopStuds(beforeMap, solid);
  const afterStuds = exposedTopStuds(afterMap, solid);
  const studsEqual = sameStringSet(beforeStuds, afterStuds);
  const constraints = { occupancyEqual: true, colorEqual: true, studsEqual };
  if (!studsEqual) {
    return reject('stud-mismatch', { evidence: emptyEvidence(constraints) });
  }

  // ── 三维接缝差分（y 水平缝 + x/z 竖缝）──────────────────────────────────
  const { newSeams, goneSeams, baselineSeams } = seamDiff3D(beforeMap, afterMap, retainedMap);
  const newGroups = groupSeams3D(newSeams, added, 'new');
  const goneGroups = groupSeams3D(goneSeams, removed, 'gone');
  const allGroups = [...newGroups, ...goneGroups];

  const newHorizontal = newGroups.filter((g) => g.isHorizontal).length;
  const newVertical = newGroups.length - newHorizontal;
  const goneHorizontal = goneGroups.filter((g) => g.isHorizontal).length;
  const goneVertical = goneGroups.length - goneHorizontal;
  const hasHorizontalChange = newHorizontal + goneHorizontal > 0;

  const baseEvidence = {
    newHorizontal,
    newVertical,
    goneHorizontal,
    goneVertical,
    supportedGroups: 0,
    totalGroups: allGroups.length,
    independentViews: 0,
    refutedGroups: 0,
    constraints,
  };

  if (!allGroups.length) {
    return reject('no-structural-change', { crossLayer: false, evidence: baseEvidence });
  }
  if (newSeams.length > MAX_NEW_UNITS || goneSeams.length > MAX_GONE_UNITS) {
    return reject('budget-exceeded', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
  }
  if (!views.length) {
    return reject('no-view-data', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
  }

  // ── 逐视角独立测量各接缝组（工作量封顶）──────────────────────────────────
  const remainingTotal = Math.max(0, totalBudget.limit - totalBudget.work);
  const budget = { work: 0, limit: Math.min(PER_CANDIDATE_BUDGET, remainingTotal) };
  if (budget.limit <= 0) {
    return reject('budget-exceeded', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
  }

  const newSpanFn = (u, nx, nz) => horizontalClearSpanPlates(u, afterMap, solid, grid, nx, nz);
  const goneSpanFn = (u, nx, nz) => horizontalClearSpanPlates(u, beforeMap, solid, grid, nx, nz);

  const newLedgers = newGroups.map((group) => ({
    group,
    supports: [],
    flatRefuted: false,
    conflict: false,
    sawSeam: false,
    sawUnclear: false,
    sawOccluded: false,
  }));
  const goneLedgers = goneGroups.map((group) => ({
    group,
    flatViews: [],     // { photoId, dir, score }（稍后需过同视角鉴别力核验）
    seamRefuted: false,
    sawUnclear: false,
    sawOccluded: false,
  }));

  // 记录每个视角在本候选上实测到的可靠新缝最高分（可作同视角鉴别力证明）
  const viewControlScore = new Map();

  for (const viewEntry of views) {
    let bestNewSeamInView = 0;

    for (const ledger of newLedgers) {
      const m = measureGroupInView(ledger.group, viewEntry, solid, grid, newSpanFn, budget);
      if (m.status === 'budget') {
        totalBudget.work += budget.work;
        return reject('budget-exceeded', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
      }
      if (m.status === 'seam') {
        ledger.sawSeam = true;
        ledger.supports.push({ photoId: viewEntry.photoId, dir: viewEntry.dir, score: m.score });
        if (m.score > bestNewSeamInView) bestNewSeamInView = m.score;
      } else if (m.status === 'flat') {
        ledger.flatRefuted = true;
      } else if (m.status === 'conflict') {
        ledger.conflict = true;
      } else if (m.status === 'unclear') {
        ledger.sawUnclear = true;
      } else if (m.why === 'occluded-seam') {
        ledger.sawOccluded = true;
      }
    }

    if (bestNewSeamInView >= RELIABLE_SEAM_SCORE) {
      viewControlScore.set(viewEntry.photoId, bestNewSeamInView);
    }

    let anyGoneFlatInView = false;
    for (const ledger of goneLedgers) {
      const m = measureGroupInView(ledger.group, viewEntry, solid, grid, goneSpanFn, budget);
      if (m.status === 'budget') {
        totalBudget.work += budget.work;
        return reject('budget-exceeded', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
      }
      if (m.status === 'seam') {
        ledger.seamRefuted = true;
      } else if (m.status === 'flat') {
        anyGoneFlatInView = true;
        ledger.flatViews.push({ photoId: viewEntry.photoId, dir: viewEntry.dir, score: m.score });
      } else if (m.status === 'unclear') {
        ledger.sawUnclear = true;
      } else if (m.why === 'occluded-seam') {
        ledger.sawOccluded = true;
      }
    }

    // 仅当存在消失缝在本视角测成平坦、且本视角尚未由新缝证明鉴别力时，探测近邻同色既有基准缝
    if (anyGoneFlatInView && !viewControlScore.has(viewEntry.photoId)) {
      const ctrl = probeBaselineControlInView(
        viewEntry, goneGroups, baselineSeams, afterMap, retainedMap, solid, grid, budget,
      );
      if (ctrl.budgetHit) {
        totalBudget.work += budget.work;
        return reject('budget-exceeded', { crossLayer: hasHorizontalChange, evidence: baseEvidence });
      }
      if (ctrl.ok) viewControlScore.set(viewEntry.photoId, ctrl.score);
    }
  }

  totalBudget.work += budget.work;

  // ── 逐组独立裁决（多缝绝不互借证据）───────────────────────────────────────
  const groupVerdicts = [];
  const attestedPhotos = new Set();

  for (const ledger of newLedgers) {
    if (ledger.conflict || (ledger.flatRefuted && ledger.sawSeam)) {
      groupVerdicts.push({ ok: false, refuted: true, reason: 'view-conflict', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'new' });
      continue;
    }
    if (ledger.flatRefuted) {
      groupVerdicts.push({ ok: false, refuted: true, reason: 'new-seam-flat-refuted', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'new' });
      continue;
    }
    if (ledger.supports.length >= MIN_INDEPENDENT_VIEWS) {
      const pair = bestNonCollinearPair(ledger.supports);
      if (pair) {
        attestedPhotos.add(pair.pair[0].photoId);
        attestedPhotos.add(pair.pair[1].photoId);
        groupVerdicts.push({ ok: true, refuted: false, reason: 'supported', confidence: pair.score, isHorizontal: ledger.group.isHorizontal, change: 'new' });
      } else {
        groupVerdicts.push({ ok: false, refuted: false, reason: 'collinear-views', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'new' });
      }
      continue;
    }
    if (ledger.supports.length === 1) {
      groupVerdicts.push({ ok: false, refuted: false, reason: 'insufficient-independent-views', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'new' });
      continue;
    }
    const reason = ledger.sawUnclear ? 'unclear-seam' : (ledger.sawOccluded ? 'occluded-seam' : 'unseen-seam');
    groupVerdicts.push({ ok: false, refuted: false, reason, confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'new' });
  }

  for (const ledger of goneLedgers) {
    if (ledger.seamRefuted) {
      groupVerdicts.push({ ok: false, refuted: true, reason: 'removed-real-seam', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'gone' });
      continue;
    }
    // 消失缝的平坦观测仅在「同视角存在可靠窄缝鉴别力对照」时才生效，杜绝无纹理背书
    const discriminativeSupports = [];
    for (const fv of ledger.flatViews) {
      const ctrlScore = viewControlScore.get(fv.photoId);
      if (ctrlScore !== undefined) {
        discriminativeSupports.push({
          photoId: fv.photoId,
          dir: fv.dir,
          score: Math.min(fv.score, ctrlScore),
        });
      }
    }
    if (discriminativeSupports.length >= MIN_INDEPENDENT_VIEWS) {
      const pair = bestNonCollinearPair(discriminativeSupports);
      if (pair) {
        attestedPhotos.add(pair.pair[0].photoId);
        attestedPhotos.add(pair.pair[1].photoId);
        groupVerdicts.push({ ok: true, refuted: false, reason: 'supported', confidence: pair.score * 0.85, isHorizontal: ledger.group.isHorizontal, change: 'gone' });
      } else {
        groupVerdicts.push({ ok: false, refuted: false, reason: 'collinear-views', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'gone' });
      }
      continue;
    }
    if (discriminativeSupports.length === 1) {
      groupVerdicts.push({ ok: false, refuted: false, reason: 'insufficient-independent-views', confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'gone' });
      continue;
    }
    const reason = ledger.flatViews.length > 0
      ? 'gone-seam-unprovable'
      : (ledger.sawUnclear ? 'unclear-seam' : (ledger.sawOccluded ? 'occluded-seam' : 'unseen-seam'));
    groupVerdicts.push({ ok: false, refuted: false, reason, confidence: 0, isHorizontal: ledger.group.isHorizontal, change: 'gone' });
  }

  const supportedGroups = groupVerdicts.filter((v) => v.ok).length;
  const refutedGroups = groupVerdicts.filter((v) => v.refuted).length;
  const evidence = {
    ...baseEvidence,
    supportedGroups,
    independentViews: attestedPhotos.size,
    refutedGroups,
  };

  if (supportedGroups < groupVerdicts.length) {
    const failedReasons = new Set(groupVerdicts.filter((v) => !v.ok).map((v) => v.reason));
    const reason = GROUP_REASON_PRIORITY.find((r) => failedReasons.has(r)) ?? 'unclear-seam';
    return reject(reason, { crossLayer: hasHorizontalChange, evidence });
  }

  // ── 汇总得分（严格来自可分辨接缝证据；无区分度约束贡献恒为 0）──────────────
  const confs = groupVerdicts.map((v) => v.confidence);
  const minConf = Math.min(...confs);
  const meanConf = confs.reduce((s, c) => s + c, 0) / confs.length;
  const baseQuality = 0.7 * minConf + 0.3 * meanConf;

  // 优先跨层水平砖缝变化，兼顾竖缝，且新增实测缝优于纯消失推论
  const priorityWeight = newHorizontal > 0 ? 1.0
    : (newVertical > 0 && goneHorizontal > 0 ? 0.95
      : (newVertical > 0 ? 0.90
        : (goneHorizontal > 0 ? 0.85 : 0.80)));
  const score = cleanScore(baseQuality * priorityWeight);

  return {
    row: makeRow(id, true, score, 'supported', hasHorizontalChange, evidence),
    rank: {
      id,
      score,
      supportedHorizontal: newHorizontal + goneHorizontal,
      supportedNew: newHorizontal + newVertical,
      independentViews: attestedPhotos.size,
    },
  };
}

/** 确定性排序：总分降序 → 跨层水平缝组数降序 → 新增缝组数降序 → 独立视角数降序 → id 字典序升序。 */
function compareRank(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  if (a.supportedHorizontal !== b.supportedHorizontal) return b.supportedHorizontal - a.supportedHorizontal;
  if (a.supportedNew !== b.supportedNew) return b.supportedNew - a.supportedNew;
  if (a.independentViews !== b.independentViews) return b.independentViews - a.independentViews;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * 从多视角照片对普通砖板的多件改铺假设评分，最多选一个物理可行且证据充分的方案；
 * 无充分可分辨证据时返回 `selectedId: null`（明确保留基线）。
 *
 * @param {object} input
 * @param {object} input.model       基线完整模型 `{ parts }`
 * @param {object} input.catalog     目录 `{ parts }`
 * @param {object} input.grid        体素网格（含 `xStuds`/`yPlates`/`zStuds`/`get`/`idx`/`colorViews`/`projectVoxelToView`）
 * @param {Array}  input.candidates  相对 `model` 的独立替换候选列表
 * @returns {{ selectedId: string | null, rows: Array }}
 */
export function selectMultilayer(input = {}) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.candidates)) {
    return { selectedId: null, rows: [] };
  }
  const { model, catalog, grid, candidates } = input;
  if (!candidates.length) return { selectedId: null, rows: [] };

  const modelParts = indexModelParts(model);
  const views = extractUsableViews(grid);
  const totalBudget = { work: 0, limit: TOTAL_WORK_BUDGET };

  const rows = [];
  const eligibleRanks = [];

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
    if (index >= MAX_CANDIDATES) {
      const id = candidate && typeof candidate.id === 'string' && candidate.id.trim()
        ? candidate.id
        : `candidate-${index + 1}`;
      rows.push(makeRow(id, false, 0, 'budget-exceeded', Boolean(candidate?.crossLayer)));
      continue;
    }
    const res = evaluateCandidate({
      candidate,
      index,
      modelParts,
      catalog,
      grid,
      views,
      totalBudget,
    });
    rows.push(res.row);
    if (res.row.eligible && res.rank) eligibleRanks.push(res.rank);
  }

  eligibleRanks.sort(compareRank);
  const selectedId = eligibleRanks.length ? eligibleRanks[0].id : null;
  return { selectedId, rows };
}
