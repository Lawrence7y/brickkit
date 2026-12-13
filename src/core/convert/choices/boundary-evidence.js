/**
 * @fileoverview 局部试拼「新增接缝」的独立图像证据打分（Phase 17-D / 接口 B）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * A（`local-search.js`）在 `expandToParts` 打开时允许把提示框只覆盖了一部分的普通件整颗补齐，
 * 补齐会在同层引入**原模型没有的接缝**。本模块只做一件事：拿真实照片独立核对
 * 「这些新接缝在照片里真的存在吗」，并给出可序列化的 `{ supported, reason, views, score }`。
 *
 * ── 判据（全部来自像素，不看置信度、不看题目偏好）────────────────────────────
 *  1. **归属差求缝**：把 `removed` / `added` 按 `partBoxes` 落到整数体素格，
 *     逐格比较「替换前 / 替换后」的归属，同一平面两侧归属不同即为接缝。
 *     替换前后都不同的平面是**基线已有缝**，一律不计入新增（不得冒领）；
 *     替换前有、替换后没有的平面是**消失缝**，照片上仍然清晰可见时扣分并否决。
 *  2. **只在被引用的视角上投影**：只使用 `grid.colorViews` 中 `photoId` 命中 `evidence`
 *     的视角；不在 evidence 里的机位一律不用。
 *  3. **真可见性**：接缝只在外露面（顶面 / 侧面）上取样，要求法线朝向相机（`facing ≥ 0.35`）、
 *     沿相机方向射线不被任何实体体素挡住、且全部取样点落在掩膜**内部**（离前景边界 ≥1 像素）。
 *  4. **定位判据**：沿接缝两侧各取一条平行对照线，比较真实的 CIELAB 色差**梯度**——
 *     `grad(k) = ΔE(剖面[k-1], 剖面[k+1])`，接缝窗口 `k ∈ [-2, 2]`、对照窗口 `k ∈ {±5, ±6}`。
 *     只有当**接缝窗口**的梯度 ≥ `SEAM_DELTA` 且 ≥ 对照窗口梯度的 `CONTROL_RATIO` 倍时才算证据；
 *     两个窗口都平（< `FLAT_DELTA`）即为「照片上这里没有缝」→ 保守否决。
 *     真实缝移位（落进对照窗口或两个窗口之外）、隔壁已有缝恰好落在对照线上，
 *     都会让对照窗口梯度升高或接缝窗口梯度归零而被拒。
 *  5. **逐条独立接缝各自举证**（这一条是本模块的核心安全性质）：
 *     新增接缝按「接缝两侧的件对 + 方向/平面」分组，**每一组都必须有自己被照片证实的片段**。
 *     组内被遮挡的 y 片段不要求可见（同一平面被遮住一半不算反证）；
 *     但**不同接缝绝不能靠别处一处强响应整批放行**——任何一组拿不到证据即否决。
 *  6. **视角冲突**：同一组在某个视角被证实、在另一个视角明确为平 → 保守返回 `supported:false`。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：不改入参、不读文件、不写网格、无随机、无全局可变状态，结果确定。
 *  · 无数据必须 `supported:false`；任何不可靠输入（缺 `colorViews` / 缺彩色图 / 未知件号 /
 *    非整数或 NaN 落位 / 同一格被两件同时占用 / 零件越出网格 / 替换前后占据不等）一律保守否决。
 *  · **绝不截断后假通过**：接缝单位数或采样工作量超上限时直接 `budget-exceeded`，
 *    不允许「只测了一部分就据此放行」。
 *  · 采样开销有上限：不做整图重渲染、不分配 w×h 缓冲，逐缝取样点数与射线步数都有硬上限。
 */

import { PLATE } from '../../core.js';
import { partBoxes } from '../../collision/boxes.js';
import { srgbToLab } from '../parts/surface-color.js';

