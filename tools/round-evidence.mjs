/**
 * @fileoverview Phase 21-A：**圆板 / 方板**的多视角反事实几何判别（只报告，不改模型）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 一个 `kind:'round'` 候选把**一块普通朝上平板**换成**逐格一颗 4073 圆板**（1–8 颗）。它问的是：
 * 真实照片能不能独立证实「这里是圆板、不是方板」。返回
 * `{ supported, score, reason, evidence, views[] }`：`evidence` 只放**真正正向支持**的照片 ID，
 * `views[]` 逐机位报告有效样本数、支持 / 反对数、以及每一类不可测原因。
 *
 * ── 反事实几何：只比较两种假设的差异区 ─────────────────────────────────────
 * 圆板与方板的**唯一**可辨几何差异是每格四角的「角隙」：方板（整格矩形）盖住它，圆板（内切圆）
 * 留空。整格标称外接盒**不是**圆实体：本模块显式给圆件建**圆柱**几何（格心 `x+0.5,z+0.5`，
 * 标称内切半径 `0.5`），绝不拿 `partBoxes` 的 1×1 名义盒当圆实体。
 *
 *  · 圆件圆柱半径取**标称内切圆** `0.5`：真实 4073 外径约 0.96 格（半径 ≈0.48），
 *    标称 0.5 是真实圆的一个**保守超集** —— 判「这里圆板留空」时不会比实物更乐观。
 *  · 方板角点取整格名义盒（角点半径 `√2/2 ≈0.707`）；真实 1×1 板外廓约 0.94 格（角 ≈0.665），
 *    所以取样点一律留在 `0.665` 以内（本模块取每轴 0.41 → 角半径 0.58），对实物方板仍**确实被盖住**。
 *  · 取样点因此离圆边界约 0.08 格、离方板实物角约 0.06 格：两侧都留余量，**不仿造高精度**。
 *  · 凸点（顶面 stud）不参与：所有取样点都在**板体中部高度** `(y+0.5)片`，凸点在板体之上；
 *    另外 `partBoxes` 对 4073 返回的就是无凸点的 1×1 名义盒，本模块也不用它判圆。
 *
 * 每格取 4 条对角（±x,±z），每条对角两个点：
 *   · **内点**（每轴 0.24 → 角半径 0.34）：两种假设都是实体，理论上必然是前景 —— 用作**局部配准对照**；
 *   · **角隙点**（每轴 0.41 → 角半径 0.58）：只在方板占据、圆板留空 —— 这是唯一的判别点。
 * 读数因此是「同一像素邻域里一条**局部连续轮廓**的边界位置」：圆板边界在 0.5，方板边界在 0.707，
 * 角隙点的前景 / 背景就是二者之差，可逐点解释，而不是「四角颜色像不像」。
 *
 * ── 必须处理的遮挡与填充（否则会把它们误当「背景空隙」）──────────────────────
 * 取样点的可见性一律由**两侧完整模型的真实几何**判定（不是整格占据、也不是单件盒）：
 *  · `覆盖(模型, 点, dir)` = 点落在实体内部 ∨ 沿 +dir（朝相机）撞到实体 ∨ 沿 −dir（背离相机）撞到实体。
 *    后一项正是「**后方填充**」：紧邻下层板、后方结构在照片里同样把像素填成前景，圆板的角隙就
 *    看不出背景差 —— 这类点一律**不计**（不是反证，只是不可测）。
 *  · 完整模型保留件按 `partBoxes`（含多盒分解、小数边界、越界盒、`occupies:false` 跳过）参与遮挡：
 *    **前方遮挡**使角隙点不可见。
 *  · **相邻圆板互挡**：圆件按圆柱求交，相邻圆板的柱面在掠射视线下真的会挡住角隙取样点的
 *    朝相机射线 —— 这也算不可测（用 `partBoxes` 名义盒会把这种情况判得更保守，但圆柱是真实几何）。
 *
 * ── 为什么可测角隙本来就很少（几何事实，不是调门槛）────────────────────────
 * 角隙是**厚板体**上被圆切掉的一小块角（径向深度只有 `0.207` 格）。它只有在「视线与这条角的
 * 外法线足够接近垂直」时才在掩膜上真的露出背景：只要视线斜着切进板体，板体自身就在角隙像素
 * 后面，照片那里本来就是前景（`0.58·sqrt(1−cos²ψ) > 0.5` 即 ψ ≳ 60° 才可能露背景）。
 * 于是：
 *   · 正对相机的角被压到 1–2 像素（`gap-too-thin`）；
 *   · 掠射角能看见，却常被**相邻圆板的柱面**或紧邻下层填死（`occluded`）；
 *   · 一块 2×4 板上通常只有 2 个角同时满足「掠射 + 无遮挡」。
 * 这不是判据偏保守，而是「只看掩膜、不看颜色」时圆板与方板的**真实可辨窗口**就这么窄；
 * 本模块把窗口算清楚（逐角逐机位的 `gapPixels`）后如实报告，不靠放宽像素门槛凑正例。
 *
 * ── 对照（防整体错位 / 全背景 / 无对照误报）───────────────────────────────
 * 每个机位都要先过两道**对照**，否则该机位判 `unusable`，它的「背景」读数**不进结论**：
 *  1. `mask-coverage`：模型投影包围盒内的前景像素比例低于 `MIN_MASK_COVERAGE` → 照片几乎是空的
 *     （`background-only`）。
 *  2. `controls`：邻近**不变实体**（两模型几何完全相同、且在改动区 `CONTROL_REACH` 格内的保留件）
 *     的**角上成对探针**：内侧（名义盒向内 `0.2` 格）必须前景，外侧（沿同一对角再向外 `0.2` 格）
 *     必须背景。只有两者都未被任一模型覆盖 / 覆盖的**可归因**读数才计数；合格读数少于
 *     `MIN_CONTROLS`，或反例多于 `MAX_CONTROL_DISAGREE(=1)` → `control-missing`。
 *     取构件角而不是面中点：面外侧的像素几乎总被该件自身填成前景，只有角上的外侧真的落在
 *     轮廓之外 —— 那正是整体错位最容易暴露的位置（平移会把成片外侧探针变成前景）。
 *     允许 1 个反例：真实件外廓比目录名义盒小 4–6%，角上探针在名义盒内外各 0.2 格，
 *     个别探针可能独立读反；成片读反只可能来自错位 / 标定漂移 / 模型与照片不符。
 * 期望前景的点若读到背景即配准失败，绝不拿它当「圆板留空」。而「全前景 / 无纹理」方向不需要
 * 额外对照：角隙被填成前景只会成为**反证**，不会产生假正例。
 *
 * ── 结论门槛 ────────────────────────────────────────────────────────────────
 *  1. **真实强反证一票否决**：任一机位在**严格可归因**的角隙取样点上读到明确前景（像素与本像素
 *     四邻全为前景），即「方板仍在」 → `silhouette-mismatch`。读数用对称的 5 像素一致性口径：
 *     前景、背景都要求像素 + 四邻同号，处在轮廓 / 抗锯齿上的像素一律 `null`（保守不判）。
 *     因此单个噪点翻转只会变成 `null`（`ambiguous`），不会被当成反证。
 *  2. **至少两个不同 `photoId`、非共线（归一化 |dot| ≤ 0.9）的机位各自独立支持**才算 `supported`；
 *     单机位 → `single-view-evidence`，都共线 → `collinear-views`。
 *  3. 单视角内需 `measured ≥ MIN_POINTS(=2)`、`support ≥ MIN_POINTS` 且严格过半才算该机位支持；
 *     量不足 → `weak`；一个点都测不了 → `unusable`，`reason` 给出主因（`gap-too-thin` /
 *     `occluded` / `inner-hidden` / `unregistered` / `ambiguous` / `not-covered`）。
 *  4. 全部机位都测不了时按主因给 `low-resolution`（都太窄）/ `invisible-change`（遮挡 / 填充）/
 *     `no-controlled-background`（全背景或缺对照）/ `weak-evidence`。
 *
 * ── 诊断输出（`views[]`，每个可用机位一条，顺序同 `grid.colorViews`）──────────────
 * `{ photoId, dir, state, reason, measured, support, contra, skipped{...}, controls{ok,bad}, coverage }`
 *  · `state` ∈ `supports` | `contradicts` | `weak` | `unusable`（合同词表）；
 *  · `measured = support + contra`（真正可归因的角隙样本数）；
 *  · `skipped` 逐类计数：`gapTooThin`（像面上太窄）/ `occluded`（前方遮挡、后方填充、相邻圆板互挡）/
 *    `notCovered`（方板假设下这里也不是实体，不是差异区）/ `innerHidden`（内点被挡住）/
 *    `ambiguous`（落在轮廓上）/ `unregistered`（内点读到背景 = 局部配准失败）；
 *  · `coverage` 是模型投影包围盒内的前景占比，`controls` 是不变实体对照的合格 / 反例数。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：不改入参、不读文件、无随机、无全局可变状态，结果确定且可 JSON 序列化。
 *  · 只看像素与真实几何：不读模型名 / 候选 id / 照片名 / 置信度 / 真值，不按件号或机位名特化。
 *    `photoId` 必须是 `grid.colorViews` 里真实存在的字符串；没有 id 的视角直接跳过（不自造 id，
 *    也不拿 `az` / `el` 推断方向以外的任何信息）。
 *  · `candidate.physical.valid !== true` 先拒（不合格物理不得作照片支持）；声明外任何几何改动
 *    一律 `undeclared-change`；透明件（目录 `alpha<1` 或 `Trans*`）、查不到颜色、非整格、非普通平板、
 *    非 4073 逐格替换，都不放行。
 *  · 开销有上限：机位 ≤ 8、改动格 ≤ 8、单侧实体形状 ≤ 20000、桶格 ≤ 400000、插入 ≤ 600000、
 *    射线步 + 形状测试 + 像素取样总工作量 ≤ 300000；越界即 `budget-exceeded`，不截断式假通过。
 *  · `score` 是与结论同向的**序数**分数（最弱支持视角的样本数 + 有效视角广度），不是校准概率；
 *    不承诺亚像素精度，也不用分数掩盖门槛。
 */
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';

