/**
 * @fileoverview Phase 22-A：**三张补拍机位的几何规划**（同步、纯预测，不读照片像素、不读真值）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 给定冻结后的 21-C 完整候选里**物理有效**的 `kind:'round'` 候选（每块普通朝上平板被换成逐格
 * 一颗圆板），以及 `retake-planner.mjs` 的 72 个候选补拍机位，`planRoundRetakes()` 选 **3 张**
 * 机位：优先让尽可能多的圆板候选在**至少两个非共线机位**上「按模型可见几何」可能被测到；
 * 其次照顾**逐件可见圆板表面的颜色双视角 / 单视角覆盖**。返回
 * `{ fixed:[{photoId,az,el}], planned:[{photoId,az,el}], diagnostics }`。
 *
 * 这里只做**几何预测**：世界几何 → 正交相机 → 像素宽度 / 面积，不假设照片里真有什么。
 * 预测「可能可测」不是「已被支持」，`diagnostics` 明确标注全部是预测值，不得当成实际支持率。
 *
 * ── 判据：沿用 21-A 的角隙 + 真实前方遮挡 / 后方填充（纯几何版）────────────────
 * 圆板与方板唯一的可辨几何差异是每格四角的「角隙」：方板（整格）盖住它，圆板（内切圆）留空。
 *   · 圆件用**圆柱**（格心 `x+0.5,z+0.5`，标称内切半径 `0.5`，绝不拿 `partBoxes` 的 1×1
 *     名义外接盒当圆实体）；保留件一律用 `partBoxes` 的**真实多盒**（含小数边界、越界盒、
 *     `occupies:false` 跳过）。整模实体参与遮挡，不只看单件盒。
 *   · 角隙取样点：每轴 `0.41`（角半径 `0.58`，落在标称圆边界 0.5 与方板名义角 0.707 之间，
 *     对实物两侧都留余量）；内点每轴 `0.24`（角半径 0.34）作「这里两种假设都是实体」的对照。
 *     全部取样点都在板体中部高度 `(y+0.5)片`，凸点（顶面 stud）不参与。
 *   · 单点可归因 = ①方板假设下该点确实是实体（`covered(squareModel, gap)`）；
 *     ②圆板假设下该点**没有**被填成前景：点不在实体内部、朝相机方向没有前方实体、
 *     背离相机方向也没有后方实体（`covered(roundModel, gap) === false`）。这正是 21-A 的
 *     「真实前方遮挡、后方填充（含紧邻下层）、相邻圆板柱面互挡」三条 —— 它们让角隙在照片里
 *     读成前景，因而不可测；本模块把它们当作不可测，而不是反证。
 *     ③内点在**两个模型**里都被实体覆盖（局部对照）；④取样点投影在画幅内。
 *   · 机位可测：该候选在该机位有 ≥ `MIN_POINTS(=2)` 个可归因角隙（与 21-A 的单视角门槛同口径）。
 *   · 角隙在目标分辨率的**投影宽度** < `MIN_GAP_PX` 时该角直接跳过（分辨率不够，分不出圆 / 方）。
 *
 * ── 优化目标（严格字典序，全部整数，确定性）──────────────────────────────────
 *  1. `candidateTwoView`：在所选 3 机位里存在**一对非共线**（归一化 `|dot| <= 0.9`）机位都可测的
 *     物理有效圆板候选数（主目标）；
 *  2. `partTwoView`：追加可见圆板**表面逐件**在非共线双机位上都够像素的件数（颜色双视角覆盖）；
 *  3. `partOneView`：逐件至少一个机位可见的件数（颜色单视角覆盖）；
 *  4. `candidateOneView`：至少一个机位可测的候选数；
 *  5. `gapSampleSum`：所选机位上可归因角隙样本总数（形状证据的量）；
 *  6. `partSurfacePxSum`：逐件可见表面积和（预测像素面积，整数）；
 *  7. 视角分散度：所选 3 机位两两 `1-|dot|` 的最小 / 均值（量化到 1e-9 整数）；
 *  8. 确定性决胜：按 `photoId` 序列的 UTF-16 代码单元字典序升序。
 *
 * 所选 3 机位自身必须两两非共线（`|dot| <= 0.9`）—— 三张互为近似重复视角的补拍没有意义。
 * 在全部两两非共线的三机位组合（`C(72,3)=59,640` 的子集）上穷举，不做启发式截断；被排除的
 * 只是「三张里有两张近似同向」的组合 —— 那是规则，不是剪枝。
 *
 * ── 退回（不是伪装的成功）──────────────────────────────────────────────────
 *  · `candidates` 为空，或没有任何物理有效的 `kind:'round'` 候选（含被跳过的原因）：
 *    `fixed` 与 `planned` **都是空数组**，`diagnostics.applicable=false` 并写明原因。
 *  · 存在圆板候选，但**没有任何候选在任何机位上可测**：`planned` 明确退回固定三张
 *    `(45,30) (165,30) (285,30)`，`diagnostics.reason='fallback-fixed:no-measurable-target'`，
 *    并逐候选列出全是哪种跳过（角隙太窄 / 前方遮挡或后方填充 / 无差异区 / 内点对照失败 / 出画幅）。
 *
 * ── 明确局限（预测近似，不冒充精度）──────────────────────────────────────────
 *  1. 只用几何：真实照片的分辨率、光照、反光、噪声、遮挡边缘抗锯齿、真实圆件外径
 *     （≈0.96 格而非标称 1 格）、真实平板外廓（≈0.94 格而非 1 格）都会改变实测可测性；
 *     本模块不读任何像素，因此不预测对比度，也不预测 21-A/21-B 最终会不会判 `supported`。
 *     几何「可测」只是必要条件：即使这里判可测，21-A 仍可能因轮廓不符 / 对照失败给出反证。
 *     角隙宽度门槛沿用 21-A 的 4.5 px，但按题面在 **1280** 上计（同一物理角在 1280 上像素
 *     更多，所以这不是放宽物理条件，而是题面指定的预测分辨率）。
 *  2. 圆件按**标称内切圆**（r=0.5）建圆柱，比实物略大 → 对「留空」是保守超集；方板按整格
 *     名义盒 → 比实物略大；两者都已在 21-A 中论证过方向，但都不是亚像素模型。
 *  3. 投影是 `makeRetakeCamera` 的零滚转正交相机（与 22-B/C/D 真实渲染同一台），像素映射按
 *     `(w-1)/(2hw)` 计；320 与 1280 共用同一批机位，但 320 下角隙宽度只有 1/4、可见面积只有
 *     1/16 —— 本模块按题面在 **1280** 上预测，`diagnostics.resolution.at320` 只给线性折算说明，
 *     **不**用它做选择（也不保证 320 一样可测）。
 *  4. 颜色只算**可见表面够不够像素**（几何可见性），不判断真实颜色、不判断透明件语义：
 *     透明件在几何上仍按实体遮挡（保守方向：宁可少报可见）。
 *  5. 没有照片证据时返回的 3 张只是「几何上最有希望」，不是「已被照片支持」。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：不改入参（只读）、不读文件 / 照片像素 / 历史得分 / 真值、无随机、无 `Date`、
 *    结果确定且可 JSON 序列化；按候选 id / 照片名 / 位置特化一律没有。
 *  · 输入契约（违反即显式抛错，绝不静默降级）：`model/catalog/grid/candidates` 结构、
 *    候选 id 唯一且非空、`kind === 'round'`、`candidate.model` 与 `model` 只差声明改动、
 *    候选声明的是「普通朝上平板 → 逐格 1×1 圆板」替换。
 *  · 物理不合格 / 几何不认识的候选**不**当目标（`diagnostics.skipped` 写明原因），但不让整份
 *    计划崩掉：调用方可以只传物理有效 round，也允许把完整 21-C 池传进来由本模块筛。
 *  · 开销有上限（机位 72、候选 ≤256、每候选改动格 ≤8、工作单位上限）；越界抛 `budget-exceeded`，
 *    不做截断式假通过。
 */
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { retakePoses } from './retake-planner.mjs';
import { makeRetakeCamera } from './retake-visibility.mjs';

