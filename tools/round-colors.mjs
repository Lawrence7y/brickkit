/**
 * @fileoverview Phase 21-B：**逐圆板多视角颜色恢复**（只报告，不改模型、不猜透光性）。
 *
 * ── 它解决什么 ──────────────────────────────────────────────────────────────
 * 21 的 `round` 候选把**一块普通板**拆成**逐格一颗 1×1 圆板（`4073`）**，于是同一次替换会
 * 产生 1–8 颗新件，而每颗新件的颜色都必须**各自独立**判一次：一块 2×2 黄板上可能压着两颗
 * 红圆板，谁的颜色都不能由「原板是黄」推出来，也不能由「同一次替换」合并投票——这条是硬约束
 * （见 `out/phase21/specs/common.md`）。本模块就是这层判色：
 *
 *   `estimateRoundColors({model, candidate, catalog, grid}) -> {parts: [...]}`
 *
 * 每个新增 id **恰好一行** `{id, color, confidence, supported, reason, evidence, views, ...}`。
 * `color` 只可能是真实目录色号或 `null`（`0` Black 是合法色号，绝不当假值）。
 *
 * ── 取样口径（为什么这样取）───────────────────────────────────────────────────
 * 只取**原图上真正可见的**那两片表面，且都**向内收缩**：
 *
 *  · **圆柱侧面**：`4073` 实体半径 0.48 格（LDraw 4073 的 Ø7.8mm / 8mm 格距），取样半径
 *    0.38 格——离轮廓边 0.1 格，避开轮廓边的抗锯齿混色与圆柱上沿的倒角高光；高度取
 *    `0.3 / 0.5 / 0.7` 三个分位（一个分位在一个视角上只能拿到 3 个迎面像素），
 *    同时避开顶面凸点与底面倒角。
 *  · **内缩顶面**：凸点半径 0.30 格、实体半径 0.48 格，取样半径 0.39 格（两者中线）落在**环形平顶**上，
 *    既不碰凸点（凸点侧面是另一张曲面，且它的高光不来自本件反照率），也不碰边缘倒角。
 *  · **只取朝向相机的那一侧**：侧面方位角按 `dot(n, cam.dir) ≥ 0.55` 筛（`n` 为水平径向法线），
 *    顶面只在 `cam.dir[1] ≥ 0.35`（相机在上方）时才取。相机方向**只读** `view.cam.dir`
 *    （物体→相机），不从任何自由文本里猜。
 *
 * 所有投影一律复用 `grid.projectVoxelToView(x, y*PLATE, z, view, t => t)`（与雕刻、Pass 2
 * 颜色投影同一份标定），本模块不重推相机。
 *
 * ── 遮挡（为什么必须是解析几何而不是体素步进）──────────────────────────────────
 * 「保留件精确多盒」+「相邻新增件互相遮挡」都由**真实零件几何**算：
 *  · 保留件用 `partBoxes` 的**世界多盒**（y 单位是片 → ×PLATE），逐盒做射线-盒求交；
 *  · 圆件（`kind:'round'`、方形 footprint、正立无 pose/SNOT）用**圆柱**求交，而不是它外接
 *    的方盒——否则相邻两个圆板会把对方的**格角**（物理上空的）判成遮挡，正例全被自己人挡死。
 *  · 射线起点就是采样点、方向就是该视角的 `cam.dir`：任何 `t > ε` 的实体交点都算遮挡
 *    （P 落在别的件内部同样算遮挡）。宁可弃权，不拿被挡住的像素当证据。
 *
 * ── 像素有效性（分辨率 / 边缘 / 凸点 / 混色）─────────────────────────────────
 * 一个采样点要同时过五关才计一个有效像素：投影在框内、掩膜前景、`holes` 不是背景、3×3 邻域
 * 全是前景（避开轮廓边）、3×3 邻域的颜色与中心像素的 ΔE ≤ 12（避开零件缝暗线、边缘混色与
 * 小面积高光）。另外每个视角先算一次**投影足迹**（本件 8 个角点的投影像素框），任一方向
 * < 3 px 就整视角判 `unusable`（分辨率不足），绝不拿 1 个像素报一个色号。
 *
 * ── 颜色聚合与候选报告（为什么既有中位数又有次优色差距）────────────────────────
 *  · **聚合**：直接复用 `surface-color.js` 的 `robustAggregateLab`（加权中位数 + MAD 离群
 *    拒绝），专项对付高光（亮端离群）与阴影（暗端离群）这类**同视角内的少数派噪声**。
 *  · **色号**：复用 `matchLdrawShadingInvariant`（照度不变族，逐像素投票，含灰/彩互斥与
 *    增益搜索），它才是"阴影里的 Bright Pink 还是 Brown"这个问题的现成答案。
 *  · **候选报告**：在 CIELAB 上按**感知距离**报 `d1`（观测到所报色号）与 `gap = d2 − d1`
 *    （到次优色号的差距）。`d1` 大 = 拟合差；`gap` 小 = 两个色号在感知上分不开 = 证据弱。
 *    这两个数就是「弱证据」与「颜色冲突」的量化依据，不是拍脑袋的阈值。
 *    `d1/gap` 在聚合 Lab 上算，**不压 L***（`LUMINANCE_WEIGHT = 1`）：压 L 会把调色板自身的
 *    灰阶梯子（`0/72/71/15`）一起压平——实测 `15 White` 与 `494 Electric Contact Alloy` 的
 *    12.7 ΔE 在 0.7 权重下只剩 8.9，直接把白判成"分不清"。照度偏差不靠压 L 吸收，而是靠
 *    视角内鲁棒聚合 + 下面的 `EXPOSURE_DL_MAX` 曝光偏移闸门。
 *    而**色号本身**仍由照度不变匹配器给——两者分工在 `views[].matcher` 里逐视角写明，
 *    一旦两者不一致，该视角直接降级为 `weak`（`matcher-disagreement`）。
 *
 * ── 判 supported 的口径（至少两不同非共线视角可靠一致且无强反证）────────────────
 *  · 可靠视角（`supports`）：有效像素 ≥ 6、`d1 ≤ 18`、`gap ≥ 10`、两个匹配器一致。
 *  · `supported === true` 需要：支持所报色号的**可靠**视角 ≥ 2、其中至少一对来自**不同
 *    `photoId`** 且归一化 `|dot(dir_i, dir_j)| ≤ 0.9`（非共线）、且**没有**强反证
 *    （`d1 ≤ 14` 且 `gap ≥ 12` 却指向别的色号的可靠视角）。方向缺失/不可归一化的视角一律
 *    不计入非共线配对——绝不靠猜方向绕过门槛。
 *  · 只有一个可靠视角 / 全部共线 / 有强反证 → `supported = false`，但**仍可给出建议色**
 *    （`color` 非空、`confidence` 压低）。判不出来时 `color = null`。
 *  · 强反证（两个可靠视角各自咬定不同色号）→ `color = null`、`reason` 带 `view-conflict`、
 *    `conflict` 里列出双方色号与 photoId，绝不用"多数票"把冲突掩盖成一个答案。
 *
 * ── 透光性（明确不做的事）─────────────────────────────────────────────────────
 * 本模块**不判材质**：不读候选件自带的 `color`，不把「原件是什么色」当成观测，也不给出任何
 * 「这是透明件」的确认。RGB 无法区分 `Trans Clear` 与 `White`、`Trans Orange` 与 `Orange`
 * 这类相邻对，因此只做两件事：
 *   · 逐件 `material: 'unconfirmed'`（恒定，永不声称透光性）；
 *   · 若某个透明色号和**观测**的感知距离 ≤ 12，置 `transparentAmbiguity: true` 并在
 *     `reason` 里点名，同时把置信度 ×0.7。`supported` 与否**只看颜色**——因为这种歧义是
 *     材质的歧义，不是颜色的歧义，把它算成颜色证据不足同样是错误的。
 *
 * ── 边界（诚实声明）───────────────────────────────────────────────────────────
 *  · 纯同步、零网络、无随机、无全局可变状态；**不修改任何入参**（只读 `model` / `candidate`
 *    / `catalog` / `grid.colorViews`），返回值与遍历顺序只依赖入参内容。
 *  · 只处理「单块普通朝上板 → 逐格 1×1 圆板」这一种新增件；`addedIds` 里出现非 1×1 圆板
 *    的 id 时给一行 `color:null, reason:'not-round-1x1-plate'`，不猜。
 *  · `candidate.physical.valid === false`（物理不合格）时**一律不给色**（`color:null`，
 *    `supported:false`），逐视角估计仍放在 `views[]` 里供离线诊断——物理不合格不能变成照片支持。
 *  · 圆件默认是「实心圆柱」。带 pose / SNOT / 旋转的圆件没有可信的圆柱轴，退回它自己的多盒
 *    （可能偏保守地多判遮挡 → 弃权，而不是多认色）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import {
  srgbToLab,
  robustAggregateLab,
  matchLdrawShadingInvariant,
} from '../src/core/convert/parts/surface-color.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─────────────────────────── 常数（全部按物理/像素量纲）───────────────────────────

/** `4073` 实体半径：Ø7.8mm / 8mm 格距 ≈ 0.4875，取 0.48（与 LDraw 4073 外圆一致）。 */
const ROUND_BODY_RADIUS = 0.48;
/** 凸点半径：4.8mm 直径 / 8mm 格距 / 2 = 0.30。 */
const STUD_RADIUS = 0.3;
/** 侧面取样半径：离 0.48 轮廓 0.10 格（≈0.8mm），避开边缘抗锯齿与倒角高光。 */
const SIDE_SAMPLE_RADIUS = 0.38;
/** 顶面取样半径：环形平顶的中线 `(0.30 + 0.48) / 2`，离凸点与边缘各 0.09 格。 */
const TOP_SAMPLE_RADIUS = (STUD_RADIUS + ROUND_BODY_RADIUS) / 2;
/** 侧面方位角：径向法线与 −cam.dir 的余弦下限（0.55 ⇒ 只取迎面 ±57° 扇区）。 */
const FACE_FACING_MIN = 0.55;
/** 相机方向的水平/竖直分量下限：低于它就不取该组表面（掠射面无信息）。 */
const CAMERA_AXIS_MIN = 0.35;
/** 每个视角的侧面/顶面采样方位数（12/8 个方位在 1 格 ≈ 50px 时互不重叠）。 */
const SIDE_AZIMUTH_COUNT = 12;
const TOP_AZIMUTH_COUNT = 8;
/**
 * 侧面的取样高度（占件高比例）：0.3 / 0.5 / 0.7。一个高度只能在一个视角上拿到 3 个迎面像素
 * （12 方位里只有 ±57° 扇区的 3 个过 `FACE_FACING_MIN`），不够可靠；三个高度同时避开上下倒角
 * （离上/下各 0.12 格）并把有效像素提到 ~9。
 */
