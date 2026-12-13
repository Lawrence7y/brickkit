/**
 * @fileoverview Phase 20-B：外形增删修复候选的**独立照片外形证据**判定。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 修复器会提出几类只改外形的候选：整件添加 / 整件删除（`add` / `remove`），以及单件在自由端
 * 增长 / 缩短（`grow` / `trim`）。本模块只回答一件事：**真实照片能不能独立证实这次外形改动**。
 * 返回 `{ supported, reason, score, evidence }`，`evidence` 只放真正支持它的照片 ID。
 *
 * ── 判据 ────────────────────────────────────────────────────────────────────
 *  1. **只认普通外形增删**：被改动的件必须是单盒普通砖 / 板、整数格落位、90° 整数倍旋转、无 SNOT /
 *     挂载 / 子装配。圆件、斜面、锁件、多盒件、非整格落位一律 `unsupported-part-kind`；透明色
 *     （目录 `alpha<1` 或 `Trans*` / 透明色名）与查不到颜色的件一律拒绝——掩膜证明不了它们的实体
 *     外形，**不许猜**。`variant` / `round` 两类候选本来就不改变可辨外形，恒 `indistinguishable-kind`。
 *     **保留件不受这些限制**：它们只作为遮挡几何参与，可以是圆件 / 斜面 / 多盒件。
 *  2. **物理必须先有效**：`candidate.physical.valid !== true` 直接 `physical-invalid`（带回原判因）。
 *  3. **声明的改动必须与模型逐项对得上**：`removedIds` / `addedIds` 之外，两个完整模型的其余件
 *     必须逐字段一致；任何未声明的增删改一律 `undeclared-change`，**额外的外形变化不许无证据放行**。
 *  4. **差分只在被改动的件上算**：新增格 = 被加件的整格 − 被删件的整格，消失格反之。保留件**不参与
 *     差分**——所以一个小数边界或跨网格边界的保留件既不会把整模判成无效，也不会抹掉 / 污染局部差分。
 *  5. **真实多盒遮挡**：把「改动前 / 改动后」两个**完整模型**按 `partBoxes` 展开成真实多盒（含小数
 *     边界、多盒分解、接地以外的一切真实实体；`occupies === false` 的装饰件按目录不算实体），
 *     用**精确射线–盒求交**（不是整格占据）判可见性：
 *       · 取样点必须真的外露（朝相机外推 0.06 格后不落在任何自身模型实体内部）；
 *       · 沿相机视线撞到自身模型实体 → 被挡住，不计；
 *       · 沿反方向撞到**另一侧**模型实体 → 前后都亮，没有轮廓差，不计。
 *     绝不把小数盒抹平成一整格（那会填死孔洞）、也绝不拿整格占据当「这里看得见」的支持。
 *  6. **视角独立**：至少两条**不同 `photoId`**、且视线**非共线**（归一化 |dot| ≤ 0.9）的机位各自
 *     独立支持才算通过；只有一个机位、机位共线、全部机位都测不了，都保守拒绝。
 *  7. **强反证一票否决**：任一机位在明确可归属的取样点上读到与候选相反的掩膜读数即
 *     `silhouette-mismatch`。
 *  8. 空证据（哪里都测不到）、内部被包住、单格投影低于分辨率下限、机位掩膜 / 相机损坏：分别返回
 *     `invisible-change` / `low-resolution` / `no-view-data`，绝不「测了一半就放行」，也绝不恒弃权。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：不改入参、不读文件、无随机、无全局可变状态，结果确定、可 JSON 序列化。
 *  · 只看像素与真实几何：不读模型名 / 候选 id / 照片名 / 置信度 / 真值，也不按件号偏好放行。
 *  · 开销有上限：机位数 ≤ 8、测量格数 ≤ 192、两侧实体盒 ≤ 20000、空间桶格 ≤ 500000、
 *    盒插入 ≤ 600000、射线步 + 盒测试 + 像素取样总工作量 ≤ 400000；越界即 `budget-exceeded`，
 *    不做截断式假通过。严格拒绝只留给**真的无效几何**（目录缺失、盒非有限 / 反向、被改动件非整格
 *    或越界），小数边界与跨边界保留件按真实多盒正常参与。
 *
 * 与 `src/core/convert/choices/structure-evidence.js` 的 `occupancyCase` 同源，但把「单件自由端
 * 伸缩一格」推广到任意新增 / 消失格集合，并按 `kind` 校验方向：`add` / `grow` 只许新增、
 * `remove` / `trim` 只许消失，反方向即 `occupancy-mismatch`。
 */
