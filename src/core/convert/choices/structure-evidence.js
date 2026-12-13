/**
 * @fileoverview 结构拆合候选的独立照片证据打分（Phase 17-G / 接口 B）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * A（`structure-search.js`）会提出「同层同片高同色同类的普通 brick / plate 之间把一颗拆成多颗、
 * 多颗合成一颗、多对多移缝，或单件在自由端伸缩一格」。本模块只回答一件事：真实照片能不能独立
 * 证实这次结构改动。返回 `{ supported, reason, score, evidence }`；`evidence` 只放真正支持它的照片 ID。
 *
 * ── 两条判据通路 ────────────────────────────────────────────────────────────
 *  1. **等占据（拆 / 合 / 移缝）**：先用归属差找出新增接缝与消失接缝（现状 / 候选各自的归属表）。
 *     · 每条**独立新增接缝**都要自己有局部证据：接缝窗口的 CIELAB 梯度显著高于两侧平行对照线
 *       （取样、掩膜、遮挡与剖面全部复用 `boundary-evidence.js` 的实测原语），并且缝两侧远处色差
 *       不能是大色块阶跃——只认窄缝响应，大色块交界不许冒充缝。远场与纹理一律取在
 *       `measureSeam` 真正量到的那个面（top 或 side-*）上，不按固定顶面位置取样。
 *     · 每条**消失接缝**都要自己被实测为清晰平坦（视角内 `flat`，不是遮挡 / 无信息 / 含糊），
 *       且任何视角都不得看到它。纯合并还要求当处**有鉴别力**：同一照片同一局部另有平行的既有真实缝
 *       可分辨，或该处照片本身有真实纹理（多机位有效平坦）——一片纯色 / 空白不算「没有缝」的证据。
 *     · **每条接缝各自举证**：每条独立接缝都要自己拿到**至少两条非共线视线**；不同接缝之间
 *       绝不互相顶替，一条缝的证据不能替另一条缝投票。`evidence` 返回各组自己那对非共线
 *       举证视角的并集（不含任何只是「恰好在场」的视角）。
 *  2. **占据变化（单件自由端伸缩一格）**：把「改动前 / 改动后」两个完整模型的格子各自投影回同一
 *     真实前景掩膜：新增格在照片上必须是前景，被删格必须是背景。沿视线被前方实体挡住、或该像素
 *     后方另有实体（前后模型都亮，不构成轮廓差）的取样点一律保守排除。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 至少两条**非共线**有效视线各自独立支持，且没有实质反证；退化 / 缺数据 / 空白 / 预算不足不通过。
 *  · 同步、纯函数：不改入参、不读文件、无随机、无全局可变状态，结果确定、可 JSON 序列化。
 *  · 只看像素与真实几何：不读模型名 / 照片名 / 题号 / 件号偏好 / 置信度 / 真值；
 *    物理合法或得分变化本身不算还原证据。
 *  · 开销有上限：不做整图渲染、不分配 w×h 缓冲；射线步数与取样点数都有硬上限，超出即
 *    `budget-exceeded`，绝不「测了一半就放行」。
 */
import { PLATE } from '../../core.js';
import { needsExactBoxCheck, partBoxes } from '../../collision/boxes.js';
import { readPartShape } from '../parts/part-catalog-index.js';
import { srgbToLab } from '../parts/surface-color.js';
import { seamMeasurement } from './boundary-evidence.js';

const { partCells, ownership, seamDiff, groupSeams, seamFaces, measureSeam } = seamMeasurement;