const SIDE_HEIGHT_FRACTIONS = [0.3, 0.5, 0.7];
/** 顶面采样高度：离顶面 0.004 格（≈0.03mm），只在几何上落到顶面内侧。 */
const TOP_SURFACE_INSET = 0.004;
/** 射线求交的 ε：小于它视为「采样点自身所在的表面」，不算遮挡。 */
const OCCLUSION_EPS = 1e-3;
/** 3×3 邻域必须全在前景（避免轮廓边混色）。 */
const EDGE_BLOCK_RADIUS = 1;
/** 3×3 邻域与中心像素的允许色差（ΔE）——零件缝暗线与边缘混色都在 1 px 尺度上超这个值。 */
const PIXEL_EDGE_TOLERANCE_DE = 12;
/** 本件投影足迹的短边下限（px）：低于它整视角判分辨率不足。 */
const MIN_FOOTPRINT_PX = 3;
/** 一个视角算「可靠」所需的最少有效像素。 */
const MIN_PIXELS_RELIABLE = 6;
/** 少于它连弱证据都不算（整视角 unusable）。 */
const MIN_PIXELS_WEAK = 2;
/** 聚合 Lab 到所报色号的允许感知距离（ΔE）上限。 */
const MAX_ACCEPT_DE = 18;
/** 到次优色号的最小感知差距（ΔE）：小于它就是"分不清"。 */
const MIN_GAP_DE = 10;
/** 构成"强反证"的另一个色号所需的最小差距。 */
const STRONG_CONTRADICT_GAP_DE = 12;
/** 构成"强反证"的另一个色号所需的拟合上限：比它还差就只是噪点，不是反证。 */
const STRONG_CONTRADICT_MAX_D1 = 14;
/** 非共线：归一化相机方向的 |dot| 上限。 */
const NON_COLLINEAR_DOT = 0.9;
/** 聚合 Lab 匹配时的 L* 权重（不压 L，见文件头）。 */
const LUMINANCE_WEIGHT = 1;
/**
 * 曝光偏移闸门：观测 L* 与所报色号的反照率 L* 相差超过它就降级为 weak。
 * **为什么需要它**：本模块不估计全图照度响应曲线（那是 `estimatePhotometricResponse` 的事），
 * 一幅整体压暗 30% 的照片会把 `71 Light Bluish Grey` 的观测推到 `72 Dark Bluish Grey` 的位置
 * （实测 ΔE 2.0），两个匹配器会**一致地**给出错的那个灰。18 L* 的闸门把这类"整幅偏亮/偏暗"
 * 的判色显式降级为弱证据（→ 只作建议），而不是假装高置信。
 */