// ── 机位 / 判据常数（全部硬编码，保证确定性与可审计）──────────────────────────
const POSE_COUNT = 3;                       // 题面要求推荐 3 张（固定对照也 3 张）
const NONCOLLINEAR_COS = 0.9;               // 归一化 |dot| <= 0.9 才算非共线
const FIXED_ANGLES = Object.freeze([        // 22 契约的固定对照三张
  Object.freeze([45, 30]),
  Object.freeze([165, 30]),
  Object.freeze([285, 30]),
]);
const PREDICT_SIZE = 1280;                  // 选择所依据的分辨率（题面）
const ALT_SIZE = 320;                       // 诊断里的折算分辨率（不参与选择）
const MIN_GAP_PX = 4.5;                     // 角隙在 1280 上的最小投影宽度（不足则该角不可测）
const MIN_POINTS = 2;                       // 单机位至少这么多可归因角隙（与 21-A 同口径）
const GAP_AXIS = 0.41;                      // 角隙取样点每轴偏移（格）→ 角半径 0.58
const INNER_AXIS = 0.24;                    // 内点每轴偏移 → 角半径 0.34
const CIRCLE_R = 0.5;                       // 圆件标称内切半径（真实 4073 ≈0.48）
const SQUARE_CORNER_R = Math.SQRT2 / 2;     // 名义整格方板角半径（真实 1×1 板 ≈0.665）
const CORNERS = Object.freeze([[1, 1], [1, -1], [-1, 1], [-1, -1]]);
const PART_SAMPLES = Object.freeze([        // 可见圆板顶面取样环（t=半径比例, n=点数）
  Object.freeze({ t: 0, n: 1 }),
  Object.freeze({ t: 0.5, n: 6 }),
  Object.freeze({ t: 0.85, n: 10 }),
]);
const MIN_PART_SURFACE_PX2 = 36;            // 单件可见表面至少这么多预测像素（≈6×6）
const MIN_PART_SAMPLES = 3;                 // 且至少这么多可见取样点
const MIN_TOP_FACING = 0.05;                // 顶面法线与视线的最小同向分量（el>0 恒满足）
const PLANE_CELL = 1;                       // 2D 平面桶格宽（格），只是粗筛，命中一律精确判定
const EPS = 1e-9;
const MAX_CANDIDATES = 256;
const MAX_CELLS = 8;                        // 与 21-C「1–8 颗 4073」一致
const MAX_CHANGE_PARTS = 16;
const MAX_SHAPES = 20000;
const MAX_POINT_INSERTS = 2000000;
const MAX_PLANE_INSERTS = 2000000;
const MAX_WORK = 60000000;                  // 形状测试 + 射线 + 取样点总工作量上限
const MAX_CORNER_EVALS = 1500000;
const SELECTION_ORDER = Object.freeze([
  'candidateTwoView', 'partTwoView', 'partOneView', 'candidateOneView',
  'gapSampleSum', 'partSurfacePxSum', 'dispersionMin', 'dispersionMean', 'lexicographic',
]);
const DISP_SCALE = 1e9;

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const cellKey = (x, y, z) => `${x},${y},${z}`;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isId = (v) => typeof v === 'string' && v.trim().length > 0;
const rotOk = (rot) => Number.isFinite(Number(rot))
  && Math.abs(Number(rot) / 90 - Math.round(Number(rot) / 90)) <= 1e-6;

/** 显式失败：带机器可读的 `code`，绝不用「空计划」伪装弃权。 */
function fail(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

// ───────────────────────── 输入校验 ─────────────────────────

function checkGrid(grid) {
  if (!isPlainObject(grid)) throw fail('invalid-input', 'grid 必须是 { xStuds, yPlates, zStuds, ... }');
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    const v = grid[key];
    if (!Number.isSafeInteger(v) || v <= 0) throw fail('invalid-input', `grid.${key} 必须是正整数`);
  }
}

function checkModel(model, label) {
  if (!isPlainObject(model) || !Array.isArray(model.parts) || model.parts.length === 0) {
    throw fail('invalid-input', `${label}.parts 必须是非空数组`);
  }
}

function checkCatalog(catalog) {
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts) || !catalog.parts) {
    throw fail('invalid-input', 'catalog.parts 必须是对象');
  }
}

/** id → 零件；缺 id / 空串 / 重号一律显式失败（不允许静默丢件）。 */
function indexParts(parts, label) {
  const map = new Map();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!isPlainObject(part)) throw fail('invalid-input', `${label}.parts[${i}] 必须是对象`);
    if (!isId(part.id)) throw fail('invalid-input', `${label}.parts[${i}].id 必须是非空字符串`);
    if (map.has(part.id)) throw fail('invalid-input', `${label} 存在重复 part id: ${part.id}`);
    map.set(part.id, part);
  }
  return map;
}

/** 只比较影响实体的字段（不看 id / status / step 等无关字段），与 21-A 同口径。 */
function geomKey(part) {
  return JSON.stringify([
    part?.part, Number(part?.color), Number(part?.rot ?? 0),
    Array.isArray(part?.at) ? part.at.map(Number) : null,
    part?.up ?? '+y', part?.snot ?? 0, part?.mount ?? null,
    part?.subassembly ?? null, part?.pose ?? null,
  ]);
}

/** 唯一的非空字符串集合；不合法返回 null。 */
function idSet(value) {
  if (!Array.isArray(value)) return null;
  const out = new Set();
  for (const id of value) {
    if (!isId(id) || out.has(id)) return null;
    out.add(id);
  }
  return out;
}

/**
 * 声明改动核对：`candidate.model` 只允许 `removedIds` / `addedIds` 指到的件变化，其余件逐字段一致。
 * 返回 `{ removed, added, keptMap }`；任何未声明的增删改都是显式输入错误。
 */
function declaredChange(model, candidate) {
  const after = candidate.model;
  checkModel(after, 'candidate.model');
  const beforeMap = indexParts(model.parts, 'model');
  const afterMap = indexParts(after.parts, 'candidate.model');
  const removedIds = idSet(candidate.removedIds);
  const addedIds = idSet(candidate.addedIds);
  if (!removedIds || !addedIds) {
    throw fail('invalid-input', `候选 ${candidate.id} 的 removedIds/addedIds 必须是唯一非空字符串数组`);
  }
  if (removedIds.size + addedIds.size > MAX_CHANGE_PARTS) {
    throw fail('budget-exceeded', `候选 ${candidate.id} 声明的改动件数超过 ${MAX_CHANGE_PARTS}`);
  }
  for (const id of removedIds) {
    if (!beforeMap.has(id)) throw fail('invalid-input', `候选 ${candidate.id} 的 removedIds 含未知件 ${id}`);
  }
  for (const id of addedIds) {
    if (!afterMap.has(id)) throw fail('invalid-input', `候选 ${candidate.id} 的 addedIds 含未知件 ${id}`);
  }
  for (const [id, part] of beforeMap) {
    if (removedIds.has(id)) continue;
    const other = afterMap.get(id);
    if (!other) throw fail('undeclared-change', `候选 ${candidate.id} 未声明地删除了件 ${id}`);
    if (geomKey(part) !== geomKey(other)) throw fail('undeclared-change', `候选 ${candidate.id} 未声明地修改了件 ${id}`);
  }
  for (const id of afterMap.keys()) {
    if (addedIds.has(id) || beforeMap.has(id)) continue;
    throw fail('undeclared-change', `候选 ${candidate.id} 未声明地新增了件 ${id}`);
  }
  return {
    removed: [...removedIds].map((id) => beforeMap.get(id)),
    added: [...addedIds].map((id) => afterMap.get(id)),
    kept: [...beforeMap].filter(([id]) => !removedIds.has(id)).map(([, part]) => part),
  };
}

// ───────────────────────── 几何：真实多盒 / 圆柱 ─────────────────────────

/** 方形落位的圆件（1×1 / 2×2 圆板…）：用**圆柱**而不是名义外接盒（与 21-A 同口径）。 */
function squareRoundDef(def) {
  return Boolean(def) && def.kind === 'round' && def.occupies !== false && def.hollow !== true
    && Array.isArray(def.size) && def.size.length === 2 && def.size[0] === def.size[1]
    && Number.isFinite(Number(def.h)) && Number(def.h) > 0
    && !(Array.isArray(def.boxes) && def.boxes.length);
}