// ── 判据与预算（硬上限）──────────────────────────────────────────────────────
const MAX_VIEWS = 8;            // 参与测量的已标定彩色视角数上限
const MAX_NEW_UNITS = 96;       // 逐个实测的新增接缝单位数上限（超出即 budget-exceeded）
const MAX_GONE_UNITS = 48;      // 逐个实测的消失接缝单位数上限（同上）
const MAX_PROBE_UNITS = 8;      // 为「同一局部有鉴别力」而实测的既有真实缝单位数上限
const WORK_BUDGET = 160000;     // 射线步数 + 像素取样总工作量上限（超出即否决）
const PLAIN_KINDS = ['brick', 'plate'];   // 只有普通矩形砖 / 板参与结构证据
const MIN_FACING = 0.35;        // 外露面法线与视线的最小点积（掠射面不测）
const NONCOLLINEAR_COS = 0.9;   // 两条视线 |dir1·dir2| ≤ 它才算「非共线」
const MIN_SUPPORT_VIEWS = 2;    // 至少这么多条非共线视线各自支持
const SEAM_DELTA = 6;           // 与 boundary-evidence 同口径的接缝响应下限（CIELAB ΔE）
const CONTROL_RATIO = 2;        // 接缝响应须 ≥ 平行对照线响应的这么多倍
const FARFIELD_PX = 9;          // 「缝两侧远处色差」的取样偏移（像素）
const COLOR_STEP_MAX = 8;       // 远处色差超过它即视为大色块阶跃，不当缝
const FLAT_DELTA = 2.5;         // 平坦判据（与 boundary-evidence 一致）
const STRONG_REF = 18;          // 强度归一化参考（CIELAB ΔE）
const TEXTURE_MIN = 2.5;        // 局部纹理扩散（CIELAB ΔE）下限：低于它算纯色 / 空白
const ALONG_SAMPLES = [0.3, 0.5, 0.7];   // 远场取样沿缝方向的位置（占面长比例）
const TEXTURE_STEPS = [0.1, 0.3667, 0.6333, 0.9];   // 纹理取样在这个面内的铺点位置（16 点，全在面内）
const GONE_NEAR_PLANE = 2;      // 「同一局部」的平行既有缝：|Δ平面| ≤ 这么多格
const RAY_STEP = 0.25;          // 轮廓差异判定的射线步长（格）
const RAY_OFFSET = 0.06;        // 从外露面沿法线外推的起点偏移（格）
const SUBS = [[0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]];  // 面内取样分数
const MIN_PX_PER_CELL = 6;      // 一格在照片上的最短投影（低于它该视角分辨不了一格）
const MIN_POINTS = 3;           // 一个视角至少这么多可归因的前后轮廓差取样点
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];   // 同层四邻（x/z）与像素四邻共用

const cellKey = (x, y, z) => `${x},${y},${z}`;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const deltaE = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const same = (a, b) => Math.abs(a - b) <= 1e-6;

function fail(reason) {
  return { supported: false, reason, score: 0, evidence: [] };
}

// ───────────────────────── 输入校验（不可靠输入一律保守拒绝）─────────────────────────

/**
 * 只认普通矩形砖 / 板：圆 / 斜 / SNOT / 锁件 / 多盒 / 离格件、非整数落位与非 90° 旋转一律不参与。
 * 返回目录形状（`readPartShape`），不合格返回 `null`。
 */
