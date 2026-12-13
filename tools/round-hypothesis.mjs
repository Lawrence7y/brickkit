/**
 * @fileoverview Phase 24-B｜圆板 / 方板的**同机位渲染反事实对照**（`scoreRoundHypothesis`）。
 *
 * ## 它回答什么、和 23-B 的分工
 *
 * 21-C 的 `scoreRoundInternal` 已经给出圆板候选的外部（掩膜角隙）+ 内部（真实 RGB 圆弧）证据。
 * 本模块**不替换**它，只把它的完整结果原样接住，再追加**第三种、独立的观测面**：
 *
 *   · `squareViews`：把「完整原始重建模型」（这一格还是方板）按**同一台特写相机**渲染 3 张；
 *   · `roundViews` ：把「候选模型」（这一格换成逐格 4073 圆板）按**同一台特写相机**渲染 3 张；
 *   · 真实照片就是 `grid.colorViews` 里的同一批特写（`closeup === true`）。
 *
 * 反事实问题因此变成一次**三方比较**：真实像素到底更像「方板假设」还是「圆板假设」？
 * 这不是「颜色像不像」——两种假设的渲染颜色都可能和真实件对不上（原件色号不准），所以比较
 * 一律在**局部归一化**空间里做：只用二值前景 mask 的**结构**与 3×3 邻域的**归一化亮度图案**
 * （减去局部均值、除掉局部对比度）与**局部边缘**。纯颜色差异、单一高光、整体明暗都不产生
 * 可辨差异样本，也不可能因此加分。
 *
 * ## 差异区域只在「投影附近」且必须归因到**单颗**新件
 *
 * 对每颗新增 4073（`candidate.addedIds`，逐个，最多 8 颗）：
 *   · 在真实特写里取它的**投影包围盒**（格体 8 角 + 同一颗中心凸点的几何极值，`PLATE` 换单位），
 *     向外留 2 像素余量 —— 这就是「投影附近」；
 *   · 逐像素比较**两种假设的渲染**：`mask` 前景不同、或归一化亮度/边缘结构不同（距离 ≥
 *     `DIFF_MIN`）才是一个**差异样本**；低于 `INVARIANT_MAX` 的是**不变样本**（两假设一致）；
 *     两者之间留一条灰带，不投票；
 *   · **归因唯一**：一个像素若同时落在两颗候选件的投影框里，对两颗都不作证（相邻格贴边处
 *     本来就会被裁掉）——「同一个像素不能替多颗件作证」。
 *
 * ## 不变邻域校验配准（只用 mask，天然抗光照 / 色差）
 *
 * 在不变样本里，如果某个 3×3 邻域在两假设下都是「有边缘的结构」（既有前景也有背景），
 * 真实图的 mask 必须与该结构一致；这类**不变边缘样本**至少 `MIN_REG_EDGE` 个、且不一致比例
 * 在 `REG_EDGE_MAX` 内、且良好样本占比 ≥ `REG_GOOD_FRAC`，才认为这一格在这张特写上**配准可信**。整体错位 / 标定漂移会让不变边缘
 * 成片读反 → 该格判 `unregistered`，绝不拿它投票。用 mask 而不是颜色做配准，是因为真实件
 * 颜色本来就可能与渲染不符，而几何外轮廓应当一致。
 *
 * ## 判定（逐格、逐视图）
 *
 * 差异样本里比较两侧误差：
 *   · `errRound + MARGIN < errSquare` → 真实更像圆板（support）；
 *   · `errSquare + MARGIN < errRound` → 真实更像方板（contra，潜在强反证）；
 *   · 两者都差（> `VOTE_MAX`，典型是没建进模型的遮挡物）或差距不足 → `ambiguous`，不投票。
 * 逐格判据：
 *   · 配准不通过 / 没有差异样本 → `unusable`（原因 `unregistered` / `no-difference` / 画外 …）；
 *   · 强反证：`contra ≥ STRONG_CONTRA_MIN`、`contra/(contra+support) ≥ STRONG_CONTRA_FRAC`
 *     且 `contra > support` → `contradicts`（真实像素成片更像方板）；
 *   · 支持：`support ≥ MIN_SAMPLES` 且 `support ≥ SUPPORT_FRAC·(support+contra)` → `supports`；
 *   · 其余 `weak`。
 *
 * ## 整组与纪律
 *
 *   · 整组获得**新增支持**必须**每颗**新件各自在 ≥2 个**非共线**（|dot| ≤ 0.9）特写里独立
 *     `supports`；单视角 / 共线 / 只证一部分一律不升级（`hypothesis-group-incomplete` /
 *     `single-view-evidence` / `collinear-views`）。
 *   · 任一**真实强反证**使候选被拒（`hypothesis-silhouette-mismatch`），并在对应
 *     `views[].state='contradicts'`、`views[].comparison` 里可追溯；21-C 已有的**强反证**
 *     （外部 `silhouette-mismatch` / 内部 `internal-silhouette-mismatch`，或任一旧视图
 *     `state:'contradicts'`）**绝不被覆盖**，此时本模块只补诊断、不改结论。
 *   · 没有任何可比较的特写（无渲染 / 无匹配 photoId / 标定不符 / 无 RGB）时，**原样返回**
 *     21-C 结果（保留旧支持或弃权），绝不把「没比较」伪装成「支持 / 反证」。
 *   · 只读 `colorImg`（RGB）与二值 `mask`；**不碰** ID 图 / alpha 强度 / 任何真值。比较完全
 *     在归一化亮度与掩膜结构上，不依赖渲染器特有的抗锯齿 / 高光伪迹来抬分。
 *   · 逐视角 `comparison` 保留**每颗 id、有效样本数、两侧误差、判定与原因**；顶层保留 21-C
 *     的全部旧字段（含每条视图的 `internal` 与顶层 `internal`）。
 *
 * ## 明确限制
 *
 * 新增件 ≤ `MAX_PIECES`(8)，参与比较的特写 ≤ `MAX_HYPOTHESIS_VIEWS`(3)，每颗每视图的采样
 * 沿每轴 ≤ `MAX_SAMPLES_PER_AXIS`(48)，总取样工作量 ≤ `WORK_BUDGET`。超限只做**保守弃权**，
 * 绝不拿半截读数凑结论。同步纯函数，可 JSON 序列化，不修改任何入参。
 */