const EXPOSURE_DL_MAX = 18;
/** 透明色号与观测的感知距离 ≤ 它 → 记录材质歧义（不确认透明）。 */
const TRANSPARENT_NEAR_DE = 12;
/** 材质歧义时的置信度折扣。 */
const TRANSPARENT_CONFIDENCE_SCALE = 0.7;

// ─────────────────────────── 目录色表（与 surface-color 同口径）────────────────────────────

let PALETTE_TABLE = null;
function colorTable() {
  if (PALETTE_TABLE) return PALETTE_TABLE;
  try {
    const p = path.join(__dirname, '../catalog/colors.json');
    PALETTE_TABLE = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')).colors || {}) : {};
  } catch {
    PALETTE_TABLE = {};
  }
  return PALETTE_TABLE;
}

function entryRgb(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (Array.isArray(entry.rgb) && entry.rgb.length >= 3) {
    const rgb = entry.rgb.slice(0, 3).map(Number);
    return rgb.every(Number.isFinite) ? rgb : null;
  }
  const clean = String(entry.hex || '').replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const OPAQUE_CACHE = new WeakMap();
/** 不透明色号的 Lab 表（透明件不参与表面色匹配，与 `nearestLdrawByLab` 同口径）。 */
function opaquePalette(table = colorTable()) {
  if (table && typeof table === 'object' && OPAQUE_CACHE.has(table)) return OPAQUE_CACHE.get(table);
  const list = [];
  for (const [id, entry] of Object.entries(table || {})) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') continue;
    if (entry.alpha != null && Number(entry.alpha) < 1) continue;
    const rgb = entryRgb(entry);
    if (!rgb) continue;
    const [L, a, b] = srgbToLab(rgb[0], rgb[1], rgb[2]);
    list.push({ id: numId, rgb, lab: [L, a, b] });
  }
  if (table && typeof table === 'object') OPAQUE_CACHE.set(table, list);
  return list;
}

const TRANSPARENT_CACHE = new WeakMap();
function transparentPalette(table = colorTable()) {
  if (table && typeof table === 'object' && TRANSPARENT_CACHE.has(table)) return TRANSPARENT_CACHE.get(table);
  const list = [];
  for (const [id, entry] of Object.entries(table || {})) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') continue;
    if (!(entry.alpha != null && Number(entry.alpha) < 1)) continue;
    const rgb = entryRgb(entry);
    if (!rgb) continue;
    const [L, a, b] = srgbToLab(rgb[0], rgb[1], rgb[2]);
    list.push({ id: numId, lab: [L, a, b] });
  }
  if (table && typeof table === 'object') TRANSPARENT_CACHE.set(table, list);
  return list;
}

/** 观测 Lab → 某个色号的感知距离（L* 按 `luminanceWeight` 加权，默认不降权）。 */
function deTo(lab, entryLab, luminanceWeight = LUMINANCE_WEIGHT) {
  return Math.hypot(
    luminanceWeight * (lab[0] - entryLab[0]),
    lab[1] - entryLab[1],
    lab[2] - entryLab[2],
  );
}

/**
 * 观测 Lab 的目标色号：所给 `colorId` 的 `d1`，以及「**除它以外**最近的另一个色号」的 `d2`。
 * `gap = d2 − d1` 就是次优色差距；`d2` 只在不等于 `colorId` 的色号里找，绝不把同一个色号
 * 算成自己的竞争者。
 */
function candidateMargins(lab, colorId, table = colorTable()) {
  const list = opaquePalette(table);
  let d1 = null;
  let chosenLab = null;
  for (const p of list) if (p.id === colorId) { d1 = deTo(lab, p.lab); chosenLab = p.lab; break; }
  if (d1 == null) return null;
  let d2 = Infinity;
  let second = null;
  for (const p of list) {
    if (p.id === colorId) continue;
    const d = deTo(lab, p.lab);
    if (d < d2) { d2 = d; second = p.id; }
  }
  if (!Number.isFinite(d2)) return { d1, d2: null, gap: null, second: null, chosenLab };
  return { d1, d2, gap: d2 - d1, second, chosenLab };
}

/** 观测 Lab 的不透明最近色号（仅用于"两个匹配器是否一致"的交叉核对）。 */
function nearestOpaqueByLab(lab, table = colorTable()) {
  let best = null;
  for (const p of opaquePalette(table)) {
    const d = deTo(lab, p.lab);
    if (!best || d < best.d) best = { id: p.id, d };
  }
  return best;
}

/**
 * 透明材质歧义：观测与任何一个**透明**色号的感知距离 ≤ 12。
 * 注意它只回答"这张像素是否也可能来自一个透明件"，**不回答**"它是不是透明件"。
 */
function transparentNear(lab, table = colorTable()) {
  let best = null;
  for (const p of transparentPalette(table)) {
    const d = deTo(lab, p.lab);
    if (!best || d < best.d) best = { id: p.id, d };
  }
  return best && best.d <= TRANSPARENT_NEAR_DE ? best : null;
}

// ─────────────────────────── 几何：零件 → 遮挡图元 ────────────────────────────

/** 世界盒（x/z 格，y 已换算成「格」单位；与 `projectVoxelToView` 的 y 同一量纲）。 */
function worldBoxes(part, def) {
  let boxes = null;
  try {
    boxes = partBoxes(part, def);
  } catch {
    boxes = null;
  }
  if (!Array.isArray(boxes) || !boxes.length) {
    // 盒算不出来（缺 def / 未登记 pose）：退回尺寸盒，宁可多判遮挡（→ 弃权），不放大证据。
    const size = Array.isArray(def?.size) ? def.size : [1, 1];
    const h = Number(def?.h) || 1;
    const at = Array.isArray(part?.at) ? part.at : [0, 0, 0];
    const [sx, sz] = size;
    return [{
      x0: at[0], x1: at[0] + sx,
      y0: at[1] * PLATE, y1: (at[1] + h) * PLATE,
      z0: at[2], z1: at[2] + sz,
    }];
  }
  return boxes.map((b) => ({
    x0: b.x0, x1: b.x1,
    y0: b.y0 * PLATE, y1: b.y1 * PLATE,
    z0: b.z0, z1: b.z1,
  }));
}