/** 圆板格：目录 `kind:'round'`、单格 1×1、h=1、整格朝上落位（4073 及其同形件）。 */
function roundUnitCell(part, catalog) {
  if (!isPlainObject(part) || !isId(part.part)) return { error: 'unsupported-part-kind' };
  const def = catalog.parts[part.part];
  if (!def || def.occupies === false) return { error: 'unsupported-part-kind' };
  if (def.kind !== 'round' || !Array.isArray(def.size) || def.size.length !== 2
    || def.size[0] !== 1 || def.size[1] !== 1 || Number(def.h) !== 1) {
    return { error: 'unsupported-part-kind' };
  }
  if (Array.isArray(def.boxes) && def.boxes.length) return { error: 'unsupported-part-kind' };
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) {
    return { error: 'invalid-geometry' };
  }
  if ((part.up ?? '+y') !== '+y' || part.snot || part.mount || part.subassembly || part.pose) {
    return { error: 'unsupported-part-kind' };
  }
  if (!rotOk(part.rot ?? 0)) return { error: 'invalid-geometry' };
  return { cell: [part.at[0], part.at[1], part.at[2]] };
}

/**
 * 普通朝上平板（被拆掉的方板假设）：单盒、整数落位、同一层、90° 整数倍旋转、无 SNOT / 挂载 /
 * 子装配 / 姿态、目录不外声明多盒。返回该件的格列表或显式错误。
 */
function plainPlateCells(part, catalog, grid) {
  if (!isPlainObject(part) || !isId(part.part)) return { error: 'unsupported-part-kind' };
  const def = catalog.parts[part.part];
  if (!def || def.occupies === false || def.kind !== 'plate' || Number(def.h) !== 1) {
    return { error: 'unsupported-part-kind' };
  }
  if (Array.isArray(def.boxes) && def.boxes.length) return { error: 'unsupported-part-kind' };
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) {
    return { error: 'invalid-geometry' };
  }
  if ((part.up ?? '+y') !== '+y' || part.snot || part.mount || part.subassembly || part.pose) {
    return { error: 'unsupported-part-kind' };
  }
  if (!rotOk(part.rot ?? 0) || !Number.isFinite(Number(part.color))) return { error: 'invalid-geometry' };
  let boxes;
  try {
    boxes = partBoxes(part, def);
  } catch {
    return { error: 'invalid-geometry' };
  }
  if (!Array.isArray(boxes) || boxes.length !== 1) return { error: 'unsupported-part-kind' };
  const b = boxes[0];
  const nums = [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1];
  if (!nums.every(Number.isFinite)) return { error: 'invalid-geometry' };
  if (!nums.every((n) => Math.abs(n - Math.round(n)) <= 1e-6)) return { error: 'invalid-geometry' };
  const [x0, x1, y0p, y1p, z0, z1] = nums.map(Math.round);
  if (!(x1 > x0 && y1p > y0p && z1 > z0)) return { error: 'invalid-geometry' };
  if (y1p - y0p !== 1) return { error: 'not-single-plate' };
  if (x0 < 0 || z0 < 0 || x1 > grid.xStuds || z1 > grid.zStuds || y1p > grid.yPlates) {
    return { error: 'out-of-grid' };
  }
  const cells = [];
  for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) cells.push([x, y0p, z]);
  return { cells, layer: y0p };
}

/**
 * 候选是不是「普通朝上平板 → 逐格 1×1 圆板」的整格替换；是则给出每个格与新增圆件。
 * 返回 `{ cells:[{x,y,z,partId}], removedIds, addedShapes }` 或 `{ error, detail }`。
 */
function roundSubstitution({ model, candidate, catalog, grid }) {
  if (candidate.kind !== 'round') {
    throw fail('invalid-input', `候选 ${candidate.id} 的 kind 必须是 'round'（收到 ${String(candidate.kind)}）`);
  }
  const change = declaredChange(model, candidate);
  if (!change.removed.length || !change.added.length) {
    return { error: 'not-round-substitution', detail: 'removedIds/addedIds 不能为空' };
  }
  const removedCells = new Map();
  let layer = null;
  for (const part of change.removed) {
    const info = plainPlateCells(part, catalog, grid);
    if (info.error) return { error: info.error, detail: `被拆件 ${part.id}` };
    if (layer === null) layer = info.layer;
    else if (layer !== info.layer) return { error: 'not-round-substitution', detail: '被拆件不在同一层' };
    for (const [x, y, z] of info.cells) {
      const key = cellKey(x, y, z);
      if (removedCells.has(key)) return { error: 'not-round-substitution', detail: `两块被拆件重叠于 ${key}` };
      removedCells.set(key, part.id);
    }
  }
  if (removedCells.size > MAX_CELLS) throw fail('budget-exceeded', `候选 ${candidate.id} 的改动格数超过 ${MAX_CELLS}`);

  const cells = [];
  const seen = new Set();
  for (const part of change.added) {
    const info = roundUnitCell(part, catalog);
    if (info.error) return { error: info.error, detail: `新增件 ${part.id}` };
    const [x, y, z] = info.cell;
    const key = cellKey(x, y, z);
    if (seen.has(key)) return { error: 'not-round-substitution', detail: `同一格两颗圆板 ${key}` };
    if (!removedCells.has(key)) return { error: 'not-round-substitution', detail: `圆板格 ${key} 不属于被拆件` };
    seen.add(key);
    cells.push({ x, y, z, partId: part.id });
  }
  if (seen.size !== removedCells.size) {
    return { error: 'not-round-substitution', detail: '圆板格数与方板格数不一致' };
  }
  return { cells, removedIds: change.removed.map((p) => p.id), layer };
}

function shapeBounds(shape) {
  if (shape.kind === 'box') return [shape.lo, shape.hi];
  return [
    [shape.cx - shape.r, shape.y0, shape.cz - shape.r],
    [shape.cx + shape.r, shape.y1, shape.cz + shape.r],
  ];
}

/** 完整模型 → 真实实体形状（保留件 partBoxes 多盒 / 方图圆件圆柱），带 partId 供精确过滤。 */
function buildShapes(parts, catalog) {
  const shapes = [];
  for (const part of parts) {
    const def = catalog.parts[part.part];
    if (!def) throw fail('invalid-geometry', `目录缺少零件 ${part.part}`);
    if (def.occupies === false) continue;
    if (squareRoundDef(def) && Array.isArray(part.at) && part.at.length === 3
      && part.at.every(Number.isInteger) && (part.up ?? '+y') === '+y'
      && rotOk(part.rot ?? 0) && !part.pose) {
      const s = Number(def.size[0]);
      const h = Number(def.h);
      shapes.push({
        kind: 'cyl',
        partId: part.id,
        cx: part.at[0] + s / 2,
        cz: part.at[2] + s / 2,
        r: s / 2,
        y0: part.at[1] * PLATE,
        y1: (part.at[1] + h) * PLATE,
      });
      if (shapes.length > MAX_SHAPES) throw fail('budget-exceeded', `实体形状超过 ${MAX_SHAPES}`);
      continue;
    }
    let raw;
    try {
      raw = partBoxes(part, def);
    } catch {
      throw fail('invalid-geometry', `零件 ${part.id} 的包围盒无法计算`);
    }
    if (!Array.isArray(raw)) throw fail('invalid-geometry', `零件 ${part.id} 的包围盒不是数组`);
    for (const b of raw) {
      const nums = [b?.x0, b?.x1, b?.y0, b?.y1, b?.z0, b?.z1];
      if (!nums.every(Number.isFinite)) throw fail('invalid-geometry', `零件 ${part.id} 的盒非法`);
      if (b.x1 < b.x0 - EPS || b.y1 < b.y0 - EPS || b.z1 < b.z0 - EPS) {
        throw fail('invalid-geometry', `零件 ${part.id} 的盒反向`);
      }
      if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) continue;
      shapes.push({
        kind: 'box',
        partId: part.id,
        lo: [b.x0, b.y0 * PLATE, b.z0],
        hi: [b.x1, b.y1 * PLATE, b.z1],
      });
      if (shapes.length > MAX_SHAPES) throw fail('budget-exceeded', `实体形状超过 ${MAX_SHAPES}`);
    }
  }
  if (!shapes.length) throw fail('invalid-geometry', '模型没有任何实体形状');
  return shapes;
}