import { PLATE } from '../src/core/core.js';
import { scoreRoundInternal } from './round-internal-evidence.mjs';

const MAX_PIECES = 8;                  // 候选圆板格数上限（1–8 颗 4073）
const MAX_HYPOTHESIS_VIEWS = 3;        // 参与反事实对照的特写上限（合同：仅 3 张）
const NONCOLLINEAR_COS = 0.9;          // 归一化 |dot| ≤ 它才算「非共线」（与 21-C / 23-B 同口径）
const CALIBRATION_TOL = 1e-6;          // 相同标定的绝对容差（与 23-E 的 zoom 容差同口径）

const ROI_MARGIN_PX = 2;               // 投影包围盒外扩（像素）
const MAX_SAMPLES_PER_AXIS = 48;       // 每颗每视图沿每轴的采样上限（限制工作量）
const MIN_PIECE_PX = 8;                // 一格的投影在像面上的最小边长（再小就分辨不了圆 / 方）
const STUD_R = 0.30;                   // 中心凸点（stud）半径：方板 / 圆板都有且相同（几何，不是真值）
const STUD_H = 0.21;                   // 凸点高度（世界单位：约 1.7mm / 3.2mm 板厚 × 0.4）

const PATCH_W = [1, 2, 1, 2, 4, 2, 1, 2, 1]; // 3×3 邻域权重（中心 4 / 边 2 / 角 1）
const MASK_WEIGHT = 0.5;                // 结构距离里 mask 项权重
const PATTERN_WEIGHT = 0.5;             // 结构距离里归一化亮度图案项权重
const FLAT_STD = 2.0;                  // 一个邻域亮度的标准差低于它 = 平坦（归一化图案按 0 处理，绝不做除极小值）
const GRAD_MIN = 20;                   // 不变邻域里「确有边缘」所需的 3×3 Sobel 梯度幅值（亮度单位）
const INVARIANT_MAX = 0.12;            // 两假设距离低于它 = 不变样本（一致）
const DIFF_MIN = 0.18;                 // 两假设距离 ≥ 它才算可辨差异样本（中间留灰带）
const MARGIN = 0.10;                   // 判定「更像哪一侧」所需的两侧误差差
const VOTE_MAX = 0.60;                 // 两侧误差都超过它 = 真实不像任一假设（遮挡 / 未建模），不投票
const MIN_SAMPLES = 3;                 // 单格单视图支持所需的最小差异样本数
const SUPPORT_FRAC = 0.60;             // 单格单视图支持所需的最小支持占比
const STRONG_CONTRA_MIN = 4;           // 单格单视图强反证所需的最小反证样本数
const STRONG_CONTRA_FRAC = 0.70;       // 强反证所需的最小反证占比
const MIN_REG_EDGE = 2;                // 配准所需的最少「不变边缘」样本
const REG_EDGE_MAX = 0.25;             // 单个不变边缘样本允许的最大结构不一致（配准误差）
const REG_GOOD_FRAC = 0.85;            // 不变边缘样本中「配准良好」所需的最小占比
const REG_FG_MAX_FRAC = 0.50;          // 不变中心样本里允许的最大前景读数不一致比例
const WORK_BUDGET = 3000000;           // 取样 / 比较总工作量上限

/** 21-C 可能返回的**结论性** reason：只有落在这一集合内的结论允许被本模块的独立证据改写。 */
const ALLOWED_REASONS = new Set([
  'supported',
  'internal-supported',
  'silhouette-mismatch',
  'internal-silhouette-mismatch',
  'weak-evidence',
  'single-view-evidence',
  'collinear-views',
  'low-resolution',
  'invisible-change',
  'no-controlled-background',
  'budget-exceeded',
]);

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round4 = (v) => Math.round(clamp01(v) * 1e4) / 1e4;
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// ───────────────────────── 输入 / 标定校验 ─────────────────────────

function gridOk(grid) {
  return Boolean(grid) && typeof grid.projectVoxelToView === 'function' && Array.isArray(grid.colorViews)
    && Number.isInteger(grid.xStuds) && Number.isInteger(grid.yPlates) && Number.isInteger(grid.zStuds)
    && grid.xStuds > 0 && grid.yPlates > 0 && grid.zStuds > 0;
}

const rotOk = (rot) => Number.isFinite(Number(rot))
  && Math.abs(Number(rot) / 90 - Math.round(Number(rot) / 90)) <= 1e-6;

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const [x, y, z] = dir;
  const len = Math.hypot(x, y, z);
  if (!(len > 1e-9) || !Number.isFinite(len)) return null;
  return [x / len, y / len, z / len];
}

function vecNear(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 3 || b.length < 3) return false;
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(Number(a[i])) || !Number.isFinite(Number(b[i]))) return false;
    if (Math.abs(Number(a[i]) - Number(b[i])) > CALIBRATION_TOL) return false;
  }
  return true;
}

const numNear = (a, b) => Number.isFinite(Number(a)) && Number.isFinite(Number(b))
  && Math.abs(Number(a) - Number(b)) <= CALIBRATION_TOL;

/** 视图的基本可用性：整数尺寸、合尺寸 mask、有限相机方向（不借用彩色图结论）。 */
function viewBasics(view) {
  const { w, h, mask, cam } = view ?? {};
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  return unitDir(cam?.dir) !== null;
}

const rgbStride = (view) => {
  const { w, h, colorImg } = view ?? {};
  if (!colorImg || !Number.isInteger(w) || !Number.isInteger(h)) return 0;
  if (colorImg.length === w * h * 4) return 4;
  if (colorImg.length === w * h * 3) return 3;
  return 0;
};