/** 正立、无 pose/SNOT/旋转的方形圆件才好用圆柱；其它情况一律用多盒。 */
function isUprightCylinder(part, def) {
  if (!def || def.kind !== 'round') return false;
  const size = Array.isArray(def.size) ? def.size : null;
  if (!size || size[0] !== size[1]) return false;
  if ((part.rot ?? 0) !== 0) return false;
  if (part.pose != null) return false;
  if (part.snot != null && Number(part.snot) !== 0) return false;
  if (part.up != null && part.up !== '+y') return false;
  if (!Array.isArray(part.at)) return false;
  return true;
}

/**
 * 一个零件在**遮挡求解**里的图元列表：圆件是竖直圆柱，其余是它的真实多盒。
 * 返回的每个图元都带 `partId`，射线求交时按 id 跳过自己（同一颗件不遮自己）。
 */
function partPrimitives(part, def) {
  if (!part || typeof part !== 'object') return [];
  if (def && def.occupies === false) return [];
  const partId = part.id;
  if (isUprightCylinder(part, def)) {
    const size = def.size[0];
    const h = Number(def.h) || 1;
    const at = part.at;
    return [{
      kind: 'cylinder',
      partId,
      cx: at[0] + size / 2,
      cz: at[2] + size / 2,
      r: ROUND_BODY_RADIUS * size,
      y0: at[1] * PLATE,
      y1: (at[1] + h) * PLATE,
    }];
  }
  return worldBoxes(part, def).map((b) => ({ kind: 'box', partId, ...b }));
}

// ─────────────────────────── 射线求交 ────────────────────────────

/** 射线 vs 轴对齐盒（slab 法）。返回进入/离开参数，无交返回 null。 */
function rayBox(origin, dir, box) {
  let tmin = -Infinity, tmax = Infinity;
  const lo = [box.x0, box.y0, box.z0];
  const hi = [box.x1, box.y1, box.z1];
  for (let i = 0; i < 3; i++) {
    const o = origin[i], d = dir[i];
    if (Math.abs(d) < 1e-9) {
      if (o < lo[i] || o > hi[i]) return null;
      continue;
    }
    let t1 = (lo[i] - o) / d;
    let t2 = (hi[i] - o) / d;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return null;
  }
  return { tmin, tmax };
}

/** 射线 vs 竖直圆柱（侧壁无限高圆柱 ∩ y 区间）。 */
function rayCylinder(origin, dir, prim) {
  const ox = origin[0] - prim.cx;
  const oz = origin[2] - prim.cz;
  const a = dir[0] * dir[0] + dir[2] * dir[2];
  const b = 2 * (ox * dir[0] + oz * dir[2]);
  const c = ox * ox + oz * oz - prim.r * prim.r;
  let tmin, tmax;
  if (a < 1e-12) {
    if (c > 0) return null;
    tmin = -Infinity;
    tmax = Infinity;
  } else {
    const disc = b * b - 4 * a * c;
    if (disc < 0) return null;
    const s = Math.sqrt(disc);
    tmin = (-b - s) / (2 * a);
    tmax = (-b + s) / (2 * a);
  }
  const dy = dir[1];
  if (Math.abs(dy) < 1e-12) {
    if (origin[1] < prim.y0 || origin[1] > prim.y1) return null;
  } else {
    let t1 = (prim.y0 - origin[1]) / dy;
    let t2 = (prim.y1 - origin[1]) / dy;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
  }
  if (!(tmax > tmin)) return null;
  return { tmin, tmax };
}

/**
 * 从 `point` 沿 `dir`（物体→相机）走，是否被**别的件**挡住。
 * 只有 `t > OCCLUSION_EPS` 的实体交点才算遮挡；采样点落在别的件内部同样算遮挡。
 */
function isOccluded(point, dir, primitives, skipPartId) {
  for (const prim of primitives) {
    if (prim.partId === skipPartId) continue;
    const hit = prim.kind === 'cylinder'
      ? rayCylinder(point, dir, prim)
      : rayBox(point, dir, prim);
    if (!hit) continue;
    if (hit.tmax <= OCCLUSION_EPS) continue;
    return true;
  }
  return false;
}

// ─────────────────────────── 视角 / 投影工具 ────────────────────────────

function normalizedDir(view) {
  const d = view?.cam?.dir;
  if (!Array.isArray(d) || d.length < 3) return null;
  const v = [Number(d[0]), Number(d[1]), Number(d[2])];
  if (!v.every(Number.isFinite)) return null;
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!(n > 1e-6)) return null;
  return [v[0] / n, v[1] / n, v[2] / n];
}

function viewShapeOk(view) {
  if (!view || typeof view !== 'object') return false;
  if (!Number.isFinite(view.w) || !Number.isFinite(view.h) || view.w <= 0 || view.h <= 0) return false;
  if (!view.mask || view.mask.length < view.w * view.h) return false;
  return true;
}

function bytesPerPixel(view) {
  const img = view.colorImg;
  if (!img || typeof img.length !== 'number') return 0;
  const total = view.w * view.h;
  if (img.length === total * 4) return 4;
  if (img.length === total * 3) return 3;
  return 0;
}

function readPixel(view, bpp, px, py) {
  if (!bpp) return null;
  const x = Math.round(px);
  const y = Math.round(py);
  if (x < 0 || y < 0 || x >= view.w || y >= view.h) return null;
  const p = y * view.w + x;
  if (!view.mask[p]) return null;
  if (view.holes && view.holes[p]) return null;
  const i = p * bpp;
  const img = view.colorImg;
  if (bpp === 4 && !(img[i + 3] > 0)) return null;
  const rgb = [Number(img[i]), Number(img[i + 1]), Number(img[i + 2])];
  if (!rgb.every(Number.isFinite)) return null;
  return { rgb, p };
}