function plainPart(part, catalog) {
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

/** 列表里每一件都必须是普通砖 / 板（空表或不合法一律 `false`）。 */
function allPlain(list, catalog) {
  return Array.isArray(list) && list.length > 0 && list.every((part) => plainPart(part, catalog) !== null);
}

/** 单个盒（普通砖 / 板只有一颗盒）；多盒件按「不是普通件」处理。 */
function singleBox(part, def) {
  const boxes = partBoxes(part, def);
  return boxes.length === 1 ? boxes[0] : null;
}

/**
 * 旧 / 新元素的 ID 必须**全量唯一**（与 A 的真实件 ID 对齐）：缺失、空串或重复都不接受，
 * 因为 id 是「哪一颗被换掉」的唯一凭据，重号会让证据无法归因。
 */
function uniqueIds(parts) {
  const seen = new Set();
  for (const part of parts) {
    if (typeof part.id !== 'string' || !part.id.trim() || seen.has(part.id)) return false;
    seen.add(part.id);
  }
  return true;
}

/** `removed` 里的每件都必须真的在改动前的完整模型里（按 id + 几何逐项对齐）。 */
function inModel(parts, modelParts) {
  return parts.every((p) => modelParts.some((q) => q.id === p.id && q.part === p.part
    && Number(q.color) === Number(p.color) && Number(q.rot ?? 0) === Number(p.rot ?? 0)
    && Array.isArray(q.at) && q.at.length === 3 && q.at.every((v, i) => v === p.at[i])));
}

function gridOk(grid) {
  return Boolean(grid) && typeof grid.get === 'function' && typeof grid.idx === 'function'
    && Number.isInteger(grid.xStuds) && Number.isInteger(grid.yPlates) && Number.isInteger(grid.zStuds)
    && grid.xStuds > 0 && grid.yPlates > 0 && grid.zStuds > 0
    && typeof grid.projectVoxelToView === 'function' && Array.isArray(grid.colorViews);
}

function viewMaskOk(view) {
  if (!view || typeof view !== 'object') return false;
  const { w, h, mask, cam } = view;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  return Array.isArray(cam?.dir) && cam.dir.length >= 3 && cam.dir.slice(0, 3).every(Number.isFinite);
}

function viewColorOk(view) {
  if (!viewMaskOk(view)) return false;
  const { w, h, colorImg } = view;
  return Boolean(colorImg) && (colorImg.length === w * h * 3 || colorImg.length === w * h * 4);
}

/** 已标定、可用的彩色视角：按 `grid.colorViews` 顺序去重，不用照片名挑视角。 */
function pickViews(grid, usable) {
  const views = [];
  const seen = new Set();
  for (const view of grid.colorViews) {
    if (!view || typeof view.photoId !== 'string' || seen.has(view.photoId) || !usable(view)) continue;
    seen.add(view.photoId);
    views.push(view);
    if (views.length >= MAX_VIEWS) break;
  }
  return views;
}

// ───────────────────────── 像素取样（只取点，不做整图缓冲）─────────────────────────

/** 彩色图上取一点 CIELAB；掩膜外 / 越界 / 全透明返回 `null`。 */
function labAt(view, x, y, budget) {
  const { w, h, mask, colorImg } = view;
  const px = Math.round(x), py = Math.round(y);
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  const p = py * w + px;
  if (!mask[p]) return null;
  const stride = colorImg.length === w * h * 4 ? 4 : 3;
  const i = p * stride;
  if (stride === 4 && colorImg[i + 3] <= 0) return null;
  budget.work += 1;
  return srgbToLab(colorImg[i], colorImg[i + 1], colorImg[i + 2]);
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
 * 把「真正被量到的那条外露面」落到像素上：面中点、横跨单位向量与沿缝单位向量。
 * 必须用 `measureSeam` 回报的 `m.face`（可能是 top，也可能是 side-z± / side-x±）：侧视 / 斜视下
 * 被量的是侧面，若一律取顶面中心就会把相邻层或别件的颜色当成这条缝的两侧底色。
 * 面几何与 `measureFace` 完全同式（同一 `from` / `along` / `cross`），因此像素位置与剖面一致。
 */
function seamPixelFrame(grid, view, unit, faceName, solid) {
  if (typeof faceName !== 'string') return null;
  const face = seamFaces(unit, solid).find((f) => f.face === faceName);
  if (!face) return null;
  const { from, along, cross } = face;
  const project = (p) => grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t);
  const mid = [from[0] + along[0] / 2, from[1] + along[1] / 2, from[2] + along[2] / 2];
  const [cx, cy] = project(mid);
  const [x0, y0] = project([mid[0] - cross[0] / 2, mid[1] - cross[1] / 2, mid[2] - cross[2] / 2]);
  const [x1, y1] = project([mid[0] + cross[0] / 2, mid[1] + cross[1] / 2, mid[2] + cross[2] / 2]);
  const [a0x, a0y] = project(from);
  const [a1x, a1y] = project([from[0] + along[0], from[1] + along[1], from[2] + along[2]]);
  if (![cx, cy, x0, y0, x1, y1, a0x, a0y, a1x, a1y].every(Number.isFinite)) return null;
  const crossPx = Math.hypot(x1 - x0, y1 - y0), alongPx = Math.hypot(a1x - a0x, a1y - a0y);
  if (!(crossPx >= 1e-6) || !(alongPx >= 1e-6)) return null;
  return {
    cx, cy, ux: (x1 - x0) / crossPx, uy: (y1 - y0) / crossPx,
    ax: (a1x - a0x) / alongPx, ay: (a1y - a0y) / alongPx, alongPx,
    // 面内四边形按 measureFace 的剖窗口径取：沿缝整整一格、横跨以**缝平面**为中心 ±半格。
    p0: project([from[0] - cross[0] / 2, from[1] - cross[1] / 2, from[2] - cross[2] / 2]),
    pa: project([from[0] + along[0] - cross[0] / 2, from[1] + along[1] - cross[1] / 2,
      from[2] + along[2] - cross[2] / 2]),
    pb: project([from[0] + cross[0] / 2, from[1] + cross[1] / 2, from[2] + cross[2] / 2]),
  };
}

/**
 * 缝两侧**远处**色差：大色块交界的色差会一直延伸到缝外，真实窄缝则是「两侧同色、中间一条暗线」。
 * 在**被量到的那个面**上沿缝取三个位置各量一次、取最大（最保守）：只要有一处两侧不同色，
 * 这条响应就可能只是颜色阶跃，不算窄缝。一个位置都量不到（越界 / 掩膜外）→ `null`，
 * 调用方按「无法证明两侧同色」拒绝。
 */
function farFieldStep(grid, view, unit, faceName, solid, budget) {
  const frame = seamPixelFrame(grid, view, unit, faceName, solid);
  if (!frame) return null;
  let worst = null, measured = 0;
  for (const t of ALONG_SAMPLES) {
    const ox = frame.cx + frame.ax * (t - 0.5) * frame.alongPx;
    const oy = frame.cy + frame.ay * (t - 0.5) * frame.alongPx;
    const left = labAt(view, ox - frame.ux * FARFIELD_PX, oy - frame.uy * FARFIELD_PX, budget);
    const right = labAt(view, ox + frame.ux * FARFIELD_PX, oy + frame.uy * FARFIELD_PX, budget);
    if (!left || !right) continue;
    measured++;
    worst = Math.max(worst ?? 0, deltaE(left, right));
  }
  return measured ? worst : null;
}

/**
 * 局部纹理扩散：**被量到的那个面**上一小片像素的 CIELAB 平均离散度。纯色 / 空白区域趋近 0。
 * 取样点一律夹在这个面的投影四边形内部（按面内重心坐标裁掉越界点），不借邻面 / 相邻层的纹理；
 * 落不到面上的点凑不够数量时按「该处无信息」返回 0，由调用方保守拒绝。
 */
function localTexture(grid, view, unit, faceName, solid, budget) {
  const face = faceName && seamFaces(unit, solid).find((f) => f.face === faceName);
  if (!face) return 0;
  const { from, along, cross } = face;
  const project = (p) => grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t);
  const labs = [];
  // 取样点按**面内坐标**铺满这个面本身（沿缝 0..1、横跨以缝平面为中心 ±半格），
  // 因此永不落在邻面 / 相邻层上，也不受该面在照片上多小影响。
  for (const u of TEXTURE_STEPS) {
    for (const v of TEXTURE_STEPS) {
      const shift = v - 0.5;
      const [px, py] = project([from[0] + along[0] * u + cross[0] * shift,
        from[1] + along[1] * u + cross[1] * shift, from[2] + along[2] * u + cross[2] * shift]);
      const lab = labAt(view, px, py, budget);
      if (lab) labs.push(lab);
    }
  }
  if (labs.length < 9) return 0;
  const mean = labs.reduce((acc, lab) => [acc[0] + lab[0], acc[1] + lab[1], acc[2] + lab[2]], [0, 0, 0])
    .map((v) => v / labs.length);
  return labs.reduce((max, lab) => Math.max(max, deltaE(lab, mean)), 0);
}

