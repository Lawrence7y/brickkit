/**
 * @fileoverview 17-H 角色 B：同坐标多视角成品投影与独立保守比较。
 *
 * 只回答一件事：多套**完整骨架**（同一显式尺寸、同一批证据机位）里，谁的成品零件投影更贴合实拍。
 *
 * ── 为什么不能各投各的相机 ────────────────────────────────────────────────────
 * 所有候选统一走 `baseline.grid` 上已标定的相机（`grid.projectVoxelToView` + `grid.colorViews`，
 * 由 `carveVisualHull` 在雕刻时逐视角生成）。这份映射已经把 roll、主体锚框（bbox）、等比对齐
 * （bbox-uniform）、透视与掩膜一起定死。绝不能按候选自身的 bbox 重新对框：那样「把候选缩放到
 * 照片框」会抹掉尺寸错误，小一圈的候选也能拿满分。不同尺寸的候选因此自然落到不同大小的像素
 * 足迹上，得分不同。
 *
 * ── 为什么按成品零件投影，而不是体素 ──────────────────────────────────────────
 * 掩膜与砖缝都来自 `partBoxes(p, def)` 的**真实多盒**（含 hollow / bracket / arch / slope 分解），
 * 用深度缓冲决定遮挡与可见面归属。体素占据会把「以板代砖」「隐蔽空腔」「同一轮廓不同接缝」
 * 全部抹平：占据相同就投影相同。
 *
 * ── edges 的口径 ─────────────────────────────────────────────────────────────
 * 只标真实几何边界，三类：①相邻像素的 owner（零件 id）不同 → 零件之间的可见砖缝；②owner 相同
 * 但可见面法向不同 → 同一零件的折痕（顶面/侧面的明暗断点，实拍里真实存在）；③轮廓（mask 相邻
 * 像素是背景）。**绝不按体素画格线**：阶梯化的斜面（同一 owner、同一法向、深度不同）不算缝，
 * 因为实物是一整块光滑斜面。
 *
 * ── 评分 ─────────────────────────────────────────────────────────────────────
 * 单视角 `score = (1-w)·IoU + w·edge`，`w = 0.28`（照片没有可判读的缝时 `w = 0`，`edge` 记中性 0.5）。
 * `edge` 是「内部可见砖缝 ↔ 照片梯度」的**双向匹配** F1：
 *   precision = 落在照片强梯度附近的候选缝像素占比（多画缝会拉低它）；
 *   recall    = 落在候选缝附近的照片强梯度像素占比（漏画的缝会拉低它）。
 * 只在两张 mask 交集向内收缩 2px 的**内区**上统计，外轮廓已由 IoU 负责。低对比/缺图/无纹理时
 * 整视角不给缝加权，而不是用中性值假装有证据。
 *
 * ── 视角身份与证据一致性（缺证据不得变成优势）────────────────────────────────
 *  · 带了 `photoId` 就只按 `photoId` 找标定视图；找不到即「未标定」跳过，**绝不**按下标或姿态
 *    换成另一张同机位照片（那等于给候选多开一条证据线）。同一照片出现两次直接判不可用。
 *  · `compareHullEvidence` 先验一致性再做比较：两侧必须同视角集合同跳过集合、同名视角的相机
 *    指纹与视线方向逐值一致、`edgeReliable` 也一致。任一条不成立就保留基线，不做任何降权折算。
 *
 * ── 比较 ─────────────────────────────────────────────────────────────────────
 * `compareHullEvidence` 是纯函数：同一组全部视角（缺一个即拒绝）、任一视角明显退化即否决、
 * 至少两条**非共线**视线支持、净提升低于门槛或同分一律 false。投影完全相同（例如多放一个
 * 所有视角都看不见的内件）恒为同分，不可能凭空获胜。
 *
 * 非公开字段：返回对象里的 `_viewDetail`（含逐视角视线方向）只供 `compareHullEvidence` 使用，
 * 调用方不得写入 summary / JSON 等任何公开产物；`compareHullEvidence` 也只接受这里产出的对象
 * （缺 `_viewDetail` 即无法确认两侧是同一组视角，一律保留基线）。
 *
 * 复用的真实几何：`grid.colorViews` / `grid.projectVoxelToView`（唯一一份标定相机）、
 * `partBoxes`（成品多盒）、`srgbToLab`（Lab 亮度）。**不**复用 `convert/choices/projection.js`
 * （它投的是雕刻体素格，正好是本模块要避开的「以占据代成品」）与 `cpu-raster.js` 的
 * `projectModelBoxesOrtho`（它自算 pad 取景，等于给每个候选重新对框）。
 */
import { PLATE } from '../core.js';
import { partBoxes } from '../collision/boxes.js';
import { srgbToLab } from './parts/surface-color.js';

// ── 预算（硬上限，超出即如实判定不可用，绝不悄悄少画一部分）──────────────────
const MAX_VIEWS = 12;
const MAX_PARTS = 4000;
const MAX_RASTER_OPS = 120_000_000;