const hasRgb = (view) => rgbStride(view) !== 0;

/**
 * 相同标定：像素尺寸相同、相机中心 / 方向轴 / 半幅在 `CALIBRATION_TOL` 内一致。
 * 三张（真实特写 + 方板渲染 + 圆板渲染）必须严格同标定，否则「同机位反事实」不成立。
 */
function sameCalibration(views) {
  if (views.length < 2) return false;
  const [a, ...rest] = views;
  if (!viewBasics(a)) return false;
  for (const b of rest) {
    if (!viewBasics(b)) return false;
    if (a.w !== b.w || a.h !== b.h) return false;
    if (a.alignMode !== undefined && b.alignMode !== undefined && a.alignMode !== b.alignMode) return false;
    const ca = a.cam, cb = b.cam;
    if (!numNear(ca.cx, cb.cx) || !numNear(ca.cy, cb.cy) || !numNear(ca.cz, cb.cz)) return false;
    if (!numNear(ca.hw, cb.hw) || !numNear(ca.hh, cb.hh)) return false;
    if (!vecNear(ca.dir, cb.dir)) return false;
    if (!vecNear(ca.u_axis, cb.u_axis)) return false;
    if (!vecNear(ca.v_axis, cb.v_axis)) return false;
  }
  return true;
}

/** 按 `photoId` 首次出现建索引（重号 / 缺 id / 基本不可用一律丢弃，不挑视图）。 */
function viewIndex(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const raw of list) {
    if (!isObject(raw)) continue;
    const photoId = raw.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || map.has(photoId)) continue;
    if (!viewBasics(raw)) continue;
    map.set(photoId, raw);
  }
  return map;
}

// ───────────────────────── 候选圆板的格 ─────────────────────────

/**
 * 逐颗新圆板的格（`{id, at:[x,y,z]}`）。只接受目录 `kind:'round'`、单格 1×1、h=1、整格朝上落位，
 * 且 `addedIds` 唯一非空。任何不合法返回 `null` —— 交给 21-C 的结论，不臆测。
 */
function roundPieceCells(candidate, catalog) {
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return null;
  const ids = candidate?.addedIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_PIECES) return null;
  const afterById = new Map();
  for (const part of candidate?.model?.parts ?? []) afterById.set(part?.id, part);
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) return null;
    seen.add(id);
    const part = afterById.get(id);
    if (!part || typeof part.part !== 'string') return null;
    const def = catalog.parts[part.part];
    if (!def || def.kind !== 'round' || def.occupies === false) return null;
    if (Array.isArray(def.boxes) && def.boxes.length) return null;
    if (!Array.isArray(def.size) || def.size.length !== 2 || def.size[0] !== 1 || def.size[1] !== 1) return null;
    if (Number(def.h) !== 1) return null;
    if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
    if (part.up !== undefined && part.up !== '+y') return null;
    if (part.snot || part.mount || part.subassembly || part.pose) return null;
    if (!rotOk(part.rot ?? 0)) return null;
    out.push({ id, at: [part.at[0], part.at[1], part.at[2]] });
  }
  return out;
}

// ───────────────────────── 像素取样（仅 RGB + 二值 mask）─────────────────────────

/** 一个视图的读取器：预取 stride，避免逐像素重复判断。 */
function makeReader(view) {
  return { w: view.w, h: view.h, mask: view.mask, colorImg: view.colorImg, stride: rgbStride(view) };
}

/**
 * 3×3 邻域的结构描述：`fg`（二值前景）+ `luma`（有前景时的亮度，背景置 0）。
 * 背景像素的亮度不参与比较；只有两假设都是前景的像素才进入归一化图案。
 */
function patchAt(rd, x, y) {
  const { w, h, mask, colorImg, stride } = rd;
  if (!stride || x < 1 || y < 1 || x > w - 2 || y > h - 2) return null;
  const fg = new Uint8Array(9);
  const luma = new Float64Array(9);
  let k = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const i = (y + dy) * w + (x + dx);
      const o = i * stride;
      // 前景只认二值 mask；亮度只取自 RGB 三通道。**绝不读取 alpha 通道**（那不是视觉证据）。
      const f = mask[i] ? 1 : 0;
      fg[k] = f;
      luma[k] = f ? (0.299 * colorImg[o] + 0.587 * colorImg[o + 1] + 0.114 * colorImg[o + 2]) : 0;
      k++;
    }
  }
  return { fg, luma };
}

/**
 * 两个 3×3 邻域的结构距离 ∈ [0,1]：
 *   · mask 项：带权前景 / 背景不一致比例（剪影结构差）；
 *   · 归一化亮度图案项：两假设都前景的像素上，各自减均值、除标准差后的图案 RMS 差。
 *     一侧平坦（标准差 < FLAT_STD）就把它整体当 0 图案，**绝不除极小值**——这保证
 *     「平坦 vs 边缘」得到稳定距离，也保证纯颜色整体偏移（均匀缩放 / 平移）不改变图案、
 *     杜绝「只看颜色」；
 *   · 中心前景不同时给一个下限，保证「剪影完全不同」不会被低估。
 */