function interiorOk(view, px, py) {
  const x = Math.round(px);
  const y = Math.round(py);
  const r = EDGE_BLOCK_RADIUS;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= view.w || ny >= view.h) return false;
      const p = ny * view.w + nx;
      if (!view.mask[p]) return false;
      if (view.holes && view.holes[p]) return false;
    }
  }
  return true;
}

/** 3×3 邻域与中心像素的色差都必须 ≤ 12：零件缝暗线、轮廓混色、小高光都在这一关被挡下。 */
function neighborhoodUniform(view, bpp, px, py, centerLab) {
  const x = Math.round(px);
  const y = Math.round(py);
  const r = EDGE_BLOCK_RADIUS;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      if (dx === 0 && dy === 0) continue;
      const px2 = x + dx;
      const py2 = y + dy;
      if (px2 < 0 || py2 < 0 || px2 >= view.w || py2 >= view.h) return false;
      const p = py2 * view.w + px2;
      if (!view.mask[p]) return false;
      if (view.holes && view.holes[p]) return false;
      const i = p * bpp;
      const img = view.colorImg;
      if (bpp === 4 && !(img[i + 3] > 0)) return false;
      const lab = srgbToLab(img[i], img[i + 1], img[i + 2]);
      const de = Math.hypot(lab[0] - centerLab[0], lab[1] - centerLab[1], lab[2] - centerLab[2]);
      if (!(de <= PIXEL_EDGE_TOLERANCE_DE)) return false;
    }
  }
  return true;
}

// ─────────────────────────── 采样点 ────────────────────────────

/**
 * 一枚圆板的候选采样表面（世界坐标，y 已乘 PLATE）。
 * `w` 是聚合权重：越正对相机越可信（掠射面的观测被压暗得最厉害）。
 */
function sampleCandidates(part, def, dir) {
  const at = part.at;
  const [sx, sz] = Array.isArray(def?.size) ? def.size : [1, 1];
  const h = Number(def?.h) || 1;
  const cx = at[0] + sx / 2;
  const cz = at[2] + sz / 2;
  const y0 = at[1] * PLATE;
  const y1 = (at[1] + h) * PLATE;
  const out = [];

  const dirH = Math.hypot(dir[0], dir[2]);
  if (dirH >= CAMERA_AXIS_MIN) {
    const ux = dir[0] / dirH;
    const uz = dir[2] / dirH;
    for (let i = 0; i < SIDE_AZIMUTH_COUNT; i++) {
      const th = (2 * Math.PI * i) / SIDE_AZIMUTH_COUNT;
      const nx = Math.cos(th);
      const nz = Math.sin(th);
      const facing = nx * ux + nz * uz;
      if (facing < FACE_FACING_MIN) continue;
      for (const fy of SIDE_HEIGHT_FRACTIONS) {
        out.push({
          kind: 'side',
          p: [cx + SIDE_SAMPLE_RADIUS * nx, y0 + fy * (y1 - y0), cz + SIDE_SAMPLE_RADIUS * nz],
          normal: [nx, 0, nz],
          w: facing,
        });
      }
    }
  }
  if (dir[1] >= CAMERA_AXIS_MIN) {
    const yTop = y1 - TOP_SURFACE_INSET;
    for (let i = 0; i < TOP_AZIMUTH_COUNT; i++) {
      const th = (2 * Math.PI * i) / TOP_AZIMUTH_COUNT;
      const nx = Math.cos(th);
      const nz = Math.sin(th);
      out.push({
        kind: 'top',
        p: [cx + TOP_SAMPLE_RADIUS * nx, yTop, cz + TOP_SAMPLE_RADIUS * nz],
        normal: [0, 1, 0],
        w: dir[1],
      });
    }
  }
  return out;
}

/** 本件 8 个角点的投影像素框（分辨率闸门用；不能只用中截面，否则侧视会退化成一条线）。 */
function footprint(project, view, box) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let k = 0; k < 8; k++) {
    const x = (k & 1) ? box.x1 : box.x0;
    const y = (k & 2) ? box.y1 : box.y0;
    const z = (k & 4) ? box.z1 : box.z0;
    const [px, py] = project(x, y, z, view, (t) => t);
    if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { w: maxX - minX, h: maxY - minY };
}

// ─────────────────────────── 单视角判色 ────────────────────────────

/**
 * 一个视角对一颗新件的独立估计。返回
 * `{photoId, state, pixels, color, confidence, d1, gap, occluded, dropped, reason, ...}`。
 */