import { PLATE } from '../src/core/core.js';
import { needsExactBoxCheck, partBoxes } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';

// ── 判据与预算（全部是硬上限，保证开销可控且结果确定）──────────────────────────
const PLAIN_KINDS = ['brick', 'plate'];    // 只有普通矩形砖 / 板可以是「被改动的件」
const CLOSED_KINDS = new Set(['add', 'remove', 'grow', 'trim']);
const OPEN_KINDS = new Set(['variant', 'round']);   // 不改变可辨外形：不猜
const MAX_VIEWS = 8;                       // 参与测量的已标定视角数上限
const MAX_CELLS = 192;                     // 逐格实测的新增 + 消失格数上限
const MAX_CHANGE_PARTS = 8;                // 一次候选里被改动的件数上限（整件增删可多件）
const MAX_SOLID_BOXES = 20000;             // 两侧完整模型的真实盒总数上限
const MAX_BUCKET_CELLS = 500000;           // 空间桶的格子数上限
const MAX_SOLID_INSERTS = 600000;          // 盒 → 桶的插入总数上限
const WORK_BUDGET = 400000;                // 射线步 + 盒测试 + 像素取样总工作量上限
const MIN_PX_PER_CELL = 6;                 // 一格在照片上的最短投影（低于它该视角分辨不了一格）
const MIN_POINTS = 3;                      // 一个视角至少这么多可归因的前后轮廓差取样点
const MIN_FACING = 0.35;                    // 外露面法线与相机方向的最小点积（掠射面不测）
const NONCOLLINEAR_COS = 0.9;               // 两条视线归一化 |dot| ≤ 它才算「非共线」
const RAY_STEP = 0.25;                      // 遮挡射线步长（世界单位：格 / 片×0.4）
const RAY_OFFSET = 0.06;                    // 从外露面沿法线外推的起点偏移（格）
const CONTOUR_CELLS = 1.5;                  // 轮廓邻域的搜索半径（格）
const SUBS = [[0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]];   // 面内取样分数
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];              // 像素四邻
const EPS = 1e-9;

const cellKey = (x, y, z) => `${x},${y},${z}`;
const parseKey = (key) => key.split(',').map(Number);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round4 = (v) => Math.round(clamp01(v) * 1e4) / 1e4;

function fail(reason) {
  return { supported: false, reason, score: 0, evidence: [] };
}

// ───────────────────────── 输入校验（不可靠输入一律保守拒绝）─────────────────────────

function gridOk(grid) {
  return Boolean(grid) && typeof grid.projectVoxelToView === 'function' && Array.isArray(grid.colorViews)
    && Number.isInteger(grid.xStuds) && Number.isInteger(grid.yPlates) && Number.isInteger(grid.zStuds)
    && grid.xStuds > 0 && grid.yPlates > 0 && grid.zStuds > 0;
}

/** 视角是否具备可用的掩膜 / 尺寸 / 相机方向（外形证据只来自掩膜，不借用彩色图的结论）。 */
function viewOk(view) {
  const { w, h, mask, cam } = view ?? {};
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  return Array.isArray(cam?.dir) && cam.dir.length >= 3 && cam.dir.slice(0, 3).every(Number.isFinite);
}

/** 归一化视线方向；零长度 / 非有限返回 `null`（该机位不可测）。 */
function unitDir(dir) {
  const [x, y, z] = dir;
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-9) || !Number.isFinite(len)) return null;
  return [x / len, y / len, z / len];
}

/** 已标定、可用的视角：按 `grid.colorViews` 顺序按 `photoId` 去重，不按照片名挑视角。 */
function pickViews(grid) {
  const out = [];
  const seen = new Set();
  for (const raw of grid.colorViews) {
    if (!viewOk(raw)) continue;
    const photoId = raw.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    const dir = unitDir(raw.cam.dir.slice(0, 3));
    if (!dir) continue;
    seen.add(photoId);
    out.push({ photoId, dir, raw });
    if (out.length >= MAX_VIEWS) break;
  }
  return out;
}