function patchDist(A, B) {
  if (!A || !B) return null;
  let sw = 0, md = 0;
  for (let k = 0; k < 9; k++) {
    const w = PATCH_W[k];
    sw += w;
    if (A.fg[k] !== B.fg[k]) md += w;
  }
  const maskTerm = md / sw;

  let n = 0, meanA = 0, meanB = 0;
  for (let k = 0; k < 9; k++) {
    if (A.fg[k] === 1 && B.fg[k] === 1) { n++; meanA += A.luma[k]; meanB += B.luma[k]; }
  }
  let patTerm = 0;
  if (n >= 3) {
    meanA /= n; meanB /= n;
    let varA = 0, varB = 0;
    for (let k = 0; k < 9; k++) {
      if (A.fg[k] === 1 && B.fg[k] === 1) {
        varA += (A.luma[k] - meanA) ** 2;
        varB += (B.luma[k] - meanB) ** 2;
      }
    }
    varA = Math.sqrt(varA / n); varB = Math.sqrt(varB / n);
    const fa = varA < FLAT_STD, fb = varB < FLAT_STD;
    let s = 0;
    for (let k = 0; k < 9; k++) {
      if (A.fg[k] !== 1 || B.fg[k] !== 1) continue;
      // 平坦的一侧整体当 0 图案；另一侧除以自身标准差 → 图案形状（与颜色幅度无关）。
      const na = fa ? 0 : (A.luma[k] - meanA) / varA;
      const nb = fb ? 0 : (B.luma[k] - meanB) / varB;
      s += (na - nb) ** 2;
    }
    patTerm = clamp01(Math.sqrt(s / n) / 2);
  }

  const centerDiff = A.fg[4] !== B.fg[4] ? 1 : 0;
  return clamp01(Math.max(MASK_WEIGHT * maskTerm + PATTERN_WEIGHT * patTerm, 0.55 * centerDiff));
}

/** 一颗 3×3 邻域的 Sobel 梯度幅值（亮度单位，除以 4 归一）。用来判「这里确有边缘结构」。 */
function sobelMag(patch) {
  const L = patch.luma;
  const gx = (L[2] + 2 * L[5] + L[8]) - (L[0] + 2 * L[3] + L[6]);
  const gy = (L[6] + 2 * L[7] + L[8]) - (L[0] + 2 * L[1] + L[2]);
  return Math.hypot(gx, gy) / 4;
}

/** 严格 foreground 读数：本像素 + 四邻同号；否则 `null`（轮廓 / 抗锯齿一律不判）。 */
function maskStrict(rd, x, y) {
  const { w, h, mask } = rd;
  if (x < 1 || y < 1 || x > w - 2 || y > h - 2) return null;
  const here = mask[y * w + x] ? 1 : 0;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    if ((mask[(y + dy) * w + (x + dx)] ? 1 : 0) !== here) return null;
  }
  return here;
}

// ───────────────────────── 投影与归因 ─────────────────────────

/**
 * 一颗新件的**投影包围盒**（像素，已向外扩 `ROI_MARGIN_PX` 并裁到可取样区）。
 * 采样点 = 格体 8 角 + 同一颗中心凸点的几何极值（两个假设都有的凸点，必须一起取景，
 * 否则配准所需的不变边缘会落在框外）。`spanX/spanY` 是**未裁剪**的像面尺寸，用来判分辨率。
 */
function cellBBox(grid, view, cell, budget) {
  const [x, y, z] = cell;
  const yb = y * PLATE, yt = (y + 1) * PLATE;
  const body = [];
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        budget.work += 1;
        const p = grid.projectVoxelToView(x + ix, iy ? yt : yb, z + iz, view, (t) => t);
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
        body.push(p);
      }
    }
  }
  const { w, h } = view;
  // 画幅裁切：只要格体的 8 个投影角有一个落在画外，这一格在本张特写上就不完整 → 不可测。
  for (const p of body) {
    if (p[0] < -0.5 || p[0] > w - 0.5 || p[1] < -0.5 || p[1] > h - 0.5) return null;
  }
  const pts = body.slice();
  // 中心凸点的极值（两个假设相同）：保证不变边缘（stud 侧壁）进入包围盒。
  const cx = x + 0.5, cz = z + 0.5;
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        budget.work += 1;
        const px = cx + (ix ? STUD_R : -STUD_R);
        const pz = cz + (iz ? STUD_R : -STUD_R);
        const py = iy ? yt + STUD_H : yt;
        const p = grid.projectVoxelToView(px, py, pz, view, (t) => t);
        if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
        pts.push(p);
      }
    }
  }
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  if (maxX < 0 || minX > w - 1 || maxY < 0 || minY > h - 1) return null;
  const x0 = Math.max(1, Math.floor(minX) - ROI_MARGIN_PX);
  const x1 = Math.min(w - 2, Math.ceil(maxX) + ROI_MARGIN_PX);
  const y0 = Math.max(1, Math.floor(minY) - ROI_MARGIN_PX);
  const y1 = Math.min(h - 2, Math.ceil(maxY) + ROI_MARGIN_PX);
  if (x1 < x0 || y1 < y0) return null;
  const spanX = maxX - minX, spanY = maxY - minY;
  return { x0, x1, y0, y1, spanX, spanY };
}

const insideBBox = (b, px, py) => Boolean(b) && px >= b.x0 && px <= b.x1 && py >= b.y0 && py <= b.y1;

// ───────────────────────── 单视图：逐颗比较 ─────────────────────────

const CELL_REASON_PRECEDENCE = [
  'budget', 'unregistered', 'low-resolution', 'out-of-frame', 'no-difference',
  'mixed-evidence', 'contra-too-weak', 'support-too-weak',
];
const cellReasonName = (r) => r;
function dominantCellReason(cells) {
  for (const key of CELL_REASON_PRECEDENCE) {
    if (cells.some((c) => c.reason === key)) return cellReasonName(key);
  }
  return 'no-difference';
}

/**
 * 一张特写上的三方比较。返回 `comparison` 文档：
 * `{ photoId, state, reason, measured, support, contra, ambiguous, errorSquare, errorRound,
 *    registration, cells:[逐颗] }`。
 */