// ───────────────────────── 等占据：逐条接缝各自举证 ─────────────────────────

/**
 * 强响应还要过「窄缝」关：缝两侧**远处**必须同色（真实缝 = 两侧同色、中间一条暗线）。
 * 远处色差大到像两块不同颜色、或者根本量不到远处（没法证明两侧同色）→ 都不算窄缝，
 * 这样大色块交界与持久色阶不会冒充真实接缝。
 */
function narrowSeam(grid, view, unit, measurement, solid, budget) {
  if (!(measurement.seamDelta >= SEAM_DELTA && measurement.seamDelta >= CONTROL_RATIO * measurement.controlDelta)) {
    return false;
  }
  const step = farFieldStep(grid, view, unit, measurement.face, solid, budget);
  if (step === null) return false;
  return step < COLOR_STEP_MAX || step < 0.5 * measurement.seamDelta;
}

/**
 * 当处是否「有鉴别力」：同一局部另有平行既有真实缝可分辨，或**本机位真的测平的那条缝隙处**
 * 照片本身有真实纹理。纹理一律量在本视角、本视角实际测到的 unit + 面上，不拿别的件顶替。
 */
function discriminative(grid, view, group, flatHit, baseline, solid, cache, budget) {
  let probed = 0;
  for (const unit of baseline) {
    if (unit.axis !== group.axis || Math.abs(unit.plane - group.plane) > GONE_NEAR_PLANE) continue;
    if (probed >= MAX_PROBE_UNITS) break;
    probed++;
    const m = measureSeam(grid, view, unit, solid, cache, budget);
    if (m.state === 'strong' && narrowSeam(grid, view, unit, m, solid, budget)) return true;
    if (budget.work > WORK_BUDGET) return false;
  }
  if (!flatHit) return false;
  return localTexture(grid, view, flatHit.unit, flatHit.face, solid, budget) >= TEXTURE_MIN;
}

/**
 * 等占据判定：新增接缝逐条举证 + 消失接缝逐条清晰平坦 + 至少两条非共线视线支持。
 */