// ── 采样与判据上限（全部是硬上限，保证开销可控且结果确定）──────────────────────
const MAX_VIEWS = 6;            // 实际参与测量的 evidence 视角数上限
const MAX_NEW_UNITS = 96;       // 逐个测量的新增接缝单位数上限（超出即 budget-exceeded，绝不截断）
const MAX_GONE_UNITS = 48;      // 逐个测量的消失接缝单位数上限（同上）
const MAX_ALONG = 9;            // 每条接缝沿长度方向的取样点数上限
const MIN_ALONG = 5;            // 每条接缝沿长度方向的取样点数下限
const MIN_SAMPLES = 4;          // 一条接缝至少要有这么多有效取样点才计入
const PROFILE_HALF = 7;         // 垂直剖面半宽（像素）：k ∈ [-7, 7]
const SEAM_WINDOW = [-2, -1, 0, 1, 2];      // 接缝窗口（像素偏移）
const CONTROL_WINDOW = [-6, -5, 5, 6];      // 两侧平行对照线窗口（像素偏移）
const MIN_PX_PER_CELL = 10;     // 横跨方向每格至少要有这么多像素，否则采样退化
const MIN_SEAM_PX = 6;          // 接缝在照片上的最短像素长度
const MIN_FACING = 0.35;        // 外露面法线与相机方向的最小点积（掠射面不测）
const SEAM_DELTA = 6;           // 接缝线响应下限（CIELAB ΔE）
const FLAT_DELTA = 2.5;         // 接缝线与对照线都低于它即视为「照片上无缝」
const CONTROL_RATIO = 2;        // 接缝线响应必须 ≥ 对照线响应的这么多倍
const STRONG_REF = 18;          // 强度归一化的参考 ΔE
const RAY_STEP = 0.25;          // 遮挡射线步长（格）
const RAY_OFFSET = 0.06;        // 从外露面沿法线外推的起点偏移（格）
const WORK_BUDGET = 400000;     // 射线步数 + 像素取样的总工作量上限（超出即否决）
const MAX_DIAG_SAMPLES = 8;     // 诊断里最多列出的接缝样本数
/** 「为什么没测到」的优先级：越靠前越具体、越值得作为保守否决的原因报出。 */
const WHY_PRIORITY = ['budget', 'mask-edge', 'degenerate', 'occluded', 'grazing', 'no-face'];

const FACE_NORMALS = Object.freeze({
  top: [0, 1, 0],
  'side-z-': [0, 0, -1],
  'side-z+': [0, 0, 1],
  'side-x-': [-1, 0, 0],
  'side-x+': [1, 0, 0],
});

const cellKey = (x, y, z) => `${x},${y},${z}`;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** 非有限值一律折成 null：诊断字段必须可 JSON 序列化且不携带 NaN/Infinity。 */
const fin = (v) => (Number.isFinite(v) ? v : null);

function deltaE(a, b) {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** 诊断对象的完整骨架：任何返回路径的字段集合都一致，便于调用方直接读取。 */
function diagnosticsBase(extra = {}) {
  return {
    newSeams: 0, goneSeams: 0, measured: 0, strong: 0, flat: 0, goneStrong: 0,
    groups: [], supportingViews: 0, contradictingViews: 0,
    bestSeamDelta: null, bestControlDelta: null,
    viewStates: [], samples: [],
    ...extra,
  };
}

function result(reason, extra = {}) {
  const { diagnostics, ...rest } = extra;
  return { supported: false, reason, views: 0, score: 0, diagnostics: diagnosticsBase(diagnostics), ...rest };
}

/**
 * 入参零件数组的形状校验：件号必须在目录里、落位必须是三个**整数**、颜色必须给定、
 * 旋转必须是 90° 的整数倍（否则格子归属不明确，按不可靠输入保守拒绝）。
 */
function validParts(list, catalog) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const p of list) {
    if (!p || typeof p.part !== 'string' || !catalog.parts[p.part]) return null;
    if (!Array.isArray(p.at) || p.at.length !== 3 || !p.at.every(Number.isInteger)) return null;
    const rot = p.rot ?? 0;
    if (!Number.isFinite(Number(rot)) || Math.abs(rot / 90 - Math.round(rot / 90)) > 1e-6) return null;
    if (!Number.isFinite(Number(p.color))) return null;
    out.push(p);
  }
  return out;
}

