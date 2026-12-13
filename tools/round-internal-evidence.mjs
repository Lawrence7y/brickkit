/**
 * @fileoverview Phase 23-B｜圆板（4073）的**局部特写内部证据**：真实 RGB 上的「弧边 + 平板对照」测量。
 *
 * ── 它替换什么、保留什么 ───────────────────────────────────────────────────
 * `scoreRoundInternal({model,candidate,catalog,grid})` 是 `tools/round-evidence.mjs` 的
 * `scoreRoundEvidence` 的**直接替代回调**（`round-retake-search` / `round-search` 的注入点）。
 * 它先调用基线本体拿到**外部证据**（掩膜角隙），再对 `view.closeup === true` 的**真实 RGB** 视图
 * 追加一份内部测量 `views[].internal`，最后融合。基线回包**原样保留**：
 *   · 非特写视图整条保留（`state/reason/measured/support/contra/skipped/controls/coverage` 都不动）；
 *   · 特写视图的 `measured/support/contra/...` 仍是基线外部读数，只在旁边多一个 `internal`；
 *   · 外部**强反证**（任一机位 `state:'contradicts'`）一律否决，与基线同义；
 *   · 基线判为合同拒绝（物理不合格 / 未声明改动 / 透明色 / 无视图 …）时**不进入**内部测量，
 *     直接原样返回：内部证据不能救一个合同上不合格的候选。
 *
 * ── 内部检测回答什么（与外部判据的分工）──────────────────────────────────
 * 外部判据只看**角隙掩膜**：方板角上那块 `0.5→0.707` 的区域是不是空的。它有两个盲点：
 *  (a) 角隙背面有实体（紧邻下层、后方结构）时，掩膜在那里本来就是前景 → 不可测；
 *  (b) 掠射角上角隙只有 1–2 像素 → 分辨不了。
 * 真实**特写**把同样的一格铺到很多像素上，于是**颜色**本身成了新的观测面：圆板顶面是一个
 * 半径约 `0.48–0.5` 的**圆盘**，它的外缘在图像里是一条**圆弧**；同样的位置如果还是方板，
 * 顶面会一直铺到 `0.707` 的角上（对角方向的四条**直边**）。本模块就在真实 RGB 的**径向剖面**
 * 上找这条边界，并逐候选、逐方向、逐视图检验它。
 *
 * 每个候选格（1×1 的 4073）在每台特写相机下取 24 个方位角（15° 间隔），每个方位取 17 个半径
 * 采样点（`0.34 … 0.66` 格，步长 `0.02`）：
 *   · **起点 0.34 格**：中心凸点（stud）半径约 `0.30` 格，取样从 `R_FACE = 0.34` 起，凸点的
 *     亮环**绝不**参与弧线判定；而且凸点是个**立体**，它的剪影会挡住远侧一段板顶，所以本模块
 *     把「本格凸点」也放进遮挡几何里（`STUD_R / STUD_H`，两个假设都有同一颗）—— 被它挡住的
 *     方向一律 `occluded`，不测。
 *   · **边界 = 第一次持续离开内侧色**：内侧参考色取 `≤0.42` 格采样均值，沿半径向外找第一个
 *     明显离开它的采样点。判「离开」而不是判「某一个台阶」，是因为板有厚度：视线略低时，顶面
 *     边缘之外先看到的是**本件自己的侧壁**（同色、较暗的一条带），再往外才是背面 / 背景 ——
 *     剖面上会有两个台阶，最大那个不一定是顶面边缘。
 *   · **半径窗**：只有落在 `[0.42,0.56]` 格内的边界才算「圆板外半径附近的弧边」；`0.5`（名义
 *     内切圆）与真实 `0.48` 都在窗内，而方板角上的 `0.707` 在窗外 —— 这不是调阈值，是几何。
 *   · **邻近平坦对照**：边界之内 `0.04` 格以外的相邻色差必须都低于 `FLAT_MAX`（真是一块平顶，
 *     不是纹理 / 明暗渐变）；边界之外则要求「持续离开内侧色」（平均 ≥ `DEPART_MEAN`、单点不
 *     低于 `DEPART_DIP×DEPART_MIN`），来回跳一下又回去的（直缝 / 纹理）不算边界。
 *
 * ── 反事实：为什么只有「差异带」的方向才算证据 ───────────────────────────
 * 在 `r=0.56` 格处，方板假设与圆板假设**只有在对角带内**才不同：方板占 `|x|,|z| ≤ 0.5`，沿
 * `θ` 方向的边界在 `0.5/max(|cosθ|,|sinθ|)`，只有 `max ≤ 0.5/0.56 = 0.893`（即离对角 26.8°
 * 以内）时 `0.56` 处**仍是方板实体**、而圆板早已留空。于是每个方向都做一次**实体判定**
 * （`partBoxes` 的真实多盒 + 圆件圆柱，取板体顶面下一层）：`方板有 ∧ 圆板无` 才是差异带。
 * 非差异带方向的弧边仍被测量，但只作**形状对照**（弧是否为圆，见下），**不计入支持**。
 * 这就把「只凭颜色不同」排除掉：颜色差必须出现在反事实几何说「这里本该是方板顶面」的地方。
 *
 * ── 支持的条件（逐格、逐视图）─────────────────────────────────────────────
 *  1. **至少一个差异带弧**：在 `0.56` 的 3 个外探针（切向 ±0.04）上方板假设有实体、圆板假设
 *     没有，且该方位的边界落在 `[0.42,0.56]`（圆板外半径附近）。
 *  2. **圆弧而不是直线 / 一个角点**：合格弧必须连成**角度连续**的一段（相邻弧角差 ≤ 30°），
 *     跨度 **≥ 90°**、至少 3 条弧，且该段内至少 2 条是差异带弧。
 *     一条直线与中心的最小距离为 `d` 时，`r_edge ∈ [0.42,0.56]` 只覆盖 `2·acos(d/0.56) ≤ 83°`；
 *     所以 90° 的连续跨度**在几何上**排除单条直边，单个角点更只有 1–2 条弧。
 *  3. **真实的圆形半径**：该段弧的 `r_edge` 极差 ≤ 0.10（同一条弧不能忽近忽远）。
 *  4. **局部配准与可靠分辨率**：内点（`0.40`）在两模型里都是同一实体，且图像里该点是**严格
 *     前景**（本体像素 + 四邻同号）、格心也是前景；`0.40→0.56` 的像面距离 ≥ 4.5 像素。
 *     不满足就是「这张照片没有把这个格对准 / 分辨率不够」，该方向跳过，**绝不**当证据。
 *  5. **不在图内不算背景**：任一半径采样点出画 → 该方向 `out-of-frame`；画幅截断处永不支持。
 *  6. **前方遮挡不算**：从取样点朝相机的射线撞到别的实体（完整保留件的多盒、相邻圆板圆柱）
 *     → 该方向 `occluded`，不测。
 *
 * ── 相邻同色件的歧义（密集整组的真实限制）──────────────────────────────
 * 两颗同色圆板贴在一起时，边界处是「两条侧壁」：颜色在 `0.48` 处离开内侧色，然后**又回到**
 * 同一片亮顶（邻件的顶面）。这种「离开又回来」本身说明不了「本件顶面到此为止」——
 * 在差异带里它一律判 `ambiguous`（`diff-band-not-persistent`），不投票；在非差异带里它仍可作
 * **形状对照**弧（用来算曲率）。于是密集同色整组的中间格常常**没有**可判读的独立证据：
 * 这是「每颗都要各自充分」的直接后果 —— 内部证据只弃权，绝不把整组一起判成圆板。
 *
 * ── 内部强反证（阻止支持）────────────────────────────────────────────────
 * 差异带方向上**没能**在圆板半径处找到边界，反而把**同一块连续表面**一直铺到圆外：
 *  · 径向剖面在搜索窗内全程没离开内侧色（顶面一直铺到 `0.66`），或第一次离开落在 `0.56` 之外；
 *  · 取样点背后**没有实体**（`backed=false`）——所以那块连续表面只能是本件自己（方板顶面）；
 *  · 出画、遮挡、配准失败的方向一律不参与；
 *  · 至少 2 个**不同角区**（角度差 > 45°）的方向都这样，才算内部强反证
 *    （`surface-continues-past-rim`）—— 一个角点 / 一条直边不足以否决。
 *  一致的图像里，这种「顶面铺到圆外」通常也会让基线的角隙读出前景：两条强反证往往同时出现；
 *  但当外部机位因**对照缺失 / 背景占比**被整条判为不可用时，内部反证仍单独否决（有测试覆盖）。
 * 如果取样点背后**有实体**，同一块表面也可能是后面零件的同色面，本模块**不判反证**，只记
 * `no-contrast`（弱诊断）。这正是「背后有实体时仅通过真实可区分的内部纹理测量」：
 * 有背景遮挡时只认「圆板半径处真的有一处可区分的颜色台阶」。
 *
 * ── 融合规则（不改基线语义）──────────────────────────────────────────────
 *  · 外部强反证 / 内部强反证 **分别**都能否决支持；
 *  · 外部支持（基线的 `supported`）保持原样通过（内部只做加法）；
 *  · **内部支持**只有在**每一颗**候选圆板**各自**拿到 ≥2 个非共线特写视图的充分证据时才成立
 *    （`NONCOLLINEAR_COS = 0.9`，与基线同口径）——一颗可见圆板绝不能被推成整组；同一视图
 *    里的多个格也不能拆成两票（证据单位始终是 `photoId`）；
 *  · 内部弱 / 不可靠只是弱诊断（`views[].internal.reason`、顶层 `internal.reason`），不投票；
 *  · 不可靠 / 无 RGB / 非特写 → 内部 `unusable`，外部结论照旧。
 *
 * ── 硬约束 ────────────────────────────────────────────────────────────────
 *  · 同步、纯函数、不改入参、不读文件、无随机、无全局可变状态；结果可 JSON 序列化。
 *  · 只看真实投影（`grid.projectVoxelToView`）、可见 RGB（`view.colorImg`）与普通二值掩膜；
 *    不读零件 ID 推断颜色 / 形状 / 透明度，不读候选编号、机位名、真值或历史分数。
 *  · 颜色只作为**观测**：任何颜色差都必须与反事实几何、弧的曲率、邻近平坦对照同时成立。
 *  · 开销有上限（`WORK_BUDGET`）：越界把该视图内部判为 `budget`（显式记录），不当证据。
 */
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { scoreRoundEvidence } from './round-evidence.mjs';