/**
 * 只认普通矩形砖 / 板：单盒、整数落位、90° 整数倍旋转、无 SNOT / 挂载 / 子装配。
 * 返回目录形状（`readPartShape`），不合格返回 `null`。**只用于被改动的件**；保留件不走这里。
 */
function plainShape(part, catalog) {
  if (!part || typeof part.part !== 'string') return null;
  const def = catalog.parts[part.part];
  if (!def) return null;
  const shape = readPartShape(part.part, def);
  if (!shape || !PLAIN_KINDS.includes(shape.kind) || def.h !== shape.h) return null;
  const caps = shape.capabilities ?? {};
  if (caps.sideStuds || caps.bars || caps.clips || caps.wedge || caps.jumper || caps.chiral) return null;
  if (needsExactBoxCheck(def) || def.occupies === false || def.offGrid) return null;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
  const rot = part.rot ?? 0;
  if (!Number.isFinite(Number(rot)) || Math.abs(rot / 90 - Math.round(rot / 90)) > 1e-6) return null;
  if (!Number.isFinite(Number(part.color))) return null;
  if ((part.up ?? '+y') !== '+y' || part.snot || part.mount || part.subassembly) return null;
  return shape;
}

/**
 * 颜色语义：透明 / 半透明件（目录 `alpha<1`，或色名 `Trans*` / `透明`）的实体外形在照片掩膜里
 * 无法与背景区分，一律拒绝猜测；目录里查不到这件颜色也不放行（不能证明它不透明）。
 * 返回拒因或 `null`。
 */
function colorVerdict(color, catalog) {
  const colors = catalog.colors;
  if (!colors || typeof colors !== 'object') return 'unknown-color';
  const key = String(Number(color));
  const entry = Array.isArray(colors)
    ? colors.find((c) => Number(c?.id) === Number(color))
    : (colors[key] ?? null);
  if (!entry || typeof entry !== 'object') return 'unknown-color';
  if (entry.alpha != null && Number(entry.alpha) < 1) return 'transparent-part';
  if (/trans|透明/i.test(`${entry.name ?? ''} ${entry.zh ?? ''}`)) return 'transparent-part';
  return null;
}

/** 几何指纹（只看影响实体外形的字段，不含 id / 备注 / 状态等无关字段）。 */
function geomKey(part) {
  return JSON.stringify([
    part?.part, Number(part?.color), Number(part?.rot ?? 0),
    Array.isArray(part?.at) ? part.at.map(Number) : null,
    part?.up ?? '+y', part?.snot ?? 0, part?.mount ?? null, part?.subassembly ?? null, part?.pose ?? null,
  ]);
}

/** id → 零件；缺 id / 空串 / 重号一律不可靠（返回 `null`）。 */
function partIndex(parts) {
  const map = new Map();
  for (const part of parts) {
    const id = part?.id;
    if (typeof id !== 'string' || !id.trim() || map.has(id)) return null;
    map.set(id, part);
  }
  return map;
}

/** id 列表：唯一的非空字符串数组（可为空数组）；不合法返回 `null`。 */
function idList(value) {
  if (!Array.isArray(value)) return null;
  const out = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || !id.trim() || out.has(id)) return null;
    out.add(id);
  }
  return out;
}

/**
 * 声明改动与两个完整模型逐项对齐：只允许 `removedIds` / `addedIds` 指到的件变化，其余件
 * （以及未被声明的件）必须逐字段一致。返回 `{ removed, added }` 或 `{ error }`。
 */
function declaredChange(model, candidate) {
  const after = candidate?.model;
  if (!Array.isArray(after?.parts) || !after.parts.length) return { error: 'invalid-input' };
  const removedIds = idList(candidate.removedIds);
  const addedIds = idList(candidate.addedIds);
  if (!removedIds || !addedIds) return { error: 'invalid-input' };
  if (removedIds.size + addedIds.size > MAX_CHANGE_PARTS) return { error: 'budget-exceeded' };
  const beforeMap = partIndex(model.parts);
  const afterMap = partIndex(after.parts);
  if (!beforeMap || !afterMap) return { error: 'invalid-input' };
  for (const id of removedIds) if (!beforeMap.has(id)) return { error: 'invalid-input' };
  for (const id of addedIds) if (!afterMap.has(id)) return { error: 'invalid-input' };

  // 声明外的任何差异（缺失件、位移、换件）都不许放行。
  for (const [id, part] of beforeMap) {
    const other = afterMap.get(id);
    if (removedIds.has(id)) {
      if (other && !addedIds.has(id)) return { error: 'undeclared-change' };
      continue;
    }
    if (!other || geomKey(part) !== geomKey(other)) return { error: 'undeclared-change' };
  }
  for (const id of afterMap.keys()) {
    if (addedIds.has(id) || beforeMap.has(id)) continue;
    return { error: 'undeclared-change' };
  }
  return {
    removed: [...removedIds].map((id) => beforeMap.get(id)),
    added: [...addedIds].map((id) => afterMap.get(id)),
  };
}