function compareView({ grid, real, square, round, pieces, budget }) {
  const doc = {
    photoId: real.photoId,
    state: 'unusable',
    reason: '',
    measured: 0,
    support: 0,
    contra: 0,
    ambiguous: 0,
    errorSquare: null,
    errorRound: null,
    registration: { ok: false, samples: 0, edgeSamples: 0, edgeGood: 0, edgeGoodFrac: 0, fgMismatch: 0, edgeError: null },
    cells: [],
  };
  const rr = makeReader(real), sr = makeReader(square), dr = makeReader(round);
  const bboxes = [];
  for (let i = 0; i < pieces.length; i++) bboxes.push(cellBBox(grid, real, pieces[i].at, budget));

  let viewErrS = 0, viewErrR = 0, viewVotes = 0;
  let regEdgeSamples = 0, regEdgeGoodTotal = 0, regEdgeSum = 0, regCenter = 0, regCenterFg = 0;

  for (let i = 0; i < pieces.length; i++) {
    const b = bboxes[i];
    const cellDoc = {
      id: pieces[i].id,
      at: pieces[i].at.slice(),
      measured: 0,
      support: 0,
      contra: 0,
      ambiguous: 0,
      outOfFrame: 0,
      errorSquare: null,
      errorRound: null,
      verdict: 'unusable',
      reason: '',
      registration: { ok: false, samples: 0, edgeSamples: 0, edgeGood: 0, edgeGoodFrac: 0, fgMismatch: 0, edgeError: null },
    };
    if (!b) { cellDoc.reason = 'out-of-frame'; doc.cells.push(cellDoc); continue; }
    if (Math.min(b.spanX, b.spanY) < MIN_PIECE_PX) {
      cellDoc.reason = 'low-resolution';
      doc.cells.push(cellDoc);
      continue;
    }

    let s = 0, c = 0, a = 0, oob = 0, errS = 0, errR = 0;
    let cEdge = 0, cEdgeGood = 0, cEdgeSum = 0, cCenter = 0, cCenterFg = 0;
    const step = Math.max(1, Math.ceil(Math.max(b.spanX, b.spanY) / MAX_SAMPLES_PER_AXIS));

    outer:
    for (let py = b.y0; py <= b.y1; py += step) {
      for (let px = b.x0; px <= b.x1; px += step) {
        budget.work += 4;
        if (budget.work > WORK_BUDGET) { cellDoc.reason = 'budget'; break outer; }
        // 归因唯一：同时落在别的件投影框里的像素对这颗不作证。
        let shared = false;
        for (let j = 0; j < pieces.length; j++) {
          if (j !== i && insideBBox(bboxes[j], px, py)) { shared = true; break; }
        }
        if (shared) { a++; continue; }

        const pr = patchAt(rr, px, py);
        const ps = patchAt(sr, px, py);
        const pd = patchAt(dr, px, py);
        budget.work += 3 * 9;
        if (!pr || !ps || !pd) { oob++; continue; }
        const diff = patchDist(ps, pd);
        if (diff === null) { oob++; continue; }

        if (diff < INVARIANT_MAX) {
          // 不变样本：用于配准。两假设中心前景应当一致（若不一致则是灰带边缘，跳过）。
          if (ps.fg[4] === pd.fg[4]) {
            if (ps.fg[4] === 1) { cCenter++; if (pr.fg[4] !== 1) cCenterFg++; }
            // 只在「预测里确有边缘结构」的不变样本上校验配准：平坦处位移看不出来，
            // 边缘（凸点侧壁 / 基座明暗交界 / 剪影）才真的能暴露整体错位。
            let anyFg = false, anyBg = false;
            for (let k = 0; k < 9; k++) { if (ps.fg[k]) anyFg = true; else anyBg = true; }
            const structured = (anyFg && anyBg) || sobelMag(ps) > GRAD_MIN || sobelMag(pd) > GRAD_MIN;
            if (structured) {
              const d = patchDist(pr, ps);
              if (d !== null) { cEdge++; cEdgeSum += d; if (d <= REG_EDGE_MAX) cEdgeGood++; }
            }
          }
          continue;
        }
        if (diff < DIFF_MIN) continue;   // 灰带：既不配准也不投票

        // 差异样本：真实读数必须严格（避开抗锯齿），再判更像哪一侧。
        if (maskStrict(rr, px, py) === null) { a++; continue; }
        const eS = patchDist(pr, ps);
        const eR = patchDist(pr, pd);
        if (eS === null || eR === null) { oob++; continue; }
        if (eS > VOTE_MAX && eR > VOTE_MAX) { a++; continue; }   // 真实不像任一假设（遮挡 / 未建模）
        if (eR + MARGIN < eS) { s++; errR += eR; errS += eS; }
        else if (eS + MARGIN < eR) { c++; errS += eS; errR += eR; }
        else { a++; }
      }
    }

    cellDoc.support = s;
    cellDoc.contra = c;
    cellDoc.ambiguous = a;
    cellDoc.outOfFrame = oob;
    cellDoc.measured = s + c;
    if (s + c > 0) {
      cellDoc.errorSquare = round4(errS / (s + c));
      cellDoc.errorRound = round4(errR / (s + c));
    }

    const edgeErr = cEdge > 0 ? cEdgeSum / cEdge : Infinity;
    const edgeGoodFrac = cEdge > 0 ? cEdgeGood / cEdge : 0;
    const regOk = cEdge >= MIN_REG_EDGE && edgeGoodFrac >= REG_GOOD_FRAC
      && cCenterFg <= Math.floor(Math.max(1, cCenter) * REG_FG_MAX_FRAC);
    cellDoc.registration = {
      ok: regOk,
      samples: cCenter,
      edgeSamples: cEdge,
      edgeGood: cEdgeGood,
      edgeGoodFrac: round4(edgeGoodFrac),
      fgMismatch: cCenterFg,
      edgeError: Number.isFinite(edgeErr) ? round4(edgeErr) : null,
    };

    if (!regOk) { cellDoc.verdict = 'unusable'; cellDoc.reason = 'unregistered'; }
    else if (cellDoc.measured === 0) {
      cellDoc.verdict = 'unusable';
      cellDoc.reason = oob > a ? 'out-of-frame' : 'no-difference';
    } else {
      const sf = s / (s + c), cf = c / (s + c);
      if (c >= STRONG_CONTRA_MIN && cf >= STRONG_CONTRA_FRAC && c > s) {
        cellDoc.verdict = 'contradicts'; cellDoc.reason = 'square-hypothesis-matches';
      } else if (s >= MIN_SAMPLES && sf >= SUPPORT_FRAC) {
        cellDoc.verdict = 'supports'; cellDoc.reason = 'round-hypothesis-matches';
      } else {
        cellDoc.verdict = 'weak';
        cellDoc.reason = s > c ? 'support-too-weak' : (c > s ? 'contra-too-weak' : 'mixed-evidence');
      }
    }

    regEdgeSamples += cEdge;
    regEdgeGoodTotal += cEdgeGood;
    regEdgeSum += cEdgeSum;
    regCenter += cCenter;
    regCenterFg += cCenterFg;
    viewErrS += errS;
    viewErrR += errR;
    viewVotes += s + c;
    doc.support += s;
    doc.contra += c;
    doc.ambiguous += a;
    doc.cells.push(cellDoc);
  }

  doc.measured = doc.support + doc.contra;
  if (viewVotes > 0) {
    doc.errorSquare = round4(viewErrS / viewVotes);
    doc.errorRound = round4(viewErrR / viewVotes);
  }
  const viewEdgeErr = regEdgeSamples > 0 ? regEdgeSum / regEdgeSamples : Infinity;
  const viewEdgeGoodFrac = regEdgeSamples > 0 ? regEdgeGoodTotal / regEdgeSamples : 0;
  doc.registration = {
    ok: regEdgeSamples >= MIN_REG_EDGE && viewEdgeGoodFrac >= REG_GOOD_FRAC
      && regCenterFg <= Math.floor(Math.max(1, regCenter) * REG_FG_MAX_FRAC),
    samples: regCenter,
    edgeSamples: regEdgeSamples,
    edgeGood: regEdgeGoodTotal,
    edgeGoodFrac: round4(viewEdgeGoodFrac),
    fgMismatch: regCenterFg,
    edgeError: Number.isFinite(viewEdgeErr) ? round4(viewEdgeErr) : null,
  };

  const contradicting = doc.cells.filter((c) => c.verdict === 'contradicts');
  const supporting = doc.cells.filter((c) => c.verdict === 'supports');
  if (contradicting.length) {
    doc.state = 'contradicts';
    doc.reason = 'square-hypothesis-matches';
  } else if (supporting.length) {
    doc.state = 'supports';
    doc.reason = 'round-hypothesis-matches';
  } else if (doc.cells.some((c) => c.verdict === 'weak')) {
    doc.state = 'weak';
    doc.reason = 'mixed-evidence';
  } else {
    doc.state = 'unusable';
    doc.reason = doc.cells.some((c) => c.reason === 'budget')
      ? 'budget'
      : dominantCellReason(doc.cells);
  }
  return doc;
}