function seamCase({ grid, views, beforeParts, afterParts, bMap, aMap }) {
  const { newSeams, goneSeams, baseline } = seamDiff(bMap, aMap);
  if (!newSeams.length && !goneSeams.length) return fail('no-structural-change');
  if (newSeams.length > MAX_NEW_UNITS || goneSeams.length > MAX_GONE_UNITS) return fail('budget-exceeded');

  const newGroups = groupSeams(newSeams, afterParts);
  const goneGroups = groupSeams(goneSeams, beforeParts);
  const solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= grid.xStuds || y >= grid.yPlates || z >= grid.zStuds) return false;
    if (grid.get(x, y, z)) return true;
    const key = cellKey(x, y, z);
    return bMap.has(key) || aMap.has(key);
  };

  const budget = { work: 0 };
  // 每条接缝**自己**的视角台账：新增缝记「哪些视角真的量到强响应」，消失缝记
  // 「哪些视角真的量到清晰平坦且有鉴别力」。不同接缝之间绝不互相顶替。
  const newState = new Map(newGroups.map((g) => [g.key, { views: [], flat: false, best: null }]));
  const goneState = new Map(goneGroups.map((g) => [g.key, { strong: false, views: [] }]));

  for (const view of views) {
    const cache = new Map();
    const attesting = { photoId: view.photoId, dir: view.cam.dir };

    for (const group of newGroups) {
      const state = newState.get(group.key);
      for (const unit of group.units) {
        const m = measureSeam(grid, view, unit, solid, cache, budget);
        if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
        if (m.state === 'flat') { state.flat = true; continue; }
        if (m.state !== 'strong' || !narrowSeam(grid, view, unit, m, solid, budget)) continue;
        if (!state.views.some((s) => s.photoId === view.photoId)) state.views.push(attesting);
        if (!state.best || m.seamDelta < state.best.seamDelta) state.best = m;
      }
    }

    for (const group of goneGroups) {
      const state = goneState.get(group.key);
      let flatHit = null;
      for (const unit of group.units) {
        const m = measureSeam(grid, view, unit, solid, cache, budget);
        if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
        if (m.state === 'strong') state.strong = true;
        else if (m.state === 'flat' && !flatHit) flatHit = { unit, face: m.face };
      }
      if (flatHit && discriminative(grid, view, group, flatHit, baseline, solid, cache, budget)) {
        state.views.push(attesting);
      }
    }
  }

  // 新增接缝：每条独立缝都要**自己**拿到至少两条非共线视线，且任何视角都不得把它测成平。
  // 消失接缝同理（见下）：各自的有效平坦 + 鉴别力 + 无反证，互相不背书。
  const attested = new Set();
  for (const group of newGroups) {
    const state = newState.get(group.key);
    if (state.flat) return fail('flat-region');
    const pair = nonCollinearPair(state.views);
    if (!pair) return fail(state.views.length ? 'single-view-evidence' : 'unseen-seam');
    for (const s of pair) attested.add(s.photoId);
  }
  // 消失接缝：任何视角不得看到它；每条也要自己有「清晰平坦 + 有鉴别力」的两条非共线视线。
  for (const group of goneGroups) {
    const state = goneState.get(group.key);
    if (state.strong) return fail('removed-real-seam');
    const pair = nonCollinearPair(state.views);
    if (!pair) return fail(state.views.length ? 'single-view-evidence' : 'gone-seam-flat-unproven');
    for (const s of pair) attested.add(s.photoId);
  }
  // 分数与结论同向：取**最弱那条独立新缝**的实测强度与定位度（最弱者决定可信度）。
  let strength = 1;
  if (newGroups.length) {
    const weakest = newGroups.reduce((acc, g) => {
      const best = newState.get(g.key).best;
      return !best ? acc : (!acc || best.seamDelta < acc.seamDelta ? best : acc);
    }, null);
    strength = weakest
      ? 0.6 * clamp01((weakest.seamDelta - FLAT_DELTA) / (STRONG_REF - FLAT_DELTA))
        + 0.4 * clamp01(1 - weakest.controlDelta / Math.max(weakest.seamDelta, 1e-6))
      : 0;
  }
  // 佐证广度按「真正参与举证的视角数」算：多了不加分，但少了也不冒充充分。
  const corroboration = clamp01(attested.size / 3);
  const score = clamp01(0.6 * strength + 0.4 * corroboration);
  return { supported: true, reason: 'supported', score, evidence: [...attested] };
}

/** 至少一对「非共线」的支持视角；没有则返回 `null`。 */
function nonCollinearPair(supporting) {
  for (let i = 0; i < supporting.length; i++) {
    for (let j = i + 1; j < supporting.length; j++) {
      const a = supporting[i].dir, b = supporting[j].dir;
      const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      if (Math.abs(dot) <= NONCOLLINEAR_COS) return [supporting[i], supporting[j]];
    }
  }
  return null;
}

// ───────────────────────── 占据变化：一格伸缩的前后轮廓差 ─────────────────────────

/** 模型（完整零件表）→ 格子占据集合；越界的盒裁到网格内，宁可多算遮挡。 */
function modelCells(parts, catalog, grid) {
  const cells = new Set();
  for (const part of parts) {
    const def = catalog.parts[part.part];
    if (!def) continue;
    for (const b of partBoxes(part, def)) {
      for (let y = Math.max(0, Math.ceil(b.y0 - 1e-6)); y < Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6)); y++) {
        for (let z = Math.max(0, Math.ceil(b.z0 - 1e-6)); z < Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6)); z++) {
          for (let x = Math.max(0, Math.ceil(b.x0 - 1e-6)); x < Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6)); x++) {
            cells.add(cellKey(x, y, z));
          }
        }
      }
    }
  }
  return cells;
}