/** 3D 整数格桶（点查询用；只做粗筛，判定一律精确内部测试）。 */
function buildPointIndex(shapes, cost) {
  const map = new Map();
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    const cy0 = Math.floor(lo[1] / PLATE), cy1 = Math.floor(hi[1] / PLATE - EPS);
    const cz0 = Math.floor(lo[2]), cz1 = Math.floor(hi[2] - EPS);
    const cx0 = Math.floor(lo[0]), cx1 = Math.floor(hi[0] - EPS);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          const key = `${cx},${cy},${cz}`;
          const list = map.get(key);
          if (list) list.push(i); else map.set(key, [i]);
          inserts++;
          if (inserts > MAX_POINT_INSERTS) throw fail('budget-exceeded', '3D 桶插入超限');
        }
      }
    }
  }
  cost.pointInserts += inserts;
  return map;
}

/** 点在某个实体形状内部（严格内部）。 */
function pointInShape(shape, point) {
  if (shape.kind === 'box') {
    return point[0] > shape.lo[0] && point[0] < shape.hi[0]
      && point[1] > shape.lo[1] && point[1] < shape.hi[1]
      && point[2] > shape.lo[2] && point[2] < shape.hi[2];
  }
  if (!(point[1] > shape.y0 && point[1] < shape.y1)) return false;
  const dx = point[0] - shape.cx, dz = point[2] - shape.cz;
  return dx * dx + dz * dz < shape.r * shape.r;
}

/** 射线与轴对齐盒求交（只认前方 t > 0 的交点）。 */
function slabHit(origin, dir, shape) {
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    const lo = shape.lo[i], hi = shape.hi[i];
    if (Math.abs(dir[i]) < 1e-12) {
      if (origin[i] < lo || origin[i] > hi) return false;
      continue;
    }
    const a = (lo - origin[i]) / dir[i], b = (hi - origin[i]) / dir[i];
    const enter = Math.min(a, b), exit = Math.max(a, b);
    if (enter > t0) t0 = enter;
    if (exit < t1) t1 = exit;
    if (t0 > t1) return false;
  }
  return t1 > 0;
}

/** 射线与竖直圆柱（圆件真实几何）求交（只认前方 t > 0 的交点）。 */
function cylinderHit(origin, dir, shape) {
  const oy = origin[1], dy = dir[1];
  let ty0 = 0, ty1 = Infinity;
  if (Math.abs(dy) < 1e-12) {
    if (oy < shape.y0 || oy > shape.y1) return false;
  } else {
    const a = (shape.y0 - oy) / dy, b = (shape.y1 - oy) / dy;
    ty0 = Math.min(a, b);
    ty1 = Math.max(a, b);
  }
  const ox = origin[0] - shape.cx, oz = origin[2] - shape.cz;
  const dx = dir[0], dz = dir[2];
  const A = dx * dx + dz * dz;
  if (A < 1e-12) {
    if (ox * ox + oz * oz > shape.r * shape.r) return false;
    return ty1 > 0 && Math.max(ty0, 0) <= ty1;
  }
  const B = 2 * (ox * dx + oz * dz);
  const C = ox * ox + oz * oz - shape.r * shape.r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return false;
  const root = Math.sqrt(disc);
  const t0 = (-B - root) / (2 * A), t1 = (-B + root) / (2 * A);
  const enter = Math.max(t0, ty0), exit = Math.min(t1, ty1);
  return exit > 0 && enter <= exit;
}

function rayHitShape(origin, dir, shape) {
  return shape.kind === 'box' ? slabHit(origin, dir, shape) : cylinderHit(origin, dir, shape);
}

/**
 * 相机平面 2D 桶：以 `(p - camCenter)·u_axis / v_axis` 为坐标，按 `PLANE_CELL` 分格，把每个形状
 * 的**保守**投影 AABB 插进去。正交相机下「射线命中某形状 ⇒ 起点像素落在该形状投影 AABB 内」，
 * 所以起点那一格里的形状列表是所有可能命中者的**超集**，再用精确求交过滤 —— 既不漏也不假。
 */
function buildPlaneIndex(cam, shapes, cost) {
  const map = new Map();
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let c = 0; c < 8; c++) {
      const x = c & 1 ? hi[0] : lo[0];
      const y = c & 2 ? hi[1] : lo[1];
      const z = c & 4 ? hi[2] : lo[2];
      const dx = x - cam.cx, dy = y - cam.cy, dz = z - cam.cz;
      const u = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
      const v = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    // 上界**不扣 EPS**：命中该形状的射线，其起点的 (u,v) 必落在形状投影范围内，
    // 所以 floor(u/CELL) 一定落在 [floor(u0/CELL), floor(u1/CELL)] 里；下界同样按 floor 取。
    // （多插一格只是多查几次精确求交，绝不漏；扣 EPS 反而会在「起点正好在格边界」时漏掉。）
    const iu0 = Math.floor(u0 / PLANE_CELL), iu1 = Math.floor(u1 / PLANE_CELL);
    const iv0 = Math.floor(v0 / PLANE_CELL), iv1 = Math.floor(v1 / PLANE_CELL);
    for (let iv = iv0; iv <= iv1; iv++) {
      for (let iu = iu0; iu <= iu1; iu++) {
        const key = `${iu},${iv}`;
        const list = map.get(key);
        if (list) list.push(i); else map.set(key, [i]);
        inserts++;
        if (inserts > MAX_PLANE_INSERTS) throw fail('budget-exceeded', '2D 平面桶插入超限');
      }
    }
  }
  cost.planeInserts += inserts;
  return map;
}

/** 沿 `dir` 从 `start` 出发是否撞到（过滤后的）实体：先在 2D 桶里取超集，再精确求交。 */
function rayHits({ planeIndex, shapes, cam, start, dir, exclude, extra }, cost) {
  const dx = start[0] - cam.cx, dy = start[1] - cam.cy, dz = start[2] - cam.cz;
  const u = (dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2]) / PLANE_CELL;
  const v = (dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2]) / PLANE_CELL;
  const list = planeIndex.get(`${Math.floor(u)},${Math.floor(v)}`);
  if (list) {
    for (let k = 0; k < list.length; k++) {
      const shape = shapes[list[k]];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (rayHitShape(start, dir, shape)) return true;
    }
  }
  if (extra !== null) {
    for (let k = 0; k < extra.length; k++) {
      const shape = extra[k];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (rayHitShape(start, dir, shape)) return true;
    }
  }
  return false;
}

function pointIn({ pointIndex, shapes, point, exclude, extra }, cost) {
  const cx = Math.floor(point[0]);
  const cy = Math.floor(point[1] / PLATE);
  const cz = Math.floor(point[2]);
  const list = pointIndex.get(`${cx},${cy},${cz}`);
  if (list) {
    for (let k = 0; k < list.length; k++) {
      const shape = shapes[list[k]];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (pointInShape(shape, point)) return true;
    }
  }
  if (extra !== null) {
    for (let k = 0; k < extra.length; k++) {
      const shape = extra[k];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (pointInShape(shape, point)) return true;
    }
  }
  return false;
}

/**
 * 该模型是否**覆盖**这个像素：点落在实体内部 ∨ 沿朝相机（`+dir`）撞到实体 ∨ 沿背离相机（`-dir`）
 * 撞到实体。后两项分别对应「真实前方遮挡」与「后方填充（含紧邻下层）」—— 21-A 的同一条原则，
 * 这里只用几何算，不读像素。
 */
function covered(ctx, point, dir, cost) {
  if (pointIn({ ...ctx, point }, cost)) return true;
  if (rayHits({ ...ctx, start: point, dir }, cost)) return true;
  return rayHits({ ...ctx, start: point, dir: [-dir[0], -dir[1], -dir[2]] }, cost);
}

// ───────────────────────── 相机与投影 ─────────────────────────

function dimsOf(grid) {
  return { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds };
}