/**
 * 零件 → 整数体素格。与 `surface-color.js` 的 `collectPartCells` 同口径：
 * `partBoxes` 的盒是半开世界区间且可能是小数，向内取整（宁可少算一格）。
 * 零件越出网格 → 返回 `null`（非法网格件，保守拒绝）。
 */
function partCells(part, def, grid) {
  const boxes = partBoxes(part, def);
  const cells = [];
  for (const b of boxes) {
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
    if (b.x0 < -1e-6 || b.y0 < -1e-6 || b.z0 < -1e-6
      || b.x1 > grid.xStuds + 1e-6 || b.y1 > grid.yPlates + 1e-6 || b.z1 > grid.zStuds + 1e-6) return null;
    const x0 = Math.max(0, Math.ceil(b.x0 - 1e-6)), x1 = Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(b.y0 - 1e-6)), y1 = Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(b.z0 - 1e-6)), z1 = Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6));
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells.push([x, y, z]);
  }
  return cells;
}

/** 归属表：格 → 零件下标；同一格被两件占用或零件越出网格都视为输入不可靠。 */
function ownership(parts, catalog, grid) {
  const map = new Map();
  for (const [index, part] of parts.entries()) {
    const cells = partCells(part, catalog.parts[part.part], grid);
    if (!cells) return null;
    for (const [x, y, z] of cells) {
      const key = cellKey(x, y, z);
      if (map.has(key)) return null;
      map.set(key, index);
    }
  }
  return map;
}

/** 视角是否具备可用的掩膜 / 彩色图 / 相机方向。 */
function viewUsable(view) {
  if (!view || typeof view !== 'object') return false;
  const { w, h, mask, colorImg, cam } = view;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  if (!colorImg || (colorImg.length !== w * h * 3 && colorImg.length !== w * h * 4)) return false;
  return Array.isArray(cam?.dir) && cam.dir.length >= 3 && cam.dir.slice(0, 3).every(Number.isFinite);
}

/** 取样点必须落在掩膜内部（离前景边界 ≥1 像素）且彩色图不透明。 */
function sampleLab(view, px, py, cache, budget) {
  const { w, h, mask, colorImg } = view;
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
  const p = py * w + px;
  if (!mask[p] || !mask[p - 1] || !mask[p + 1] || !mask[p - w] || !mask[p + w]) return null;
  const cached = cache.get(p);
  if (cached) return cached;
  const stride = colorImg.length === w * h * 4 ? 4 : 3;
  const i = p * stride;
  if (stride === 4 && colorImg[i + 3] <= 0) return null;
  budget.work += 1;
  const lab = srgbToLab(colorImg[i], colorImg[i + 1], colorImg[i + 2]);
  cache.set(p, lab);
  return lab;
}

/** 从外露面沿相机方向步进：出界 = 可见，撞到实体体素 = 被遮挡。 */
function occluded(px, py, pz, normal, dir, solid, grid, budget) {
  const ox = px + normal[0] * RAY_OFFSET, oy = py + normal[1] * RAY_OFFSET, oz = pz + normal[2] * RAY_OFFSET;
  const maxSteps = Math.ceil((grid.xStuds + grid.yPlates * PLATE + grid.zStuds) / RAY_STEP) + 4;
  for (let k = 0; k <= maxSteps; k++) {
    const x = ox + dir[0] * RAY_STEP * k, y = oy + dir[1] * RAY_STEP * k, z = oz + dir[2] * RAY_STEP * k;
    const cx = Math.floor(x), cy = Math.floor(y / PLATE), cz = Math.floor(z);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= grid.xStuds || cy >= grid.yPlates || cz >= grid.zStuds) return false;
    budget.work += 1;
    if (solid(cx, cy, cz)) return true;
  }
  return false;
}

/**
 * 一条接缝在某个外露面上的可测片段（世界坐标线段 + 法线 + 横跨方向）。
 * 横跨方向永远垂直于接缝且平行于该外露面，接缝线与两条对照线因此严格平行。
 */