// ── 判据与预算（全部是硬上限，保证开销可控且结果确定）──────────────────────────
const MAX_VIEWS = 8;                 // 参与测量的已标定视角数上限
const MAX_CELLS = 8;                 // 候选声称的圆板格数上限（1–8 颗 4073）
const MAX_CHANGE_PARTS = 16;         // 一次候选里被改动的件数上限
const ROUND_MAX_CELLS = 8;           // 与题面「1–8 颗」一致
const NONCOLLINEAR_COS = 0.9;        // 两条视线归一化 |dot| ≤ 它才算「非共线」
const MIN_POINTS = 2;                // 一个视角至少这么多可归因角隙样本才算独立支持（见下方说明）
const MIN_GAP_PX = 4.5;              // 角隙在像面上的最小展宽（低于它该机位分辨不了圆/方之差）
const GAP_AXIS = 0.41;               // 角隙取样点每轴偏移（格）：角半径 0.58
const INNER_AXIS = 0.24;             // 内点（局部配准对照）每轴偏移：角半径 0.34
const NOMINAL_CIRCLE_R = 0.5;        // 圆件标称内切半径（真实 4073 ≈0.48，标称是保守超集）
const SQUARE_CORNER_R = Math.SQRT2 / 2;   // 名义整格方板的角半径（真实 1×1 板 ≈0.665）
const MIN_CONTROLS = 3;              // 一个视角至少这么多可归因的「不变实体」对照读数
const MAX_CONTROL_DISAGREE = 1;      // 允许的对照反例上限（见 measureControls 的说明）
const MAX_CONTROL_POINTS = 24;       // 单视角对照取样点上限
const CONTROL_REACH = 3.0;           // 对照件与改动区的最大切比雪夫距离（格）
const CONTROL_INSET = 0.2;           // 正面 / 反面控制点距实体表面的偏移（格）
const CONTROL_CORNERS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];   // 四个水平角（成对内侧 / 外侧探针）
const MIN_MASK_COVERAGE = 0.06;      // 模型投影包围盒内的最少前景占比（防「全背景」）
const MAX_SOLID_SHAPES = 20000;      // 单侧完整模型的实体形状上限
const MAX_BUCKET_CELLS = 400000;     // 空间桶格子数上限
const MAX_SOLID_INSERTS = 600000;    // 形状 → 桶的插入总数上限
const WORK_BUDGET = 300000;          // 射线步 + 形状测试 + 像素取样总工作量上限
const EPS = 1e-9;
const CORNERS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const SKIP_KEYS = ['gapTooThin', 'occluded', 'notCovered', 'innerHidden', 'ambiguous', 'unregistered'];
// 注：`MIN_POINTS = 2` 不是降低门槛 —— 一个角隙读数本身已经是「严格可归因、未遮挡、留足余量」的
// 单次轮廓判决；要求**同一视角内 2 个不同角**、且**两个非共线机位**（合计 ≥4 个角）一致，
// 再加上每视角 ≥3 个不变实体对照点与覆盖率对照，才判 supported。门槛再提高会让 1–2 颗圆板
// 这种小改动永远不可证（真实建模里可测角隙本来就只出现在轮廓边缘的掠射方向）。

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round4 = (v) => Math.round(clamp01(v) * 1e4) / 1e4;
const cellKey = (x, y, z) => `${x},${y},${z}`;
const emptySkips = () => Object.fromEntries(SKIP_KEYS.map((k) => [k, 0]));