/**
 * 被改动的件 → 整数体素格集合。这些件必须是**整格**普通砖 / 板：单一盒、六个边界都是整数、
 * 完整落在声明网格内。任何非整格 / 越界 / 多盒 / 缺盒都返回 `null`（= 无效几何，安全拒绝）。
 * 保留件**不走这里**，因此小数边界保留件不会把整模判成无效，也不会污染差分。
 */
function changedCells(parts, catalog, grid) {
  const cells = new Set();
  for (const part of parts) {
    const def = catalog.parts[part.part];
    if (!def) return null;
    const boxes = partBoxes(part, def);
    if (!Array.isArray(boxes) || boxes.length !== 1) return null;
    const b = boxes[0];
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
    if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) return null;
    const v = [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1];
    if (!v.every((n) => Math.abs(n - Math.round(n)) <= 1e-6)) return null;
    if (v[0] < -1e-6 || v[2] < -1e-6 || v[4] < -1e-6
      || v[1] > grid.xStuds + 1e-6 || v[3] > grid.yPlates + 1e-6 || v[5] > grid.zStuds + 1e-6) return null;
    const [x0, x1, y0, y1, z0, z1] = v.map(Math.round);
    if (!(x1 > x0 && y1 > y0 && z1 > z0)) return null;
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) cells.add(cellKey(x, y, z));
      }
    }
  }
  return cells;
}

// ───────────────────────── 真实多盒实体与空间桶 ─────────────────────────

/**
 * 完整模型 → 真实实体盒 + 空间桶（整格桶只是**粗筛**，判定一律用精确盒）：
 *  · 盒来自 `partBoxes`，保留小数边界与多盒分解；`occupies === false` 的装饰件按目录不算实体；
 *  · 零体积盒不构成实体（跳过），反向 / 非有限盒 = 无效几何（安全拒绝）；
 *  · 桶范围 = 声明网格 ∪ 所有真实盒（含小数与越界盒），所以跨边界保留件照常参与遮挡。
 * 返回 `solids` 或 `{ error }`。
 */
function buildSolids(parts, catalog, grid) {
  const boxes = [];
  for (const part of parts) {
    if (!part || typeof part.part !== 'string') return { error: 'invalid-geometry' };
    const def = catalog.parts[part.part];
    if (!def) return { error: 'invalid-geometry' };
    if (def.occupies === false) continue;
    let raw;
    try {
      raw = partBoxes(part, def);
    } catch {
      return { error: 'invalid-geometry' };
    }
    if (!Array.isArray(raw)) return { error: 'invalid-geometry' };
    for (const b of raw) {
      if (!b || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return { error: 'invalid-geometry' };
      if (b.x1 < b.x0 - EPS || b.y1 < b.y0 - EPS || b.z1 < b.z0 - EPS) return { error: 'invalid-geometry' };
      if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) continue;
      boxes.push([b.x0, b.x1, b.y0 * PLATE, b.y1 * PLATE, b.z0, b.z1]);
      if (boxes.length > MAX_SOLID_BOXES) return { error: 'budget-exceeded' };
    }
  }
  let x0 = 0, x1 = grid.xStuds, y0 = 0, y1 = grid.yPlates, z0 = 0, z1 = grid.zStuds;
  for (const w of boxes) {
    x0 = Math.min(x0, Math.floor(w[0]));
    x1 = Math.max(x1, Math.ceil(w[1]));
    y0 = Math.min(y0, Math.floor(w[2] / PLATE));
    y1 = Math.max(y1, Math.ceil(w[3] / PLATE));
    z0 = Math.min(z0, Math.floor(w[4]));
    z1 = Math.max(z1, Math.ceil(w[5]));
  }
  const nx = x1 - x0, ny = y1 - y0, nz = z1 - z0;
  if (!(nx > 0 && ny > 0 && nz > 0)) return { error: 'invalid-geometry' };
  if (nx * ny * nz > MAX_BUCKET_CELLS) return { error: 'budget-exceeded' };
  const solids = { boxes, x0, x1, y0, y1, z0, z1, nx, ny, nz, buckets: new Map() };
  let inserts = 0;
  for (let i = 0; i < boxes.length; i++) {
    const w = boxes[i];
    const cx0 = Math.max(x0, Math.floor(w[0])), cx1 = Math.min(x1, Math.ceil(w[1]));
    const cy0 = Math.max(y0, Math.floor(w[2] / PLATE)), cy1 = Math.min(y1, Math.ceil(w[3] / PLATE));
    const cz0 = Math.max(z0, Math.floor(w[4])), cz1 = Math.min(z1, Math.ceil(w[5]));
    for (let cy = cy0; cy < cy1; cy++) {
      for (let cz = cz0; cz < cz1; cz++) {
        for (let cx = cx0; cx < cx1; cx++) {
          const key = bucketKey(solids, cx, cy, cz);
          const list = solids.buckets.get(key);
          if (list) list.push(i); else solids.buckets.set(key, [i]);
          inserts++;
        }
      }
    }
    if (inserts > MAX_SOLID_INSERTS) return { error: 'budget-exceeded' };
  }
  return solids;
}