function seamFaces(unit, solid) {
  const { axis, x, y, z } = unit;
  const dx = axis === 'x' ? 1 : 0, dz = axis === 'z' ? 1 : 0;
  const cross = axis === 'x' ? [1, 0, 0] : [0, 0, 1];
  const top = (y + 1) * PLATE, y0 = y * PLATE;
  const faces = [];
  if (!solid(x, y + 1, z) && !solid(x + dx, y + 1, z + dz)) {
    faces.push(axis === 'x'
      ? { face: 'top', from: [x + 1, top, z], along: [0, 0, 1], cross }
      : { face: 'top', from: [x, top, z + 1], along: [1, 0, 0], cross });
  }
  const alongY = [0, PLATE, 0];
  if (axis === 'x') {
    if (!solid(x, y, z - 1) && !solid(x + 1, y, z - 1)) {
      faces.push({ face: 'side-z-', from: [x + 1, y0, z], along: alongY, cross });
    }
    if (!solid(x, y, z + 1) && !solid(x + 1, y, z + 1)) {
      faces.push({ face: 'side-z+', from: [x + 1, y0, z + 1], along: alongY, cross });
    }
  } else {
    if (!solid(x - 1, y, z) && !solid(x - 1, y, z + 1)) {
      faces.push({ face: 'side-x-', from: [x, y0, z + 1], along: alongY, cross });
    }
    if (!solid(x + 1, y, z) && !solid(x + 1, y, z + 1)) {
      faces.push({ face: 'side-x+', from: [x + 1, y0, z + 1], along: alongY, cross });
    }
  }
  for (const f of faces) f.normal = FACE_NORMALS[f.face];
  return faces;
}

/**
 * 单条接缝 × 单个外露面 × 单个视角的实测。
 * 返回 `{ state: 'strong' | 'flat' | 'unclear' | 'unusable', why }` 与实测色差。
 */
function measureFace(grid, view, face, solid, cache, budget) {
  if (budget.work > WORK_BUDGET) return { state: 'unusable', why: 'budget' };
  const dir = view.cam.dir;
  const { from, along, normal, cross } = face;
  const facing = normal[0] * dir[0] + normal[1] * dir[1] + normal[2] * dir[2];
  if (!(facing >= MIN_FACING)) return { state: 'unusable', why: 'grazing' };

  const project = (p) => grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t);
  let p0, p1, c0, c1;
  try {
    p0 = project(from);
    p1 = project([from[0] + along[0], from[1] + along[1], from[2] + along[2]]);
    const mid = [from[0] + along[0] / 2, from[1] + along[1] / 2, from[2] + along[2] / 2];
    c0 = project([mid[0] - cross[0] / 2, mid[1] - cross[1] / 2, mid[2] - cross[2] / 2]);
    c1 = project([mid[0] + cross[0] / 2, mid[1] + cross[1] / 2, mid[2] + cross[2] / 2]);
  } catch {
    return { state: 'unusable', why: 'degenerate' };
  }
  if (![...p0, ...p1, ...c0, ...c1].every(Number.isFinite)) return { state: 'unusable', why: 'degenerate' };
  const length = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  if (!(length >= MIN_SEAM_PX)) return { state: 'unusable', why: 'degenerate' };

  const cx = c1[0] - c0[0], cy = c1[1] - c0[1];
  const pxPerCell = Math.hypot(cx, cy);
  if (!(pxPerCell >= MIN_PX_PER_CELL)) return { state: 'unusable', why: 'degenerate' };
  const ux = cx / pxPerCell, uy = cy / pxPerCell;

  for (const t of [0.2, 0.5, 0.8]) {
    const q = [from[0] + along[0] * t, from[1] + along[1] * t, from[2] + along[2] * t];
    budget.work += 2;
    if (occluded(q[0], q[1], q[2], normal, dir, solid, grid, budget)) return { state: 'unusable', why: 'occluded' };
  }

  const count = Math.min(MAX_ALONG, Math.max(MIN_ALONG, Math.round(length / 2.5)));
  const seamDeltas = [], controlDeltas = [];
  for (let i = 0; i < count; i++) {
    const t = (i + 0.5) / count;
    const qx = p0[0] + (p1[0] - p0[0]) * t, qy = p0[1] + (p1[1] - p0[1]) * t;
    const profile = [];
    for (let k = -PROFILE_HALF; k <= PROFILE_HALF; k++) {
      const lab = sampleLab(view, Math.round(qx + ux * k), Math.round(qy + uy * k), cache, budget);
      if (!lab) { profile.length = 0; break; }
      profile.push(lab);
    }
    if (profile.length !== PROFILE_HALF * 2 + 1) continue;
    const grad = (k) => deltaE(profile[k + PROFILE_HALF - 1], profile[k + PROFILE_HALF + 1]);
    seamDeltas.push(Math.max(...SEAM_WINDOW.map(grad)));
    controlDeltas.push(Math.max(...CONTROL_WINDOW.map(grad)));
  }
  if (seamDeltas.length < MIN_SAMPLES) return { state: 'unusable', why: 'mask-edge' };

  const seamDelta = median(seamDeltas), controlDelta = median(controlDeltas);
  if (!Number.isFinite(seamDelta) || !Number.isFinite(controlDelta)) return { state: 'unusable', why: 'degenerate' };
  if (seamDelta >= SEAM_DELTA && seamDelta >= CONTROL_RATIO * controlDelta) {
    return { state: 'strong', seamDelta, controlDelta, samples: seamDeltas.length };
  }
  if (seamDelta < FLAT_DELTA && controlDelta < FLAT_DELTA) {
    return { state: 'flat', seamDelta, controlDelta, samples: seamDeltas.length };
  }
  return { state: 'unclear', seamDelta, controlDelta, samples: seamDeltas.length };
}