function estimateView(ctx, part, view) {
  const { project, primitives, table, cellBox, def } = ctx;
  const dir = normalizedDir(view);
  const photoId = view?.photoId ?? null;
  const base = {
    photoId,
    state: 'unusable',
    pixels: 0,
    samples: 0,
    occluded: 0,
    dropped: 0,
    color: null,
    confidence: 0,
    d1: null,
    gap: null,
    reason: null,
  };
  if (!photoId) return { ...base, reason: 'view-has-no-photoId' };
  if (!dir) return { ...base, reason: 'view-has-no-cam-dir' };
  if (!viewShapeOk(view)) return { ...base, reason: 'view-has-no-mask' };
  const bpp = bytesPerPixel(view);
  if (!bpp) return { ...base, reason: 'view-has-no-color-img' };

  const fp = footprint(project, view, cellBox);
  if (!fp) return { ...base, reason: 'projection-failed' };
  const shortSide = Math.min(fp.w, fp.h);
  if (!(shortSide >= MIN_FOOTPRINT_PX)) {
    return { ...base, reason: 'resolution-too-low', footprintPx: [round2(fp.w), round2(fp.h)] };
  }

  const candidates = sampleCandidates(part, def, dir);
  if (!candidates.length) return { ...base, reason: 'no-camera-facing-surface' };

  const samples = [];
  const seen = new Set();
  let occluded = 0;
  let dropped = 0;
  for (const cand of candidates) {
    const [px, py] = project(cand.p[0], cand.p[1], cand.p[2], view, (t) => t);
    if (!Number.isFinite(px) || !Number.isFinite(py)) { dropped++; continue; }
    const x = Math.round(px);
    const y = Math.round(py);
    if (x < 0 || y < 0 || x >= view.w || y >= view.h) { dropped++; continue; }
    const pixel = readPixel(view, bpp, px, py);
    if (!pixel) { dropped++; continue; }
    if (seen.has(pixel.p)) continue; // 同一像素只计一次
    const centerLab = srgbToLab(pixel.rgb[0], pixel.rgb[1], pixel.rgb[2]);
    if (!interiorOk(view, px, py)) { dropped++; continue; }
    if (!neighborhoodUniform(view, bpp, px, py, centerLab)) { dropped++; continue; }
    if (isOccluded(cand.p, dir, primitives, part.id)) { occluded++; continue; }
    seen.add(pixel.p);
    samples.push({ rgb: pixel.rgb, w: cand.w, kind: cand.kind, pixel: pixel.p });
  }

  const pixels = samples.length;
  if (pixels < MIN_PIXELS_WEAK) {
    return {
      ...base,
      pixels,
      samples: candidates.length,
      occluded,
      dropped,
      reason: occluded >= MIN_PIXELS_WEAK ? 'occluded' : 'too-few-valid-pixels',
    };
  }

  const agg = robustAggregateLab(samples, { outlierK: 3, outlierMinSamples: 3, minKept: 2 });
  const kept = agg.kept;
  const vote = new Map();
  let voteTotal = 0;
  for (let i = 0; i < samples.length; i++) {
    if (kept && kept[i] === 0) continue;
    const id = matchLdrawShadingInvariant(samples[i].rgb, table);
    if (!Number.isFinite(id)) continue;
    const w = Number(samples[i].w) > 0 ? Number(samples[i].w) : 1e-6;
    vote.set(id, (vote.get(id) || 0) + w);
    voteTotal += w;
  }
  if (!voteTotal) {
    return { ...base, pixels, samples: candidates.length, occluded, dropped, reason: 'color-match-failed' };
  }
  let color = null;
  let bestVote = -Infinity;
  for (const [id, w] of vote.entries()) {
    if (w > bestVote || (w === bestVote && color != null && id < color)) {
      bestVote = w;
      color = id;
    }
  }
  const voteShare = bestVote / voteTotal;
  const nearest = nearestOpaqueByLab(agg.lab, table);
  const margins = candidateMargins(agg.lab, color, table);

  const view_ = {
    ...base,
    pixels,
    samples: candidates.length,
    occluded,
    dropped,
    color,
    keptPixels: kept ? countKept(kept) : samples.length,
    rejected: agg.rejected,
    voteShare: round4(voteShare),
    nearLab: nearest ? { color: nearest.id, d: round2(nearest.d) } : null,
    matcher: nearest && nearest.id === color ? 'agrees' : 'disagrees',
    d1: margins ? round2(margins.d1) : null,
    d2: margins && margins.d2 != null ? round2(margins.d2) : null,
    gap: margins && margins.gap != null ? round2(margins.gap) : null,
    second: margins ? margins.second : null,
    exposureDl: margins && margins.chosenLab ? round2(agg.lab[0] - margins.chosenLab[0]) : null,
    lab: [round2(agg.lab[0]), round2(agg.lab[1]), round2(agg.lab[2])],
    reason: 'ok',
  };
  // 逐视角置信度**全部都算**（弱视角也给数），只由 `state` 区分它是否算证据。
  view_.confidence = round4(margins && view_.d1 != null ? viewConfidence(view_) : 0);
  const transparency = transparentNear(agg.lab, table);
  if (transparency) view_.transparentNear = { color: transparency.id, d: round2(transparency.d) };

  // ── 单视角可靠度分级（按像素量 → 拟合差 → 次优色差距 → 两个匹配器是否一致，逐级降级）──
  if (pixels < MIN_PIXELS_RELIABLE) {
    return { ...view_, state: 'weak', reason: 'few-valid-pixels' };
  }
  if (!margins) {
    return { ...view_, state: 'weak', reason: 'color-not-in-catalog' };
  }
  if (view_.d1 > MAX_ACCEPT_DE) {
    return { ...view_, state: 'weak', reason: 'poor-fit' };
  }
  if (view_.gap == null || view_.gap < MIN_GAP_DE) {
    return { ...view_, state: 'weak', reason: 'ambiguous-color' };
  }
  if (view_.matcher === 'disagrees') {
    return { ...view_, state: 'weak', reason: 'matcher-disagreement' };
  }
  if (view_.exposureDl != null && Math.abs(view_.exposureDl) > EXPOSURE_DL_MAX) {
    return { ...view_, state: 'weak', reason: 'exposure-offset' };
  }
  view_.state = 'supports';
  return view_;
}

function viewConfidence(v) {
  const pixelFactor = Math.min(1, v.pixels / 16);
  const fitFactor = clamp01(1 - v.d1 / (MAX_ACCEPT_DE * 1.5));
  const gapFactor = clamp01(v.gap / (MIN_GAP_DE * 2));
  const voteFactor = clamp01(v.voteShare ?? 0);
  return 0.3 * pixelFactor + 0.3 * fitFactor + 0.25 * gapFactor + 0.15 * voteFactor;
}

// ─────────────────────────── 跨视角裁决 ────────────────────────────

const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function countKept(kept) {
  let n = 0;
  for (let i = 0; i < kept.length; i++) if (kept[i]) n++;
  return n;
}

/** 两个视角是否**真实注册的非共线**机位：方向都必须可归一化，且 |dot| ≤ 0.9。 */
function nonCollinear(a, b) {
  const da = normalizedDir(a);
  const db = normalizedDir(b);
  if (!da || !db) return false;
  const dot = da[0] * db[0] + da[1] * db[1] + da[2] * db[2];
  return Math.abs(dot) <= NON_COLLINEAR_DOT;
}

function hasNonCollinearPair(views) {
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      if (views[i].photoId === views[j].photoId) continue; // 同一个 photoId 不重复计票
      if (nonCollinear(views[i].view, views[j].view)) return true;
    }
  }
  return false;
}

/**
 * 跨视角裁决。返回 `{color, supported, confidence, reason, evidence, views, conflict, weak}`。
 * 所有票都只来自**各自独立估计**的视角；同一 `photoId` 只算一次。
 */