/** `makeRetakeCamera`（与 22-B/C/D 真实渲染同一台零滚转正交相机）+ 方向归一化。 */
function cameraFor(grid, pose, size) {
  const cam = makeRetakeCamera({ dims: dimsOf(grid), az: pose.az, el: pose.el, size });
  const len = Math.hypot(cam.dir[0], cam.dir[1], cam.dir[2]);
  if (!(len > EPS)) throw fail('invalid-geometry', `机位 ${pose.photoId} 的视线为零向量`);
  return { cam, dir: [cam.dir[0] / len, cam.dir[1] / len, cam.dir[2] / len], size };
}

/** 世界点 → 像素（`cam` 轴 + 以网格包围盒中心为原点；`projectVoxelToView` 的 ndc 分支同式）。 */
function project(camera, point) {
  const { cam, size } = camera;
  const dx = point[0] - cam.cx, dy = point[1] - cam.cy, dz = point[2] - cam.cz;
  const xc = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
  const yc = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
  return [((xc / cam.hw) + 1) * 0.5 * (size - 1), (1 - (yc / cam.hh)) * 0.5 * (size - 1)];
}

function inFrame(pixel, size) {
  return pixel[0] >= 0 && pixel[0] <= size - 1 && pixel[1] >= 0 && pixel[1] <= size - 1;
}