// ── 评分权重与门限 ───────────────────────────────────────────────────────────
const EDGE_WEIGHT = 0.28;      // 缝证据在单视角里的权重（不可判读时为 0）
const NEUTRAL_EDGE = 0.5;      // 缝证据不可判读时的中性读数
const EDGE_INSET = 2;          // 内区向内收缩像素（外轮廓留给 IoU）
const MIN_INTERIOR = 64;       // 内区像素下限
const MIN_STRONG = 12;         // 强梯度像素下限（低于它说明这张照片没有可判读的缝）
const LOW_CONTRAST_P95 = 4;    // Lab L 的 Sobel 幅值（0..100）的 P95 下限
const LOW_CONTRAST_PEAK = 2.5; // P95 / P50 峰值比下限（平缓渐变照不过这道门）
const LOW_CONTRAST_DENSITY = 0.3; // 强梯度像素占比上限（满屏纹理不是砖缝）
const GRAD_BINS = 128;         // 梯度直方图分桶（1 L* = 1 桶）

// ── compare 判据 ─────────────────────────────────────────────────────────────
const VETO_DELTA = 0.03;       // 单视角「明显退化」的绝对差
const SUPPORT_DELTA = 0.02;    // 单视角「支持候选」的绝对差
const MIN_GAIN = 0.02;         // 全部视角均值 / 总分的净提升下限
const COLLINEAR_DOT = 0.97;    // |cos| 达到它即视为共线（正/背视为同一条视线）

/** 立方体的 6 个面：按「x/y/z 三位 bit 里置 1 表示取上界」的角点编号取环序。 */
const FACES = [
  [0, 2, 6, 4], // -x
  [1, 5, 7, 3], // +x
  [0, 4, 5, 1], // -y
  [2, 3, 7, 6], // +y
  [0, 1, 3, 2], // -z
  [4, 6, 7, 5], // +z
];

const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const round4 = (v) => Math.round(clamp01(v) * 1e4) / 1e4;

/**
 * 把模型展开成「可投影的成品零件盒」。目录外零件直接判不可用：少画一件会让掩膜偏小，
 * 等于让残缺候选凭更小的足迹取巧。`occupies === false`（纯装饰/贴片）不算实体，正常跳过。
 */
function collectParts(model, catalog) {
  const parts = [];
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const p of model.parts) {
    if (!p || typeof p !== 'object' || typeof p.part !== 'string' || !Array.isArray(p.at)) {
      return { error: '模型里有零件缺 part/at，无法按成品几何投影' };
    }
    const def = catalog.parts[p.part];
    if (!def) return { error: `模型含目录外零件 ${p.part}，无法按成品几何投影` };
    let boxes;
    try {
      boxes = partBoxes(p, def);
    } catch (err) {
      return { error: `零件 ${p.part} 的实体包围盒无法计算：${String(err?.message || err)}` };
    }
    if (!Array.isArray(boxes) || boxes.length === 0) continue;
    parts.push({ boxes });
    for (const b of boxes) {
      if (b.x0 < minX) minX = b.x0;
      if (b.x1 > maxX) maxX = b.x1;
      if (b.y0 < minY) minY = b.y0;
      if (b.y1 > maxY) maxY = b.y1;
      if (b.z0 < minZ) minZ = b.z0;
      if (b.z1 > maxZ) maxZ = b.z1;
    }
  }
  if (parts.length === 0) return { error: '候选模型没有任何实体零件可投影' };
  return { parts, bounds: { minX, maxX, minY, maxY, minZ, maxZ } };
}

/**
 * 与 `view` 匹配的标定视图。
 *
 * 硬约束：**带了 photoId 就只认 photoId**。某张照片在标定里找不到同名条目时必须判「未标定」，
 * 绝不能因为「数组下标上正好有同机位的另一张照片」就拿它顶替——那是用别的照片的相机给这张
 * 照片打掩护，等于给候选多开一条证据线。只有 photoId 缺失（老数据/合成夹具）时才允许
 * 按下标取**同姿态**的标定视图。
 */
function matchCalibratedView(colorViews, view, index) {
  const photoId = typeof view.photoId === 'string' && view.photoId ? view.photoId : null;
  if (photoId !== null) {
    const hits = colorViews.filter((cv) => cv && cv.photoId === photoId);
    if (hits.length === 0) return null;
    if (hits.length === 1) return hits[0];
    // 同一张照片有多份标定：只有姿态逐值一致才能确定相机，否则整条视角不可用。
    const first = hits[0];
    return hits.every((cv) => poseDistance(cv, first) <= 1e-6) ? first : null;
  }
  const same = colorViews[index];
  return same && poseDistance(same, view) <= 1e-6 ? same : null;
}

/**
 * 相机指纹：`projectVoxelToView` 用到的全部标定参数。两侧同名视角的指纹必须逐值相同，
 * 否则说明候选被另外对了一次框（「各自缩放到照片框」），比较必须拒绝。
 */
function cameraSignature(cv, w, h) {
  const cam = cv.cam;
  const u = cv.uniform;
  return [
    cv.alignMode === 'bbox' ? 1 : (cv.alignMode === 'bbox-uniform' ? 2 : 0),
    w, h,
    cam.cx, cam.cy, cam.cz,
    ...cam.u_axis, ...cam.v_axis, ...cam.dir,
    cam.minXc, cam.maxXc, cam.minYc, cam.maxYc, cam.hw, cam.hh,
    Number.isFinite(cv.distance) ? cv.distance : 0,
    u ? u.scale : 0, u ? u.pcx : 0, u ? u.pcy : 0, u ? u.bcx : 0, u ? u.bcy : 0,
    u && Number.isFinite(u.horizontalScale) ? u.horizontalScale : 1,
    cv.bbox ? cv.bbox.minX : 0, cv.bbox ? cv.bbox.maxX : 0,
    cv.bbox ? cv.bbox.minY : 0, cv.bbox ? cv.bbox.maxY : 0,
  ];
}