function fail(reason, views = [], evidence = []) {
  return { supported: false, reason, score: 0, evidence, views };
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
 * 必须逐字段一致；任何未声明的增删改都拒绝。返回 `{ removed, added, kept }` 或 `{ error }`。
 */
function declaredChange(model, candidate) {
  const after = candidate?.model;
  if (!Array.isArray(after?.parts) || !after.parts.length) return { error: 'invalid-input' };
  const removedIds = idList(candidate.removedIds);
  const addedIds = idList(candidate.addedIds);
  if (!removedIds || !addedIds) return { error: 'invalid-input' };
  const beforeMap = partIndex(model.parts);
  const afterMap = partIndex(after.parts);
  if (!beforeMap || !afterMap) return { error: 'invalid-input' };
  if (removedIds.size + addedIds.size > MAX_CHANGE_PARTS) return { error: 'budget-exceeded' };
  for (const id of removedIds) if (!beforeMap.has(id)) return { error: 'invalid-input' };
  for (const id of addedIds) if (!afterMap.has(id)) return { error: 'invalid-input' };

  const kept = [];
  for (const [id, part] of beforeMap) {
    const other = afterMap.get(id);
    if (removedIds.has(id)) {
      if (other && !addedIds.has(id)) return { error: 'undeclared-change' };
      continue;
    }
    if (!other || geomKey(part) !== geomKey(other)) return { error: 'undeclared-change' };
    kept.push(part);
  }
  for (const id of afterMap.keys()) {
    if (addedIds.has(id) || beforeMap.has(id)) continue;
    return { error: 'undeclared-change' };
  }
  return {
    removed: [...removedIds].map((id) => beforeMap.get(id)),
    added: [...addedIds].map((id) => afterMap.get(id)),
    kept,
  };
}

/**
 * 颜色语义：透明 / 半透明件（目录 `alpha<1`，或色名 `Trans*` / `透明`）的实体在照片掩膜里
 * 无法与背景区分，一律拒绝猜测；目录里查不到这件颜色也不放行。返回拒因或 `null`。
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

// ───────────────────────── 当格替身识别（方板格 / 圆板格）─────────────────────────

const rotOk = (rot) => Number.isFinite(Number(rot)) && Math.abs(Number(rot) / 90 - Math.round(Number(rot) / 90)) <= 1e-6;

/**
 * 普通朝上平板（被拆掉的方板）：单盒、整数落位、90° 整数倍旋转、无 SNOT / 挂载 / 子装配、
 * 目录不外声明多盒（`needsExactBoxCheck` 之外的自定义 `boxes` 也排除）。返回
 * `{ cells:Set, list:[[x,y,z]], y0, y1 }` 或 `null`（= 不是普通整格平板，安全拒绝）。
 */
function plainPlateCells(parts, catalog, grid) {
  const cells = new Set();
  const list = [];
  let y0 = null;
  let y1 = null;
  for (const part of parts) {
    if (!part || typeof part.part !== 'string') return null;
    const def = catalog.parts[part.part];
    if (!def || def.kind !== 'plate') return null;
    if (Number(def.h) !== 1 || def.occupies === false) return null;
    if (Array.isArray(def.boxes) && def.boxes.length) return null;
    if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
    if (part.up !== undefined && part.up !== '+y') return null;
    if (part.snot || part.mount || part.subassembly || part.pose) return null;
    if (!rotOk(part.rot ?? 0)) return null;
    if (!Number.isFinite(Number(part.color))) return null;
    let boxes;
    try {
      boxes = partBoxes(part, def);
    } catch {
      return null;
    }
    if (!Array.isArray(boxes) || boxes.length !== 1) return null;
    const b = boxes[0];
    const v = [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1];
    if (!v.every(Number.isFinite)) return null;
    if (!v.every((n) => Math.abs(n - Math.round(n)) <= 1e-6)) return null;
    if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) return null;
    const [x0, x1, by0, by1, z0, z1] = v.map(Math.round);
    if (x0 < 0 || z0 < 0 || by0 < 0 || x1 > grid.xStuds || z1 > grid.zStuds || by1 > grid.yPlates) return null;
    if (y0 === null) { y0 = by0; y1 = by1; }
    else if (by0 !== y0 || by1 !== y1) return null;   // 多件替换必须同一层，才能逐格对照
    for (let y = by0; y < by1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) {
          const key = cellKey(x, y, z);
          if (cells.has(key)) return null;           // 两块方板叠在同一格：不是逐格替换
          cells.add(key);
          list.push([x, y, z]);
        }
      }
    }
  }
  if (!cells.size) return null;
  return { cells, list, y0, y1 };
}