// ── 判据与预算 ────────────────────────────────────────────────────────────────
const MAX_VIEWS = 8;                 // 参与内部测量的特写视图上限
const MAX_CELLS = 8;                 // 候选圆板格数上限（1–8 颗 4073）
const NONCOLLINEAR_COS = 0.9;        // 归一化 |dot| ≤ 它才算「非共线」（与基线同口径）
const R_FACE = 0.34;                 // 最内侧径向采样（> 中心凸点半径 ≈0.30，凸点不参与）
const R_PROFILE_MAX = 0.66;          // 最外侧径向采样
const R_STEP = 0.02;                 // 径向采样步长（格）
const R_IN = 0.40;                   // 内点：局部配准对照（两模型都是同一实体）
const R_PROBE = 0.56;                // 反事实外探针半径（差异带：方板仍有实体、圆板已留空）
const R_TANGENT = 0.04;              // 外探针的切向偏移（三个探针一起判，防单点边界抖动）
const R_OUT_MASK = 0.60;             // 掩膜读数半径（离名义圆边界约 0.10 格，避开抗锯齿带）
const R_RIM_MIN = 0.42;              // 「圆板外半径附近」的边界半径窗
const R_RIM_MAX = 0.56;
const DIR_COUNT = 24;                // 每格方位采样数（15° 间隔；对角带里每角给 3 个方向）
const MIN_ARCS = 3;                  // 一段连续弧至少这么多条
const MIN_RUN_SPAN = 90;             // 一段连续弧的最小角度跨度（度）——排除单条直边
const MIN_DIFF_ARCS = 2;             // 该段内至少这么多反事实差异带弧
const MAX_RUN_STEP = 30;             // 相邻弧的最大角度间隔（度）
const MAX_RADIUS_SPREAD = 0.10;      // 一段弧内边界半径极差上限（格）
const MIN_ARC_PX = 4.5;              // 0.40→0.56 的像面距离下限（像素）
const EDGE_MIN = 0.055;              // 一处边界的最小色差（归一化 RGB 距离，≈14/255）
const FLAT_MAX = 0.045;              // 内侧平坦对照：相邻采样点的色差上限
const DEPART_MIN = 0.05;             // 「离开内侧色」的色差下限
const DEPART_DIP = 0.4;              // 边界之后允许的最小相对色差（抗单点噪声）
const DEPART_MEAN = 0.06;            // 边界之后整段的平均色差下限（必须是持续改变，不是来回跳）
const CONTRA_ANGLE_SEP = 45;         // 两个反证方向的最小角度差（度）——不同角区
const STUD_R = 0.30;                 // 中心凸点（stud）半径：真实 4073 / 1×1 板都有，两个假设相同
const STUD_H = 0.21;                 // 凸点高度（世界单位：约 1.7mm / 3.2mm 板厚 × 0.4）
const EDGE_PROBE_EPS = 0.01;         // 实体判定点取顶面下 0.01 世界单位（避开面边界）
const RAY_EPS = 0.005;               // 遮挡 / 背后实体射线的起点抬高（避开自命中）
const MAX_SHAPES = 20000;            // 单侧模型的实体形状上限
const BLOCK = 24;                    // 投影索引的像素块大小
const MAX_BLOCKS_PER_SHAPE = 512;    // 一个形状最多占多少个像素块（再多就进全局表）
const WORK_BUDGET = 400000;          // 投影 + 形状测试 + 像素取样总工作量上限
const EPS = 1e-9;

const RADII = (() => {
  const out = [];
  for (let r = R_FACE; r <= R_PROFILE_MAX + 1e-9; r += R_STEP) out.push(Math.round(r * 1e4) / 1e4);
  return out;
})();
const MID_RADII = RADII.slice(0, -1).map((r, i) => Math.round(((r + RADII[i + 1]) / 2) * 1e4) / 1e4);
const DIR_DEGS = Array.from({ length: DIR_COUNT }, (_, i) => (i * 360) / DIR_COUNT);
const NINE = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
const SKIP_KEYS = [
  'notCloseup', 'noRgb', 'outOfFrame', 'lowResolution', 'unregistered',
  'occluded', 'notDiff', 'noContrast', 'ambiguous', 'notRim', 'budget',
];

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round4 = (v) => Math.round(clamp01(v) * 1e4) / 1e4;
const cellKey = (x, y, z) => `${x},${y},${z}`;
const emptySkips = () => Object.fromEntries(SKIP_KEYS.map((k) => [k, 0]));
/** 两个方位角之间的圆周距离（度，0–180）。 */
const degDist = (a, b) => {
  const d = ((a - b) % 360 + 360) % 360;
  return d > 180 ? 360 - d : d;
};

// ───────────────────────── 输入校验（不可靠输入一律保守拒绝）─────────────────────────

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function gridOk(grid) {
  return Boolean(grid) && typeof grid.projectVoxelToView === 'function' && Array.isArray(grid.colorViews)
    && Number.isInteger(grid.xStuds) && Number.isInteger(grid.yPlates) && Number.isInteger(grid.zStuds)
    && grid.xStuds > 0 && grid.yPlates > 0 && grid.zStuds > 0;
}