function sameCamera(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i]) || !Number.isFinite(b[i])) return false;
    if (Math.abs(a[i] - b[i]) > 1e-6 * Math.max(1, Math.abs(a[i]), Math.abs(b[i]))) return false;
  }
  return true;
}

function poseDistance(cv, view) {
  if (!cv) return Infinity;
  return Math.abs((cv.az ?? 0) - (view.az ?? 0))
    + Math.abs((cv.el ?? 0) - (view.el ?? 0))
    + Math.abs((cv.roll ?? 0) - (view.roll ?? 0));
}

/** 单视角成品投影：z-buffer 定遮挡与可见面归属，输出 mask / edges（照片分辨率）。 */
function renderView({ grid, cv, parts, w, h }) {
  const cam = cv.cam;
  if (!cam || !Array.isArray(cam.dir) || !Array.isArray(cam.u_axis) || !Array.isArray(cam.v_axis)) {
    return { error: '标定视图缺相机基向量' };
  }
  const depth = new Float32Array(w * h).fill(-Infinity);
  const owner = new Int32Array(w * h).fill(-1);
  const faceOf = new Int8Array(w * h).fill(-1);
  // 面可见性：`FACES` 的法向依次是 -x,+x,-y,+y,-z,+z，而 `cam.dir` 指向相机、
  // 深度 = dot(位置, dir) 越大越近。所以某一面朝向镜头 ⇔ dot(法向, dir) > 0，
  // 即 -x 面要 dir[0] < 0、+x 面要 dir[0] > 0（每一对**不能写成同一个符号**）。
  // 透视机位下「整盒统一按 dir 定前后」只是近似（近角会越过符号边界），
  // 那类视角干脆不剔除背面，交给深度缓冲裁决。
  const cull = !cv.distance;
  const facing = [
    !cull || cam.dir[0] < 0, !cull || cam.dir[0] > 0,
    !cull || cam.dir[1] < 0, !cull || cam.dir[1] > 0,
    !cull || cam.dir[2] < 0, !cull || cam.dir[2] > 0,
  ];
  let ops = 0;

  const project = (x, yStud, z) => {
    const [sx, sy] = grid.projectVoxelToView(x, yStud, z, cv, (t) => t);
    const dx = x - cam.cx, dy = yStud - cam.cy, dz = z - cam.cz;
    // 深度：沿 dir 的投影坐标，越大越靠近相机（与 carving 的 dir 口径一致）。
    return [sx, sy, dx * cam.dir[0] + dy * cam.dir[1] + dz * cam.dir[2]];
  };

  const rasterTriangle = (a, b, c, faceKey, pid) => {
    const det = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (!(Math.abs(det) > 1e-9)) return;
    const inv = 1 / det;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const x1 = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const y1 = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    if (x0 > x1 || y0 > y1) return;
    ops += (x1 - x0 + 1) * (y1 - y0 + 1);
    for (let py = y0; py <= y1; py++) {
      const row = py * w;
      for (let px = x0; px <= x1; px++) {
        // 像素取样点 = 像素索引坐标（与 projectVoxelToView 的取整口径同一坐标）。
        const la = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) * inv;
        if (la < -1e-6) continue;
        const lb = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) * inv;
        if (lb < -1e-6) continue;
        const lc = 1 - la - lb;
        if (lc < -1e-6) continue;
        const d = la * a[2] + lb * b[2] + lc * c[2];
        const i = row + px;
        if (d <= depth[i]) continue;
        depth[i] = d;
        owner[i] = pid;
        faceOf[i] = faceKey;
      }
    }
  };

  for (let pid = 0; pid < parts.length; pid++) {
    const { boxes } = parts[pid];
    let nearDepth = -Infinity;
    let minSx = Infinity, maxSx = -Infinity, minSy = Infinity, maxSy = -Infinity;
    const quads = [];
    for (const b of boxes) {
      const y0 = b.y0 * PLATE, y1 = b.y1 * PLATE;
      const corners = [];
      for (let k = 0; k < 8; k++) {
        const pt = project(
          (k & 1) ? b.x1 : b.x0,
          (k & 2) ? y1 : y0,
          (k & 4) ? b.z1 : b.z0,
        );
        corners.push(pt);
        if (pt[2] > nearDepth) nearDepth = pt[2];
        if (pt[0] < minSx) minSx = pt[0];
        if (pt[0] > maxSx) maxSx = pt[0];
        if (pt[1] < minSy) minSy = pt[1];
        if (pt[1] > maxSy) maxSy = pt[1];
      }
      for (let f = 0; f < FACES.length; f++) {
        // 背面剔除对闭合长方盒是精确的：背面投影必落在正面投影内且更远，永远赢不了 z 测试。
        if (!facing[f]) continue;
        const q = FACES[f];
        quads.push({ faceKey: f, pts: [corners[q[0]], corners[q[1]], corners[q[2]], corners[q[3]]] });
      }
    }
    const bx0 = Math.max(0, Math.floor(minSx));
    const bx1 = Math.min(w - 1, Math.ceil(maxSx));
    const by0 = Math.max(0, Math.floor(minSy));
    const by1 = Math.min(h - 1, Math.ceil(maxSy));
    if (bx0 > bx1 || by0 > by1) continue; // 整件在画面外：不加料也不占掩膜
    // 整件遮挡提前退出：包围盒内每个像素都已有更近的归属时，这件不可能出现在成品投影里。
    let occluded = true;
    for (let py = by0; py <= by1 && occluded; py++) {
      const row = py * w;
      for (let px = bx0; px <= bx1; px++) {
        if (!(depth[row + px] >= nearDepth)) { occluded = false; break; }
      }
    }
    ops += (bx1 - bx0 + 1) * (by1 - by0 + 1);
    if (ops > MAX_RASTER_OPS) return { error: 'budget' };
    if (occluded) continue;
    for (const { faceKey, pts } of quads) {
      rasterTriangle(pts[0], pts[1], pts[2], faceKey, pid);
      rasterTriangle(pts[0], pts[2], pts[3], faceKey, pid);
      if (ops > MAX_RASTER_OPS) return { error: 'budget' };
    }
  }

  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) if (owner[i] >= 0) mask[i] = 1;
  const edges = new Uint8Array(w * h);
  const mark = (a, b) => {
    const diff = !mask[b] || owner[b] !== owner[a] || faceOf[b] !== faceOf[a];
    if (!diff) return;
    edges[a] = 1;
    edges[b] = 1;
  };
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (!mask[i]) continue;
      if (x + 1 < w) mark(i, i + 1);
      if (y + 1 < h) mark(i, i + w);
    }
  }
  return { mask, edges, box: maskBox(mask, w, h) };
}