/** 一条接缝在一个视角上的结论：任一外露面强即强；否则有平即平；都没测到即不可用。 */
function measureSeam(grid, view, unit, solid, cache, budget) {
  const faces = seamFaces(unit, solid);
  const measured = [];
  const whys = [];
  for (const face of faces) {
    const m = measureFace(grid, view, face, solid, cache, budget);
    if (m.state === 'unusable') { whys.push(m.why); continue; }
    measured.push({ ...m, face: face.face });
    if (m.state === 'strong') break;
  }
  if (!measured.length) {
    const why = WHY_PRIORITY.find((w) => whys.includes(w)) ?? 'no-face';
    return { state: 'unusable', why };
  }
  const strong = measured.find((m) => m.state === 'strong');
  if (strong) return strong;
  const flat = measured.find((m) => m.state === 'flat');
  if (flat) return flat;
  return measured[0];
}

/**
 * 接缝单位 → 分组。同一组 = 同一条**独立**新增接缝：同一个方向与平面，且两侧是同一对件。
 * 组内不同 y 片段（被遮挡的那几片）不要求各自可见，但每一组都必须自己拿出照片证据。
 */
function groupSeams(units, parts) {
  const groups = new Map();
  for (const unit of units) {
    const a = Math.min(unit.a, unit.b), b = Math.max(unit.a, unit.b);
    const key = `${unit.axis}|${unit.plane}|${a}|${b}`;
    let group = groups.get(key);
    if (!group) {
      const label = (i) => (typeof parts[i]?.id === 'string' ? parts[i].id : `${parts[i]?.part ?? 'part'}#${i}`);
      group = { key, axis: unit.axis, plane: unit.plane, parts: [label(a), label(b)], units: [],
        measured: 0, strong: 0, flat: 0, unclear: 0, best: null, bestStrong: null, whys: new Set() };
      groups.set(key, group);
    }
    group.units.push(unit);
  }
  return [...groups.values()];
}

function groupState(group) {
  if (group.strong > 0 && group.flat > 0) return 'conflict';
  if (group.strong > 0) return 'supported';
  if (group.flat > 0) return 'flat';
  if (group.measured > 0) return 'unclear';
  return 'unseen';
}

/**
 * 归属差 → 接缝单位：同一平面两侧归属不同即为缝。
 * `new` = 替换后才有的缝，`gone` = 替换前的缝被抹掉，`baseline` = 替换前后都有的既有缝
 * （既有缝不能冒领成新增证据，只能当「同一局部已知真实缝」的对照）。
 */