/** 圆板替身：目录 `kind:'round'`、单格 1×1、h=1（4073 及其同形圆件）、整格朝上落位。 */
function roundUnitCell(part, catalog) {
  if (!part || typeof part.part !== 'string') return null;
  const def = catalog.parts[part.part];
  if (!def || def.kind !== 'round' || def.occupies === false) return null;
  if (!Array.isArray(def.size) || def.size.length !== 2 || def.size[0] !== 1 || def.size[1] !== 1) return null;
  if (Number(def.h) !== 1) return null;
  if (Array.isArray(def.boxes) && def.boxes.length) return null;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
  if (part.up !== undefined && part.up !== '+y') return null;
  if (part.snot || part.mount || part.subassembly || part.pose) return null;
  if (!rotOk(part.rot ?? 0)) return null;
  return [part.at[0], part.at[1], part.at[2]];
}

// ───────────────────────── 真实多盒 / 圆柱实体与空间桶 ─────────────────────────

/** 方形落位的圆件（1×1 / 2×2 圆板…）：可用标称内切圆柱代替名义盒。 */
function squareRoundDef(def) {
  return Boolean(def) && def.kind === 'round' && def.occupies !== false && def.hollow !== true
    && Array.isArray(def.size) && def.size.length === 2 && def.size[0] === def.size[1]
    && Number.isFinite(Number(def.h)) && Number(def.h) > 0
    && !(Array.isArray(def.boxes) && def.boxes.length);
}

/**
 * 完整模型 → 真实实体形状 + 空间桶（整格桶只是**粗筛**，判定一律用精确形状）：
 *  · 普通件：`partBoxes`（保留小数边界、多盒分解、越界盒；`occupies:false` 不算实体）；
 *  · 方形落位的圆件：**圆柱**（格心 + 标称内切半径），绝不拿名义外接盒当圆实体；
 *  · 零体积盒跳过；反向 / 非有限盒 = 无效几何（安全拒绝）；
 *  · 桶范围 = 声明网格 ∪ 所有真实形状（含小数与越界部分），所以跨边界保留件照常参与遮挡。
 * 返回 `solids` 或 `{ error }`。
 */
function buildSolids(parts, catalog, grid) {
  const shapes = [];
  for (const part of parts) {
    if (!part || typeof part.part !== 'string') return { error: 'invalid-geometry' };
    const def = catalog.parts[part.part];
    if (!def) return { error: 'invalid-geometry' };
    if (def.occupies === false) continue;
    const at = Array.isArray(part.at) ? part.at : null;
    if (squareRoundDef(def) && at && at.length === 3 && at.every(Number.isInteger)
      && (part.up ?? '+y') === '+y' && rotOk(part.rot ?? 0) && !part.pose) {
      const s = Number(def.size[0]);
      const h = Number(def.h);
      shapes.push({
        kind: 'cyl',
        cx: at[0] + s / 2, cz: at[2] + s / 2, r: s / 2,
        y0: at[1] * PLATE, y1: (at[1] + h) * PLATE,
      });
      if (shapes.length > MAX_SOLID_SHAPES) return { error: 'budget-exceeded' };
      continue;
    }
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
      shapes.push({
        kind: 'box',
        lo: [b.x0, b.y0 * PLATE, b.z0], hi: [b.x1, b.y1 * PLATE, b.z1],
      });
      if (shapes.length > MAX_SOLID_SHAPES) return { error: 'budget-exceeded' };
    }
  }
  let x0 = 0, x1 = grid.xStuds, y0 = 0, y1 = grid.yPlates, z0 = 0, z1 = grid.zStuds;
  for (const s of shapes) {
    const [lo, hi] = shapeBounds(s);
    x0 = Math.min(x0, Math.floor(lo[0])); x1 = Math.max(x1, Math.ceil(hi[0]));
    y0 = Math.min(y0, Math.floor(lo[1] / PLATE)); y1 = Math.max(y1, Math.ceil(hi[1] / PLATE));
    z0 = Math.min(z0, Math.floor(lo[2])); z1 = Math.max(z1, Math.ceil(hi[2]));
  }
  const nx = x1 - x0, ny = y1 - y0, nz = z1 - z0;
  if (!(nx > 0 && ny > 0 && nz > 0)) return { error: 'invalid-geometry' };
  if (nx * ny * nz > MAX_BUCKET_CELLS) return { error: 'budget-exceeded' };
  const solids = { shapes, x0, x1, y0, y1, z0, z1, nx, ny, nz, buckets: new Map() };
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    const cx0 = Math.max(x0, Math.floor(lo[0])), cx1 = Math.min(x1, Math.ceil(hi[0]));
    const cy0 = Math.max(y0, Math.floor(lo[1] / PLATE)), cy1 = Math.min(y1, Math.ceil(hi[1] / PLATE));
    const cz0 = Math.max(z0, Math.floor(lo[2])), cz1 = Math.min(z1, Math.ceil(hi[2]));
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

function shapeBounds(shape) {
  if (shape.kind === 'box') return [shape.lo, shape.hi];
  return [[shape.cx - shape.r, shape.y0, shape.cz - shape.r], [shape.cx + shape.r, shape.y1, shape.cz + shape.r]];
}

const bucketKey = (solids, cx, cy, cz) => (cx - solids.x0) + (cy - solids.y0) * solids.nx
  + (cz - solids.z0) * solids.nx * solids.ny;

const inBucketBounds = (solids, cx, cy, cz) => cx >= solids.x0 && cx < solids.x1
  && cy >= solids.y0 && cy < solids.y1 && cz >= solids.z0 && cz < solids.z1;

/** 点是否落在某个真实实体形状内部（严格内部；桶粗筛 + 精确形状判定）。 */
function pointInSolids(solids, point, budget) {
  const cx = Math.floor(point[0]), cy = Math.floor(point[1] / PLATE), cz = Math.floor(point[2]);
  if (!inBucketBounds(solids, cx, cy, cz)) return false;
  const list = solids.buckets.get(bucketKey(solids, cx, cy, cz));
  if (!list) return false;
  for (const i of list) {
    budget.work += 1;
    const s = solids.shapes[i];
    if (s.kind === 'box') {
      if (point[0] > s.lo[0] && point[0] < s.hi[0] && point[1] > s.lo[1] && point[1] < s.hi[1]
        && point[2] > s.lo[2] && point[2] < s.hi[2]) return true;
    } else if (point[1] > s.y0 && point[1] < s.y1) {
      const dx = point[0] - s.cx, dz = point[2] - s.cz;
      if (dx * dx + dz * dz < s.r * s.r) return true;
    }
  }
  return false;
}