/** 掩膜包围盒（全空返回 null）。只用来把逐像素工作限制在主体上，不改变任何口径。 */
function maskBox(mask, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < x0 ? null : { x0, y0, x1, y1 };
}

function growBox(box, pad, w, h) {
  return {
    x0: Math.max(0, box.x0 - pad),
    y0: Math.max(0, box.y0 - pad),
    x1: Math.min(w - 1, box.x1 + pad),
    y1: Math.min(h - 1, box.y1 + pad),
  };
}

/** 照片亮度（CIELAB L*），只在 box 内计算。透明像素记 -1（无数据），不参与梯度与统计。 */
function luminanceOf(colorImg, w, h, box) {
  if (!colorImg || !colorImg.length) return null;
  const n = w * h;
  const stride = colorImg.length === n * 4 ? 4 : (colorImg.length === n * 3 ? 3 : 0);
  if (!stride) return null;
  const luma = new Float32Array(n).fill(-1);
  for (let y = box.y0; y <= box.y1; y++) {
    const row = y * w;
    for (let x = box.x0; x <= box.x1; x++) {
      const i = row + x;
      const o = i * stride;
      if (stride === 4 && !colorImg[o + 3]) continue;
      const [L] = srgbToLab(colorImg[o], colorImg[o + 1], colorImg[o + 2]);
      luma[i] = L;
    }
  }
  return luma;
}

/** Sobel 幅值（Lab L，0..100），只在 box 内计算；邻域缺数据记 0：无证据不算边。 */
function sobelMagnitude(luma, w, h, box) {
  const mag = new Float32Array(w * h);
  for (let y = Math.max(1, box.y0); y <= Math.min(h - 2, box.y1); y++) {
    const row = y * w;
    for (let x = Math.max(1, box.x0); x <= Math.min(w - 2, box.x1); x++) {
      const i = row + x;
      const tl = luma[i - w - 1], tc = luma[i - w], tr = luma[i - w + 1];
      const ml = luma[i - 1], mr = luma[i + 1];
      const bl = luma[i + w - 1], bc = luma[i + w], br = luma[i + w + 1];
      if (tl < 0 || tc < 0 || tr < 0 || ml < 0 || mr < 0 || bl < 0 || bc < 0 || br < 0) continue;
      const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
      const gy = (bl + 2 * bc + br) - (tl + 2 * tc + tr);
      mag[i] = Math.hypot(gx, gy) / 4;
    }
  }
  return mag;
}

function percentileFromHist(hist, total, q) {
  if (!total) return 0;
  const target = Math.max(1, Math.ceil(q * total));
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return i + 0.5;
  }
  return hist.length - 1;
}