/** 角隙在像面上的投影宽度：标称圆边界（r=0.5）到方板名义角（r=√2/2）沿对角线的像素距离。 */
function gapPixels(camera, cell, sx, sz) {
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const y = (cell.y + 0.5) * PLATE;
  const ux = sx / Math.SQRT2, uz = sz / Math.SQRT2;
  const near = project(camera, [cx + ux * CIRCLE_R, y, cz + uz * CIRCLE_R]);
  const far = project(camera, [cx + ux * SQUARE_CORNER_R, y, cz + uz * SQUARE_CORNER_R]);
  return Math.hypot(far[0] - near[0], far[1] - near[1]);
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const absDot = (a, b) => Math.abs(dot3(a, b));

// ───────────────────────── 单候选 × 机位 预测 ─────────────────────────

const SKIP_KEYS = ['gapTooThin', 'occluded', 'notCovered', 'innerHidden', 'outOfFrame'];
const emptySkips = () => Object.fromEntries(SKIP_KEYS.map((k) => [k, 0]));

/**
 * 一个候选在一个机位上的角隙可测样本数（纯几何）。
 * 返回 `{ measured, skipped, gapPxSum }`。
 */
function measureCorners({ cells, before, afterCtx, camera, cost }) {
  const skipped = emptySkips();
  let measured = 0;
  let gapPxSum = 0;
  for (const cell of cells) {
    for (const [sx, sz] of CORNERS) {
      if (++cost.cornerEvals > MAX_CORNER_EVALS) throw fail('budget-exceeded', `角隙取样超过 ${MAX_CORNER_EVALS}`);
      cost.work += 4;
      const gapPx = gapPixels(camera, cell, sx, sz);
      if (!(gapPx >= MIN_GAP_PX)) { skipped.gapTooThin++; continue; }
      const y = (cell.y + 0.5) * PLATE;
      const cx = cell.x + 0.5, cz = cell.z + 0.5;
      const gap = [cx + sx * GAP_AXIS, y, cz + sz * GAP_AXIS];
      const inner = [cx + sx * INNER_AXIS, y, cz + sz * INNER_AXIS];
      // ① 方板假设下这里确实是实体（否则这个角隙不是「方板占据、圆板留空」的差异区）。
      if (!covered(before, gap, camera.dir, cost)) { skipped.notCovered++; continue; }
      // ② 圆板假设下这里没有被前方遮挡 / 后方填充 / 相邻圆柱填死 —— 否则不可测（不是反证）。
      if (covered(afterCtx, gap, camera.dir, cost)) { skipped.occluded++; continue; }
      // ③ 内点在两个模型里都是实体（局部对照）。
      if (!covered(before, inner, camera.dir, cost)
        || !covered(afterCtx, inner, camera.dir, cost)) { skipped.innerHidden++; continue; }
      // ④ 取样点与内点的投影都要在画幅内（相机按模型包围盒取景，正常恒成立）。
      if (!inFrame(project(camera, gap), camera.size) || !inFrame(project(camera, inner), camera.size)) {
        skipped.outOfFrame++;
        continue;
      }
      measured++;
      gapPxSum += gapPx;
    }
  }
  return { measured, skipped, gapPxSum };
}

/** 逐件可见圆板表面：顶面圆盘取样，扣掉被其他实体挡住 / 顶面背向相机的部分。 */
function measurePartSurface({ cell, partId, afterCtx, camera, cost }) {
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const top = (cell.y + 1) * PLATE;
  const y = top - 0.02 * PLATE;
  const r = CIRCLE_R;
  const exclude = new Set(afterCtx.exclude);
  exclude.add(partId);
  const ctx = { ...afterCtx, exclude };
  const facing = dot3([0, 1, 0], camera.dir);
  let visible = 0;
  let total = 0;
  for (const ring of PART_SAMPLES) {
    for (let i = 0; i < ring.n; i++) {
      total++;
      cost.work += 2;
      if (facing <= MIN_TOP_FACING) continue;
      const a = (2 * Math.PI * i) / ring.n;
      const point = [cx + Math.cos(a) * ring.t * r, y, cz + Math.sin(a) * ring.t * r];
      if (pointIn({ ...ctx, point }, cost)) continue;        // 顶面之上压着别的实体
      if (rayHits({ ...ctx, start: point, dir: camera.dir }, cost)) continue;
      if (!inFrame(project(camera, point), camera.size)) continue;
      visible++;
    }
  }
  const discArea = Math.PI * r * r;
  const scaleU = (camera.size - 1) / (2 * camera.cam.hw);
  const scaleV = (camera.size - 1) / (2 * camera.cam.hh);
  const areaPx = (visible / total) * discArea * scaleU * scaleV;
  const enough = visible >= MIN_PART_SAMPLES && areaPx >= MIN_PART_SURFACE_PX2;
  return { visible, total, areaPx, enough };
}

// ───────────────────────── 位集工具 ─────────────────────────

const WORDS = 3; // ceil(72 / 32)

function bitWords(index) {
  return [index >>> 5, (1 << (index & 31)) >>> 0];
}

function hasBit(words, index) {
  const [w, b] = bitWords(index);
  return (words[w] & b) !== 0;
}

// ───────────────────────── 三机位评价 ─────────────────────────

/**
 * 评价一个给定的 3 机位组合（m 提供已预计算的掩码与伙伴位集）。
 * 返回全部字典序指标 + 预测明细。
 */
function evaluateTriple(m, a, b, c) {
  const presence = (words, p) => hasBit(words, p);
  const partnerWith = (partners, p, q) => {
    const base = p * WORDS;
    const [wq, bq] = bitWords(q);
    return (partners[base + wq] & bq) !== 0;
  };
  let candidateTwoView = 0;
  let candidateOneView = 0;
  let gapSampleSum = 0;
  for (let ci = 0; ci < m.candidates.length; ci++) {
    const cand = m.candidates[ci];
    const inA = presence(cand.mask, a), inB = presence(cand.mask, b), inC = presence(cand.mask, c);
    const count = (inA ? 1 : 0) + (inB ? 1 : 0) + (inC ? 1 : 0);
    if (count === 0) continue;
    candidateOneView++;
    gapSampleSum += (inA ? cand.measured[a] : 0) + (inB ? cand.measured[b] : 0) + (inC ? cand.measured[c] : 0);
    if (count < 2) continue;
    const ok = (inA && (partnerWith(cand.partners, a, b) || partnerWith(cand.partners, a, c)))
      || (inB && partnerWith(cand.partners, b, c));
    if (ok) candidateTwoView++;
  }
  let partTwoView = 0;
  let partOneView = 0;
  let partSurfacePxSum = 0;
  const partArea = (part, p) => {
    const area = part.area[p];
    return area >= MIN_PART_SURFACE_PX2 && part.visible[p] >= MIN_PART_SAMPLES ? area : 0;
  };
  for (let pi = 0; pi < m.parts.length; pi++) {
    const part = m.parts[pi];
    const inA = presence(part.mask, a), inB = presence(part.mask, b), inC = presence(part.mask, c);
    const count = (inA ? 1 : 0) + (inB ? 1 : 0) + (inC ? 1 : 0);
    if (count === 0) continue;
    partOneView++;
    partSurfacePxSum += Math.round((inA ? partArea(part, a) : 0) + (inB ? partArea(part, b) : 0) + (inC ? partArea(part, c) : 0));
    if (count < 2) continue;
    const ok = (inA && (partnerWith(part.partners, a, b) || partnerWith(part.partners, a, c)))
      || (inB && partnerWith(part.partners, b, c));
    if (ok) partTwoView++;
  }
  const dirs = [m.poses[a], m.poses[b], m.poses[c]];
  const dp = [absDot(dirs[0], dirs[1]), absDot(dirs[0], dirs[2]), absDot(dirs[1], dirs[2])];
  const dispersionMin = Math.round(Math.min(1 - dp[0], 1 - dp[1], 1 - dp[2]) * DISP_SCALE);
  const dispersionMean = Math.round(((3 - dp[0] - dp[1] - dp[2]) / 3) * DISP_SCALE);
  return {
    candidateTwoView,
    candidateOneView,
    partTwoView,
    partOneView,
    partSurfacePxSum,
    gapSampleSum,
    dispersionMin,
    dispersionMean,
  };
}

function compareLexPhotoIds(idsA, idsB) {
  for (let i = 0; i < idsA.length; i++) {
    if (idsA[i] !== idsB[i]) return idsA[i] < idsB[i] ? 1 : -1;
  }
  return 0;
}

/** 严格全序：> 0 表示 `a` 严格优于 `b`。 */
function compareScore(a, b, idsA, idsB) {
  for (const key of SELECTION_ORDER) {
    if (key === 'lexicographic') return compareLexPhotoIds(idsA, idsB);
    if (a[key] !== b[key]) return a[key] - b[key];
  }
  return 0;
}

// ───────────────────────── 主入口 ─────────────────────────

/**
 * 从 72 个标准补拍机位里为「物理有效圆板候选」选 3 张：优先让尽可能多的候选在 ≥2 个非共线
 * 机位上按几何可测，其次照顾逐件可见圆板表面的双视角 / 单视角颜色覆盖。
 *
 * @param {object} input
 * @param {object} input.model      改动前的完整基线模型 `{ parts }`（这一格是方板）
 * @param {object} input.catalog    `{ parts, colors? }`（真实目录）
 * @param {object} input.grid       原始诊断网格（只用 `xStuds/yPlates/zStuds`，不读 `colorViews` 像素）
 * @param {Array<object>} input.candidates 冻结后 21-C 候选：`kind` 必须是 `'round'`（否则显式抛错）；
 *        **只取** `physical.valid === true` 且几何上是「平板 → 逐格圆板」整格替换的；
 *        其余不当作目标，进 `diagnostics.skipped` 并写明原因。
 * @returns {{ fixed: Array<{photoId:string,az:number,el:number}>,
 *             planned: Array<{photoId:string,az:number,el:number}>,
 *             diagnostics: object }}
 */
export function planRoundRetakes(input = {}) {
  if (!isPlainObject(input)) throw fail('invalid-input', '参数必须是 { model, catalog, grid, candidates }');
  const { model, catalog, grid, candidates } = input;
  checkModel(model, 'model');
  checkCatalog(catalog);
  checkGrid(grid);
  if (!Array.isArray(candidates)) throw fail('invalid-input', 'candidates 必须是数组');
  if (candidates.length > MAX_CANDIDATES) throw fail('budget-exceeded', `候选数超过 ${MAX_CANDIDATES}`);

  const poses = retakePoses();
  if (!Array.isArray(poses) || poses.length !== 72) {
    throw fail('invalid-input', 'retakePoses() 必须返回 72 个标准补拍机位');
  }
  const poseIndex = new Map();
  const poseDirs = [];
  for (let i = 0; i < poses.length; i++) {
    const pose = poses[i];
    if (!isId(pose?.photoId) || !isFiniteNum(pose.az) || !isFiniteNum(pose.el)) {
      throw fail('invalid-input', `retakePoses()[${i}] 非法`);
    }
    if (poseIndex.has(pose.photoId)) throw fail('invalid-input', `retakePoses() 出现重复机位 ${pose.photoId}`);
    poseIndex.set(pose.photoId, i);
    poseDirs.push(null); // 方向在需要时按机位现算（与真实相机同一台）
  }
  const fixedIds = FIXED_ANGLES.map(([az, el]) => {
    const pose = poses.find((p) => p.az === az && p.el === el);
    if (!pose) throw fail('invalid-input', `标准机位表缺少固定对照 (az=${az}, el=${el})`);
    return pose.photoId;
  });
  const fixed = fixedIds.map((photoId) => {
    const pose = poses[poseIndex.get(photoId)];
    return { photoId, az: pose.az, el: pose.el };
  });

  const cost = {
    work: 0, shapeTests: 0, pointInserts: 0, planeInserts: 0,
    cornerEvals: 0, candidatePoseEvals: 0, partPoseEvals: 0, triplesEvaluated: 0,
  };

  // ── 1. 候选筛选：只留物理有效、几何认识的 round 整格替换 ────────────────────
  const skipped = [];
  const targets = [];
  const seenCandIds = new Set();
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!isPlainObject(cand)) throw fail('invalid-input', `candidates[${i}] 必须是对象`);
    if (!isId(cand.id)) throw fail('invalid-input', `candidates[${i}].id 必须是非空字符串`);
    if (seenCandIds.has(cand.id)) throw fail('invalid-input', `候选 id 重复: ${cand.id}`);
    seenCandIds.add(cand.id);
    if (cand.kind !== 'round') {
      throw fail('invalid-input', `候选 ${cand.id} 的 kind 必须是 'round'（收到 ${String(cand.kind)}）`);
    }
    checkModel(cand.model, `候选 ${cand.id}.model`);
    const physical = cand.physical;
    if (!isPlainObject(physical) || physical.valid !== true) {
      const reasons = Array.isArray(physical?.reasons)
        ? physical.reasons.filter((r) => typeof r === 'string' && r.trim()).slice(0, 4) : [];
      skipped.push({
        id: cand.id,
        reason: 'physical-invalid',
        detail: reasons.length ? reasons.join('; ') : 'physical.valid !== true',
      });
      continue;
    }
    let sub;
    try {
      sub = roundSubstitution({ model, candidate: cand, catalog, grid });
    } catch (err) {
      if (err?.code === 'invalid-input' || err?.code === 'undeclared-change' || err?.code === 'budget-exceeded') throw err;
      throw fail('invalid-geometry', `候选 ${cand.id}: ${err?.message ?? '几何非法'}`);
    }
    if (sub.error) {
      skipped.push({ id: cand.id, reason: sub.error, detail: sub.detail ?? '' });
      continue;
    }
    targets.push({ candidate: cand, cells: sub.cells, removedIds: sub.removedIds });
  }

  const baseDiagnostics = {
    mode: 'predicted-geometry-only',
    readPhotoPixels: false,
    usedHistoricalScores: false,
    poseCount: POSE_COUNT,
    poseCandidates: poses.length,
    predictionResolution: PREDICT_SIZE,
    resolutionNote: '320 与 1280 共用同一批机位；选择只在 1280 上预测，320 不保证同样可测',
    selectionOrder: [...SELECTION_ORDER],
    skipped,
    constraints: {
      noncollinearCos: NONCOLLINEAR_COS,
      minGapPx: MIN_GAP_PX,
      minPointsPerPose: MIN_POINTS,
      gapAxis: GAP_AXIS,
      innerAxis: INNER_AXIS,
      circleRadius: CIRCLE_R,
      squareCornerRadius: round4(SQUARE_CORNER_R),
      partSurfaceMinPx2: MIN_PART_SURFACE_PX2,
      partSurfaceMinSamples: MIN_PART_SAMPLES,
      selectedPosesPairwiseNoncollinear: true,
    },
    limitations: [
      '预测不是支持率：只看模型可见几何，不读照片像素，也不预测真实对比度 / 光照 / 噪声；'
        + '「可测」只说明几何上有差异可看，21-A 仍可能给出 silhouette-mismatch / weak-evidence',
      '圆件按标称内切圆柱 r=0.5、方板按整格名义盒，均与实物有约 4-6% 差异（方向已在 21-A 论证）',
      '顶点凸点不参与；透明件在几何上仍按实体遮挡（保守，宁可少报可见）',
      '角隙宽度门槛沿用 21-A 的 4.5 px，但按题面在 1280 像素上计：同一物理角在 1280 上像素更多，'
        + '所以角向要求并不比 21-A 在低分辨率照片上更严；这是题面指定的预测分辨率，不是放宽物理条件',
      '320 与 1280 共用机位，但 320 下角隙只有约 1/4 宽、可见表面约 1/16 面积：'
        + '在 1280 上「可能可测」不保证 320 也可测（diagnostics.resolution.at320）',
      '可见表面只算几何可见面积门槛，不判断真实颜色、不恢复色号、不解决透明件歧义（那是 21-B）',
    ],
  };

  if (!targets.length) {
    const reason = candidates.length === 0 ? 'no-round-candidates' : 'no-qualified-round-candidates';
    return {
      fixed: [],
      planned: [],
      diagnostics: {
        ...baseDiagnostics,
        applicable: false,
        fixed: [],
        reason,
        note: reason === 'no-round-candidates'
          ? '输入没有任何圆板候选：两个数组都为空，本任务不适用'
          : '输入候选里没有物理有效且可识别的圆板整格替换：两个数组都为空并逐条列出原因',
        counts: { input: candidates.length, qualified: 0, skipped: skipped.length },
        cost,
      },
    };
  }

  // ── 2. 基线模型实体 + 每机位一台相机 ────────────────────────────────────────
  const baseShapes = buildShapes(model.parts, catalog);
  const pointIndex = buildPointIndex(baseShapes, cost);
  const cameras = new Map();
  const planeIndexes = new Map();
  const poseCamera = (photoId) => {
    if (!cameras.has(photoId)) cameras.set(photoId, cameraFor(grid, poses[poseIndex.get(photoId)], PREDICT_SIZE));
    return cameras.get(photoId);
  };
  const posePlane = (photoId) => {
    if (!planeIndexes.has(photoId)) {
      planeIndexes.set(photoId, buildPlaneIndex(poseCamera(photoId).cam, baseShapes, cost));
    }
    return planeIndexes.get(photoId);
  };
  // 机位视线方向（归一化）与两两独立性：与真实相机 `cam.dir` 完全同源。
  for (let i = 0; i < poses.length; i++) poseDirs[i] = poseCamera(poses[i].photoId).dir;
  const independent = new Uint8Array(poses.length * poses.length);
  for (let i = 0; i < poses.length; i++) {
    for (let j = i + 1; j < poses.length; j++) {
      if (absDot(poseDirs[i], poseDirs[j]) <= NONCOLLINEAR_COS + EPS) {
        independent[i * poses.length + j] = 1;
        independent[j * poses.length + i] = 1;
      }
    }
  }

  const beforeCtx = (photoId) => ({
    pointIndex,
    planeIndex: posePlane(photoId),
    shapes: baseShapes,
    cam: poseCamera(photoId).cam,
    exclude: null,
    extra: null,
  });

  // ── 3. 预计算 候选 × 机位（角隙可测）与 件 × 机位（可见表面）───────────────
  const predictions = { candidates: [], parts: [], poses: poseDirs };
  const details = [];
  let measurablePairs = 0;
  let collinearPairsRejected = 0;
  for (const target of targets) {
    const { candidate, cells, removedIds } = target;
    // 圆板假设：基线实体扣掉被拆方板，再加上该候选新增的圆柱。
    const addedShapes = buildShapes(candidate.model.parts, catalog)
      .filter((shape) => candidate.addedIds.includes(shape.partId));
    const afterBase = {
      pointIndex,
      shapes: baseShapes,
      exclude: new Set(removedIds),
      extra: addedShapes,
    };
    const measured = new Uint8Array(poses.length);
    const gapPxSums = new Int32Array(poses.length);
    const skipTotals = emptySkips();
    const measurablePoses = [];
    for (let pi = 0; pi < poses.length; pi++) {
      const photoId = poses[pi].photoId;
      const camera = poseCamera(photoId);
      cost.candidatePoseEvals++;
      const afterCtx = { ...afterBase, planeIndex: posePlane(photoId), cam: camera.cam };
      const result = measureCorners({ cells, before: beforeCtx(photoId), afterCtx, camera, cost });
      for (const key of SKIP_KEYS) skipTotals[key] += result.skipped[key];
      if (result.measured >= MIN_POINTS) {
        measured[pi] = result.measured;
        gapPxSums[pi] = Math.round(result.gapPxSum);
        measurablePoses.push(photoId);
        measurablePairs++;
      }
      if (cost.work > MAX_WORK) throw fail('budget-exceeded', `几何预测工作量超过 ${MAX_WORK}`);
    }
    const mask = new Uint32Array(WORDS);
    for (let pi = 0; pi < poses.length; pi++) {
      if (measured[pi] > 0) mask[pi >>> 5] |= (1 << (pi & 31)) >>> 0;
    }
    const partners = new Uint32Array(poses.length * WORDS);
    for (let i = 0; i < poses.length; i++) {
      if (!measured[i]) continue;
      for (let j = 0; j < poses.length; j++) {
        if (i === j || !measured[j]) continue;
        if (!independent[i * poses.length + j]) { if (i < j) collinearPairsRejected++; continue; }
        partners[i * WORDS + (j >>> 5)] |= (1 << (j & 31)) >>> 0;
      }
    }
    predictions.candidates.push({
      id: candidate.id, mask, partners, measured, gapPxSums, measurablePoses,
    });

    // 逐件：该候选新增的每颗圆板
    const partRows = [];
    for (const cell of cells) {
      const visible = new Uint16Array(poses.length);
      const area = new Float64Array(poses.length);
      let posesWithEnough = 0;
      for (let pi = 0; pi < poses.length; pi++) {
        const photoId = poses[pi].photoId;
        const camera = poseCamera(photoId);
        cost.partPoseEvals++;
        const afterCtx = {
          pointIndex,
          planeIndex: posePlane(photoId),
          shapes: baseShapes,
          cam: camera.cam,
          exclude: new Set(removedIds),
          extra: addedShapes,
        };
        const surf = measurePartSurface({ cell, partId: cell.partId, afterCtx, camera, cost });
        visible[pi] = surf.visible;
        area[pi] = surf.enough ? surf.areaPx : 0;
        if (surf.enough) posesWithEnough++;
        if (cost.work > MAX_WORK) throw fail('budget-exceeded', `几何预测工作量超过 ${MAX_WORK}`);
      }
      const partMask = new Uint32Array(WORDS);
      for (let pi = 0; pi < poses.length; pi++) if (area[pi] > 0) partMask[pi >>> 5] |= (1 << (pi & 31)) >>> 0;
      const partPartners = new Uint32Array(poses.length * WORDS);
      for (let i = 0; i < poses.length; i++) {
        if (!area[i]) continue;
        for (let j = 0; j < poses.length; j++) {
          if (i === j || !area[j]) continue;
          if (!independent[i * poses.length + j]) continue;
          partPartners[i * WORDS + (j >>> 5)] |= (1 << (j & 31)) >>> 0;
        }
      }
      const row = {
        candidateId: candidate.id,
        id: cell.partId,
        mask: partMask,
        partners: partPartners,
        visible,
        area,
      };
      predictions.parts.push(row);
      partRows.push({
        id: cell.partId,
        cell: [cell.x, cell.y, cell.z],
        visiblePoses: poses.filter((_, pi) => area[pi] > 0).map((p) => p.photoId),
        posesWithEnoughSurface: posesWithEnough,
      });
    }
    details.push({
      id: candidate.id,
      cells: cells.map((c) => ({ id: c.partId, at: [c.x, c.y, c.z] })),
      measurablePoses,
      measuredSamples: measurablePoses.map((photoId) => ({
        photoId,
        samples: measured[poseIndex.get(photoId)],
        gapPxSum: gapPxSums[poseIndex.get(photoId)],
      })),
      skippedCorners: skipTotals,
      parts: partRows,
    });
  }

  // ── 4. 没有任何可测目标：明确退回固定三张 ──────────────────────────────────
  if (measurablePairs === 0) {
    return {
      fixed,
      planned: fixed.map((p) => ({ ...p })),
      diagnostics: {
        ...baseDiagnostics,
        applicable: true,
        fixed,
        reason: 'fallback-fixed:no-measurable-target',
        note: '没有任何圆板候选在任何机位上按几何可能被测到：明确退回固定三张，不做假推荐',
        counts: {
          input: candidates.length, qualified: targets.length, skipped: skipped.length,
          measurableCandidatePosePairs: 0,
        },
        candidates: details,
        cost,
      },
    };
  }

  // ── 5. 穷举 C(72,3)，严格字典序最大化 ──────────────────────────────────────
  const scoreFixed = evaluateTriple(
    predictions, poseIndex.get(fixedIds[0]), poseIndex.get(fixedIds[1]), poseIndex.get(fixedIds[2]),
  );
  let best = null;
  let bestIds = null;
  let bestTriple = null;
  const M = poses.length;
  for (let a = 0; a < M - 2; a++) {
    for (let b = a + 1; b < M - 1; b++) {
      if (!independent[a * M + b]) continue;
      for (let c = b + 1; c < M; c++) {
        if (!independent[a * M + c] || !independent[b * M + c]) continue;
        cost.triplesEvaluated++;
        const score = evaluateTriple(predictions, a, b, c);
        if (best !== null && score.candidateTwoView < best.candidateTwoView) continue;
        const ids = [poses[a].photoId, poses[b].photoId, poses[c].photoId];
        if (best === null || compareScore(score, best, ids, bestIds) > 0) {
          best = score;
          bestIds = ids;
          bestTriple = [a, b, c];
        }
      }
    }
  }
  if (!best) throw fail('invalid-geometry', '没有任何两两非共线的三机位组合（机位表异常）');

  const plannedPositions = bestTriple.map((i) => {
    const pose = poses[i];
    const camera = poseCamera(pose.photoId);
    const measuredCandidates = predictions.candidates
      .filter((cand) => hasBit(cand.mask, i))
      .map((cand) => cand.id);
    const visibleParts = predictions.parts.filter((part) => hasBit(part.mask, i)).length;
    // 画面占据：模型实体投影包围盒占画幅的比例（只作合理性报告，不做筛选）。
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const shape of baseShapes) {
      const [lo, hi] = shapeBounds(shape);
      for (let k = 0; k < 8; k++) {
        const point = [
          k & 1 ? hi[0] : lo[0],
          k & 2 ? hi[1] : lo[1],
          k & 4 ? hi[2] : lo[2],
        ];
        const px = project(camera, point);
        if (px[0] < u0) u0 = px[0]; if (px[0] > u1) u1 = px[0];
        if (px[1] < v0) v0 = px[1]; if (px[1] > v1) v1 = px[1];
      }
    }
    const frame = Math.max(1, (camera.size - 1) * (camera.size - 1));
    const occupancy = Math.max(0, (u1 - u0) * (v1 - v0)) / frame;
    const gapSamples = predictions.candidates.reduce(
      (sum, cand) => sum + (hasBit(cand.mask, i) ? cand.measured[i] : 0), 0,
    );
    const gapPxSum = predictions.candidates.reduce(
      (sum, cand) => sum + (hasBit(cand.mask, i) ? cand.gapPxSums[i] : 0), 0,
    );
    return {
      photoId: pose.photoId,
      az: pose.az,
      el: pose.el,
      dir: camera.dir.map((v) => round4(v)),
      occupancy: round4(occupancy),
      predictedMeasurableCandidates: measuredCandidates,
      predictedVisibleParts: visibleParts,
      predictedGapSamples: gapSamples,
      predictedGapPxSum: gapPxSum,
      contributes: measuredCandidates.length > 0 || visibleParts > 0,
    };
  });

  const planned = bestTriple.map((i) => {
    const pose = poses[i];
    return { photoId: pose.photoId, az: pose.az, el: pose.el };
  });

  // 320 只是同一批机位的线性折算说明：不重算 320 角隙 / 面积，也不宣称 320 同样可测。
  const scaleGap = (ALT_SIZE - 1) / (PREDICT_SIZE - 1);
  const at320 = {
    note: '320 与 1280 共用同一批机位；角隙宽度按 320/1280 线性折算为约 1/4、可见面积约 1/16，'
      + '本模块不重算 320 取样，因此不宣称 320 下同样可测（可能全部低于门槛）',
    scaleGap: round4(scaleGap),
    scaleArea: round4(scaleGap * scaleGap),
    gapWidthThresholdPx: MIN_GAP_PX,
    partSurfaceThresholdPx2: MIN_PART_SURFACE_PX2,
    predictedMeasurableCandidatesAt320: null,
  };

  const delta = {};
  for (const key of SELECTION_ORDER) {
    if (key === 'lexicographic') continue;
    delta[key] = best[key] - scoreFixed[key];
  }

  const witnessPairs = [];
  for (const cand of predictions.candidates) {
    const found = [];
    for (const i of bestTriple) {
      if (!hasBit(cand.mask, i)) continue;
      for (const j of bestTriple) {
        if (j <= i) continue;
        if (!hasBit(cand.mask, j)) continue;
        if (absDot(poseDirs[i], poseDirs[j]) <= NONCOLLINEAR_COS + EPS) {
          found.push({ pair: [poses[i].photoId, poses[j].photoId], absDot: round4(absDot(poseDirs[i], poseDirs[j])) });
        }
      }
    }
    if (found.length) witnessPairs.push({ candidateId: cand.id, witnesses: found });
  }

  return {
    fixed,
    planned,
    diagnostics: {
      ...baseDiagnostics,
      applicable: true,
      fixed,
      reason: 'planned-by-exhaustive-geometry',
      counts: {
        input: candidates.length,
        qualified: targets.length,
        skipped: skipped.length,
        measurableCandidatePosePairs: measurablePairs,
        collinearCandidatePosePairsRejected: collinearPairsRejected,
        triplesEvaluated: cost.triplesEvaluated,
      },
      selection: {
        order: [...SELECTION_ORDER],
        values: best,
        fixedValues: scoreFixed,
        deltaVsFixed: delta,
        witnessPairs,
        rationale: `在 ${cost.triplesEvaluated} 个两两非共线的三机位组合里按字典序取最优：`
          + `候选非共线双视角可测 ${best.candidateTwoView}（固定对照 ${scoreFixed.candidateTwoView}）、`
          + `逐件颜色双视角覆盖 ${best.partTwoView}（固定 ${scoreFixed.partTwoView}）、`
          + `单视角覆盖 ${best.partOneView}（固定 ${scoreFixed.partOneView}）、`
          + `可归因角隙样本 ${best.gapSampleSum}（固定 ${scoreFixed.gapSampleSum}）`,
        note: '全部是几何预测值，不是实际照片支持率；supported/score 只能由 21-A/21-B 在真实照片上给出',
      },
      candidates: details,
      plannedPoses: plannedPositions,
      plannedPoseContribution: {
        poses: plannedPositions.length,
        measurableGeometry: plannedPositions.filter((p) => p.predictedMeasurableCandidates.length > 0).length,
        visibleSurface: plannedPositions.filter((p) => p.predictedVisibleParts > 0).length,
        withoutAnyPrediction: plannedPositions.filter((p) => !p.contributes).length,
        note: '这些只是预测：有贡献不代表照片里真的够清晰，无贡献也不证明机位无用（颜色 / 光照未知）',
      },
      resolution: {
        basis: PREDICT_SIZE,
        samePosesForAllResolutions: true,
        at320,
      },
      cost: {
        work: cost.work,
        shapeTests: cost.shapeTests,
        pointBucketInserts: cost.pointInserts,
        planeBucketInserts: cost.planeInserts,
        cornerEvaluations: cost.cornerEvals,
        candidatePoseEvaluations: cost.candidatePoseEvals,
        partPoseEvaluations: cost.partPoseEvals,
        triplesEvaluated: cost.triplesEvaluated,
        workLimit: MAX_WORK,
      },
    },
  };
}