function viewOk(view) {
  const { w, h, mask, cam } = view ?? {};
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  return Array.isArray(cam?.dir) && cam.dir.length >= 3 && cam.dir.slice(0, 3).every(Number.isFinite);
}

function unitDir(dir) {
  const [x, y, z] = dir;
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-9) || !Number.isFinite(len)) return null;
  return [x / len, y / len, z / len];
}

function viewList(grid) {
  const out = [];
  const seen = new Set();
  for (const raw of grid.colorViews) {
    if (!viewOk(raw)) continue;
    const photoId = raw.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    const dir = unitDir(raw.cam.dir.slice(0, 3));
    if (!dir) continue;
    seen.add(photoId);
    out.push({ photoId, dir, raw, closeup: raw.closeup === true });
    if (out.length >= MAX_VIEWS) break;
  }
  return out;
}

const rotOk = (rot) => Number.isFinite(Number(rot)) && Math.abs(Number(rot) / 90 - Math.round(Number(rot) / 90)) <= 1e-6;

/** 普通朝上平板（被拆掉的方板假设）：与 `round-evidence.mjs` 同一识别口径。 */
function plainPlateCells(parts, catalog, grid) {
  const cells = new Set();
  const list = [];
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
    for (let y = by0; y < by1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) {
          const key = cellKey(x, y, z);
          if (cells.has(key)) return null;
          cells.add(key);
          list.push([x, y, z]);
        }
      }
    }
  }
  if (!cells.size) return null;
  return { cells, list };
}

/** 圆板替身：目录 `kind:'round'`、单格 1×1、h=1、整格朝上落位（与基线同口径）。 */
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

function idSet(value) {
  if (!Array.isArray(value)) return null;
  const out = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || !id.trim() || out.has(id)) return null;
    out.add(id);
  }
  return out;
}

/**
 * 候选格：`removedIds` 指向的普通平板 → 被替换的格集合；`addedIds` 指向的圆件 → 逐格圆板。
 * 只有「逐格一颗、集合完全相等」才继续（任何不一致都返回 `null`，外部结论照旧）。
 * 返回 `{ cells:[[x,y,z]], cellIndex:Map(partId→index) }`。
 */
function deriveCells(model, candidate, catalog, grid) {
  const removedIds = idSet(candidate?.removedIds);
  const addedIds = idSet(candidate?.addedIds);
  if (!removedIds || !addedIds) return null;
  if (!Array.isArray(candidate?.model?.parts)) return null;
  const beforeById = new Map();
  for (const part of model.parts) beforeById.set(part?.id, part);
  const afterById = new Map();
  for (const part of candidate.model.parts) afterById.set(part?.id, part);
  const removedParts = [];
  for (const id of removedIds) {
    const part = beforeById.get(id);
    if (!part) return null;
    removedParts.push(part);
  }
  const addedParts = [];
  for (const id of addedIds) {
    const part = afterById.get(id);
    if (!part) return null;
    addedParts.push(part);
  }
  const removed = plainPlateCells(removedParts, catalog, grid);
  if (!removed) return null;
  const cells = [];
  const cellIndex = new Map();
  const seen = new Set();
  for (const part of addedParts) {
    const cell = roundUnitCell(part, catalog);
    if (!cell) return null;
    const key = cellKey(cell[0], cell[1], cell[2]);
    if (!removed.cells.has(key) || seen.has(key) || cellIndex.has(part.id)) return null;
    seen.add(key);
    cellIndex.set(part.id, cells.length);
    cells.push(cell);
  }
  if (cells.length !== removed.cells.size) return null;
  return { cells, cellIndex };
}

// ───────────────────────── 真实实体形状（多盒 + 圆件圆柱）─────────────────────────

function squareRoundDef(def) {
  return Boolean(def) && def.kind === 'round' && def.occupies !== false && def.hollow !== true
    && Array.isArray(def.size) && def.size.length === 2 && def.size[0] === def.size[1]
    && Number.isFinite(Number(def.h)) && Number(def.h) > 0
    && !(Array.isArray(def.boxes) && def.boxes.length);
}

/**
 * 完整模型 → 实体形状列表。普通件走 `partBoxes`（含多盒分解、小数边界、越界盒），方形落位的
 * 圆件走**圆柱**（真实几何，不拿名义外接盒）。形状带 `cell` 标记：属于第几颗候选圆板，
 * 其余（完整保留件、非候选圆件）为 `null` —— 只用于遮挡/自排除的几何记账，不参与任何推断。
 */
function buildShapes(parts, catalog, cellIndex) {
  const shapes = [];
  for (const part of parts) {
    if (!part || typeof part.part !== 'string') return null;
    const def = catalog.parts[part.part];
    if (!def) return null;
    if (def.occupies === false) continue;
    const at = Array.isArray(part.at) ? part.at : null;
    const cell = cellIndex?.get(part.id) ?? null;
    if (squareRoundDef(def) && at && at.length === 3 && at.every(Number.isInteger)
      && (part.up ?? '+y') === '+y' && rotOk(part.rot ?? 0) && !part.pose) {
      const s = Number(def.size[0]);
      const h = Number(def.h);
      shapes.push({
        kind: 'cyl', cx: at[0] + s / 2, cz: at[2] + s / 2, r: s / 2,
        y0: at[1] * PLATE, y1: (at[1] + h) * PLATE, cell,
      });
      // 凸点：两个假设都有同一个 stud，它的立体轮廓会遮住远侧的一部分板顶 —— 必须参与遮挡判定，
      // 否则会把 stud 的剪影边缘误当成弧线（这正是「排除中心凸点」要处理的事）。
      shapes.push({
        kind: 'cyl', cx: at[0] + s / 2, cz: at[2] + s / 2, r: STUD_R * (s / 1),
        y0: (at[1] + h) * PLATE, y1: (at[1] + h) * PLATE + STUD_H, cell, stud: true,
      });
      if (shapes.length > MAX_SHAPES) return null;
      continue;
    }
    let raw;
    try {
      raw = partBoxes(part, def);
    } catch {
      return null;
    }
    if (!Array.isArray(raw)) return null;
    for (const b of raw) {
      if (!b || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
      if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) continue;
      shapes.push({
        kind: 'box',
        lo: [b.x0, b.y0 * PLATE, b.z0],
        hi: [b.x1, b.y1 * PLATE, b.z1],
        cell,
      });
      if (shapes.length > MAX_SHAPES) return null;
    }
  }
  return shapes;
}

/** 给候选格补上中心凸点（方板假设与圆板假设在这一点上完全相同）。 */
function addCellStuds(shapes, cells) {
  for (let i = 0; i < cells.length; i++) {
    const y1 = (cells[i][1] + 1) * PLATE;
    shapes.push({
      kind: 'cyl', cx: cells[i][0] + 0.5, cz: cells[i][2] + 0.5, r: STUD_R,
      y0: y1, y1: y1 + STUD_H, cell: i, stud: true,
    });
    if (shapes.length > MAX_SHAPES) return null;
  }
  return shapes;
}

function shapeBounds(s) {
  if (s.kind === 'box') return [s.lo, s.hi];
  return [[s.cx - s.r, s.y0, s.cz - s.r], [s.cx + s.r, s.y1, s.cz + s.r]];
}

const boxCorners = (lo, hi) => {
  const out = [];
  for (let i = 0; i < 8; i++) out.push([i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]]);
  return out;
};

/** 射线与轴对齐盒求交（只认前方 t > 0）。 */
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