/** 可分离 ±r 盒式膨胀（近似圆盘，超集；用作「附近」判定的容差带），只在 box 内做。 */
function dilate(mask, w, h, r, box) {
  if (r <= 0) return mask;
  const tmp = new Uint8Array(w * h);
  for (let y = box.y0; y <= box.y1; y++) {
    const row = y * w;
    for (let x = box.x0; x <= box.x1; x++) {
      if (!mask[row + x]) continue;
      const lo = Math.max(box.x0, x - r), hi = Math.min(box.x1, x + r);
      for (let k = lo; k <= hi; k++) tmp[row + k] = 1;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = box.y0; y <= box.y1; y++) {
    const row = y * w;
    for (let x = box.x0; x <= box.x1; x++) {
      if (!tmp[row + x]) continue;
      const lo = Math.max(box.y0, y - r), hi = Math.min(box.y1, y + r);
      for (let k = lo; k <= hi; k++) out[k * w + x] = 1;
    }
  }
  return out;
}

/** 交集按 Chebyshev 半径 r 真内缩：外轮廓带的强梯度不许算进「内部砖缝」。 */
function erodeIntersection(candMask, photoMask, w, h, r, range) {
  const n = w * h;
  const horiz = new Uint8Array(n);
  // 窗口越出 range（= 两张掩膜交集的包围盒）即视为越界：盒外两侧都是背景，不是「内部」。
  for (let y = range.y0; y <= range.y1; y++) {
    const row = y * w;
    for (let x = range.x0; x <= range.x1; x++) {
      const i = row + x;
      if (!candMask[i] || !photoMask[i]) continue;
      if (x - r < range.x0 || x + r > range.x1) continue;
      let ok = true;
      for (let k = x - r; k <= x + r; k++) {
        if (!candMask[row + k] || !photoMask[row + k]) { ok = false; break; }
      }
      if (ok) horiz[i] = 1;
    }
  }
  const out = new Uint8Array(n);
  let count = 0;
  for (let y = range.y0; y <= range.y1; y++) {
    if (y - r < range.y0 || y + r > range.y1) continue;
    const row = y * w;
    for (let x = range.x0; x <= range.x1; x++) {
      const i = row + x;
      if (!horiz[i]) continue;
      let ok = true;
      for (let k = y - r; k <= y + r; k++) {
        if (!horiz[k * w + x]) { ok = false; break; }
      }
      if (ok) { out[i] = 1; count++; }
    }
  }
  return { mask: out, count };
}

/**
 * 内部砖缝 ↔ 照片梯度的双向匹配（`box` = 两张掩膜交集的包围盒）。
 * 返回 { edge, reliable }：不可判读（缺图 / 低对比 / 平缓渐变 / 内区太小）时 reliable=false。
 */
function edgeAgreement({ candMask, candEdges, photoMask, colorImg, w, h, box }) {
  const neutral = { edge: NEUTRAL_EDGE, reliable: false, precision: null, recall: null };
  if (!box) return neutral;
  const inset = Math.min(EDGE_INSET, Math.floor(Math.min(w, h) / 8));
  if (inset < 1) return neutral;
  const range = {
    x0: Math.max(box.x0, inset),
    x1: Math.min(box.x1, w - 1 - inset),
    y0: Math.max(box.y0, inset),
    y1: Math.min(box.y1, h - 1 - inset),
  };
  if (range.x1 < range.x0 || range.y1 < range.y0) return neutral;
  const radius = Math.max(1, Math.min(4, Math.round(0.008 * Math.min(w, h))));
  const luma = luminanceOf(colorImg, w, h, growBox(range, 2, w, h));
  if (!luma) return neutral;
  const grad = sobelMagnitude(luma, w, h, growBox(range, 1, w, h));
  // 内区：两张掩膜的交集向内收缩 inset 像素（外轮廓已由 IoU 负责）。
  const eroded = erodeIntersection(candMask, photoMask, w, h, inset, range);
  const inner = eroded.mask;
  const innerCount = eroded.count;
  if (innerCount < MIN_INTERIOR) return neutral;
  const hist = new Uint32Array(GRAD_BINS);
  for (let y = range.y0; y <= range.y1; y++) {
    const row = y * w;
    for (let x = range.x0; x <= range.x1; x++) {
      const i = row + x;
      if (!inner[i]) continue;
      hist[Math.min(GRAD_BINS - 1, Math.round(grad[i]))]++;
    }
  }
  // 砖缝在整幅照片里只占很小一块，因此对比度门限看 P99（缝的典型强度）而不是 P95：
  // 一整片平涂只有一条缝时 P95 仍是 0，用 P95 会把「缝很少但很清楚」的照片误判成低对比。
  const p50 = percentileFromHist(hist, innerCount, 0.5);
  const p99 = percentileFromHist(hist, innerCount, 0.99);
  if (p99 < LOW_CONTRAST_P95) return neutral;
  if (p99 / Math.max(p50, 0.5) < LOW_CONTRAST_PEAK) return neutral;
  const thr = Math.max(LOW_CONTRAST_P95, p99 * 0.5);
  const strong = new Uint8Array(w * h);
  const cand = new Uint8Array(w * h);
  let strongCount = 0;
  let candCount = 0;
  for (let y = range.y0; y <= range.y1; y++) {
    const row = y * w;
    for (let x = range.x0; x <= range.x1; x++) {
      const i = row + x;
      if (!inner[i]) continue;
      if (grad[i] >= thr) { strong[i] = 1; strongCount++; }
      if (candEdges[i]) { cand[i] = 1; candCount++; }
    }
  }
  if (strongCount < MIN_STRONG) return neutral;
  if (strongCount > LOW_CONTRAST_DENSITY * innerCount) return neutral;
  if (candCount === 0) return { edge: 0, reliable: true, precision: 0, recall: 0 }; // 照片有缝而候选一条都没有
  // 双向容差匹配：候选缝要靠近照片强梯度，照片强梯度也要靠近候选缝。
  const nearStrong = dilate(strong, w, h, radius, range);
  const nearCand = dilate(cand, w, h, radius, range);
  let hitCand = 0;
  let hitStrong = 0;
  for (let y = range.y0; y <= range.y1; y++) {
    const row = y * w;
    for (let x = range.x0; x <= range.x1; x++) {
      const i = row + x;
      if (!inner[i]) continue;
      if (cand[i] && nearStrong[i]) hitCand++;
      if (strong[i] && nearCand[i]) hitStrong++;
    }
  }
  const precision = hitCand / candCount;
  const recall = hitStrong / strongCount;
  const edge = (precision + recall) <= 1e-9 ? 0 : (2 * precision * recall) / (precision + recall);
  return { edge, reliable: true, precision, recall };
}

/**
 * 同一标定相机下比较一套成品骨架与全部证据视角。
 *
 * @param {object} input
 * @param {object} input.model   候选成品模型（parts 坐标与 baseline.grid 的 dims 同一坐标系）
 * @param {object} input.catalog 零件目录
 * @param {object} input.grid    基线雕刻网格（必须带 colorViews / projectVoxelToView）
 * @param {Array}  input.views   vh-diagnose 的 viewMasks（photoId/mask/w/h/az/el/roll/colorImg…）
 * @returns {{ok:true,score:number,views:Array,projections:Array}|{ok:false,reason:string}}
 */
export function scoreHullHypothesis(input = {}) {
  const { model, catalog, grid, views } = (input && typeof input === 'object') ? input : {};
  if (!model || !Array.isArray(model.parts) || model.parts.length === 0) {
    return { ok: false, reason: '候选模型没有零件' };
  }
  if (!catalog || !catalog.parts || typeof catalog.parts !== 'object') {
    return { ok: false, reason: '缺少可用的零件目录' };
  }
  if (!grid || typeof grid.projectVoxelToView !== 'function'
    || !Array.isArray(grid.colorViews) || grid.colorViews.length === 0) {
    return { ok: false, reason: '缺少基线网格已标定的相机（grid.colorViews / projectVoxelToView）' };
  }
  if (!Array.isArray(views) || views.length === 0) return { ok: false, reason: '没有任何照片视角' };
  if (views.length > MAX_VIEWS) {
    return { ok: false, reason: `视角数 ${views.length} 超出预算上限 ${MAX_VIEWS}` };
  }
  if (model.parts.length > MAX_PARTS) {
    return { ok: false, reason: `零件数 ${model.parts.length} 超出预算上限 ${MAX_PARTS}` };
  }
  // 照片 id 重复 ⇒ 证据集不唯一（同一张照片被当成两条视线），一律判不可用。
  const seenIds = new Set();
  for (const view of views) {
    const id = view && typeof view === 'object' && typeof view.photoId === 'string' && view.photoId
      ? view.photoId : null;
    if (id === null) continue;
    if (seenIds.has(id)) return { ok: false, reason: `照片 ${id} 在视角列表里重复出现，证据集不唯一` };
    seenIds.add(id);
  }
  const collected = collectParts(model, catalog);
  if (collected.error) return { ok: false, reason: collected.error };

  const dims = {
    x: grid.xStuds, y: grid.yPlates, z: grid.zStuds,
  };
  const { bounds } = collected;
  // 越界只在诊断里出现：绝不因为「模型比网格大」而帮它缩回框内。
  const overflow = Number.isFinite(dims.x) && Number.isFinite(dims.y) && Number.isFinite(dims.z)
    ? Math.max(0, -bounds.minX, bounds.maxX - dims.x, -bounds.minY, bounds.maxY - dims.y, -bounds.minZ, bounds.maxZ - dims.z)
    : 0;

  const scored = [];
  const skipped = [];
  for (let vi = 0; vi < views.length; vi++) {
    const view = views[vi];
    if (!view || typeof view !== 'object') { skipped.push({ photoId: null, reason: 'empty-view' }); continue; }
    const cv = matchCalibratedView(grid.colorViews, view, vi);
    if (!cv) { skipped.push({ photoId: view.photoId ?? null, reason: 'uncalibrated' }); continue; }
    const w = Number.isFinite(cv.w) ? cv.w : view.w;
    const h = Number.isFinite(cv.h) ? cv.h : view.h;
    const photoMask = cv.mask ?? view.mask;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 4 || h < 4
      || !photoMask || photoMask.length !== w * h) {
      skipped.push({ photoId: view.photoId ?? null, reason: 'bad-mask' });
      continue;
    }
    const photoBox = maskBox(photoMask, w, h);
    if (!photoBox) { skipped.push({ photoId: view.photoId ?? null, reason: 'empty-mask' }); continue; }

    const render = renderView({ grid, cv, parts: collected.parts, w, h });
    if (render.error === 'budget') {
      return { ok: false, reason: `视角 ${view.photoId ?? vi} 的成品投影超出像素预算` };
    }
    if (render.error) return { ok: false, reason: `视角 ${view.photoId ?? vi} 投影失败：${render.error}` };

    // IoU 只在两张掩膜的并集包围盒里数（盒外两侧都是背景，对并集没有贡献）。
    const candBox = render.box;
    const unionBox = candBox
      ? {
        x0: Math.min(photoBox.x0, candBox.x0),
        x1: Math.max(photoBox.x1, candBox.x1),
        y0: Math.min(photoBox.y0, candBox.y0),
        y1: Math.max(photoBox.y1, candBox.y1),
      }
      : photoBox;
    let inter = 0;
    let union = 0;
    for (let y = photoBox.y0; y <= photoBox.y1; y++) {
      const row = y * w;
      for (let x = photoBox.x0; x <= photoBox.x1; x++) {
        if (photoMask[row + x]) union++;   // 照片侧先按自己的面积计入
      }
    }
    for (let y = unionBox.y0; y <= unionBox.y1; y++) {
      const row = y * w;
      for (let x = unionBox.x0; x <= unionBox.x1; x++) {
        const i = row + x;
        const a = photoMask[i] ? 1 : 0;
        const b = render.mask[i] ? 1 : 0;
        if (a && b) inter++;
        if (b && !a) union++;              // 候选多出来的部分
      }
    }
    const iou = union > 0 ? inter / union : 0;
    const edgeRes = edgeAgreement({
      candMask: render.mask,
      candEdges: render.edges,
      photoMask,
      colorImg: cv.colorImg ?? view.colorImg ?? null,
      w, h,
      box: candBox
        ? {
          x0: Math.max(photoBox.x0, candBox.x0),
          x1: Math.min(photoBox.x1, candBox.x1),
          y0: Math.max(photoBox.y0, candBox.y0),
          y1: Math.min(photoBox.y1, candBox.y1),
        }
        : null,
    });
    const edgeWeight = edgeRes.reliable ? EDGE_WEIGHT : 0;
    const score = (1 - edgeWeight) * iou + edgeWeight * edgeRes.edge;
    scored.push({
      photoId: view.photoId ?? null,
      iou: round4(iou),
      edge: round4(edgeRes.edge),
      score: round4(score),
      w, h,
      mask: render.mask,
      edges: render.edges,
      dir: [cv.cam.dir[0], cv.cam.dir[1], cv.cam.dir[2]],
      az: cv.az ?? view.az ?? null,
      el: cv.el ?? view.el ?? null,
      edgeReliable: edgeRes.reliable,
      edgePrecision: edgeRes.precision,
      edgeRecall: edgeRes.recall,
      cam: cameraSignature(cv, w, h),
    });
  }

  if (scored.length === 0) {
    const why = skipped.map((s) => s.reason).join(',');
    return { ok: false, reason: `没有任何视角可用于比对（${why || 'unknown'}）` };
  }
  const values = scored.map((s) => s.score);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const worst = Math.min(...values);
  // 差的视角不许被平均掉：一分最差视角的权重，让「三好一坏」压不过「四稳」。
  const score = round4(0.75 * mean + 0.25 * worst);

  return {
    ok: true,
    score,
    views: scored.map((s) => ({ photoId: s.photoId, iou: s.iou, edge: s.edge, score: s.score })),
    projections: scored.map((s) => ({ photoId: s.photoId, w: s.w, h: s.h, mask: s.mask, edges: s.edges })),
    // 非公开（compare 专用）：逐视角视线方向与缝证据开关，调用方不得写入公开产物。
    _viewDetail: scored.map((s) => ({
      photoId: s.photoId, score: s.score, iou: s.iou, edge: s.edge,
      dir: s.dir, az: s.az, el: s.el, edgeReliable: s.edgeReliable,
      precision: s.edgePrecision, recall: s.edgeRecall, cam: s.cam,
    })),
    _mean: round4(mean),
    _worst: round4(worst),
    _skipped: skipped,
    _overflow: Math.round(overflow * 1e6) / 1e6,
    _parts: collected.parts.length,
  };
}