function seamDiff(before, after) {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => {
    const [ax, ay, az] = a.split(',').map(Number), [bx, by, bz] = b.split(',').map(Number);
    return ay - by || az - bz || ax - bx;
  });
  const newSeams = [], goneSeams = [], baseline = [];
  for (const key of keys) {
    const [x, y, z] = key.split(',').map(Number);
    for (const axis of ['x', 'z']) {
      const nb = cellKey(x + (axis === 'x' ? 1 : 0), y, z + (axis === 'z' ? 1 : 0));
      const oa = before.get(key) ?? -1, ob = before.get(nb) ?? -1;
      const aa = after.get(key) ?? -1, ab = after.get(nb) ?? -1;
      const seamBefore = oa >= 0 && ob >= 0 && oa !== ob;
      const seamAfter = aa >= 0 && ab >= 0 && aa !== ab;
      const unit = { axis, x, y, z, plane: axis === 'x' ? x + 1 : z + 1 };
      if (seamAfter && !seamBefore) newSeams.push({ ...unit, a: aa, b: ab });
      else if (seamBefore && !seamAfter) goneSeams.push({ ...unit, a: oa, b: ob });
      else if (seamBefore && seamAfter) baseline.push({ ...unit, a: oa, b: ob });
    }
  }
  return { newSeams, goneSeams, baseline };
}