/** 射线与竖直圆柱求交（只认前方 t > 0）。 */
function cylinderHit(origin, dir, s, budget) {
  const oy = origin[1];
  const dy = dir[1];
  let ty0 = 0, ty1 = Infinity;
  if (Math.abs(dy) < 1e-12) {
    if (oy < s.y0 || oy > s.y1) return false;
  } else {
    const a = (s.y0 - oy) / dy, b = (s.y1 - oy) / dy;
    ty0 = Math.min(a, b);
    ty1 = Math.max(a, b);
  }
  const ox = origin[0] - s.cx, oz = origin[2] - s.cz;
  const dx = dir[0], dz = dir[2];
  const A = dx * dx + dz * dz;
  if (A < 1e-12) {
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

function pointInShape(s, p) {
  if (s.kind === 'box') {
    return p[0] > s.lo[0] && p[0] < s.hi[0] && p[1] > s.lo[1] && p[1] < s.hi[1]
      && p[2] > s.lo[2] && p[2] < s.hi[2];
  }
  if (!(p[1] > s.y0 && p[1] < s.y1)) return false;
  const dx = p[0] - s.cx, dz = p[2] - s.cz;
  return dx * dx + dz * dz < s.r * s.r;
}

function project(grid, view, point) {
  const [x, y] = grid.projectVoxelToView(point[0], point[1], point[2], view, (t) => t);
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : null;
}

/**
 * 把实体形状的**投影包围盒**落到像素块索引上。像素块只是粗筛（一个形状一定和它投影到的像素
 * 同一块），实体判定与射线求交一律用精确形状。投影到画外的形状直接不进索引（它不可能出现在
 * 画内像素上）。
 */
function buildPixelIndex(grid, view, shapes, budget) {
  const cols = Math.max(1, Math.ceil(view.w / BLOCK));
  const rows = Math.max(1, Math.ceil(view.h / BLOCK));
  const index = { blocks: new Map(), global: [], cols, rows };
  const w = view.w, h = view.h;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    let bad = false;
    for (const c of boxCorners(lo, hi)) {
      const p = project(grid, view, c);
      budget.work += 1;
      if (!p) { bad = true; break; }
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    if (bad) continue;
    const x0 = Math.max(0, Math.floor(minX) - 2), x1 = Math.min(w - 1, Math.ceil(maxX) + 2);
    const y0 = Math.max(0, Math.floor(minY) - 2), y1 = Math.min(h - 1, Math.ceil(maxY) + 2);
    if (!(x1 >= x0 && y1 >= y0)) continue;
    if (x0 >= w || y0 >= h || x1 < 0 || y1 < 0) continue;
    const bx0 = Math.floor(x0 / BLOCK), bx1 = Math.floor(x1 / BLOCK);
    const by0 = Math.floor(y0 / BLOCK), by1 = Math.floor(y1 / BLOCK);
    const blocks = (bx1 - bx0 + 1) * (by1 - by0 + 1);
    if (blocks > MAX_BLOCKS_PER_SHAPE) {
      index.global.push(i);
      budget.work += 1;
      continue;
    }
    for (let by = by0; by <= by1; by++) {
      for (let bx = bx0; bx <= bx1; bx++) {
        const key = bx + by * cols;
        const list = index.blocks.get(key);
        if (list) list.push(i); else index.blocks.set(key, [i]);
        budget.work += 1;
      }
    }
  }
  return index;
}

/** 某个像素上有机会参与判定的形状（粗筛候选；随后一律精确判定）。 */
function candidatesAt(index, px, py, out) {
  out.length = 0;
  const bx = Math.floor(px / BLOCK), by = Math.floor(py / BLOCK);
  const list = index.blocks.get(bx + by * index.cols);
  if (list) for (const i of list) out.push(i);
  if (index.global.length) for (const i of index.global) out.push(i);
  return out;
}

/** 该像素上是否有实体**材质**（点是否落在形状内部）。不排除本格自身：内点本该在自己的板体里。 */
function materialAt(shapes, index, grid, view, point, pixel, budget) {
  const cands = candidatesAt(index, pixel[0], pixel[1], []);
  for (const i of cands) {
    budget.work += 1;
    if (pointInShape(shapes[i], point)) return true;
  }
  return false;
}

/** 从 `origin` 沿 `dir` 是否撞到**别的**实体（排除本格自身的圆柱/盒）。 */
function rayHitsOthers(shapes, index, origin, dir, pixel, excludeCell, budget) {
  const cands = candidatesAt(index, pixel[0], pixel[1], []);
  for (const i of cands) {
    const s = shapes[i];
    // 排除本格**自身的板体**（取样点就在它上面），但保留本格凸点：凸点的立体剪影真的会挡住
    // 远侧的板顶边缘，把它算进遮挡才是「排除中心凸点」的正确做法。
    if (excludeCell !== null && s.cell === excludeCell && !s.stud) continue;
    budget.work += 1;
    if (s.kind === 'box' ? slabHit(origin, dir, s) : cylinderHit(origin, dir, s, budget)) return true;
  }
  return false;
}

// ───────────────────────── 像素取样（真实 RGB + 普通二值掩膜）─────────────────────────

const BG = { kind: 'bg' };
const OOB = { kind: 'oob' };

function colorAt(view, px, py) {
  const { w, h, colorImg } = view;
  const x = Math.round(px), y = Math.round(py);
  if (!colorImg) return OOB;
  const stride = colorImg.length === w * h * 4 ? 4 : (colorImg.length === w * h * 3 ? 3 : 0);
  if (!stride) return OOB;
  if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return OOB;
  let r = 0, g = 0, b = 0, n = 0;
  for (const [dx, dy] of NINE) {
    const i = (y + dy) * w + (x + dx);
    const o = i * stride;
    if (stride === 4 && colorImg[o + 3] <= 8) continue;   // 透明像素 = 背景，不参与颜色
    r += colorImg[o]; g += colorImg[o + 1]; b += colorImg[o + 2]; n++;
  }
  if (!n) return BG;
  return { kind: 'color', rgb: [r / n, g / n, b / n] };
}

/** 归一化 RGB 距离：背景↔颜色记 1（真实渲染的背景是无色透明），背景↔背景记 0。 */
function colorDist(a, b) {
  if (a.kind === 'oob' || b.kind === 'oob') return null;
  if (a.kind === 'bg' && b.kind === 'bg') return 0;
  if (a.kind === 'bg' || b.kind === 'bg') return 1;
  const [r1, g1, b1] = a.rgb, [r2, g2, b2] = b.rgb;
  return Math.sqrt(((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2) / 3) / 255;
}

/** 严格掩膜读数（本体 + 四邻同号才算明确），与基线同口径。 */
function maskStrict(view, px, py) {
  const { w, h, mask } = view;
  const x = Math.round(px), y = Math.round(py);
  if (x < 1 || y < 1 || x >= w - 1 || y >= h - 1) return null;
  const here = mask[y * w + x] ? 1 : 0;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if ((mask[(y + dy) * w + (x + dx)] ? 1 : 0) !== here) return null;
  }
  return here;
}

/** 整幅颜色是否几乎均匀（无纹理 / 全白 / 全透明）：这样的照片不产生任何内部结论。 */
function uniformFrame(view, budget) {
  const { w, h } = view;
  const stepX = Math.max(4, Math.floor(w / 24)), stepY = Math.max(4, Math.floor(h / 24));
  let first = null, maxDist = 0, n = 0;
  for (let y = stepY; y < h - stepY; y += stepY) {
    for (let x = stepX; x < w - stepX; x += stepX) {
      budget.work += 1;
      const c = colorAt(view, x, y);
      if (c.kind === 'oob') continue;
      n++;
      if (!first) { first = c; continue; }
      const d = colorDist(first, c);
      if (d !== null && d > maxDist) maxDist = d;
    }
  }
  return n > 0 && maxDist < EDGE_MIN;
}

// ───────────────────────── 单方向测量 ─────────────────────────

/**
 * 一个方位角的径向剖面 → 顶面边界判定（「离开内侧色」而不是「某一个台阶」）。
 *
 * 为什么不是「找最大台阶」：一板块是**有厚度**的，视线略低时顶面边缘之外先看到的往往是
 * **本件自己的侧壁**（同色、较暗的一条带），再往外才是背面 / 背景。于是剖面上会出现两个台阶
 * （顶面→侧壁、侧壁→背面），最大台阶不一定是顶面边缘。本函数改判：
 *   · 内侧参考色 = 半径 ≤ 0.42 的采样均值（凸点半径 0.30 已在窗外）；
 *   · 边界 = **第一次持续离开内侧色**的半径：该点之后整段都不回到内侧色（平均值 ≥ DEPART_MEAN，
 *     单点最低 ≥ DEPART_DIP×DEPART_MIN）。来回跳一下又回去的（直缝 / 纹理）不算边界；
 *   · 内侧支撑区必须平坦（相邻色差 ≤ FLAT_MAX）—— 这就是「邻近平坦对照」的内侧一半。
 * 返回 `kind`：`rim`（边界在圆板外半径附近）/ `beyond`（顶面一直铺到圆外）/ `inner`（凸点或
 * 纹理，太靠内）/ `flat`（窗内根本没离开内侧色）/ `texture`（跳一下又回来）/ `bad`。
 */
function rimEdgeOf(profile, budget) {
  const n = profile.length;
  const diffs = [];
  for (let i = 0; i < n - 1; i++) {
    budget.work += 1;
    const d = colorDist(profile[i], profile[i + 1]);
    if (d === null) return { kind: 'bad' };
    diffs.push(d);
  }
  const refCount = RADII.filter((r) => r <= 0.42 + 1e-9).length;
  if (refCount < 2) return { kind: 'bad' };
  const sum = [0, 0, 0];
  let nRef = 0;
  let bgRef = 0;
  for (let i = 0; i < refCount; i++) {
    const c = profile[i];
    if (c.kind === 'oob') return { kind: 'bad' };
    if (c.kind === 'bg') { bgRef += 1; continue; }
    sum[0] += c.rgb[0]; sum[1] += c.rgb[1]; sum[2] += c.rgb[2];
    nRef += 1;
  }
  if (!nRef) return { kind: 'flat', refBg: true };      // 内侧全是背景：这张照片里没有板
  if (bgRef) return { kind: 'texture' };                // 内侧半背景半颜色：配准/边界不可靠
  const ref = { kind: 'color', rgb: [sum[0] / nRef, sum[1] / nRef, sum[2] / nRef] };

  const dev = profile.map((c) => {
    const d = colorDist(c, ref);
    return d === null ? Infinity : d;
  });
  // 第一次离开内侧色的半径（不管后面回不回来）
  let firstDep = -1;
  for (let i = refCount; i < n; i++) {
    if (dev[i] >= DEPART_MIN) { firstDep = i; break; }
  }
  // 持续离开（用来区分「顶面真的到此为止」和「一条直缝 / 一片纹理」）
  let persistDep = -1;
  for (let i = refCount; i < n; i++) {
    if (!(dev[i] >= DEPART_MIN)) continue;
    let ok = true;
    let sum = 0;
    let cnt = 0;
    for (let j = i; j < n; j++) {
      budget.work += 1;
      if (!(dev[j] >= DEPART_MIN * DEPART_DIP)) { ok = false; break; }
      sum += dev[j]; cnt += 1;
    }
    if (ok && cnt > 0 && sum / cnt >= DEPART_MEAN) { persistDep = i; break; }
  }
  if (firstDep < 0) {
    const maxDev = Math.max(...dev.slice(refCount));
    return { kind: maxDev >= DEPART_MIN ? 'texture' : 'flat' };
  }
  const rDep = MID_RADII[firstDep - 1];
  // 内侧平坦对照：边界之内 0.04 格以外的相邻色差都必须低（凸点亮环 / 纹理 / 明暗渐变都不算平坦）。
  for (let i = 0; i < diffs.length; i++) {
    if (MID_RADII[i] > rDep - 0.04 - 1e-9) break;
    if (diffs[i] > FLAT_MAX) return { kind: 'texture', rEdge: rDep, noisy: true };
  }
  const kind = rDep > R_RIM_MAX ? 'beyond' : (rDep < R_RIM_MIN ? 'inner' : 'rim');
  return {
    kind, rEdge: rDep, persistent: persistDep === firstDep, step: dev[firstDep],
  };
}

/**
 * 单个（格 × 方位 × 特写视图）的测量。只有全部前置条件成立才给 `arc` / `contra`；
 * 其余一律给出**不可测原因**，绝不臆测。
 */
function measureDirection(ctx, cell, deg) {
  const { grid, view, cellIdx, before, beforeIdx, after, afterIdx, camDir, budget } = ctx;
  const rad = (deg * Math.PI) / 180;
  const ux = Math.cos(rad), uz = Math.sin(rad);
  const cx = cell[0] + 0.5, cz = cell[2] + 0.5;
  const y1 = (cell[1] + 1) * PLATE;
  const yMat = y1 - EDGE_PROBE_EPS;
  const at = (r, off = 0) => [cx + ux * r - uz * off, y1, cz + uz * r + ux * off];

  // 可靠分辨率：0.40 → 0.56 的像面跨度够不够。
  const pIn = project(grid, view, [cx + ux * R_IN, y1, cz + uz * R_IN]);
  const pProbe = project(grid, view, [cx + ux * R_PROBE, y1, cz + uz * R_PROBE]);
  budget.work += 2;
  if (!pIn || !pProbe) return { state: 'skip', reason: 'outOfFrame' };
  const spanPx = Math.hypot(pProbe[0] - pIn[0], pProbe[1] - pIn[1]);
  if (!(spanPx >= MIN_ARC_PX)) return { state: 'skip', reason: 'lowResolution', spanPx };

  // 径向剖面（真实 RGB）。
  const profile = [];
  for (const r of RADII) {
    const p = project(grid, view, at(r));
    budget.work += 1;
    if (!p) return { state: 'skip', reason: 'outOfFrame' };
    const c = colorAt(view, p[0], p[1]);
    budget.work += NINE.length;
    if (c.kind === 'oob') return { state: 'skip', reason: 'outOfFrame' };
    profile.push(c);
  }

  // 局部配准：内点两模型都是同一实体，且图像里严格前景。
  const inMat = [cx + ux * R_IN, yMat, cz + uz * R_IN];
  const inPixel = project(grid, view, inMat);
  budget.work += 1;
  if (!inPixel) return { state: 'skip', reason: 'outOfFrame' };
  if (!materialAt(before, beforeIdx, grid, view, inMat, inPixel, budget)
    || !materialAt(after, afterIdx, grid, view, inMat, inPixel, budget)) {
    return { state: 'skip', reason: 'unregistered', detail: 'inner-not-solid' };
  }
  const inMask = maskStrict(view, inPixel[0], inPixel[1]);
  if (inMask !== 1) return { state: 'skip', reason: 'unregistered', detail: 'inner-not-foreground' };

  // 前方遮挡：整条径向剖面（内点 → 外探针 → 最外采样）都必须真的看得见。
  // 只查最外一点是不够的：中心凸点的**立体剪影**会挡住远侧一段板顶（el 越低挡得越多），
  // 那条剪影边缘在颜色上很像弧线 —— 正是「排除中心凸点」必须挡掉的假正例。
  for (const r of [R_FACE, 0.46, R_PROBE, R_PROFILE_MAX]) {
    const p = project(grid, view, [cx + ux * r, y1 + RAY_EPS, cz + uz * r]);
    budget.work += 1;
    if (!p) return { state: 'skip', reason: 'outOfFrame' };
    if (rayHitsOthers(after, afterIdx, [cx + ux * r, y1 + RAY_EPS, cz + uz * r], camDir, p, cellIdx, budget)) {
      return { state: 'skip', reason: 'occluded' };
    }
  }

  // 反事实：r=0.56 处的三个外探针必须「方板有实体 ∧ 圆板没有」。
  let diff = true;
  for (const off of [-R_TANGENT, 0, R_TANGENT]) {
    const p = at(R_PROBE, off);
    const px = project(grid, view, p);
    budget.work += 1;
    if (!px) { diff = false; break; }
    const hasBefore = materialAt(before, beforeIdx, grid, view, [p[0], yMat, p[2]], px, budget);
    const hasAfter = materialAt(after, afterIdx, grid, view, [p[0], yMat, p[2]], px, budget);
    if (!hasBefore || hasAfter) { diff = false; break; }
  }

  // 背后有没有实体：有的话「表面连续」也可能是后面零件的同色面 → 不判反证。
  const backStart = [cx + ux * R_PROBE, y1 + RAY_EPS, cz + uz * R_PROBE];
  const backDir = [-camDir[0], -camDir[1], -camDir[2]];
  const backed = rayHitsOthers(after, afterIdx, backStart, backDir, pProbe, cellIdx, budget);

  const edge = rimEdgeOf(profile, budget);
  if (edge.kind === 'bad') return { state: 'skip', reason: 'ambiguous' };

  const pOutMask = project(grid, view, [cx + ux * R_OUT_MASK, y1, cz + uz * R_OUT_MASK]);
  budget.work += 1;
  if (!pOutMask) return { state: 'skip', reason: 'outOfFrame' };
  const maskOut = maskStrict(view, pOutMask[0], pOutMask[1]);

  if (edge.kind === 'rim') {
    // 差异带方向的语义很硬：方板假设在这里**仍然是实体**，圆板假设已经留空。所以这里看到的
    // 「边界之后又回到内侧同色」只能来自另一件同色实体（紧邻的同色件、后面的同色面），
    // 不能证明是本件顶面到此为止 —— 判不可测，绝不当证据。
    if (diff && !edge.persistent) {
      return { state: 'skip', reason: 'ambiguous', detail: 'diff-band-not-persistent' };
    }
    return {
      state: 'arc', detail: 'rim-edge', rEdge: edge.rEdge, step: edge.step, diff, backed, spanPx,
      persistent: edge.persistent,
    };
  }
  if (edge.kind === 'texture') {
    return { state: 'skip', reason: 'ambiguous', detail: 'texture-or-stray' };
  }
  if (edge.kind === 'beyond' || edge.kind === 'flat') {
    // 内部强反证：差异带方向、背后没有实体，图像却显示同一块连续表面铺到圆板半径之外。
    if (diff && !backed && maskOut === 1) {
      return { state: 'contra', detail: 'surface-continues', rEdge: edge.rEdge ?? null, diff, backed };
    }
    if (!diff) return { state: 'skip', reason: 'notDiff', rEdge: edge.rEdge ?? null };
    return { state: 'skip', reason: 'noContrast', rEdge: edge.rEdge ?? null };
  }
  return { state: 'skip', reason: 'notRim' };
}

// ───────────────────────── 单格 / 单视图测量 ─────────────────────────

/**
 * 一段合格弧必须**角度连续**、跨度 ≥ 90°、至少 3 条，且段内至少 2 条落在反事实差异带。
 * 直线在 `[0.42,0.56]` 窗内的最大连续跨度只有 `2·acos(0.42/0.56) ≈ 83°`，所以这条几何约束
 * 本身就排除「一条直边」；「一个角点」更只有 1–2 条弧。
 */
function arcRun(arcDegs) {
  const degs = [...new Set(arcDegs)].sort((a, b) => a - b);
  if (degs.length < MIN_ARCS) return null;
  let best = null;
  for (let i = 0; i < degs.length; i++) {
    const run = [degs[i]];
    for (let k = 1; k < degs.length; k++) {
      const prev = run[run.length - 1];
      const next = degs[(i + k) % degs.length];
      const step = ((next - prev) % 360 + 360) % 360;
      if (step <= 1e-9 || step > MAX_RUN_STEP + 1e-9) break;
      run.push(next);
      if (run.length >= degs.length) break;
    }
    let span = 0;
    for (let k = 1; k < run.length; k++) {
      span += ((run[k] - run[k - 1]) % 360 + 360) % 360;
    }
    if (!best || span > best.span || (span === best.span && run.length > best.run.length)) {
      best = { run, span };
    }
  }
  return best;
}

function proveCell(dirs) {
  const arcs = dirs.filter((d) => d.state === 'arc');
  const contras = dirs.filter((d) => d.state === 'contra');
  const doc = {
    measured: arcs.length + contras.length,
    support: arcs.length,
    contra: contras.length,
    proven: false,
    reason: '',
    radius: null,
    arcs: arcs.length,
    diffArcs: arcs.filter((d) => d.diff).length,
    contraPairs: 0,
  };
  // 内部强反证：至少 2 个**不同角区**（角度差 > 45°）的方向都读到「表面一直铺到圆板半径外」。
  let pairs = 0;
  for (let i = 0; i < contras.length; i++) {
    for (let j = i + 1; j < contras.length; j++) {
      if (degDist(contras[i].deg, contras[j].deg) > CONTRA_ANGLE_SEP) pairs++;
    }
  }
  doc.contraPairs = pairs;
  const best = arcRun(arcs.map((d) => d.deg));
  if (best && best.run.length >= MIN_ARCS && best.span >= MIN_RUN_SPAN - 1e-9) {
    const inRun = new Set(best.run);
    const runArcs = arcs.filter((d) => inRun.has(d.deg));
    const radii = runArcs.map((d) => d.rEdge);
    const spread = Math.max(...radii) - Math.min(...radii);
    const diffInRun = runArcs.filter((d) => d.diff).length;
    doc.runSpan = Math.round(best.span);
    doc.runArcs = runArcs.length;
    doc.diffArcsInRun = diffInRun;
    doc.spread = Math.round(spread * 1e4) / 1e4;
    doc.arcRadiusMin = Math.round(Math.min(...radii) * 1e4) / 1e4;
    doc.arcRadiusMax = Math.round(Math.max(...radii) * 1e4) / 1e4;
    if (diffInRun >= MIN_DIFF_ARCS && spread <= MAX_RADIUS_SPREAD + 1e-9) {
      doc.proven = true;
      doc.reason = 'arc-run';
      radii.sort((a, b) => a - b);
      doc.radius = Math.round(radii[Math.floor(radii.length / 2)] * 1e4) / 1e4;
      return doc;
    }
    doc.reason = diffInRun < MIN_DIFF_ARCS ? 'too-few-diff-arcs' : 'radius-unstable';
  } else if (best) {
    doc.runSpan = Math.round(best.span);
    doc.runArcs = best.run.length;
    doc.reason = 'arc-run-too-short';
  }
  if (pairs > 0) doc.reason = 'surface-continues';
  else if (!doc.reason) doc.reason = arcs.length ? 'arc-run-incomplete' : 'no-arc';
  return doc;
}

function dominantSkip(skipped) {
  const order = ['budget', 'outOfFrame', 'occluded', 'unregistered', 'lowResolution',
    'ambiguous', 'noContrast', 'notDiff', 'notRim'];
  const names = {
    budget: 'budget',
    outOfFrame: 'out-of-frame',
    occluded: 'occluded',
    unregistered: 'unregistered',
    lowResolution: 'low-resolution',
    ambiguous: 'ambiguous',
    noContrast: 'no-contrast',
    notDiff: 'not-difference',
    notRim: 'not-rim',
  };
  for (const key of order) if (skipped[key] > 0) return names[key];
  return 'no-arc';
}

function measureInternalView({ grid, view, dir, cells, cellIndex, before, after, closeup, budget }) {
  const doc = {
    photoId: view.photoId,
    closeup,
    state: 'unusable',
    reason: '',
    measured: 0,
    support: 0,
    contra: 0,
    skipped: emptySkips(),
    cells: [],
    resolution: null,
  };
  if (!closeup) { doc.reason = 'not-closeup'; doc.skipped.notCloseup = 1; return doc; }
  if (!view.colorImg) { doc.reason = 'no-rgb'; doc.skipped.noRgb = 1; return doc; }

  const beforeIdx = buildPixelIndex(grid, view, before, budget);
  const afterIdx = buildPixelIndex(grid, view, after, budget);
  if (!beforeIdx || !afterIdx || budget.work > WORK_BUDGET) { doc.reason = 'budget'; doc.skipped.budget += 1; return doc; }
  if (uniformFrame(view, budget)) {
    // 整幅一个颜色（全白 / 全透明 / 无纹理）：颜色本身没有信息，不当任何证据。
    doc.reason = 'no-texture';
    doc.skipped.noContrast += cells.length;
    return doc;
  }

  const camDir = dir;   // 已归一化的相机方向（来自 view.cam.dir，不在视图对象本身上猜）
  const ctx = { grid, view, before, beforeIdx, after, afterIdx, camDir, budget };
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const centerPixel = project(grid, view, [cell[0] + 0.5, (cell[1] + 1) * PLATE, cell[2] + 0.5]);
    budget.work += 1;
    const cellDoc = {
      at: [cell[0], cell[1], cell[2]],
      measured: 0, support: 0, contra: 0, proven: false, radius: null, reason: '',
    };
    if (!centerPixel || centerPixel[0] < 3 || centerPixel[1] < 3
      || centerPixel[0] > view.w - 4 || centerPixel[1] > view.h - 4) {
      cellDoc.reason = 'out-of-frame';
      doc.skipped.outOfFrame += DIR_COUNT;
      doc.cells.push(cellDoc);
      continue;
    }
    const centerMask = maskStrict(view, centerPixel[0], centerPixel[1]);
    if (centerMask !== 1) {
      cellDoc.reason = 'unregistered';
      doc.skipped.unregistered += DIR_COUNT;
      doc.cells.push(cellDoc);
      continue;
    }
    const dirs = [];
    for (const deg of DIR_DEGS) {
      const r = measureDirection({ ...ctx, cellIdx: i }, cell, deg);
      if (r.state === 'skip') {
        doc.skipped[r.reason] = (doc.skipped[r.reason] ?? 0) + 1;
        if (r.spanPx && (doc.resolution === null || r.spanPx < doc.resolution)) doc.resolution = Math.round(r.spanPx * 1e3) / 1e3;
        continue;
      }
      dirs.push({ deg, ...r });
    }
    const proof = proveCell(dirs);
    cellDoc.measured = proof.measured;
    cellDoc.support = proof.support;
    cellDoc.contra = proof.contra;
    cellDoc.proven = proof.proven;
    cellDoc.radius = proof.radius;
    cellDoc.reason = proof.reason;
    cellDoc.runSpan = proof.runSpan ?? null;
    cellDoc.diffArcsInRun = proof.diffArcsInRun ?? null;
    cellDoc.contraPairs = proof.contraPairs;
    doc.measured += proof.measured;
    doc.support += proof.support;
    doc.contra += proof.contra;
    doc.cells.push(cellDoc);
    if (budget.work > WORK_BUDGET) { doc.reason = 'budget'; doc.skipped.budget += 1; return doc; }
  }

  const contradicting = doc.cells.filter((c) => c.contraPairs > 0);
  if (contradicting.length) {
    doc.state = 'contradicts';
    doc.reason = 'surface-continues-past-rim';
    return doc;
  }
  const proven = doc.cells.filter((c) => c.proven);
  if (proven.length) {
    doc.state = 'supports';
    doc.reason = 'circular-rim-arc';
    return doc;
  }
  if (doc.measured > 0) { doc.state = 'weak'; doc.reason = 'arc-incomplete'; return doc; }
  doc.state = 'unusable';
  doc.reason = dominantSkip(doc.skipped);
  return doc;
}

// ───────────────────────── 结论 ─────────────────────────

/** 两个真实 `photoId` 的归一化视线不共线（|dot| ≤ 0.9）。 */
function nonCollinear(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return Math.abs(dot) <= NONCOLLINEAR_COS + 1e-12;
}

/**
 * 内部整组支持：**每一颗**候选圆板各自拿到 ≥2 个非共线特写视图的独立弧证据，
 * 且同一颗在两张视图里测到的半径彼此一致（稳定方向、稳定半径）。
 * 一颗可见圆板绝不能被推成整组；同一视图里的多个格不能拆成两票（证据单位是 photoId）。
 */
function internalGroup(internalViews, dirOf, cellCount) {
  const need = Math.min(MAX_CELLS, cellCount);
  const result = { ok: false, reason: '', cells: need, provenCells: 0, views: [], score: 0 };
  if (!need) { result.reason = 'no-cells'; return result; }
  const supporting = internalViews.filter((v) => v.state === 'supports');
  if (!supporting.length) { result.reason = 'no-internal-support'; return result; }

  const provenPerCell = [];
  for (let c = 0; c < need; c++) {
    const hits = supporting
      .filter((v) => v.cells?.[c]?.proven)
      .map((v) => ({ photoId: v.photoId, dir: dirOf.get(v.photoId), radius: v.cells[c].radius }));
    let pairOk = false;
    let radiusOk = true;
    for (let i = 0; i < hits.length && !pairOk; i++) {
      for (let j = i + 1; j < hits.length; j++) {
        if (!nonCollinear(hits[i].dir, hits[j].dir)) continue;
        if (Math.abs(hits[i].radius - hits[j].radius) > 0.08) { radiusOk = false; continue; }
        pairOk = true;
        break;
      }
    }
    provenPerCell.push({ cell: c, hits: hits.length, pairOk, radiusOk });
  }
  result.provenCells = provenPerCell.filter((p) => p.pairOk).length;
  result.cellsDetail = provenPerCell;
  if (result.provenCells !== need) {
    result.reason = provenPerCell.some((p) => p.pairOk && !p.radiusOk)
      ? 'internal-radius-unstable'
      : (supporting.length >= 2 ? 'internal-group-incomplete' : 'internal-single-view');
    return result;
  }
  const ids = new Set();
  for (const p of provenPerCell) {
    const hits = supporting.filter((v) => v.cells?.[p.cell]?.proven);
    for (const v of hits) ids.add(v.photoId);
  }
  const list = [...ids];
  // 非共线双方向（逐格已经各自核过；这里再核一次整组证据，防止只用同一条视线）。
  let pair = false;
  for (let i = 0; i < list.length && !pair; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (nonCollinear(dirOf.get(list[i]), dirOf.get(list[j]))) { pair = true; break; }
    }
  }
  if (!pair) { result.reason = 'collinear-views'; return result; }
  const minArcs = Math.min(...provenPerCell.map((p) => {
    const hits = supporting.filter((v) => v.cells?.[p.cell]?.proven);
    return Math.min(...hits.map((v) => v.cells[p.cell].support));
  }));
  const strength = clamp01(minArcs / (2 * MIN_ARCS));
  const corroboration = clamp01(list.length / 3);
  result.ok = true;
  result.reason = 'internal-supported';
  result.views = list;
  result.score = Math.max(0.01, round4(0.6 * strength + 0.4 * corroboration));
  return result;
}