/** 完整模型的六个边界（世界盒的 min/max）。 */
function modelBounds(parts, catalog) {
  const box = { x0: Infinity, y0: Infinity, z0: Infinity, x1: -Infinity, y1: -Infinity, z1: -Infinity };
  for (const part of parts) {
    const def = catalog.parts[part.part];
    if (!def) return null;
    for (const b of partBoxes(part, def)) {
      box.x0 = Math.min(box.x0, b.x0); box.y0 = Math.min(box.y0, b.y0); box.z0 = Math.min(box.z0, b.z0);
      box.x1 = Math.max(box.x1, b.x1); box.y1 = Math.max(box.y1, b.y1); box.z1 = Math.max(box.z1, b.z1);
    }
  }
  return Object.values(box).every(Number.isFinite) ? box : null;
}

/**
 * 单件自由端伸缩：四个 XZ 端坐标里**只有一个**变了，且变化量正好 1 格（另一端不动 = 只伸缩、不平移）。
 * 返回伸缩所在的轴（`'x'` / `'z'`），不合法返回 `null`。
 */
function growthAxis(b0, b1) {
  const changed = [];
  for (const key of ['x0', 'x1', 'z0', 'z1']) {
    if (same(b0[key], b1[key])) continue;
    if (Math.abs(Math.abs(b1[key] - b0[key]) - 1) > 1e-6) return null;
    changed.push(key);
  }
  return changed.length === 1 ? (changed[0][0] === 'x' ? 'x' : 'z') : null;
}

/** 单格在视角上的投影尺寸（格 → 像素）。 */
function cellPixels(grid, view, cell, axis) {
  const c = [cell[0] + 0.5, (cell[1] + 0.5) * PLATE, cell[2] + 0.5];
  const step = axis === 'x' ? [1, 0, 0] : [0, 0, 1];
  const [ax, ay] = grid.projectVoxelToView(c[0], c[1], c[2], view, (t) => t);
  const [bx, by] = grid.projectVoxelToView(c[0] + step[0], c[1] + step[1], c[2] + step[2], view, (t) => t);
  const px = Math.hypot(bx - ax, by - ay);
  return Number.isFinite(px) ? px : 0;
}

/** 一格的 6 个外露面（在给定占据集合里相邻格为空才算外露），带面内两个单位方向。 */
function cellFaces(x, y, z, cells) {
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
    .filter(([n]) => !cells.has(cellKey(x + n[0], y + n[1], z + n[2])))
    .map(([n, o, a, b]) => ({ n, o, a, b }));
}

/** 沿 `step` 方向步进：在给定模型占据里撞到实体即 true（出界即 false）。 */
function blocked(grid, point, step, cells, budget) {
  const maxSteps = Math.ceil((grid.xStuds + grid.yPlates * PLATE + grid.zStuds) / RAY_STEP) + 4;
  for (let k = 1; k <= maxSteps; k++) {
    const x = point[0] + step[0] * RAY_STEP * k;
    const y = point[1] + step[1] * RAY_STEP * k;
    const z = point[2] + step[2] * RAY_STEP * k;
    const cx = Math.floor(x), cy = Math.floor(y / PLATE), cz = Math.floor(z);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= grid.xStuds || cy >= grid.yPlates || cz >= grid.zStuds) return false;
    budget.work += 1;
    if (cells.has(cellKey(cx, cy, cz))) return true;
  }
  return false;
}

/**
 * 改动格邻近必须**同时**有前景和背景：全空或全满的前景掩膜在伸缩处没有可归因的轮廓，
 * 这种照片既证明不了「多出这一格」也证明不了「少了一格」，一律不算证据。
 */
function contourNearby(grid, view, cell, pxPerCell, budget) {
  const center = [cell[0] + 0.5, (cell[1] + 0.5) * PLATE, cell[2] + 0.5];
  const [cx, cy] = grid.projectVoxelToView(center[0], center[1], center[2], view, (t) => t);
  const radius = Math.max(2, Math.ceil(1.5 * pxPerCell));
  const step = Math.max(1, Math.round(pxPerCell / 2));
  let foreground = false, background = false;
  for (let dy = -radius; dy <= radius; dy += step) {
    for (let dx = -radius; dx <= radius; dx += step) {
      const px = Math.round(cx + dx), py = Math.round(cy + dy);
      if (px < 0 || py < 0 || px >= view.w || py >= view.h) continue;
      budget.work += 1;
      if (view.mask[py * view.w + px]) foreground = true; else background = true;
    }
  }
  return foreground && background;
}

/**
 * 单视角轮廓差实测。`gained` 非空 = 增长（新格必须是前景），否则 = 缩短（被删格必须是背景）。
 * 自身模型里被挡住 → 不可见；另一侧模型里该像素后方另有实体（前后都亮）→ 不是轮廓差，一并排除。
 */