function reconcile(views) {
  const reliable = views.filter((v) => v.state === 'supports' && v.color != null);
  if (!reliable.length) {
    const anyPixels = views.some((v) => v.pixels >= MIN_PIXELS_WEAK);
    return {
      color: null,
      supported: false,
      confidence: 0,
      reason: `${anyPixels ? 'no-reliable-view' : 'no-usable-pixels'}${weakNotes(views)}`,
      evidence: [],
      views,
      conflict: null,
      weak: true,
    };
  }

  // 按色号分组（同 photoId 只算一次；同一视角已在上面各自独立估计过）。
  const groups = new Map();
  for (const v of reliable) {
    if (!groups.has(v.color)) groups.set(v.color, []);
    groups.get(v.color).push(v);
  }
  const ranked = [...groups.entries()].map(([color, list]) => {
    const ids = uniquePhotoIds(list);
    const meanD1 = list.reduce((s, v) => s + (v.d1 ?? 0), 0) / list.length;
    return { color, list, ids, meanD1, paired: hasNonCollinearPair(list.map((v) => ({ photoId: v.photoId, view: v.view }))) };
  }).sort((a, b) => (b.ids.length - a.ids.length)
    || (a.meanD1 - b.meanD1)
    || (a.color - b.color));
  const chosen = ranked[0];

  const supporting = chosen.list;
  const supportingIds = new Set(supporting);
  const strongOpposition = reliable.filter((v) => v.color !== chosen.color
    && !supportingIds.has(v)
    && (v.gap ?? 0) >= STRONG_CONTRADICT_GAP_DE
    && (v.d1 ?? Infinity) <= STRONG_CONTRADICT_MAX_D1);

  const marked = views.map((v) => {
    if (supportingIds.has(v)) return v;
    if (strongOpposition.includes(v)) return { ...v, state: 'contradicts' };
    if (v.state === 'supports') return { ...v, state: 'weak', reason: 'outvoted-by-other-views' };
    return v;
  });

  const evidence = uniquePhotoIds(supporting);
  const agreeRatio = supporting.length / Math.max(1, supporting.length + strongOpposition.length);

  if (strongOpposition.length) {
    const conflict = {
      colors: [...new Set([chosen.color, ...strongOpposition.map((v) => v.color)])].sort((a, b) => a - b),
      photoIds: uniquePhotoIds([...supporting, ...strongOpposition]),
      detail: [
        { color: chosen.color, photoIds: evidence },
        ...strongOpposition.map((v) => ({ color: v.color, photoIds: [v.photoId] })),
      ],
    };
    return {
      color: null,
      supported: false,
      confidence: 0,
      reason: `view-conflict: ${conflict.colors.join(' vs ')} 在 ${conflict.photoIds.join(', ')} 上互不相容`,
      evidence: [],
      views: marked,
      conflict,
      weak: false,
    };
  }

  const minConf = Math.min(...supporting.map((v) => v.confidence ?? 0));
  const confidence = round4(clamp01(minConf * agreeRatio));

  if (evidence.length >= 2 && chosen.paired) {
    return {
      color: chosen.color,
      supported: true,
      confidence,
      reason: `${supporting.length} 个可靠视角一致（${evidence.join(', ')}），无强反证`,
      evidence,
      views: marked,
      conflict: null,
      weak: false,
    };
  }

  const why = evidence.length < 2
    ? `single-view: 只有 ${evidence.join(', ')} 一个可靠视角`
    : `collinear-views: ${evidence.join(', ')} 的机位共线（|dot|>${NON_COLLINEAR_DOT}），无法交叉验证`;
  return {
    color: chosen.color,
    supported: false,
    confidence: round4(Math.min(0.45, confidence * 0.6)),
    reason: `${why}（仅作建议，不作支持）${weakNotes(views)}`,
    evidence,
    views: marked,
    conflict: null,
    weak: true,
  };
}

/** 把「哪些视角弱、弱在哪」压成一句，挂到未支持件的 reason 上（弱证据必须可追溯）。 */
/**
 * 把「哪些视角为什么不能用」压成一句挂到未支持件的 reason 上。
 *
 * 非 `ok` 的视角**全部**要写出来（`weak` 与 `unusable` 都算）：只写弱证据会让「被实物挡死」
 * 与「分辨率不足」与「没有彩色图」在件级只剩同一句 `no-usable-pixels`——那等于把三种不同的
 * 事实撚平成同一种弃权。错误输入与真实缺证据必须可区分，所以逐视角的原因必须可追溯。
 */
function weakNotes(views) {
  const notes = [];
  for (const v of views) {
    if (!v.reason || v.reason === 'ok') continue;
    if (v.state !== 'weak' && v.state !== 'unusable') continue;
    const note = `${v.photoId}=${v.reason}`;
    if (!notes.includes(note)) notes.push(note);
  }
  return notes.length ? `；逐视角原因：${notes.join(', ')}` : '';
}

function uniquePhotoIds(list) {
  const out = [];
  for (const v of list) {
    if (v?.photoId == null) continue;
    if (!out.includes(v.photoId)) out.push(v.photoId);
  }
  return out;
}

// ─────────────────────────── 入口 ────────────────────────────

function partsOf(modelLike) {
  if (!modelLike) return null;
  if (Array.isArray(modelLike)) return modelLike;
  if (Array.isArray(modelLike.parts)) return modelLike.parts;
  return null;
}

function addedIdOf(entry) {
  if (entry == null) return null;
  if (typeof entry === 'string' || typeof entry === 'number') return entry;
  if (typeof entry === 'object' && entry.id != null) return entry.id;
  return null;
}

/**
 * 逐圆板多视角颜色恢复。
 *
 * @param {object} input
 * @param {object} input.model     当前（替换前）模型，仅供缺省取值；`candidate.model` 优先
 * @param {object} input.candidate 21 候选 `{id, kind:'round', model, removedIds, addedIds,
 *                                 physical:{valid, reasons}}`
 * @param {object} input.catalog   合并目录 `{parts:{[id]:def}}`（只读）
 * @param {object} input.grid      带 `colorViews` / `projectVoxelToView` 的网格（只读）
 * @returns {{parts: Array<{id:*, color:number|null, confidence:number, supported:boolean,
 *   reason:string, evidence:string[], views:Array, material:'unconfirmed',
 *   transparentAmbiguity:boolean, weak:boolean, conflict:object|null}>}}
 */