function mergeViews(baselineViews, internalViews, closeupById) {
  const byId = new Map(internalViews.map((v) => [v.photoId, v]));
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(baselineViews) ? baselineViews : []) {
    if (!isObject(raw)) { out.push(raw); continue; }
    const entry = { ...raw };
    const internal = byId.get(raw.photoId);
    seen.add(raw.photoId);
    if (internal) {
      entry.internal = {
        state: internal.state,
        reason: internal.reason,
        measured: internal.measured,
        support: internal.support,
        contra: internal.contra,
        skipped: { ...internal.skipped },
        cells: internal.cells.map((c) => ({ ...c })),
      };
      const extState = typeof raw.state === 'string' ? raw.state : 'unusable';
      if (extState === 'contradicts' || internal.state === 'contradicts') {
        entry.state = 'contradicts';
        if (extState !== 'contradicts') entry.reason = `internal:${internal.reason}`;
      } else if (extState === 'supports' || internal.state === 'supports') {
        entry.state = 'supports';
        if (extState !== 'supports') entry.reason = `internal:${internal.reason}`;
      } else if (extState === 'weak' || internal.state === 'weak') {
        entry.state = 'weak';
        if (extState !== 'weak') entry.reason = `internal:${internal.reason}`;
      }
    } else if (closeupById.has(raw.photoId)) {
      entry.internal = {
        state: 'unusable', reason: 'not-measured', measured: 0, support: 0, contra: 0,
        skipped: emptySkips(), cells: [],
      };
    }
    out.push(entry);
  }
  // 特写视图若被基线整条丢掉（例如缺掩膜），仍然如实报告内部读数，不假装它不存在。
  for (const internal of internalViews) {
    if (seen.has(internal.photoId)) continue;
    out.push({
      photoId: internal.photoId,
      state: internal.state === 'supports' ? 'weak' : 'unusable',
      reason: 'external-unusable',
      measured: 0, support: 0, contra: 0,
      internal: {
        state: internal.state, reason: internal.reason, measured: internal.measured,
        support: internal.support, contra: internal.contra,
        skipped: { ...internal.skipped }, cells: internal.cells.map((c) => ({ ...c })),
      },
    });
  }
  return out;
}