function silhouetteView({ grid, view, cells, gained, ownCells, otherCells, axis, budget }) {
  const dir = view.cam.dir;
  const pxPerCell = cellPixels(grid, view, cells[0], axis);
  if (!(pxPerCell >= MIN_PX_PER_CELL)) return { photoId: view.photoId, dir, state: 'degenerate' };
  const want = gained ? 1 : 0;
  if (!contourNearby(grid, view, cells[0], pxPerCell, budget)) {
    return { photoId: view.photoId, dir, state: 'unusable' };
  }
  let support = 0, contra = 0, measured = 0;
  for (const [x, y, z] of cells) {
    for (const face of cellFaces(x, y, z, ownCells)) {
      if (face.n[0] * dir[0] + face.n[1] * dir[1] + face.n[2] * dir[2] < MIN_FACING) continue;
      for (const [fu, fv] of SUBS) {
        const p = [
          face.o[0] + face.a[0] * fu + face.b[0] * fv,
          face.o[1] + face.a[1] * fu + face.b[1] * fv,
          face.o[2] + face.a[2] * fu + face.b[2] * fv,
        ];
        const out = [p[0] + face.n[0] * RAY_OFFSET, p[1] + face.n[1] * RAY_OFFSET, p[2] + face.n[2] * RAY_OFFSET];
        if (blocked(grid, out, dir, ownCells, budget)) continue;                    // 被前方实体挡住
        if (blocked(grid, p, [-dir[0], -dir[1], -dir[2]], otherCells, budget)) continue;  // 后方另有实体
        const [px, py] = grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t);
        const mask = maskAt(view, px, py);
        if (mask === null) continue;
        measured++;
        if (mask === want) support++;
        else contra++;
      }
    }
  }
  if (contra > 0) return { photoId: view.photoId, dir, state: 'contradicts' };
  if (measured < MIN_POINTS || support < MIN_POINTS) return { photoId: view.photoId, dir, state: 'unusable' };
  return { photoId: view.photoId, dir, state: 'supports', support };
}

/**
 * 占据变化判定：单件自由端伸缩一格，端部不接触新邻件、全局六个边界不变，再看前后轮廓差。
 */
function occupancyCase({ grid, catalog, model, views, beforeParts, afterParts }) {
  const [b] = beforeParts, [a] = afterParts;
  if (beforeParts.length !== 1 || afterParts.length !== 1) return fail('occupancy-mismatch');
  const bBox = singleBox(b, catalog.parts[b.part]), aBox = singleBox(a, catalog.parts[a.part]);
  if (!bBox || !aBox) return fail('not-plain-part');
  if (!same(bBox.y0, aBox.y0) || !same(bBox.y1, aBox.y1)) return fail('occupancy-mismatch');  // 同 Y 层同片高
  const axis = growthAxis(bBox, aBox);
  if (!axis) return fail('occupancy-mismatch');

  const bCells = partCells(b, catalog.parts[b.part], grid);
  const aCells = partCells(a, catalog.parts[a.part], grid);
  if (!bCells || !aCells) return fail('invalid-input');
  const bSet = new Set(bCells.map(([x, y, z]) => cellKey(x, y, z)));
  const aSet = new Set(aCells.map(([x, y, z]) => cellKey(x, y, z)));
  const gained = aCells.filter(([x, y, z]) => !bSet.has(cellKey(x, y, z)));
  const lost = bCells.filter(([x, y, z]) => !aSet.has(cellKey(x, y, z)));
  if (Boolean(gained.length) === Boolean(lost.length)) return fail('occupancy-mismatch');   // 只允许纯增或纯减
  // 首版只认**单个 XZ 格**的自由端伸缩（整排同高整列不算），而 Y 覆盖原件整片高。
  const crossWidth = axis === 'x' ? (bBox.z1 - bBox.z0) : (bBox.x1 - bBox.x0);
  if (!same(crossWidth, 1)) return fail('occupancy-mismatch');
  const expect = Math.round(bBox.y1 - bBox.y0);
  if ((gained.length || lost.length) !== expect) return fail('occupancy-mismatch');

  // 「完整 model 的外部占据」：改动前后各一份，按被替换件的 id 换件。
  const removedIds = new Set(beforeParts.map((p) => p.id));
  const modelBefore = model.parts;
  const modelAfter = [...model.parts.filter((p) => !removedIds.has(p.id)), a];
  const cellsBefore = modelCells(modelBefore, catalog, grid);
  const cellsAfter = modelCells(modelAfter, catalog, grid);
  const ownCells = gained.length ? cellsAfter : cellsBefore;
  const otherCells = gained.length ? cellsBefore : cellsAfter;
  const diff = gained.length ? gained : lost;
  const ownPiece = gained.length ? aSet : bSet;

  // 端部必须真的「自由」：伸缩格的 XZ 邻位不能有别的件，否则会增 / 掉接缝，越出本判据的范围。
  for (const [x, y, z] of diff) {
    for (const [dx, dz] of ORTHO) {
      const nx = x + dx, nz = z + dz;
      if (nx < 0 || nx >= grid.xStuds || nz < 0 || nz >= grid.zStuds) continue;
      const key = cellKey(nx, y, nz);
      if (ownPiece.has(key)) continue;
      if (ownCells.has(key) || grid.get(nx, y, nz)) return fail('end-not-free');
    }
  }
  // 全局六个边界必须不变（外形阈值不降级，只按真实包围盒比）。
  const before = modelBounds(modelBefore, catalog), after = modelBounds(modelAfter, catalog);
  if (!before || !after) return fail('invalid-input');
  if (Object.keys(before).some((k) => !same(before[k], after[k]))) return fail('bounds-changed');

  const budget = { work: 0 };
  const results = [];
  for (const view of views) {
    results.push(silhouetteView({ grid, view, cells: diff, gained: gained.length > 0, ownCells, otherCells, axis, budget }));
    if (budget.work > WORK_BUDGET) return fail('budget-exceeded');
  }
  if (results.some((r) => r.state === 'contradicts')) return fail('silhouette-mismatch');
  const supporting = results.filter((r) => r.state === 'supports');
  const pair = nonCollinearPair(supporting);
  if (!pair) return fail('insufficient-views');

  const minSupport = Math.min(...supporting.map((r) => r.support));
  const strength = clamp01(minSupport / (2 * MIN_POINTS));
  const corroboration = clamp01(supporting.length / 3);
  const score = clamp01(0.6 * strength + 0.4 * corroboration);
  return { supported: true, reason: 'supported', score, evidence: pair.map((r) => r.photoId) };
}