const bucketKey = (solids, cx, cy, cz) => (cx - solids.x0) + (cy - solids.y0) * solids.nx
  + (cz - solids.z0) * solids.nx * solids.ny;

const inBucketBounds = (solids, cx, cy, cz) => cx >= solids.x0 && cx < solids.x1
  && cy >= solids.y0 && cy < solids.y1 && cz >= solids.z0 && cz < solids.z1;

/** 点是否落在某个真实实体盒内部（严格内部；桶粗筛 + 精确盒判定）。 */
function pointInSolids(solids, point, budget) {
  const cx = Math.floor(point[0]), cy = Math.floor(point[1] / PLATE), cz = Math.floor(point[2]);
  if (!inBucketBounds(solids, cx, cy, cz)) return false;
  const list = solids.buckets.get(bucketKey(solids, cx, cy, cz));
  if (!list) return false;
  for (const i of list) {
    budget.work += 1;
    const w = solids.boxes[i];
    if (point[0] > w[0] && point[0] < w[1] && point[1] > w[2] && point[1] < w[3]
      && point[2] > w[4] && point[2] < w[5]) return true;
  }
  return false;
}

/** 射线与轴对齐盒的精确求交（只认前方 t > 0 的交点）。 */
function slabHit(origin, dir, w) {
  const lo = [w[0], w[2], w[4]];
  const hi = [w[1], w[3], w[5]];
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-12) {
      if (origin[i] < lo[i] || origin[i] > hi[i]) return false;
      continue;
    }
    const a = (lo[i] - origin[i]) / dir[i], b = (hi[i] - origin[i]) / dir[i];
    const enter = Math.min(a, b), exit = Math.max(a, b);
    if (enter > t0) t0 = enter;
    if (exit < t1) t1 = exit;
    if (t0 > t1) return false;
  }
  return t1 > 0;
}

/**
 * 沿 `dir` 从 `start` 出发是否撞到给定模型的真实实体。逐 `RAY_STEP` 走桶（桶是粗筛，判定用精确盒），
 * 同一条射线上已经测过的盒不重复计费。撞到即 true；走出桶范围即 false。
 */
function rayHits(solids, start, dir, budget) {
  const span = (solids.x1 - solids.x0) + (solids.y1 - solids.y0) + (solids.z1 - solids.z0);
  const maxSteps = Math.ceil(span / RAY_STEP) + 4;
  const visited = new Set();
  let lastKey = -1;
  for (let k = 1; k <= maxSteps; k++) {
    const x = start[0] + dir[0] * RAY_STEP * k;
    const y = start[1] + dir[1] * RAY_STEP * k;
    const z = start[2] + dir[2] * RAY_STEP * k;
    const cx = Math.floor(x), cy = Math.floor(y / PLATE), cz = Math.floor(z);
    if (!inBucketBounds(solids, cx, cy, cz)) return false;
    const key = bucketKey(solids, cx, cy, cz);
    if (key === lastKey) continue;
    lastKey = key;
    const list = solids.buckets.get(key);
    if (!list) continue;
    for (const i of list) {
      if (visited.has(i)) continue;
      visited.add(i);
      budget.work += 1;
      if (slabHit(start, dir, solids.boxes[i])) return true;
    }
  }
  return false;
}