function summarizeInternal(internalViews, group) {
  const counts = new Map();
  for (const v of internalViews) if (v.reason) counts.set(v.reason, (counts.get(v.reason) ?? 0) + 1);
  let dominant = 'no-measurement';
  for (const [key, n] of counts) {
    if (n > (counts.get(dominant) ?? 0)) dominant = key;
  }
  const contradicting = internalViews.filter((v) => v.state === 'contradicts');
  const supporting = internalViews.filter((v) => v.state === 'supports');
  let state = 'unusable';
  let reason = internalViews.length ? dominant : 'no-closeup-view';
  if (contradicting.length) { state = 'contradicts'; reason = 'surface-continues-past-rim'; }
  else if (group.ok) { state = 'supports'; reason = 'internal-supported'; }
  else if (supporting.length) { state = 'weak'; reason = group.reason; }
  else if (internalViews.some((v) => v.measured > 0)) { state = 'weak'; reason = 'arc-incomplete'; }
  return {
    state,
    reason,
    cells: { total: group.cells, proven: group.provenCells },
    supporting: supporting.map((v) => v.photoId),
    contradicting: contradicting.map((v) => v.photoId),
    closeupViews: internalViews.length,
  };
}

function evaluate(input) {
  const { model, candidate, catalog, grid } = input ?? {};
  // 外部（基线）本体：合同校验、旧强反证与旧结论全部由它负责。
  const baseline = scoreRoundEvidence(input);
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return baseline;
  if (!gridOk(grid) || !Array.isArray(model?.parts) || !model.parts.length) return baseline;
  if (!isObject(baseline) || typeof baseline.supported !== 'boolean') return baseline;

  // 基线合同拒绝（不是「形/圆」的结论）时不做内部测量：内部证据不能救不合格候选。
  const CONCLUSION_REASONS = new Set([
    'supported', 'silhouette-mismatch', 'weak-evidence', 'single-view-evidence', 'collinear-views',
    'low-resolution', 'invisible-change', 'no-controlled-background', 'budget-exceeded',
  ]);
  if (!CONCLUSION_REASONS.has(baseline.reason)) return baseline;

  const derived = deriveCells(model, candidate, catalog, grid);
  if (!derived) return baseline;
  const { cells, cellIndex } = derived;
  if (cells.length > MAX_CELLS) return baseline;

  const before = buildShapes(model.parts, catalog, null);
  const after = buildShapes(candidate.model.parts, catalog, cellIndex);
  if (!before || !after) return baseline;
  // 方板假设里这些格是普通平板（buildShapes 不给它加凸点），但真实 1×1 板也有同一颗 stud：
  // 两个假设必须带同一个凸点，否则「有没有凸点」会被误当成形状差异。
  if (!addCellStuds(before, cells)) return baseline;

  const views = viewList(grid);
  const closeups = views.filter((v) => v.closeup);
  const dirOf = new Map(views.map((v) => [v.photoId, v.dir]));
  const closeupById = new Map(closeups.map((v) => [v.photoId, v]));

  const budget = { work: 0 };
  const internalViews = closeups.map((v) => measureInternalView({
    grid, view: v.raw, dir: v.dir, cells, cellIndex, before, after, closeup: true, budget,
  }));
  // 非特写视图也带上 internal 字段（合同要求每条视图都有），内容明确写「不是特写」。
  for (const v of views) {
    if (v.closeup) continue;
    internalViews.push({
      photoId: v.photoId, closeup: false, state: 'unusable', reason: 'not-closeup',
      measured: 0, support: 0, contra: 0, skipped: { ...emptySkips(), notCloseup: 1 }, cells: [],
    });
  }

  const group = internalGroup(internalViews.filter((v) => v.closeup), dirOf, cells.length);
  const merged = mergeViews(baseline.views, internalViews, closeupById);
  const summary = summarizeInternal(internalViews.filter((v) => v.closeup), group);

  const externalContra = Array.isArray(baseline.views) && baseline.views.some((v) => v?.state === 'contradicts');
  const internalContra = internalViews.some((v) => v.closeup && v.state === 'contradicts' && v.cells.length);

  if (externalContra) {
    // 外部强反证：基线原结论（reason/score/evidence）不动，只补上逐视角的内部读数。
    return { ...baseline, views: merged, internal: summary };
  }
  const evidence = Array.isArray(baseline.evidence) ? baseline.evidence.filter((id) => typeof id === 'string') : [];
  if (internalContra) {
    return {
      supported: false,
      score: 0,
      reason: 'internal-silhouette-mismatch',
      evidence,
      views: merged,
      internal: summary,
    };
  }
  const externalSupport = baseline.supported === true && baseline.score > 0 && evidence.length > 0;
  if (externalSupport && group.ok) {
    const all = [...evidence];
    for (const id of group.views) if (!all.includes(id)) all.push(id);
    return {
      supported: true,
      score: Math.max(0.01, round4(Math.min(1, 0.5 * baseline.score + 0.5 * group.score + 0.1))),
      reason: 'supported',
      evidence: all,
      views: merged,
      internal: summary,
    };
  }
  if (externalSupport) {
    return { ...baseline, views: merged, internal: summary };
  }
  if (group.ok) {
    return {
      supported: true,
      score: group.score,
      reason: 'internal-supported',
      evidence: group.views,
      views: merged,
      internal: summary,
    };
  }
  return { ...baseline, views: merged, internal: summary };
}

/**
 * 圆板的局部特写内部证据（外部基线 + 真实 RGB 弧边测量）。
 *
 * @param {object} input
 * @param {object} input.model     改动前的完整模型 `{ parts }`
 * @param {object} input.candidate `{ id, kind:'round', model, removedIds, addedIds, physical }`
 * @param {object} input.catalog   `{ parts, colors }`（真实目录）
 * @param {object} input.grid      带 `colorViews` / `projectVoxelToView` 的诊断网格
 * @returns {{ supported: boolean, score: number, reason: string, evidence: string[],
 *             views: Array<object>, internal: object }}
 */
export function scoreRoundInternal(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch {
    try {
      return scoreRoundEvidence(input);
    } catch {
      return { supported: false, score: 0, reason: 'invalid-input', evidence: [], views: [] };
    }
  }
}