function emptyComparison(photoId, reason) {
  return {
    photoId,
    state: 'unusable',
    reason,
    measured: 0,
    support: 0,
    contra: 0,
    ambiguous: 0,
    errorSquare: null,
    errorRound: null,
    registration: { ok: false, samples: 0, edgeSamples: 0, edgeGood: 0, edgeGoodFrac: 0, fgMismatch: 0, edgeError: null },
    cells: [],
  };
}

/**
 * 无法逐颗归因（或没有任何可比较口径）时，仍为每条真实视图落一个占位 comparison：
 * 特写记给定原因、非特写原图记 `not-closeup`。这样 D/E 接口上 `views[].comparison` 永不缺失，
 * 但占位 `measured=0`、不投票、不改结论。
 */
function placeholderComparisons(realViews, reason) {
  const out = new Map();
  const seen = new Set();
  for (const raw of realViews) {
    if (!isObject(raw)) continue;
    const photoId = raw?.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    seen.add(photoId);
    out.set(photoId, emptyComparison(photoId, raw.closeup === true ? reason : 'not-closeup'));
  }
  return out;
}

/** 逐张真实特写建立 comparison；非特写记 `not-closeup`，无渲染 / 标定不符如实记原因。 */
function buildComparisons({ grid, realViews, squareViews, roundViews, pieces, budget }) {
  const squareById = viewIndex(squareViews);
  const roundById = viewIndex(roundViews);
  const out = new Map();
  const seen = new Set();
  let processed = 0;
  for (const raw of realViews) {
    if (!isObject(raw)) continue;
    const photoId = raw?.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || seen.has(photoId)) continue;
    seen.add(photoId);
    if (raw.closeup !== true) { out.set(photoId, emptyComparison(photoId, 'not-closeup')); continue; }
    if (processed >= MAX_HYPOTHESIS_VIEWS) continue;
    const square = squareById.get(photoId);
    const round = roundById.get(photoId);
    if (!square || !round) { out.set(photoId, emptyComparison(photoId, 'not-rendered')); continue; }
    if (!sameCalibration([raw, square, round])) {
      out.set(photoId, emptyComparison(photoId, 'calibration-mismatch'));
      continue;
    }
    if (!hasRgb(raw) || !hasRgb(square) || !hasRgb(round)) {
      out.set(photoId, emptyComparison(photoId, 'no-rgb'));
      continue;
    }
    processed++;
    out.set(photoId, compareView({ grid, real: raw, square, round, pieces, budget }));
  }
  return out;
}

// ───────────────────────── 整组结论 ─────────────────────────

function nonCollinear(a, b) {
  if (!a || !b) return false;
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return Math.abs(dot) <= NONCOLLINEAR_COS + 1e-12;
}

/**
 * 整组：**每颗**新件各自在 ≥2 个非共线特写里 `supports` 才算 `ok`。
 * 一颗可见圆板不能被推成整组；同一个视图里的多颗不能互相顶替（证据单位是 photoId）。
 */