function evaluate({ grid, catalog, removed, added, evidence }) {
  if (!grid || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || !Number.isInteger(grid.xStuds) || !Number.isInteger(grid.yPlates) || !Number.isInteger(grid.zStuds)
    || grid.xStuds < 1 || grid.yPlates < 1 || grid.zStuds < 1) return result('invalid-input');
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return result('invalid-input');
  if (!Array.isArray(evidence) || evidence.some((id) => typeof id !== 'string' || !id.trim())) {
    return result('invalid-input');
  }
  const ids = new Set(evidence.map((id) => id.trim()));
  if (!ids.size) return result('no-evidence-views');

  const removedParts = validParts(removed, catalog), addedParts = validParts(added, catalog);
  if (!removedParts || !addedParts) return result('invalid-input');

  // ── 结构前提：两件列表都必须落在网格内、互不重叠，且替换前后占据**逐格相等**──────────
  // 扩框试拼只允许「同层同高同色重新铺同一批格」；占据不等说明候选改了模型外形，
  // 本模块无权为这种改动背书，直接保守拒绝。
  const before = ownership(removedParts, catalog, grid), after = ownership(addedParts, catalog, grid);
  if (!before || !after) return result('invalid-input');
  if (before.size !== after.size || [...before.keys()].some((key) => !after.has(key))) {
    return result('occupancy-mismatch');
  }

  if (!Array.isArray(grid.colorViews) || typeof grid.projectVoxelToView !== 'function') {
    return result('no-grid-views');
  }
  const picked = [];
  for (const view of grid.colorViews) {
    if (!view || typeof view.photoId !== 'string' || !ids.has(view.photoId)) continue;
    if (picked.some((p) => p.photoId === view.photoId)) continue;
    picked.push(view);
    if (picked.length >= MAX_VIEWS) break;
  }
  if (!picked.length) return result('no-evidence-views');
  const views = picked.filter(viewUsable);
  if (!views.length) return result('no-view-data');

  const solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= grid.xStuds || y >= grid.yPlates || z >= grid.zStuds) return false;
    if (grid.get(x, y, z)) return true;
    const key = cellKey(x, y, z);
    return before.has(key) || after.has(key);
  };

  // ── 归属差 → 真实新增 / 消失的接缝单位（替换前后都不同的平面是基线已有缝，不计）────
  const { newSeams, goneSeams } = seamDiff(before, after);
  // 没有新增接缝就没有任何需要照片背书的东西：保守否决。
  if (!newSeams.length) {
    return result('no-new-seam', { diagnostics: { newSeams: 0, goneSeams: goneSeams.length } });
  }
  // 绝不截断后假通过：单位数超上限直接否决。
  if (newSeams.length > MAX_NEW_UNITS || goneSeams.length > MAX_GONE_UNITS) {
    return result('budget-exceeded', { diagnostics: { newSeams: newSeams.length, goneSeams: goneSeams.length } });
  }

  const newGroups = groupSeams(newSeams, addedParts);
  const goneGroups = groupSeams(goneSeams, removedParts);

  // ── 逐视角实测 ─────────────────────────────────────────────────────────────
  const budget = { work: 0 };
  const viewStates = [];
  const samples = [];
  const whyCount = new Map();
  let measuredCount = 0, strongCount = 0, flatCount = 0, best = null;

  const note = (unit, m, kind) => {
    if (m.state === 'unusable') { whyCount.set(m.why, (whyCount.get(m.why) ?? 0) + 1); return; }
    if (!best || m.seamDelta > best.seamDelta) best = m;
    if (samples.length < MAX_DIAG_SAMPLES) {
      samples.push({ axis: unit.axis, plane: unit.plane, y: unit.y, kind, state: m.state,
        seamDelta: fin(m.seamDelta), controlDelta: fin(m.controlDelta), samples: m.samples ?? null });
    }
  };

  for (const view of views) {
    const cache = new Map();
    const tally = { measured: 0, strong: 0, flat: 0, goneStrong: 0 };
    const strongGroups = new Set();
    for (const group of newGroups) {
      for (const unit of group.units) {
        const m = measureSeam(grid, view, unit, solid, cache, budget);
        if (budget.work > WORK_BUDGET) return result('budget-exceeded');
        note(unit, m, 'new');
        if (m.state === 'unusable') { group.whys.add(m.why); continue; }
        group.measured++;
        tally.measured++;
        measuredCount++;
        if (!group.best || m.seamDelta > group.best.seamDelta) group.best = m;
        if (m.state === 'strong') {
          group.strong++;
          tally.strong++;
          strongCount++;
          strongGroups.add(group.key);
          if (!group.bestStrong || m.seamDelta > group.bestStrong.seamDelta) group.bestStrong = m;
        } else if (m.state === 'flat') {
          group.flat++;
          tally.flat++;
          flatCount++;
        } else {
          group.unclear++;
        }
      }
    }
    for (const group of goneGroups) {
      for (const unit of group.units) {
        const m = measureSeam(grid, view, unit, solid, cache, budget);
        if (budget.work > WORK_BUDGET) return result('budget-exceeded');
        note(unit, m, 'gone');
        if (m.state === 'unusable') { group.whys.add(m.why); continue; }
        group.measured++;
        if (m.state === 'strong') { group.strong++; tally.goneStrong++; }
        else if (m.state === 'flat') group.flat++;
        else group.unclear++;
      }
    }
    viewStates.push({
      photoId: view.photoId,
      state: tally.flat > 0 ? 'contradicts'
        : (strongGroups.size === newGroups.length && newGroups.length > 0 ? 'supports'
          : (tally.measured ? 'partial' : 'unusable')),
      measured: tally.measured, strong: tally.strong, flat: tally.flat, goneStrong: tally.goneStrong,
    });
  }

  const states = newGroups.map(groupState);
  const supportedGroups = newGroups.filter((g, i) => states[i] === 'supported');
  const conflictGroups = newGroups.filter((g, i) => states[i] === 'conflict');
  const flatGroups = newGroups.filter((g, i) => states[i] === 'flat');
  const unseenGroups = newGroups.filter((g, i) => states[i] === 'unseen');
  const unclearGroups = newGroups.filter((g, i) => states[i] === 'unclear');
  // 消失缝按「组」判否决（而不是按片段计数）：照片上该缝只要被看到，就说明模型对不上。
  const goneStrongGroups = goneGroups.filter((g) => g.strong > 0 && g.flat === 0);

  const measuredViews = viewStates.filter((v) => v.measured > 0 || v.goneStrong > 0).length;
  const supporting = viewStates.filter((v) => v.state === 'supports').length;
  const contradicting = viewStates.filter((v) => v.state === 'contradicts').length;
  const whySet = new Set(whyCount.keys());
  const diagnostics = diagnosticsBase({
    newSeams: newSeams.length, goneSeams: goneSeams.length,
    measured: measuredCount, strong: strongCount, flat: flatCount, goneStrong: goneStrongGroups.length,
    supportingViews: supporting, contradictingViews: contradicting,
    bestSeamDelta: fin(best?.seamDelta), bestControlDelta: fin(best?.controlDelta),
    groups: newGroups.map((g, i) => ({
      axis: g.axis, plane: g.plane, parts: g.parts, units: g.units.length,
      measured: g.measured, strong: g.strong, flat: g.flat, unclear: g.unclear,
      state: states[i], why: [...g.whys].sort()[0] ?? null,
      seamDelta: fin(g.best?.seamDelta), controlDelta: fin(g.best?.controlDelta),
    })),
    viewStates, samples,
  });

  // ── 打分：只有「每一条独立新增接缝都有证据」时才拿得到分 ─────────────────────
  // 分数必须与结论同向：只要有任何一组缺证据 / 冲突 / 抹掉真实缝，`score` 就是 0，
  // 避免「部分证据」看起来像「部分支持」。逐组实测值仍在 `diagnostics.groups` 里可复核。
  const lead = supportedGroups.reduce((acc, g) => (!acc || g.bestStrong.seamDelta > acc.seamDelta ? g.bestStrong : acc), null);
  const complete = newGroups.length > 0 && supportedGroups.length === newGroups.length;
  let score = 0;
  if (complete && lead) {
    const strength = clamp01((lead.seamDelta - FLAT_DELTA) / (STRONG_REF - FLAT_DELTA));
    const localization = lead.seamDelta > 1e-6 ? clamp01(1 - lead.controlDelta / lead.seamDelta) : 0;
    score = 0.6 * strength + 0.4 * localization;
  }
  score = clamp01(Number.isFinite(score) ? score : 0);

  const out = (supported, reason) => ({ supported, reason, views: measuredViews, score: fin(score) ?? 0, diagnostics });

  if (goneStrongGroups.length) return out(false, 'removed-real-seam');
  if (conflictGroups.length) return out(false, 'view-conflict');
  if (flatGroups.length) return out(false, 'flat-region');
  if (!measuredCount) {
    const reason = whySet.has('mask-edge') ? 'mask-edge'
      : whySet.has('degenerate') ? 'degenerate-sampling' : 'no-visible-seam';
    return out(false, reason);
  }
  // 任何一条独立新增接缝拿不到照片证据都不得放行（不能靠别处一处强响应整批通过）。
  if (unseenGroups.length) return out(false, 'unseen-seam');
  if (unclearGroups.length) {
    const lead2 = unclearGroups.reduce((acc, g) => (!acc || g.best.seamDelta > acc.seamDelta ? g.best : acc), null);
    return out(false, (lead2?.seamDelta ?? 0) >= SEAM_DELTA ? 'seam-not-localized' : 'insufficient-contrast');
  }
  // 防御性收口：没有新增接缝、或者分组为空时不得返回 true。
  if (!newGroups.length || !supportedGroups.length) return out(false, 'no-new-seam');
  return out(true, 'supported');
}