/** 视角键：有 photoId 用 photoId，没有则用序号（同一批入参两侧序号必然一致）。 */
function viewKeySet(result) {
  const detail = result?._viewDetail;
  if (!Array.isArray(detail) || detail.length === 0) return null;
  const map = new Map();
  for (let i = 0; i < detail.length; i++) {
    const d = detail[i];
    if (!d || typeof d !== 'object' || !Array.isArray(d.dir) || d.dir.length !== 3
      || !d.dir.every(Number.isFinite) || !Number.isFinite(d.score) || !Number.isFinite(d.iou)
      || !Array.isArray(d.cam)) {
      return null;
    }
    const key = (typeof d.photoId === 'string' && d.photoId) ? d.photoId : `#${i}`;
    if (map.has(key)) return null;
    map.set(key, d);
  }
  return map;
}

/** 被跳过的视角集合（含「未标定 / 空掩膜 / id 重复」）：两侧必须一致，缺证据不能变成优势。 */
function skippedKeys(result) {
  const list = Array.isArray(result?._skipped) ? result._skipped : [];
  return list.map((s, i) => {
    const id = s && typeof s === 'object' && typeof s.photoId === 'string' && s.photoId ? s.photoId : null;
    return `${id ?? `#${i}`}:${(s && s.reason) || 'unknown'}`;
  }).sort().join('|');
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const labelOf = (key) => (key.startsWith('#') ? `视角${key.slice(1)}` : key);
const fmt = (v) => (v >= 0 ? '+' : '') + v.toFixed(3);

/**
 * 独立纯函数：候选结果是否值得替换基线。
 *
 * 判据（任一不满足即保留基线）：同一组全部视角；任何单视角 score 或 IoU 明显退化即否决；
 * 至少两条**非共线**视线支持；全部视角均值与总分的净提升都达到门槛。同分恒 false。
 */
export function compareHullEvidence(baselineResult, candidateResult) {
  const keep = (reason) => ({ preferred: false, reason });
  if (!baselineResult || baselineResult.ok !== true) return keep('基线结果不可用，保留基线');
  if (!candidateResult || candidateResult.ok !== true) {
    return keep(`候选结果不可用（${candidateResult?.reason || '未给出原因'}），保留基线`);
  }
  const base = viewKeySet(baselineResult);
  const cand = viewKeySet(candidateResult);
  if (!base) return keep('基线缺少逐视角证据，无法比较');
  if (!cand) return keep('候选缺少逐视角证据，无法比较');
  if (base.size !== cand.size) return keep(`两侧视角数不同（基线 ${base.size} 个、候选 ${cand.size} 个）`);
  // 被跳过的视角必须两侧完全一致：只有一侧缺证据时，那一侧不是「少了个约束」，而是没法比。
  const skipBase = skippedKeys(baselineResult);
  const skipCand = skippedKeys(candidateResult);
  if (skipBase !== skipCand) {
    return keep(`两侧被跳过的视角不同（基线 [${skipBase || '无'}]／候选 [${skipCand || '无'}]），证据集不一致`);
  }

  const rows = [];
  for (const [key, bv] of base) {
    const cv = cand.get(key);
    if (!cv) return keep(`候选缺少视角 ${labelOf(key)}，不允许丢掉视角`);
    // 同一视角必须用同一份标定相机：指纹变了就说明有人按候选自己重新对了一次框。
    if (!sameCamera(bv.cam, cv.cam)) {
      return keep(`视角 ${labelOf(key)} 的标定相机两侧不同（候选被重新对框），拒绝比较`);
    }
    if (dot3(bv.dir, cv.dir) < 0.999) {
      return keep(`视角 ${labelOf(key)} 的视线方向两侧不一致（${bv.dir.map((v) => v.toFixed(3))} vs ${cv.dir.map((v) => v.toFixed(3))}）`);
    }
    // 一侧能判读砖缝、另一侧不能时，两边算的根本不是同一个分数：不许拿「缺边缘证据只算 IoU」当优势。
    if (bv.edgeReliable !== cv.edgeReliable) {
      return keep(`视角 ${labelOf(key)} 的砖缝证据可用性两侧不一致（基线 ${bv.edgeReliable ? '可判读' : '仅掩膜'}／候选 ${cv.edgeReliable ? '可判读' : '仅掩膜'}），不做比较`);
    }
    const dScore = cv.score - bv.score;
    const dIou = cv.iou - bv.iou;
    if (dScore < -VETO_DELTA || dIou < -VETO_DELTA) {
      return keep(`单视角退化否决：${labelOf(key)} score ${bv.score.toFixed(3)}→${cv.score.toFixed(3)}（IoU ${bv.iou.toFixed(3)}→${cv.iou.toFixed(3)}）`);
    }
    rows.push({ key, base: bv, cand: cv, dScore, dIou });
  }

  const moved = rows.some((r) => Math.abs(r.dScore) > 1e-9);
  if (!moved) return keep('同分：两套骨架在全部视角的投影完全一致，无新增可见证据');

  const meanDelta = rows.reduce((a, r) => a + r.dScore, 0) / rows.length;
  if (meanDelta <= 0) return keep(`净提升为负（${fmt(meanDelta)}），保留基线`);
  if (meanDelta < MIN_GAIN) return keep(`净提升不足门槛 ${MIN_GAIN}（均值 ${fmt(meanDelta)}），保留基线`);
  const overallDelta = candidateResult.score - baselineResult.score;
  if (overallDelta < MIN_GAIN) {
    return keep(`总分提升不足门槛 ${MIN_GAIN}（${baselineResult.score.toFixed(3)}→${candidateResult.score.toFixed(3)}），保留基线`);
  }

  const supporters = rows.filter((r) => r.dScore >= SUPPORT_DELTA);
  if (supporters.length < 2) {
    return keep(`支持视角只有 ${supporters.length} 条（需 ≥2 条），证据不足`);
  }
  let pairFound = null;
  for (let i = 0; i < supporters.length && !pairFound; i++) {
    for (let j = i + 1; j < supporters.length; j++) {
      if (Math.abs(dot3(supporters[i].cand.dir, supporters[j].cand.dir)) < COLLINEAR_DOT) {
        pairFound = [supporters[i], supporters[j]];
        break;
      }
    }
  }
  if (!pairFound) return keep('支持视角共线（同一轴向上），无法形成独立证据');

  const trail = supporters.map((r) => `${labelOf(r.key)} ${fmt(r.dScore)}`).join(' / ');
  return {
    preferred: true,
    reason: `${pairFound.length} 条非共线视角支持（${trail}），全部 ${rows.length} 视角均值 ${fmt(meanDelta)}，总分 ${baselineResult.score.toFixed(3)}→${candidateResult.score.toFixed(3)}`,
  };
}