function hypothesisGroup(pieces, comparisons, dirOf) {
  const need = pieces.length;
  const result = { ok: false, reason: '', pieces: need, proven: 0, views: [], score: 0, cellsDetail: [] };
  const usable = [];
  for (const [photoId, cmp] of comparisons) {
    if (!Array.isArray(cmp.cells) || cmp.cells.length !== need) continue;
    usable.push({ photoId, dir: dirOf.get(photoId) ?? null, cells: cmp.cells });
  }
  if (!usable.length) { result.reason = 'no-rendered-closeup'; return result; }

  const detail = [];
  for (let i = 0; i < need; i++) {
    const hits = usable.filter((v) => v.cells[i]?.verdict === 'supports')
      .map((v) => ({ photoId: v.photoId, dir: v.dir }));
    let pairOk = false;
    for (let a = 0; a < hits.length && !pairOk; a++) {
      for (let b = a + 1; b < hits.length; b++) {
        if (nonCollinear(hits[a].dir, hits[b].dir)) { pairOk = true; break; }
      }
    }
    detail.push({ id: pieces[i].id, hits: hits.length, pairOk });
  }
  result.cellsDetail = detail;
  result.proven = detail.filter((p) => p.pairOk).length;

  if (result.proven === need && need > 0) {
    const ids = new Set();
    for (let i = 0; i < need; i++) {
      for (const v of usable) if (v.cells[i]?.verdict === 'supports') ids.add(v.photoId);
    }
    const list = [...ids];
    let pair = false;
    for (let a = 0; a < list.length && !pair; a++) {
      for (let b = a + 1; b < list.length; b++) {
        if (nonCollinear(dirOf.get(list[a]), dirOf.get(list[b]))) { pair = true; break; }
      }
    }
    if (!pair) { result.reason = 'collinear-views'; return result; }
    const minHits = Math.min(...detail.map((p) => p.hits));
    const strength = clamp01(minHits / 2);
    const corroboration = clamp01(list.length / 3);
    result.ok = true;
    result.reason = 'hypothesis-supported';
    result.views = list;
    result.score = Math.max(0.01, round4(0.6 * strength + 0.4 * corroboration));
    return result;
  }

  const pairsFailed = detail.filter((p) => !p.pairOk);
  if (pairsFailed.some((p) => p.hits >= 2)) result.reason = 'collinear-views';
  else if (detail.some((p) => p.hits === 1)) result.reason = 'single-view-evidence';
  else result.reason = 'hypothesis-group-incomplete';
  return result;
}

function summarize(comparisons, group, pieces, squareViews, roundViews) {
  const comps = [...comparisons.values()];
  const supporting = comps.filter((c) => c.state === 'supports').map((c) => c.photoId);
  const contradicting = comps.filter((c) => c.state === 'contradicts').map((c) => c.photoId);
  let state = 'unusable';
  let reason = 'no-comparison';
  if (contradicting.length) { state = 'contradicts'; reason = 'square-hypothesis-matches'; }
  else if (group.ok) { state = 'supports'; reason = 'hypothesis-supported'; }
  else if (comps.some((c) => c.state === 'weak' || c.state === 'supports')) {
    state = 'weak'; reason = group.reason || 'weak-comparison';
  } else if (comps.length) {
    state = 'unusable'; reason = (comps.find((c) => c.reason)?.reason) ?? 'unusable';
  }
  return {
    state,
    reason,
    pieces: pieces.length,
    proven: group.proven,
    cellsDetail: group.cellsDetail,
    supporting,
    contradicting,
    score: group.ok ? group.score : 0,
    rendered: {
      square: Array.isArray(squareViews) ? squareViews.length : 0,
      round: Array.isArray(roundViews) ? roundViews.length : 0,
      compared: comps.filter((c) => Array.isArray(c.cells) && c.cells.length).length,
    },
    limits: {
      maxPieces: MAX_PIECES,
      maxViews: MAX_HYPOTHESIS_VIEWS,
      maxSamplesPerAxis: MAX_SAMPLES_PER_AXIS,
      workBudget: WORK_BUDGET,
    },
  };
}

/** 把 comparison 合进 21-C 的每条视图：强反证优先，状态词表与 21-C 一致。 */
function mergeViews(baselineViews, comparisons) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(baselineViews) ? baselineViews : []) {
    if (!isObject(raw)) { out.push(raw); continue; }
    const entry = { ...raw };
    const cmp = comparisons.get(raw.photoId);
    if (cmp) {
      entry.comparison = cmp;
      const extState = typeof raw.state === 'string' ? raw.state : 'unusable';
      if (extState === 'contradicts' || cmp.state === 'contradicts') {
        entry.state = 'contradicts';
        if (extState !== 'contradicts') entry.reason = `hypothesis:${cmp.reason}`;
      } else if (extState === 'supports' || cmp.state === 'supports') {
        entry.state = 'supports';
        if (extState !== 'supports') entry.reason = `hypothesis:${cmp.reason}`;
      } else if (extState === 'weak' || cmp.state === 'weak') {
        entry.state = 'weak';
        if (extState !== 'weak') entry.reason = `hypothesis:${cmp.reason}`;
      }
    } else {
      entry.comparison = emptyComparison(raw.photoId, 'no-observation');
    }
    if (typeof raw.photoId === 'string') seen.add(raw.photoId);
    out.push(entry);
  }
  for (const [photoId, cmp] of comparisons) {
    if (seen.has(photoId)) continue;
    out.push({
      photoId,
      state: cmp.state === 'contradicts' ? 'contradicts' : (cmp.state === 'supports' ? 'weak' : 'unusable'),
      reason: 'external-unusable',
      measured: 0,
      support: 0,
      contra: 0,
      comparison: cmp,
    });
  }
  return out;
}

// ───────────────────────── 入口 ─────────────────────────