/** 射线与轴对齐盒的精确求交（只认前方 t > 0 的交点）。 */
function slabHit(origin, dir, s) {
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    const lo = s.lo[i], hi = s.hi[i];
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

/** 射线与**竖直圆柱**（圆件的真实几何）求交（只认前方 t > 0 的交点）。 */
function cylinderHit(origin, dir, s, budget) {
  const oy = origin[1];
  const dy = dir[1];
  // y 轴方向的区间
  let ty0 = 0, ty1 = Infinity;
  if (Math.abs(dy) < 1e-12) {
    if (oy < s.y0 || oy > s.y1) return false;
  } else {
    const a = (s.y0 - oy) / dy, b = (s.y1 - oy) / dy;
    ty0 = Math.min(a, b); ty1 = Math.max(a, b);
  }
  const ox = origin[0] - s.cx, oz = origin[2] - s.cz;
  const dx = dir[0], dz = dir[2];
  const A = dx * dx + dz * dz;
  if (A < 1e-12) {
    // 竖直射线：只看横向是否在圆内
    budget.work += 1;
    if (ox * ox + oz * oz > s.r * s.r) return false;
    return ty1 > 0 && Math.max(ty0, 0) <= ty1;
  }
  const B = 2 * (ox * dx + oz * dz);
  const C = ox * ox + oz * oz - s.r * s.r;
  const disc = B * B - 4 * A * C;
  budget.work += 1;
  if (disc < 0) return false;
  const root = Math.sqrt(disc);
  const t0 = (-B - root) / (2 * A), t1 = (-B + root) / (2 * A);
  const enter = Math.max(t0, ty0), exit = Math.min(t1, ty1);
  return exit > 0 && enter <= exit;
}

/**
 * 沿 `dir` 从 `start` 出发是否撞到给定模型的真实实体。
 *
 * 用**精确体素步进（DDA）**遍历空间桶，而不是定步长采样：定步长在射线斜穿桶角时可能整个跳过
 * 一个桶（例如从桶 `x=4` 直接跳到 `y=-1`，而真实交点落在从没被采样过的 `(3,0,1)` 里），
 * 也会因为「起点在网格外、第一步就出界」而误判没撞到。桶只是粗筛，命中判定一律用精确形状。
 * 同一桶里的形状在同一条射线上只测一次，开销按桶数 + 形状测试计费。
 */
function rayHits(solids, start, dir, budget) {
  const lo = [solids.x0, solids.y0 * PLATE, solids.z0];
  const hi = [solids.x1, solids.y1 * PLATE, solids.z1];
  // 射线与「桶范围」求交，得到真正需要遍历的参数区间（起点可以在范围外）。
  let t0 = 0, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(dir[i]) < 1e-12) {
      if (start[i] < lo[i] - EPS || start[i] > hi[i] + EPS) return false;
      continue;
    }
    const a = (lo[i] - start[i]) / dir[i];
    const b = (hi[i] - start[i]) / dir[i];
    t0 = Math.max(t0, Math.min(a, b));
    t1 = Math.min(t1, Math.max(a, b));
    if (t0 > t1) return false;
  }
  const maxSteps = 3 * (solids.nx + solids.ny + solids.nz) + 8;
  const visited = new Set();
  let lastKey = -1;
  let t = t0;
  for (let k = 0; k <= maxSteps; k++) {
    const x = start[0] + dir[0] * t;
    const y = start[1] + dir[1] * t;
    const z = start[2] + dir[2] * t;
    const cx = Math.min(solids.x1 - 1, Math.max(solids.x0, Math.floor(x)));
    const cy = Math.min(solids.y1 - 1, Math.max(solids.y0, Math.floor(y / PLATE)));
    const cz = Math.min(solids.z1 - 1, Math.max(solids.z0, Math.floor(z)));
    const key = bucketKey(solids, cx, cy, cz);
    budget.work += 1;
    if (key !== lastKey) {
      lastKey = key;
      const list = solids.buckets.get(key);
      if (list) {
        for (const i of list) {
          if (visited.has(i)) continue;
          visited.add(i);
          const sh = solids.shapes[i];
          if (sh.kind === 'box') {
            if (slabHit(start, dir, sh)) return true;
          } else if (cylinderHit(start, dir, sh, budget)) return true;
        }
      }
    }
    // 下一处桶边界（三个轴里最近的那个），按 t 前进到它之后。
    let next = Infinity;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(dir[i]) < 1e-12) continue;
      const cell = i === 1 ? (start[1] + dir[1] * t) / PLATE : (start[i] + dir[i] * t);
      const boundary = dir[i] > 0 ? Math.floor(cell) + 1 : Math.ceil(cell) - 1;
      const target = i === 1 ? boundary * PLATE : boundary;
      const tt = (target - start[i]) / dir[i];
      if (tt > t + 1e-9) next = Math.min(next, tt);
    }
    if (!(next < Infinity)) return false;
    t = next + 1e-7;
    if (t > t1) return false;
  }
  return false;
}

/**
 * 该模型的实体是否**覆盖**这个像素：点落在实体内部，或沿朝相机 / 背离相机任一方向撞到实体。
 * 后两项分别对应「前方遮挡」与「后方填充（含紧邻下层）」——两者都会让照片像素成为前景，
 * 因此这样的取样点没有轮廓差，绝不能读成背景。
 */
function covered(solids, point, dir, budget) {
  if (pointInSolids(solids, point, budget)) return true;
  if (rayHits(solids, point, dir, budget)) return true;
  return rayHits(solids, point, [-dir[0], -dir[1], -dir[2]], budget);
}

// ───────────────────────── 像素取样（只取点，不做整图缓冲）─────────────────────────