/**
 * 结构改动的独立照片证据打分。
 *
 * @param {object} input
 * @param {object} input.model   改动前的完整模型 `{ parts }`（`removed` 里的件必须在其中）
 * @param {object} input.catalog `{ parts }`
 * @param {object} input.grid    带 `colorViews` / `projectVoxelToView` 的原始 VoxelGrid
 * @param {Array}  input.removed 被替换的在位零件（完整数组，元素带唯一 id）
 * @param {Array}  input.added   试拼的新零件（完整数组，元素带唯一 id）
 * @returns {{supported:boolean, reason:string, score:number, evidence:string[]}}
 *          同步、可 JSON 序列化；无数据 / 不可靠输入 / 无法测量一律 `supported:false, score:0`。
 */
export function scoreStructureEvidence(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch {
    return fail('invalid-input');
  }
}

function evaluate({ model, catalog, grid, removed, added }) {
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return fail('invalid-input');
  if (!gridOk(grid)) return fail('invalid-input');
  if (!Array.isArray(model?.parts) || !model.parts.length) return fail('invalid-input');
  if (!allPlain(removed, catalog) || !allPlain(added, catalog)) return fail('not-plain-part');

  // 同 Y 层、同片高、同色（同类由 `plainPart` 的 brick / plate 限定）。
  const boxes = [];
  for (const part of [...removed, ...added]) {
    const box = singleBox(part, catalog.parts[part.part]);
    if (!box) return fail('not-plain-part');
    boxes.push(box);
  }
  if (boxes.some((b) => !same(b.y0, boxes[0].y0) || !same(b.y1, boxes[0].y1))) return fail('layer-mismatch');
  const kind = catalog.parts[removed[0].part].kind;
  if ([...removed, ...added].some((p) => catalog.parts[p.part].kind !== kind)) return fail('kind-mismatch');
  if ([...removed, ...added].some((p) => Number(p.color) !== Number(removed[0].color))) return fail('color-mismatch');

  if (!uniqueIds([...removed, ...added]) || !inModel(removed, model.parts)) return fail('invalid-input');

  const bMap = ownership(removed, catalog, grid);
  const aMap = ownership(added, catalog, grid);
  if (!bMap || !aMap) return fail('invalid-input');

  const equal = bMap.size === aMap.size && [...bMap.keys()].every((key) => aMap.has(key));
  const usable = equal ? viewColorOk : viewMaskOk;
  const views = pickViews(grid, usable);
  if (!views.length) return fail('no-view-data');
  if (views.length < MIN_SUPPORT_VIEWS) return fail('insufficient-views');

  return equal
    ? seamCase({ grid, views, beforeParts: removed, afterParts: added, bMap, aMap })
    : occupancyCase({ grid, catalog, model, views, beforeParts: removed, afterParts: added });
}