export function estimateRoundColors(input = {}) {
  const { model, candidate, catalog, grid } = input || {};
  const addedRaw = Array.isArray(candidate?.addedIds) ? candidate.addedIds : [];
  const addedIds = [];
  for (const entry of addedRaw) {
    const id = addedIdOf(entry);
    if (id != null && !addedIds.includes(id)) addedIds.push(id);
  }
  if (!addedIds.length) return { parts: [] };

  const modelParts = partsOf(candidate?.model) || partsOf(model);
  const byId = new Map();
  const byIdText = new Map();
  if (Array.isArray(modelParts)) {
    for (const p of modelParts) {
      if (!p || p.id == null) continue;
      if (!byId.has(p.id)) byId.set(p.id, p);
      // 二级索引：模型里已有 `id: 3`（数字）而 `addedIds` 里写 `'3'`（字符串）这种类型抖动。
      // 只做「唯一命中」的兼容：两个不同件规范化后撞车就不猜（宁可报 added-part-missing）。
      const key = String(p.id);
      byIdText.set(key, byIdText.has(key) && byIdText.get(key) !== p ? null : p);
    }
  }
  const partById = (id) => {
    if (byId.has(id)) return byId.get(id);
    const hit = byIdText.get(String(id));
    return hit === null ? undefined : hit;
  };
  const defs = catalog && typeof catalog.parts === 'object' ? catalog.parts : {};
  const views = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  const project = typeof grid?.projectVoxelToView === 'function' ? grid.projectVoxelToView.bind(grid) : null;

  const physicalInvalid = candidate?.physical && candidate.physical.valid === false;
  const physicalReasons = physicalInvalid && Array.isArray(candidate.physical.reasons)
    ? candidate.physical.reasons.slice() : [];

  const unavailable = (id, reason, extra = {}) => ({
    id,
    color: null,
    confidence: 0,
    supported: false,
    reason,
    evidence: [],
    views: [],
    material: 'unconfirmed',
    transparentAmbiguity: false,
    weak: true,
    conflict: null,
    ...extra,
  });

  // 遮挡图元只依赖目录 + 模型，建一次；圆件用圆柱、其余用真实多盒。
  const primitives = [];
  if (Array.isArray(modelParts)) {
    for (const p of modelParts) {
      if (!p || p.id == null) continue;
      const def = defs[p.part];
      primitives.push(...partPrimitives(p, def));
    }
  }

  const table = colorTable();
  const out = [];

  for (const id of addedIds) {
    const part = partById(id);
    if (!part) { out.push(unavailable(id, 'added-part-missing')); continue; }
    if (!Array.isArray(part.at)) { out.push(unavailable(id, 'added-part-has-no-position')); continue; }
    const def = defs[part.part];
    if (!def) { out.push(unavailable(id, 'added-part-not-in-catalog')); continue; }
    const size = Array.isArray(def.size) ? def.size : null;
    if (def.kind !== 'round' || !size || size[0] !== 1 || size[1] !== 1 || Number(def.h) !== 1) {
      out.push(unavailable(id, 'not-round-1x1-plate'));
      continue;
    }
    if (physicalInvalid) {
      // 物理不合格 → 不给色（但把逐视角估计留在 views 里，供离线诊断）。
      const diagnostic = project && views.length
        ? views.map((v) => estimateView({
          project,
          primitives,
          table,
          def,
          cellBox: cellBoxOf(part, def),
        }, part, v))
        : [];
      out.push(unavailable(id, `physics-invalid: ${physicalReasons.join('; ') || 'candidate.physical.valid=false'}`, {
        views: diagnostic,
      }));
      continue;
    }
    if (!project) { out.push(unavailable(id, 'grid-has-no-projectVoxelToView')); continue; }
    if (!views.length) { out.push(unavailable(id, 'grid-has-no-colorViews')); continue; }

    const ctx = { project, primitives, table, def, cellBox: cellBoxOf(part, def) };
    const viewResults = views.map((v) => {
      try {
        return estimateView(ctx, part, v);
      } catch (err) {
        // 单视角失败不得冒充"证据"：记 unusable，其余视角照常。
        return {
          photoId: v?.photoId ?? null,
          state: 'unusable',
          pixels: 0,
          samples: 0,
          occluded: 0,
          dropped: 0,
          color: null,
          confidence: 0,
          d1: null,
          gap: null,
          reason: `view-error: ${err && err.message ? err.message : String(err)}`,
          view: v,
        };
      }
    });
    // 视角结果里带上 view 本身（非可枚举之外无副作用；裁决做非共线判定要用真实 cam.dir）。
    for (let i = 0; i < viewResults.length; i++) viewResults[i].view = views[i];

    const verdict = reconcile(viewResults);
    const obsLab = verdict.color == null ? null : averageSupportingLab(viewResults, verdict.color);
    const ambiguity = verdict.color == null
      ? null
      : (obsLab ? transparentNear(obsLab, table) : transparencyFromViews(viewResults, table));
    let confidence = verdict.confidence;
    if (ambiguity && confidence > 0) confidence = round4(confidence * TRANSPARENT_CONFIDENCE_SCALE);
    const reasonBase = verdict.reason;
    const reason = ambiguity
      ? `${reasonBase}；材质不确定：观测与透明色号 ${ambiguity.id} 的 ΔE=${round2(ambiguity.d)}，RGB 无法区分，不给透明材质的确认`
      : reasonBase;

    out.push({
      id,
      color: verdict.color,
      confidence,
      supported: verdict.supported,
      reason,
      evidence: verdict.evidence,
      views: verdict.views.map(publicView),
      material: 'unconfirmed',
      transparentAmbiguity: Boolean(ambiguity),
      weak: verdict.weak,
      conflict: verdict.conflict,
    });
  }
  return { parts: out };
}

function cellBoxOf(part, def) {
  const [sx, sz] = Array.isArray(def?.size) ? def.size : [1, 1];
  const h = Number(def?.h) || 1;
  return {
    x0: part.at[0], x1: part.at[0] + sx,
    y0: part.at[1] * PLATE, y1: (part.at[1] + h) * PLATE,
    z0: part.at[2], z1: part.at[2] + sz,
  };
}

function averageSupportingLab(viewResults, color) {
  if (color == null) return null;
  let n = 0;
  const acc = [0, 0, 0];
  for (const v of viewResults) {
    if (v.color !== color || !Array.isArray(v.lab)) continue;
    n++;
    for (let i = 0; i < 3; i++) acc[i] += v.lab[i];
  }
  if (!n) return null;
  return [acc[0] / n, acc[1] / n, acc[2] / n];
}

function transparencyFromViews(viewResults, table) {
  let best = null;
  for (const v of viewResults) {
    if (!v.transparentNear) continue;
    if (!best || v.transparentNear.d < best.d) best = v.transparentNear;
  }
  if (!best) return null;
  return { id: best.color, d: best.d };
}

/** 对外的视角行：去掉内部用的 `view` 引用（不把整份 mask/colorImg 带进返回值）。 */
function publicView(v) {
  const { view, ...rest } = v;
  return rest;
}