/** 投影一个世界点；非有限返回 `null`。`projectVoxelToView` 必须用统一相机与真实透视。 */
function projectPoint(grid, view, point) {
  const [x, y] = grid.projectVoxelToView(point[0], point[1], point[2], view, (t) => t);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/**
 * 严格前景 / 背景读数：像素与四邻**同号**才算明确，否则 `null`（轮廓 / 抗锯齿 / 出界都不判）。
 * 对称口径保证「支持」和「反证」受到同等严格度，噪声单点翻转只会变成 `null`。
 */
function maskAt(view, x, y) {
  const { w, h, mask } = view;
  const px = Math.round(x), py = Math.round(y);
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
  const p = py * w + px;
  const here = mask[p] ? 1 : 0;
  for (const [dx, dy] of ORTHO) if ((mask[(py + dy) * w + px + dx] ? 1 : 0) !== here) return null;
  return here;
}

/** 模型投影包围盒内的前景像素占比（粗网格取样，用来识别「全背景」照片）。 */
function maskCoverage(grid, view, corners, budget) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const c of corners) {
    const p = projectPoint(grid, view, c);
    budget.work += 1;
    if (!p) return null;
    minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
    minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
  }
  const x0 = Math.max(0, Math.floor(minX)), x1 = Math.min(view.w - 1, Math.ceil(maxX));
  const y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(view.h - 1, Math.ceil(maxY));
  if (!(x1 > x0 && y1 > y0)) return null;
  const N = 32;
  let fg = 0, total = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const px = Math.round(x0 + ((i + 0.5) / N) * (x1 - x0));
      const py = Math.round(y0 + ((j + 0.5) / N) * (y1 - y0));
      budget.work += 1;
      total++;
      if (view.mask[py * view.w + px]) fg++;
    }
  }
  return total ? fg / total : null;
}

// ───────────────────────── 单视角测量 ─────────────────────────

/**
 * 对照：邻近**不变实体**（两模型几何完全相同、且在改动区 `CONTROL_REACH` 格内）的角上成对探针。
 * 内侧点两模型都预测前景、外侧点两模型都预测「这条像素上没有实体」，因此：
 *  · 内侧读到背景 → 照片里没有这个本该在的不变实体（错位 / 空照片 / 模型与照片不符）；
 *  · 外侧读到前景 → 照片在模型之外还有实体（错位 / 多出来的几何）。
 * 两类都与「这张照片与标定、与不变实体一致」矛盾，故该机位不作证。无法归因的点（被别的东西
 * 挡住、压在轮廓上）不计入分子也不计入分母。
 */
function measureControls({ grid, view, kept, catalog, changedCells, before, after, budget }) {
  const near = (x, z) => changedCells.some(([bx, , bz]) => Math.abs(x - bx) <= CONTROL_REACH && Math.abs(z - bz) <= CONTROL_REACH);
  let ok = 0, bad = 0, samples = 0;
  /**
   * 一条对照读数。`expectForeground` 时要求两模型都预测该像素被实体覆盖，否则要求两模型都预测
   * 该像素上没有任何实体 —— 无法归因（被别的东西挡住 / 压在轮廓上）的点直接不计，绝不当反例。
   */
  const read = (point, expectForeground) => {
    if (samples >= MAX_CONTROL_POINTS) return;
    const cov = covered(before, point, view.dir, budget) && covered(after, point, view.dir, budget);
    if (expectForeground ? !cov : cov) return;
    const projected = projectPoint(grid, view.raw, point);
    if (!projected) return;
    const m = maskAt(view.raw, projected[0], projected[1]);
    if (m === null) return;
    samples++;
    if ((m === 1) === expectForeground) ok++; else bad++;
  };
  for (const part of kept) {
    if (samples >= MAX_CONTROL_POINTS) break;
    const def = catalog.parts[part.part];
    if (!def || def.occupies === false) continue;
    let raw;
    try {
      raw = partBoxes(part, def);
    } catch {
      continue;
    }
    if (!Array.isArray(raw)) continue;
    for (const b of raw) {
      if (samples >= MAX_CONTROL_POINTS) break;
      const y = ((b.y0 + b.y1) / 2) * PLATE;
      const mx = (b.x0 + b.x1) / 2, mz = (b.z0 + b.z1) / 2;
      if (!near(mx, mz)) continue;
      const insetX = Math.max(0, (b.x1 - b.x0) / 2 - CONTROL_INSET);
      const insetZ = Math.max(0, (b.z1 - b.z0) / 2 - CONTROL_INSET);
      for (const [sx, sz] of CONTROL_CORNERS) {
        if (samples >= MAX_CONTROL_POINTS) break;
        // 角上成对探针：**内侧**必须前景（照片里确实有这个不变实体），**外侧**（沿同一对角再推
        // CONTROL_INSET）必须背景。取角而不是面中点：面外侧的像素几乎总被该件自身填成前景，
        // 只有构件角上的外侧真的落在轮廓之外 —— 也正是整体错位最容易暴露的位置。
        const halfX = (b.x1 - b.x0) / 2;
        const halfZ = (b.z1 - b.z0) / 2;
        if (!(2 * halfX > 2 * CONTROL_INSET - 0.05 && 2 * halfZ > 2 * CONTROL_INSET - 0.05)) continue;
        const inner = [mx + sx * insetX, y, mz + sz * insetZ];
        const outer = [mx + sx * (halfX + CONTROL_INSET), y, mz + sz * (halfZ + CONTROL_INSET)];
        read(inner, true);
        read(outer, false);
      }
    }
  }
  if (budget.work > WORK_BUDGET) return { ok, bad, samples, budget: true };
  return { ok, bad, samples, budget: false };
}

/**
 * 单个角在某个机位上的角隙可用宽度（像素）：标称圆边界（0.5）到方板名义角（0.707）**投影**后的距离。
 * 必须逐角逐机位算：同一个格对相机张开的角（掠射角）几乎不被压缩，正对相机的角会被压扁到
 * 1–2 像素 —— 后者本来就分不出圆 / 方，只该跳过这一个角，不能连带整格。
 */
function gapPixels(grid, view, cell, corner) {
  const cx = cell[0] + 0.5, cz = cell[2] + 0.5;
  const y = (cell[1] + 0.5) * PLATE;
  const ux = (corner[0] / Math.SQRT2), uz = (corner[1] / Math.SQRT2);
  const near = projectPoint(grid, view, [cx + ux * NOMINAL_CIRCLE_R, y, cz + uz * NOMINAL_CIRCLE_R]);
  const far = projectPoint(grid, view, [cx + ux * SQUARE_CORNER_R, y, cz + uz * SQUARE_CORNER_R]);
  if (!near || !far) return 0;
  return Math.hypot(far[0] - near[0], far[1] - near[1]);
}