function evaluate(input) {
  const { model, candidate, catalog, grid, squareViews, roundViews } = input ?? {};
  // 外部 / 内部本体：21-C 结论与旧强反证全部由它负责，本模块只做加法。
  const baseline = scoreRoundInternal(input ?? {});
  if (!isObject(baseline) || typeof baseline.supported !== 'boolean' || !Array.isArray(baseline.views)) {
    return baseline;
  }
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return baseline;
  if (!gridOk(grid) || !Array.isArray(model?.parts) || !model.parts.length) return baseline;
  if (!Array.isArray(squareViews) || !squareViews.length) return baseline;
  if (!Array.isArray(roundViews) || !roundViews.length) return baseline;

  const pieces = roundPieceCells(candidate, catalog);
  const pieceList = Array.isArray(pieces) ? pieces : [];

  const dirOf = new Map();
  for (const raw of grid.colorViews) {
    if (!isObject(raw)) continue;
    const photoId = raw?.photoId;
    if (typeof photoId !== 'string' || !photoId.trim() || dirOf.has(photoId)) continue;
    const dir = unitDir(raw.cam?.dir);
    if (dir) dirOf.set(photoId, dir);
  }

  const budget = { work: 0 };
  let comparisons;
  if (pieceList.length) {
    comparisons = buildComparisons({
      grid, realViews: grid.colorViews, squareViews, roundViews, pieces: pieceList, budget,
    });
    if (!comparisons.size) comparisons = placeholderComparisons(grid.colorViews, 'no-observation');
  } else {
    // 无法逐颗归因（例如新增件不是逐格 1×1 圆件）：如实落占位，不臆测、不改结论。
    comparisons = placeholderComparisons(grid.colorViews, 'not-attributable');
  }

  const merged = mergeViews(baseline.views, comparisons);
  const group = pieceList.length
    ? hypothesisGroup(pieceList, comparisons, dirOf)
    : { ok: false, reason: 'not-attributable', pieces: 0, proven: 0, views: [], score: 0, cellsDetail: [] };
  const summary = summarize(comparisons, group, pieceList, squareViews, roundViews);

  // 21-C 的顶层 internal 诊断必须原样随结果保留（新建返回值时不能丢）。
  const carry = (obj) => (Object.prototype.hasOwnProperty.call(baseline, 'internal')
    ? { ...obj, internal: baseline.internal } : obj);

  // 合同拒绝（物理不合格 / 未声明改动 / 透明件 …）或无法逐颗归因：**结论完全沿用 21-C**，
  // 只补逐视角 comparison 与整组摘要（D/E 接口要求即使旧结论 / 拒绝也记录对照）。
  if (!ALLOWED_REASONS.has(baseline.reason) || !pieceList.length) {
    return { ...baseline, views: merged, hypothesis: summary };
  }

  // 21-C 的强反证（外部 / 内部 / 旧视图 contradicts）绝不被覆盖：只补诊断。
  const baselineContra = baseline.reason === 'silhouette-mismatch'
    || baseline.reason === 'internal-silhouette-mismatch'
    || baseline.views.some((v) => v?.state === 'contradicts');
  if (baselineContra) return { ...baseline, views: merged, hypothesis: summary };

  const evidence = Array.isArray(baseline.evidence)
    ? baseline.evidence.filter((id) => typeof id === 'string') : [];

  // 新的真实强反证：真实像素成片更像方板 → 拒绝候选（可追溯）。
  const hypContra = [...comparisons.values()].some((c) => c.state === 'contradicts');
  if (hypContra) {
    return carry({
      supported: false,
      score: 0,
      reason: 'hypothesis-silhouette-mismatch',
      evidence,
      views: merged,
      hypothesis: summary,
    });
  }

  const baseSupport = baseline.supported === true && baseline.score > 0 && evidence.length > 0;
  if (baseSupport && group.ok) {
    const all = [...evidence];
    for (const id of group.views) if (!all.includes(id)) all.push(id);
    return carry({
      supported: true,
      score: Math.max(0.01, round4(Math.min(1, 0.5 * baseline.score + 0.5 * group.score + 0.1))),
      reason: 'supported',
      evidence: all,
      views: merged,
      hypothesis: summary,
    });
  }
  if (baseSupport) return { ...baseline, views: merged, hypothesis: summary };
  if (group.ok) {
    return carry({
      supported: true,
      score: group.score,
      reason: 'hypothesis-supported',
      evidence: group.views,
      views: merged,
      hypothesis: summary,
    });
  }
  // 无新增信息：保留旧支持或弃权。
  return { ...baseline, views: merged, hypothesis: summary };
}

/**
 * 圆板 / 方板**同机位渲染反事实对照**（在 21-C `scoreRoundInternal` 之上追加独立证据源）。
 *
 * @param {object} input
 * @param {object} input.model       改动前的完整模型 `{ parts }`（这一格是普通方板）
 * @param {object} input.candidate   `{ id, kind:'round', model, removedIds, addedIds, physical }`
 * @param {object} input.catalog     `{ parts, colors }`（真实目录）
 * @param {object} input.grid        带 `colorViews` / `projectVoxelToView` 的观测网格
 *                                   （含真实原图与被追加的特写；特写 `closeup:true`）
 * @param {Array} input.squareViews  同一批特写机位下、**方板假设**（完整原始重建模型）的渲染
 * @param {Array} input.roundViews   同一批特写机位下、**圆板假设**（候选模型）的渲染
 * @returns {{ supported:boolean, score:number, reason:string, evidence:string[],
 *             views:Array<object>, hypothesis?:object }}
 *          21-C 字段全部保留；`views[].comparison` 为逐机位三方对照；`hypothesis` 为整组摘要。
 *          同步、可 JSON 序列化、不修改入参。
 *
 * **异常契约（重要）**：本函数**没有**笼统 try/catch。已知的「不支持 / 无证据 / 输入不合格 /
 * 合同拒绝 / 无法归因」都是 `evaluate` 里**正常返回的值**（带明确 reason，绝不抛错）。而实现
 * 故障或调用方注入的运行时异常（例如坏掉的 `projectVoxelToView`、抛错的渲染视图）会**原样向
 * 上传播**，把原因交给 24-D / 24-E 显式报错——绝不静默退回 21-C 的旧结果（那会把一个实现 bug
 * 伪装成「旧支持」或「普通弃权」）。
 */
export function scoreRoundHypothesis(input = {}) {
  return evaluate(input ?? {});
}