// ───────────────────────── 像素取样（只取点，不做整图缓冲）─────────────────────────

/** 投影一个世界点；非有限返回 `null`。`projectVoxelToView` 必须用统一相机与真实透视。 */
function projectPoint(grid, view, point) {
  const [x, y] = grid.projectVoxelToView(point[0], point[1], point[2], view, (t) => t);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/** 掩膜读数：1 = 明确前景，0 = 明确背景，`null` = 落在轮廓边上（保守不判）。 */
function maskAt(view, x, y) {
  const { w, h, mask } = view;
  const px = Math.round(x), py = Math.round(y);
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
  const p = py * w + px;
  if (mask[p]) return 1;
  // 背景读数要求四邻也全是背景，避免把抗锯齿 / 轮廓噪声当成「这里没有实体」。
  for (const [dx, dy] of ORTHO) if (mask[(py + dy) * w + px + dx]) return null;
  return 0;
}

/**
 * 一格在视角上的投影尺寸（格 → 像素）。与该机位视线平行的水平轴不构成分辨率约束（投影长度为 0），
 * 只取真正在像面上展开的那个水平方向里较短的长度（保守）。
 */
function cellPixelSize(grid, view, cell) {
  const c = [cell[0] + 0.5, (cell[1] + 0.5) * PLATE, cell[2] + 0.5];
  const center = projectPoint(grid, view, c);
  if (!center) return 0;
  let shortest = Infinity;
  for (const [dx, dz] of [[1, 0], [0, 1]]) {
    const other = projectPoint(grid, view, [c[0] + dx, c[1], c[2] + dz]);
    if (!other) return 0;
    const span = Math.hypot(other[0] - center[0], other[1] - center[1]);
    if (span > 0.5) shortest = Math.min(shortest, span);
  }
  return Number.isFinite(shortest) ? shortest : 0;
}

/** 一格 6 个面；只有相邻格不在**被改动件自身**占据里时才作为候选面（精确外露性另有盒判定）。 */
function cellFaces(x, y, z, ownCells) {
  const y0 = y * PLATE, y1 = (y + 1) * PLATE;
  const defs = [
    [[0, 1, 0], [x, y1, z], [1, 0, 0], [0, 0, 1]],
    [[0, -1, 0], [x, y0, z], [1, 0, 0], [0, 0, 1]],
    [[1, 0, 0], [x + 1, y0, z], [0, 0, 1], [0, PLATE, 0]],
    [[-1, 0, 0], [x, y0, z], [0, 0, 1], [0, PLATE, 0]],
    [[0, 0, 1], [x, y0, z + 1], [1, 0, 0], [0, PLATE, 0]],
    [[0, 0, -1], [x, y0, z], [1, 0, 0], [0, PLATE, 0]],
  ];
  return defs
    .filter(([n]) => !ownCells.has(cellKey(x + n[0], y + n[1], z + n[2])))
    .map(([n, o, a, b]) => ({ n, o, a, b }));
}

/**
 * 改动格邻近必须**同时**有前景和背景：只有处在外形轮廓上的格子才谈得上「多出 / 少了一格」，
 * 内部格子（掩膜里四周全亮 / 全暗）证明不了外形变化，一律不计入证据。
 */
function contourNearby(grid, view, cell, pxPerCell, budget) {
  const center = projectPoint(grid, view, [cell[0] + 0.5, (cell[1] + 0.5) * PLATE, cell[2] + 0.5]);
  if (!center) return false;
  const radius = Math.max(2, Math.ceil(CONTOUR_CELLS * pxPerCell));
  const step = Math.max(1, Math.round(pxPerCell / 2));
  let foreground = false, background = false;
  for (let dy = -radius; dy <= radius; dy += step) {
    for (let dx = -radius; dx <= radius; dx += step) {
      const px = Math.round(center[0] + dx), py = Math.round(center[1] + dy);
      if (px < 0 || py < 0 || px >= view.w || py >= view.h) continue;
      budget.work += 1;
      if (view.mask[py * view.w + px]) foreground = true; else background = true;
      if (foreground && background) return true;
    }
  }
  return false;
}

// ───────────────────────── 单视角前后轮廓差 ─────────────────────────

/**
 * 单视角实测。`group.want` = 1 表示新增格（掩膜必须是前景），0 表示消失格（必须是背景）。
 * 可见性一律由**真实多盒**决定：取样点必须真的外露（外推后不落在自身模型实体内），
 * 沿视线不得撞到自身模型实体；反方向也不得撞到另一侧模型实体（前后都亮 = 没有轮廓差）。
 */
function measureView({ grid, view, groups, budget }) {
  const dir = view.dir;
  const back = [-dir[0], -dir[1], -dir[2]];
  let measured = 0, support = 0, contra = 0, degenerate = 0, total = 0;
  for (const group of groups) {
    for (const cell of group.cells) {
      total++;
      const pxPerCell = cellPixelSize(grid, view.raw, cell);
      if (!(pxPerCell >= MIN_PX_PER_CELL)) { degenerate++; continue; }
      if (!contourNearby(grid, view.raw, cell, pxPerCell, budget)) continue;
      for (const face of cellFaces(cell[0], cell[1], cell[2], group.ownCells)) {
        const n = face.n;
        if (n[0] * dir[0] + n[1] * dir[1] + n[2] * dir[2] < MIN_FACING) continue;
        for (const [fu, fv] of SUBS) {
          const p = [
            face.o[0] + face.a[0] * fu + face.b[0] * fv,
            face.o[1] + face.a[1] * fu + face.b[1] * fv,
            face.o[2] + face.a[2] * fu + face.b[2] * fv,
          ];
          const out = [p[0] + n[0] * RAY_OFFSET, p[1] + n[1] * RAY_OFFSET, p[2] + n[2] * RAY_OFFSET];
          // 外推点落在自身模型（含保留件）实体内部 → 这个取样点根本不外露（小数盒也照此判断）。
          if (pointInSolids(group.ownSolids, out, budget)) continue;
          if (rayHits(group.ownSolids, out, dir, budget)) continue;      // 沿视线被前方实体挡住
          if (rayHits(group.otherSolids, p, back, budget)) continue;     // 另一侧模型后方另有实体
          const projected = projectPoint(grid, view.raw, p);
          if (!projected) continue;
          const mask = maskAt(view.raw, projected[0], projected[1]);
          if (mask === null) continue;
          measured++;
          if (mask === group.want) support++; else contra++;
        }
      }
      if (budget.work > WORK_BUDGET) return { photoId: view.photoId, dir, state: 'budget', measured, support, contra };
    }
  }
  let state = 'unusable';
  if (contra > 0) state = 'contradicts';
  else if (measured >= MIN_POINTS && support >= MIN_POINTS && support * 2 >= measured) state = 'supports';
  else if (degenerate === total && total > 0) state = 'degenerate';
  else if (measured > 0) state = 'weak';
  return { photoId: view.photoId, dir, state, measured, support, contra };
}

/** 至少一对「不同 `photoId` 且非共线」的支持视角；没有则返回 `null`。 */
function nonCollinearPair(supporting) {
  for (let i = 0; i < supporting.length; i++) {
    for (let j = i + 1; j < supporting.length; j++) {
      const a = supporting[i];
      const b = supporting[j];
      if (a.photoId === b.photoId) continue;
      const dot = a.dir[0] * b.dir[0] + a.dir[1] * b.dir[1] + a.dir[2] * b.dir[2];
      if (Math.abs(dot) <= NONCOLLINEAR_COS) return [a, b];
    }
  }
  return null;
}

function conclude(results) {
  if (results.some((r) => r.state === 'contradicts')) return fail('silhouette-mismatch');
  const supporting = results.filter((r) => r.state === 'supports');
  const pair = nonCollinearPair(supporting);
  if (!pair) {
    if (supporting.length >= 2) return fail('collinear-views');
    if (supporting.length === 1) return fail('single-view-evidence');
    if (results.every((r) => r.measured === 0)) {
      return fail(results.some((r) => r.state === 'degenerate') ? 'low-resolution' : 'invisible-change');
    }
    return fail('weak-evidence');
  }
  // 分数与结论同向：取最弱那条支持视角的实测点数，佐证广度按真正举证的视角数算。
  const minSupport = Math.min(...supporting.map((r) => r.support));
  const strength = clamp01(minSupport / (2 * MIN_POINTS));
  const corroboration = clamp01(supporting.length / 3);
  const score = round4(0.6 * strength + 0.4 * corroboration);
  return { supported: true, reason: 'supported', score, evidence: supporting.map((r) => r.photoId) };
}

function evaluate({ model, candidate, catalog, grid }) {
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return fail('invalid-input');
  if (!gridOk(grid)) return fail('invalid-input');
  if (!Array.isArray(model?.parts) || !model.parts.length) return fail('invalid-input');
  const kind = candidate?.kind;
  if (OPEN_KINDS.has(kind)) return fail('indistinguishable-kind');
  if (!CLOSED_KINDS.has(kind)) return fail('invalid-input');

  const physical = candidate?.physical;
  if (!physical || typeof physical !== 'object' || physical.valid !== true) {
    const reasons = Array.isArray(physical?.reasons)
      ? physical.reasons.filter((r) => typeof r === 'string' && r.trim()).slice(0, 4) : [];
    return fail(reasons.length ? `physical-invalid: ${reasons.join('; ')}` : 'physical-invalid');
  }

  const change = declaredChange(model, candidate);
  if (change.error) return fail(change.error);
  const changed = [...change.removed, ...change.added];

  // 被改动的件必须是普通整格外形件；保留件不受这条限制（它们只作遮挡几何）。
  if (!changed.every((part) => plainShape(part, catalog))) return fail('unsupported-part-kind');
  for (const part of changed) {
    const color = colorVerdict(part.color, catalog);
    if (color) return fail(color);
  }

  // 差分只算被改动的件：保留件既不会把整模判成无效，也不会抹掉 / 污染局部差分。
  const removedCells = changedCells(change.removed, catalog, grid);
  const addedCells = changedCells(change.added, catalog, grid);
  if (!removedCells || !addedCells) return fail('invalid-geometry');

  const gained = [...addedCells].filter((key) => !removedCells.has(key)).map(parseKey);
  const lost = [...removedCells].filter((key) => !addedCells.has(key)).map(parseKey);
  if (!gained.length && !lost.length) return fail('no-shape-change');
  if (gained.length + lost.length > MAX_CELLS) return fail('budget-exceeded');
  // 方向必须与 kind 一致：add / grow 只许新增，remove / trim 只许消失。
  if ((kind === 'add' || kind === 'grow') && lost.length) return fail('occupancy-mismatch');
  if ((kind === 'remove' || kind === 'trim') && gained.length) return fail('occupancy-mismatch');

  // 遮挡几何：两侧完整模型的真实多盒（含小数边界 / 多盒 / 跨网格边界保留件）。
  const beforeSolids = buildSolids(model.parts, catalog, grid);
  if (beforeSolids.error) return fail(beforeSolids.error);
  const afterSolids = buildSolids(candidate.model.parts, catalog, grid);
  if (afterSolids.error) return fail(afterSolids.error);

  const views = pickViews(grid);
  if (!views.length) return fail('no-view-data');

  const groups = [];
  if (gained.length) {
    groups.push({ cells: gained, ownCells: addedCells, ownSolids: afterSolids, otherSolids: beforeSolids, want: 1 });
  }
  if (lost.length) {
    groups.push({ cells: lost, ownCells: removedCells, ownSolids: beforeSolids, otherSolids: afterSolids, want: 0 });
  }

  const budget = { work: 0 };
  const results = [];
  for (const view of views) {
    results.push(measureView({ grid, view, groups, budget }));
    if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
  }
  return conclude(results);
}

/**
 * 外形增删 / 单件变形的独立照片证据判定。
 *
 * @param {object} input
 * @param {object} input.model     改动前的完整模型 `{ parts }`
 * @param {object} input.candidate `{ id, kind, model, removedIds, addedIds, physical }`，
 *                                 `model` 是改动后的完整模型，`physical` 是物理校验结果
 * @param {object} input.catalog   `{ parts }`（可选 `colors`，用于识别透明色）
 * @param {object} input.grid      带 `colorViews` / `projectVoxelToView` 的原始诊断网格
 * @returns {{supported:boolean, reason:string, score:number, evidence:string[]}}
 *          同步、可 JSON 序列化；无数据 / 不可靠输入 / 无法证明一律 `supported:false, score:0`。
 */
export function scoreShapeRepair(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch {
    return fail('invalid-input');
  }
}