/**
 * 独立图像证据打分：新增接缝在真实照片里是否真的存在。
 *
 * @param {object}  input
 * @param {object}  input.grid      带 `colorViews` / `projectVoxelToView` 的原始 VoxelGrid
 * @param {object}  input.catalog   `{ parts }`
 * @param {Array}   input.removed   被替换的原件：`{ part, at, rot, color }`
 * @param {Array}   input.added     试拼的新件：`{ part, at, rot, color }`
 * @param {string[]} input.evidence 本题引用的原始照片 ID
 * @returns {{supported:boolean, reason:string, views:number, score:number, diagnostics:object}}
 *          同步、可 JSON 序列化、`score` 恒为有限数；无数据或输入不可靠一律 `supported:false`。
 */
export function scoreBoundaryEvidence(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch (err) {
    return result('invalid-input', { detail: String(err?.message ?? err) });
  }
}

/**
 * 供 `structure-evidence.js`（Phase 17-G 接口 B）复用的实测原语：件→格落位、归属表、
 * 归属差接缝、接缝分组与「接缝 × 外露面 × 视角」的像素实测。只做转出，
 * `scoreBoundaryEvidence` 的逻辑、接口与旧结果完全不变。
 */
export const seamMeasurement = Object.freeze({ partCells, ownership, seamDiff, groupSeams, seamFaces, measureSeam });