function measureView({ grid, view, cells, before, after, kept, catalog, budget }) {
  const doc = {
    photoId: view.photoId,
    dir: view.dir.map((v) => Math.round(v * 1e4) / 1e4),
    state: 'unusable',
    reason: '',
    measured: 0,
    support: 0,
    contra: 0,
    skipped: emptySkips(),
    controls: { ok: 0, bad: 0 },
    coverage: null,
  };
  const boxCorners = solidCorners(before);
  const coverage = boxCorners ? maskCoverage(grid, view.raw, boxCorners, budget) : null;
  doc.coverage = coverage === null ? null : round4(coverage);
  if (coverage !== null && coverage < MIN_MASK_COVERAGE) {
    doc.reason = 'background-only';
    return doc;
  }
  // 先把「角隙在像面上够不够宽」判掉：这一条纯几何、与照片无关，先判能给出更准确的不可测原因
  // （分辨率不足 ≠ 配准失败），也避免在下限分辨率上白跑对照取样。
  const plan = [];
  for (const cell of cells) {
    for (const [sx, sz] of CORNERS) {
      if (gapPixels(grid, view.raw, cell, [sx, sz]) >= MIN_GAP_PX) plan.push({ cell, corner: [sx, sz] });
      else doc.skipped.gapTooThin++;
    }
  }
  if (!plan.length) { doc.reason = 'gap-too-thin'; return doc; }

  const control = measureControls({ grid, view, kept, catalog, changedCells: cells, before, after, budget });
  doc.controls = { ok: control.ok, bad: control.bad };
  if (control.budget) { doc.reason = 'budget'; return doc; }
  // 对照门槛：不变实体的内侧点必须前景、外侧点必须背景，且至少 MIN_CONTROLS 个可归因读数。
  // 允许极少数（≤ MAX_CONTROL_DISAGREE）反例：真实件外廓比目录名义盒小 4–6%，角上探针在
  // 名义盒内外各 0.2 格，个别探针可能因此独立地读反；但**成片**读反（≥2 个）只可能来自整体
  // 错位 / 标定漂移 / 模型与照片不符 —— 那种机位一律不作证。
  if (control.ok < MIN_CONTROLS || control.bad > MAX_CONTROL_DISAGREE) {
    doc.reason = 'control-missing';
    return doc;
  }
  if (budget.work > WORK_BUDGET) { doc.reason = 'budget'; return doc; }

  for (const { cell, corner } of plan) {
    const [sx, sz] = corner;
    const y = (cell[1] + 0.5) * PLATE;
    const cx = cell[0] + 0.5, cz = cell[2] + 0.5;
    const gap = [cx + sx * GAP_AXIS, y, cz + sz * GAP_AXIS];
    const inner = [cx + sx * INNER_AXIS, y, cz + sz * INNER_AXIS];
    // 方板假设下这里确实是实体（否则这个角隙不是「方板占据、圆板留空」的差异区）。
    if (!covered(before, gap, view.dir, budget)) { doc.skipped.notCovered++; continue; }
    // 后方填充 / 前方遮挡 / 相邻圆板互挡：圆板假设下这一像素也被别的东西填成前景 → 不可测。
    if (covered(after, gap, view.dir, budget)) { doc.skipped.occluded++; continue; }
    // 内点是局部配准对照：两模型都预测前景（同一件实体在这里）。
    if (!covered(after, inner, view.dir, budget) || !covered(before, inner, view.dir, budget)) {
      doc.skipped.innerHidden++;
      continue;
    }
    const pGap = projectPoint(grid, view.raw, gap);
    const pIn = projectPoint(grid, view.raw, inner);
    if (!pGap || !pIn) { doc.skipped.ambiguous++; continue; }
    const mGap = maskAt(view.raw, pGap[0], pGap[1]);
    const mIn = maskAt(view.raw, pIn[0], pIn[1]);
    if (mGap === null || mIn === null) { doc.skipped.ambiguous++; continue; }
    if (mIn !== 1) { doc.skipped.unregistered++; continue; }
    doc.measured++;
    if (mGap === 0) doc.support++;
    else doc.contra++;
    if (budget.work > WORK_BUDGET) { doc.reason = 'budget'; return doc; }
  }
  if (doc.contra > 0) { doc.state = 'contradicts'; doc.reason = 'corner-filled'; return doc; }
  if (doc.measured === 0) { doc.reason = dominantSkip(doc.skipped); return doc; }
  if (doc.support >= MIN_POINTS && doc.support * 2 >= doc.measured) {
    doc.state = 'supports';
    doc.reason = 'corner-empty';
    return doc;
  }
  doc.state = 'weak';
  doc.reason = 'too-few-supporting-samples';
  return doc;
}

/**
 * 一个点都测不了时的主要不可测原因（只作诊断文字，不参与结论）。
 * 「角隙太窄」优先级最低：它只是「这个机位分辨不了」，而遮挡 / 后方填充是**这个视角本来能看见、
 * 却被实体填死**，后者才是这条证据缺失的实质原因。若所有被跳过的角都是太窄，才报 `gap-too-thin`。
 */
const SKIP_PRECEDENCE = ['occluded', 'innerHidden', 'notCovered', 'unregistered', 'ambiguous', 'gapTooThin'];
const SKIP_NAMES = {
  gapTooThin: 'gap-too-thin',
  occluded: 'occluded',
  notCovered: 'not-covered',
  innerHidden: 'inner-hidden',
  ambiguous: 'ambiguous',
  unregistered: 'unregistered',
};

function dominantSkip(skipped) {
  for (const key of SKIP_PRECEDENCE) if (skipped[key] > 0) return SKIP_NAMES[key];
  return 'invisible-change';
}

/** 模型所有真实形状的包围盒 8 角（用于覆盖率对照）。 */
function solidCorners(solids) {
  if (!solids.shapes.length) return null;
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const s of solids.shapes) {
    const [a, b] = shapeBounds(s);
    for (let i = 0; i < 3; i++) {
      lo[i] = Math.min(lo[i], a[i]);
      hi[i] = Math.max(hi[i], b[i]);
    }
  }
  const out = [];
  for (let i = 0; i < 8; i++) {
    out.push([
      i & 1 ? hi[0] : lo[0],
      i & 2 ? hi[1] : lo[1],
      i & 4 ? hi[2] : lo[2],
    ]);
  }
  return out;
}

// ───────────────────────── 结论 ─────────────────────────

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

function conclude(results, views) {
  // 正向证据只看「严格过半且样本足够」的机位；反证优先。
  const supporting = results.filter((r) => r.state === 'supports');
  const evidence = supporting.map((r) => r.photoId);
  if (results.some((r) => r.state === 'contradicts')) return fail('silhouette-mismatch', views, evidence);
  if (results.some((r) => r.reason === 'budget')) return fail('budget-exceeded', views, evidence);
  const pair = nonCollinearPair(supporting);
  if (!pair) {
    if (supporting.length >= 2) return fail('collinear-views', views, evidence);
    if (supporting.length === 1) return fail('single-view-evidence', views, evidence);
    if (results.every((r) => r.measured === 0)) {
      // 一个样本都测不到时按主因给结论，绝不把「测不了」冒充「没差异」或「被反证」。
      const reasons = results.map((r) => r.reason);
      if (reasons.every((r) => r === 'gap-too-thin')) return fail('low-resolution', views, evidence);
      if (reasons.every((r) => r === 'background-only' || r === 'control-missing')) {
        return fail('no-controlled-background', views, evidence);
      }
      if (reasons.some((r) => r === 'occluded' || r === 'inner-hidden')) {
        return fail('invisible-change', views, evidence);
      }
      if (reasons.every((r) => r === 'unregistered' || r === 'ambiguous' || r === 'not-covered')) {
        return fail('weak-evidence', views, evidence);
      }
      return fail('invisible-change', views, evidence);
    }
    return fail('weak-evidence', views, evidence);
  }
  // 分数与结论同向：取最弱那条支持视角的实测支持点数，佐证广度按真正举证的视角数算。
  const minSupport = Math.min(...supporting.map((r) => r.support));
  const strength = clamp01(minSupport / (2 * MIN_POINTS));
  const corroboration = clamp01(supporting.length / 3);
  const score = round4(0.6 * strength + 0.4 * corroboration);
  return { supported: true, reason: 'supported', score, evidence, views };
}

function evaluate({ model, candidate, catalog, grid }) {
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return fail('invalid-input');
  if (!gridOk(grid)) return fail('invalid-input');
  if (!Array.isArray(model?.parts) || !model.parts.length) return fail('invalid-input');

  const physical = candidate?.physical;
  if (!physical || typeof physical !== 'object' || physical.valid !== true) {
    const reasons = Array.isArray(physical?.reasons)
      ? physical.reasons.filter((r) => typeof r === 'string' && r.trim()).slice(0, 4) : [];
    return fail(reasons.length ? `physical-invalid: ${reasons.join('; ')}` : 'physical-invalid');
  }

  const change = declaredChange(model, candidate);
  if (change.error) return fail(change.error);

  // 被改动件：一块普通朝上平板（方板假设）↔ 逐格一颗圆板（圆板假设）。
  const removed = plainPlateCells(change.removed, catalog, grid);
  if (!removed) return fail('unsupported-part-kind');
  if (removed.cells.size > MAX_CELLS) return fail('budget-exceeded');
  const rounds = new Map();
  for (const part of change.added) {
    const cell = roundUnitCell(part, catalog);
    if (!cell) return fail('unsupported-part-kind');
    const key = cellKey(cell[0], cell[1], cell[2]);
    if (rounds.has(key)) return fail('invalid-geometry');   // 同一格两颗圆板：不是逐格替换
    if (!removed.cells.has(key)) return fail('not-round-substitution');
    if (cell[1] !== removed.y0) return fail('not-round-substitution');
    rounds.set(key, cell);
  }
  if (rounds.size !== removed.cells.size) return fail('not-round-substitution');
  if (rounds.size > ROUND_MAX_CELLS) return fail('budget-exceeded');

  // 透明 / 未知颜色：掩膜证明不了它们的实体外形。
  for (const part of [...change.removed, ...change.added]) {
    const color = colorVerdict(part.color, catalog);
    if (color) return fail(color);
  }

  const beforeSolids = buildSolids(model.parts, catalog, grid);
  if (beforeSolids.error) return fail(beforeSolids.error);
  const afterSolids = buildSolids(candidate.model.parts, catalog, grid);
  if (afterSolids.error) return fail(afterSolids.error);

  const views = pickViews(grid);
  if (!views.length) return fail('no-view-data');

  const cells = removed.list;
  const budget = { work: 0 };
  const results = [];
  for (const view of views) {
    results.push(measureView({
      grid, view, cells, before: beforeSolids, after: afterSolids,
      kept: change.kept, catalog, budget,
    }));
    if (budget.work > WORK_BUDGET) return fail('budget-exceeded', results);
  }
  return conclude(results, results);
}

/**
 * 圆板 / 方板的多视角反事实照片证据判定（只报告，不改模型）。
 *
 * @param {object} input
 * @param {object} input.model     改动前的完整模型 `{ parts }`（这一格是方板）
 * @param {object} input.candidate `{ id, kind:'round', model, removedIds, addedIds, physical }`，
 *                                 `model` 是改动后的完整模型（这一格是 4073 圆板），
 *                                 `physical` 是物理校验结果
 * @param {object} input.catalog   `{ parts, colors }`（真实目录；`colors` 用于识别透明色）
 * @param {object} input.grid      带 `colorViews` / `projectVoxelToView` 的原始诊断网格
 * @returns {{ supported: boolean, score: number, reason: string, evidence: string[],
 *             views: Array<object> }}
 *          同步、可 JSON 序列化；无数据 / 不可靠输入 / 无法证明一律 `supported:false, score:0`。
 */
export function scoreRoundEvidence(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch {
    return fail('invalid-input');
  }
}
