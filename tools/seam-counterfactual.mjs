/**
 * @fileoverview Phase 18-D / 任务 D3 —— 基线无缝假设（H0）与候选有缝假设（H1）的局部像素反事实对照评分。
 *
 * ── 设计原理（反事实假设检验）────────────────────────────────────────────────
 * 对每个通过 B3（`eligible === true`）且物理合法（`physical.valid === true`）的 `split` 候选，
 * 复用 `tools/seam-visibility.mjs` 的 `inspectCandidateSeams` 获取真实外露面的投影窗口
 * `{ p0, p1, cross }`、缝段 `unit` 与面名 `face`，在每个真实外露面内部（面内平行四边形，
 * 远离 ±1 格邻砖边界与层间端边，严格遵守前景掩膜、不透明与遮挡筛选）构建 2D 局部像素块，
 * 直接比较四类竞争假设的残差解释力：
 *   1. H0（基线无缝平面假设）：逐切片线性照度面 `L(t, d) = α_t + β_t · d` + 均匀色度。
 *      天然吸收平滑光照渐变与水平跨层暗边（沿 d 恒定的暗带由 α_t 完全吸收，不产生假缝）。
 *   2. H1（候选预测砖缝假设）：在 H0 之上叠加沿缝共享振幅、窄高斯暗谷 `-A · φ(d - δ; σ)`
 *      （`A > 0` 极性受限，`|δ|` 严格受限于预测缝附近且为内部极值）。
 *   3. H_step / H_wide（阶跃边与宽阴影竞争假设）：同一搜索窗内的单调阶跃 `tanh` 与宽暗带。
 *      色块阶跃、阴影边界、宽暗带与亮高光线无法胜过或冒充窄暗谷。
 *   4. H_ctrl（面内邻近平行控制线假设）：在同一外露面排除缝核后的平行对照区上拟合完全相同的
 *      窄暗谷模型。均匀平行条纹、周期纹理或落入对照区的实际相邻接缝会抬高 H_ctrl，使 H1 失去
 *      独有支持（exclusivity）而被拒绝。
 *
 * ── 多段、多视角与成组独立性 ─────────────────────────────────────────────────
 *   · 沿缝 2D 一致性：检查逐切片支持率、前后半段支持、下四分位深度与偏移漂移（排斜线/局部噪点）。
 *   · 同视角多段连续性：同组同视角多个可测段（如 3 片高砖的 y=0,1,2）要求半数以上支持且偏移一致。
 *   · 跨视角 3D 定位一致性：因 `cross` 始终指向世界轴正方向，`offsetStud = offsetPx / crossPerp`
 *     为视角无关的 3D 世界偏移；每条独立新增缝须由 ≥2 个不同 `photoId` 且非共线（`|d1·d2| ≤ 0.9`）
 *     的视角共同支持，且 3D 偏移相互一致。任一视角测为清晰无缝（H0 胜出）即反证否决。
 *   · 多缝独立：每条独立新增缝各自过关，整条候选分数取最弱缝。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *   · 同步纯函数：不修改任何入参，兼容 `Object.create` 继承的 `grid`（含非枚举方法与 `colorViews`）。
 *   · 不可放行任何 B3 拒绝者或物理无效 / 非 `split` 候选；返回与 `rows` 同序等长的 JSON 数组。
 *   · 确定性、有限工作预算、零文件 I/O、零随机、不依赖真值或样本名。
 */

import { inspectCandidateSeams } from './seam-visibility.mjs';

// ───────────────────────── 几何、采样与预算硬上限 ─────────────────────────
const MAX_VIEWS = 8;
const MIN_VIEW_DIM = 8;
const MIN_ALPHA = 250;
const MIN_ALONG_PX = 6;
const MIN_CROSS_PERP_PX = 10;
const MIN_SIN_ANGLE = 0.30;

const MAX_HALF_PX = 24;
const HALF_CELL_FRAC = 0.68;       // 严格留在 ±0.68 格内，远离 ±1.0 格处的邻砖既有接缝
const MAX_SEARCH_PX = 4.0;
const SEARCH_CELL_FRAC = 0.16;     // 预测缝的有界定位窗口（占单格垂直投影比例）
const MIN_ALONG_SLICES = 7;
const MAX_ALONG_SLICES = 15;
const MIN_VALID_SLICES = 5;
const MIN_VALID_SLICE_RATIO = 0.60;
const MIN_HALF_VALID_SLICES = 2;

const MAX_OBS_PER_CANDIDATE = 512;
const CANDIDATE_WORK_BUDGET = 160000;

// ───────────────────────── 反事实判据阈值（CIELAB / 几何）─────────────────────────
const MIN_SEAM_AMP_L = 5.5;        // H1 相对 H0 的窄暗谷振幅下限（L*）
const STRONG_AMP_L = 20.0;         // 强度归一化参考振幅（L*）
const MIN_BILATERAL_RAW_L = 4.0;   // 未去趋势双侧近肩相对谷底的最低亮差（排单侧阶跃）
const MIN_BILATERAL_DET_L = 5.0;   // 去线性斜率后双侧近肩相对谷底的最低亮差
const MIN_RECOVERY_RATIO = 0.60;   // 近肩相对外侧基线的回弹比例（排宽暗带）
const MIN_R2_2D = 0.20;            // H1 在 2D 残差中的最小方差解释率
const MIN_SNR_2D = 2.5;            // 缝振幅相对 2D 残余 RMS 的最小信噪比
const MIN_STEP_RATIO = 1.35;       // H1 相对阶跃假设 H_step 的 ΔRSS 优势倍数
const MIN_WIDE_RATIO = 1.15;       // H1 相对宽暗带假设 H_wide 的 ΔRSS 优势倍数
const MIN_CTRL_AMP_RATIO = 2.2;    // H1 相对平行对照区最强暗谷的振幅优势倍数
const MIN_CTRL_RSS_RATIO = 3.5;    // H1 相对平行对照区最强 ΔRSS 的优势倍数
const MIN_CTRL_BG_RATIO = 2.8;     // H1 相对对照区背景 RMS 的优势倍数

const MAX_NEAR_FLANK_DE = 9.0;     // 近肩两侧总色差上限
const MAX_NEAR_CHROMA_DE = 8.0;    // 近肩两侧色度差上限
const MAX_NEAR_STEP_RATIO = 0.65;  // 近肩色差占缝振幅的上限比例
const MAX_OUTER_CHROMA_DE = 8.0;   // 外基准面色度差上限
const MAX_OUTER_FLANK_DE = 12.0;   // 外基准面总色差上限
const MAX_SHADING_SLOPE_L = 0.65;  // 允许叠加在线性面上的最大照度斜率（L*/px）

const MIN_SLICE_SUPPORT = 0.70;    // 沿缝切片支持率下限
const MIN_HALF_SUPPORT = 0.50;     // 前后两半各自的支持率下限
const MAX_OFFSET_JITTER_PX = 1.25; // 支持切片局部峰值偏移中位抖动上限
const MIN_HALF_DRIFT_PX = 1.5;     // 沿缝前后半段偏移漂移基础上限（排斜向暗边）
const HALF_DRIFT_CELL_FRAC = 0.08;

// 清晰无缝（H0 胜出）反证判据：仅在平滑、低噪、无谷无脊无色阶的面上成立
const H0_MAX_ANY_AMP_L = 2.2;
const H0_MAX_BRIGHT_L = 2.5;
const H0_MAX_RMS_2D = 1.8;
const H0_MAX_SLICE_RESID = 5.5;
const H0_MAX_OUTER_CHROMA_DE = 3.5;
const H0_MAX_PROFILE_CHROMA_DEV = 4.0;
const H0_MAX_SLOPE_L = 0.45;

// 多段与多视角一致性
const NONCOLLINEAR_COS = 0.90;
const MAX_WITHIN_VIEW_OFFSET_STUD = 0.10;
const MAX_WITHIN_VIEW_OFFSET_PX = 1.8;
const MAX_CROSS_VIEW_OFFSET_STUD = 0.14;
const SEVERE_CROSS_VIEW_OFFSET_STUD = 0.22;

const REASON_PRIORITY = [
  'seamless-refuted',
  'parallel-control-rival',
  'step-or-shading-edge',
  'wide-dark-band',
  'offset-out-of-range',
  'oblique-or-misaligned',
  'unit-offset-mismatch',
  'partial-unit-support',
  'inconsistent-along-seam',
  'low-snr',
  'weak-contrast',
  'insufficient-control',
];

const SRGB_TO_LINEAR_LUT = Object.freeze(
  Array.from({ length: 256 }, (_, i) => {
    const v = i / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }),
);

// ───────────────────────── 基础数值与颜色工具 ─────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function cleanNum(v, digits = 4) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** digits;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

function srgbToLinear(c) {
  if (Number.isInteger(c) && c >= 0 && c <= 255) return SRGB_TO_LINEAR_LUT[c];
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearRgbToLab(lr, lg, lb) {
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function sortedCopy(arr) {
  return [...arr].sort((a, b) => a - b);
}

function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (!n) return 0;
  if (n === 1) return sorted[0];
  const pos = clamp01(q) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function median(values) {
  return values.length ? quantileSorted(sortedCopy(values), 0.5) : 0;
}

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const [x, y, z] = dir;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const n = Math.hypot(x, y, z);
  return n > 1e-9 ? [x / n, y / n, z / n] : null;
}

function isVec2(v) {
  return Boolean(v) && (Array.isArray(v) || ArrayBuffer.isView(v))
    && v.length >= 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]);
}

function isIndexable(arr) {
  return Boolean(arr) && typeof arr === 'object' && Number.isInteger(arr.length) && arr.length >= 0;
}

/** 从 `grid.colorViews`（支持原型继承）按与 `seam-visibility.mjs` 相同口径提取有效彩色机位表。 */
function collectColorViews(grid) {
  const picked = new Map();
  const rawViews = grid?.colorViews;
  if (!Array.isArray(rawViews)) return picked;
  for (const view of rawViews) {
    const { photoId, w, h, mask, colorImg, cam } = view ?? {};
    if (typeof photoId !== 'string' || !photoId.trim() || picked.has(photoId)) continue;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN_VIEW_DIM || h < MIN_VIEW_DIM) continue;
    if (!isIndexable(mask) || mask.length !== w * h) continue;
    if (!isIndexable(colorImg) || (colorImg.length !== 3 * w * h && colorImg.length !== 4 * w * h)) continue;
    if (!Array.isArray(cam?.dir) || cam.dir.length < 3
      || !Number.isFinite(cam.dir[0]) || !Number.isFinite(cam.dir[1]) || !Number.isFinite(cam.dir[2])) continue;
    picked.set(photoId, view);
    if (picked.size === MAX_VIEWS) break;
  }
  return picked;
}

// ───────────────────────── 线性光双线性取样（带前景掩膜守卫）─────────────────────────

function readInteriorLinearPixel(view, stride, px, py, budget) {
  const { w, h, mask, colorImg } = view;
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return null;
  const p = py * w + px;
  if (!(mask[p] > 0) || !(mask[p - 1] > 0) || !(mask[p + 1] > 0)
    || !(mask[p - w] > 0) || !(mask[p + w] > 0)) return null;
  const idx = p * stride;
  const r = colorImg[idx], g = colorImg[idx + 1], b = colorImg[idx + 2];
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)
    || r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) return null;
  if (stride === 4) {
    const a = colorImg[idx + 3];
    if (!Number.isFinite(a) || a < MIN_ALPHA || a > 255) return null;
  }
  budget.work += 1;
  return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
}

function sampleBilinearLab(view, stride, u, v, budget) {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
  const x0 = Math.floor(u), y0 = Math.floor(v);
  const fx = u - x0, fy = v - y0;
  const corners = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x0 + 1, y0, fx * (1 - fy)],
    [x0, y0 + 1, (1 - fx) * fy],
    [x0 + 1, y0 + 1, fx * fy],
  ];
  let lr = 0, lg = 0, lb = 0, wSum = 0;
  for (let i = 0; i < 4; i++) {
    const weight = corners[i][2];
    if (weight <= 1e-6) continue;
    const pix = readInteriorLinearPixel(view, stride, corners[i][0], corners[i][1], budget);
    if (!pix) return null;
    lr += pix[0] * weight;
    lg += pix[1] * weight;
    lb += pix[2] * weight;
    wSum += weight;
  }
  return wSum > 0 ? linearRgbToLab(lr / wSum, lg / wSum, lb / wSum) : null;
}

// ───────────────────────── 正交投影与反事实模板拟合原语 ─────────────────────────

/** 沿对称坐标 `xs` 投影掉零假设子空间 span{1, x}（精确 OLS 残差）。 */
function projectOutLine(vec, xs, S2) {
  const K = vec.length;
  let sum = 0, sumX = 0;
  for (let j = 0; j < K; j++) {
    sum += vec[j];
    sumX += vec[j] * xs[j];
  }
  const mean = sum / K;
  const slope = S2 > 1e-12 ? sumX / S2 : 0;
  const out = new Array(K);
  for (let j = 0; j < K; j++) out[j] = vec[j] - mean - slope * xs[j];
  return { resid: out, mean, slope };
}

function buildGaussianBasis(xs, S2, center, sigma) {
  const K = xs.length;
  const inv2s2 = 1 / (2 * sigma * sigma);
  const raw = new Array(K);
  for (let j = 0; j < K; j++) {
    const dx = xs[j] - center;
    raw[j] = Math.exp(-dx * dx * inv2s2);
  }
  const { resid } = projectOutLine(raw, xs, S2);
  let norm2 = 0;
  for (let j = 0; j < K; j++) norm2 += resid[j] * resid[j];
  return { resid, norm2 };
}

function buildStepBasis(xs, S2, center, scale) {
  const K = xs.length;
  const invS = 1 / Math.max(1.0, scale);
  const raw = new Array(K);
  for (let j = 0; j < K; j++) raw[j] = Math.tanh((xs[j] - center) * invS);
  const { resid } = projectOutLine(raw, xs, S2);
  let norm2 = 0;
  for (let j = 0; j < K; j++) norm2 += resid[j] * resid[j];
  return { resid, norm2 };
}

/**
 * 在均值残差 `meanR` 上对单模板求闭式 2D 共享振幅反事实拟合。
 * `sign = -1` 匹配暗谷（`A >= 0`），`sign = +1` 匹配亮脊（`A >= 0`），`sign = 0` 双极性（用于阶跃）。
 */
function fitTemplate2D(meanR, basis, V, sign = -1) {
  if (!(basis.norm2 > 1e-9)) return { amp: 0, deltaRss: 0 };
  let ip = 0;
  for (let j = 0; j < meanR.length; j++) ip += meanR[j] * basis.resid[j];
  const raw = (sign === 0 ? ip : sign * ip) / basis.norm2;
  const amp = sign === 0 ? Math.abs(raw) : Math.max(0, raw);
  return { amp, deltaRss: V * amp * amp * basis.norm2 };
}

// ───────────────────────── 单条观测的 2D 反事实像素评估 ─────────────────────────

function assessObservation({ view, frame, face, budget }) {
  if (!view || !frame || !isVec2(frame.p0) || !isVec2(frame.p1) || !isVec2(frame.cross)) {
    return { verdict: 'unusable', reason: 'invalid-frame' };
  }
  const { w, h, colorImg } = view;
  const stride = colorImg.length === 4 * w * h ? 4 : 3;

  const alongX = frame.p1[0] - frame.p0[0];
  const alongY = frame.p1[1] - frame.p0[1];
  const alongPx = Math.hypot(alongX, alongY);
  const crossLen = Math.hypot(frame.cross[0], frame.cross[1]);
  if (!(alongPx >= MIN_ALONG_PX) || !(crossLen > 1e-6)) {
    return { verdict: 'unusable', reason: 'degenerate-projection' };
  }

  // 法向 n 垂直于沿缝方向，并始终朝 +cross（世界正轴）一侧，使 offsetStud 跨视角符号一致。
  const ax = alongX / alongPx, ay = alongY / alongPx;
  const signedCrossPerp = frame.cross[0] * (-ay) + frame.cross[1] * ax;
  const crossPerp = Math.abs(signedCrossPerp);
  const sinAngle = crossPerp / crossLen;
  if (!(sinAngle >= MIN_SIN_ANGLE)) return { verdict: 'unusable', reason: 'degenerate-projection' };
  if (!(crossPerp >= MIN_CROSS_PERP_PX)) return { verdict: 'unusable', reason: 'low-resolution' };

  const halfPx = Math.min(MAX_HALF_PX, HALF_CELL_FRAC * crossPerp);
  const stepPx = halfPx <= 16 ? 0.5 : halfPx / 32;
  const M = Math.floor(halfPx / stepPx);
  const K = 2 * M + 1;
  const xs = new Array(K);
  let S2 = 0;
  for (let j = 0; j < K; j++) {
    const x = (j - M) * stepPx;
    xs[j] = x;
    S2 += x * x;
  }

  const searchR = Math.min(MAX_SEARCH_PX, SEARCH_CELL_FRAC * crossPerp);
  const searchHalfSteps = Math.floor(searchR / stepPx);
  const searchStart = Math.max(0, M - searchHalfSteps);
  const searchEnd = Math.min(K - 1, M + searchHalfSteps);

  const tMargin = Math.max(0.14, Math.min(0.24, 1.5 / alongPx));
  const spanPx = alongPx * (1 - 2 * tMargin);
  const nAlong = Math.min(MAX_ALONG_SLICES, Math.max(MIN_ALONG_SLICES, Math.round(spanPx / 1.5) + 1));

  // 1) 面内平行四边形逐切片双线性取样
  const slices = [];
  let leftHalfValid = 0, rightHalfValid = 0;
  for (let sIdx = 0; sIdx < nAlong; sIdx++) {
    const t = tMargin + (1 - 2 * tMargin) * (sIdx / (nAlong - 1));
    const baseU = frame.p0[0] + t * alongX;
    const baseV = frame.p0[1] + t * alongY;
    const L = new Array(K), a = new Array(K), b = new Array(K);
    let ok = true;
    for (let j = 0; j < K; j++) {
      if (budget.work > CANDIDATE_WORK_BUDGET) return { verdict: 'budget', reason: 'budget-exceeded' };
      const sCell = xs[j] / crossPerp;
      const lab = sampleBilinearLab(view, stride, baseU + sCell * frame.cross[0], baseV + sCell * frame.cross[1], budget);
      if (!lab) { ok = false; break; }
      L[j] = lab[0]; a[j] = lab[1]; b[j] = lab[2];
    }
    if (ok) {
      slices.push({ t, L, a, b });
      if (t < 0.5) leftHalfValid++;
      if (t > 0.5) rightHalfValid++;
    }
  }

  const minReq = Math.max(MIN_VALID_SLICES, Math.ceil(MIN_VALID_SLICE_RATIO * nAlong));
  if (slices.length < minReq || leftHalfValid < MIN_HALF_VALID_SLICES || rightHalfValid < MIN_HALF_VALID_SLICES) {
    return { verdict: 'unusable', reason: 'masked-out' };
  }

  // 2) 零假设 H0（逐切片线性面）残差与 2D 汇总剖面
  const V = slices.length;
  const sliceResids = new Array(V);
  const sliceSlopes = new Array(V);
  const meanR = new Array(K).fill(0);
  let rss0 = 0;
  let maxSliceAbsResid = 0;

  for (let i = 0; i < V; i++) {
    const { resid, slope } = projectOutLine(slices[i].L, xs, S2);
    sliceResids[i] = resid;
    sliceSlopes[i] = slope;
    for (let j = 0; j < K; j++) {
      const r = resid[j];
      meanR[j] += r;
      rss0 += r * r;
      if (Math.abs(r) > maxSliceAbsResid) maxSliceAbsResid = Math.abs(r);
    }
  }
  for (let j = 0; j < K; j++) meanR[j] /= V;

  const medL = new Array(K), medA = new Array(K), medB = new Array(K), medR = new Array(K);
  for (let j = 0; j < K; j++) {
    medL[j] = median(slices.map((s) => s.L[j]));
    medA[j] = median(slices.map((s) => s.a[j]));
    medB[j] = median(slices.map((s) => s.b[j]));
    medR[j] = median(sliceResids.map((r) => r[j]));
  }
  const medSlopeL = median(sliceSlopes);

  // 窄缝宽度族（FWHM ≤ min(4.5px, 0.22·crossPerp)）
  const maxFwhmPx = Math.min(4.5, 0.22 * crossPerp);
  const candidateSigmas = [0.7, 1.1, 1.5, ...(crossPerp >= 28 ? [2.0] : [])];
  const sigmas = candidateSigmas.filter((s) => 2.355 * s <= maxFwhmPx + 1e-6);
  if (!sigmas.length) sigmas.push(0.7);

  // 3) 扫描预测缝搜索区 H1(δ, σ) 并同时统计全剖面最大暗谷/亮脊（供 H0 判据使用）
  let best = null;
  let anyMaxAmp = 0;
  let anyMaxBright = 0;

  // 缓存每个位置每个 σ 的基向量，避免对照区与切片一致性重复计算
  const basisCache = new Map();
  const getGauss = (idx, sigma) => {
    const key = `${idx}|${sigma}`;
    let hit = basisCache.get(key);
    if (!hit) {
      hit = buildGaussianBasis(xs, S2, xs[idx], sigma);
      basisCache.set(key, hit);
    }
    return hit;
  };

  for (let idx = 0; idx < K; idx++) {
    let idxBest = null;
    for (const sigma of sigmas) {
      const basis = getGauss(idx, sigma);
      const dark = fitTemplate2D(meanR, basis, V, -1);
      const bright = fitTemplate2D(meanR, basis, V, +1);
      if (dark.amp > anyMaxAmp) anyMaxAmp = dark.amp;
      if (bright.amp > anyMaxBright) anyMaxBright = bright.amp;
      if (idx >= searchStart && idx <= searchEnd) {
        if (!idxBest || dark.deltaRss > idxBest.deltaRss * 1.03) {
          idxBest = { idx, sigma, ...dark, basis };
        }
      }
    }
    if (idxBest && (!best || idxBest.deltaRss > best.deltaRss)) {
      best = idxBest;
    }
  }

  // 外侧基准区与中位色度偏离（供 H0 判据与色差判据共用）
  const qSpan = Math.max(2, Math.floor(K / 4));
  const leftEndA = median(medA.slice(0, qSpan));
  const leftEndB = median(medB.slice(0, qSpan));
  const rightEndA = median(medA.slice(K - qSpan));
  const rightEndB = median(medB.slice(K - qSpan));
  const outerChromaDE = Math.hypot(leftEndA - rightEndA, leftEndB - rightEndB);
  const medProfileA = median(medA), medProfileB = median(medB);
  let maxProfileChromaDev = 0;
  for (let j = 0; j < K; j++) {
    const d = Math.hypot(medA[j] - medProfileA, medB[j] - medProfileB);
    if (d > maxProfileChromaDev) maxProfileChromaDev = d;
  }

  // 4) 若存在候选暗谷，执行完整的反事实多假设检验
  let failReason = 'weak-contrast';
  if (best && best.amp >= MIN_SEAM_AMP_L) {
    // 4a) 内部极值检查：防止搜索窗外的真实邻缝拖尾在边界处伪造峰值
    let outOfRange = false;
    if (best.idx === searchStart && best.idx > 0) {
      const prev1 = fitTemplate2D(meanR, getGauss(best.idx - 1, best.sigma), V, -1);
      const prev2 = best.idx >= 2 ? fitTemplate2D(meanR, getGauss(best.idx - 2, best.sigma), V, -1) : null;
      if (prev1.deltaRss >= best.deltaRss * 0.95 || (prev2 && prev2.deltaRss > best.deltaRss)) {
        outOfRange = true;
      }
    }
    if (best.idx === searchEnd && best.idx < K - 1) {
      const next1 = fitTemplate2D(meanR, getGauss(best.idx + 1, best.sigma), V, -1);
      const next2 = best.idx <= K - 3 ? fitTemplate2D(meanR, getGauss(best.idx + 2, best.sigma), V, -1) : null;
      if (next1.deltaRss >= best.deltaRss * 0.95 || (next2 && next2.deltaRss > best.deltaRss)) {
        outOfRange = true;
      }
    }

    // 亚像素峰值细化（抛物线插值）
    let offsetPx = xs[best.idx];
    if (!outOfRange && best.idx > searchStart && best.idx < searchEnd) {
      const yL = fitTemplate2D(meanR, getGauss(best.idx - 1, best.sigma), V, -1).deltaRss;
      const y0 = best.deltaRss;
      const yR = fitTemplate2D(meanR, getGauss(best.idx + 1, best.sigma), V, -1).deltaRss;
      const denom = yL - 2 * y0 + yR;
      if (denom < -1e-9) {
        const shift = Math.max(-0.5, Math.min(0.5, 0.5 * (yL - yR) / denom));
        offsetPx = xs[best.idx] + shift * stepPx;
      }
    }
    if (Math.abs(offsetPx) > searchR + 1e-6) outOfRange = true;
    const offsetStud = offsetPx / crossPerp;

    if (outOfRange) {
      failReason = 'offset-out-of-range';
    } else {
      // 4b) 竞争假设 H_step（阶跃边）与 H_wide（宽暗带）
      let bestStepDeltaRss = 0;
      for (let idx = searchStart; idx <= searchEnd; idx++) {
        const stepBasis = buildStepBasis(xs, S2, xs[idx], best.sigma);
        const f = fitTemplate2D(meanR, stepBasis, V, 0);
        if (f.deltaRss > bestStepDeltaRss) bestStepDeltaRss = f.deltaRss;
      }
      const stepRatio = best.deltaRss / Math.max(bestStepDeltaRss, 1e-6);

      const wideSigma = Math.max(3.6, 2.6 * best.sigma);
      const wideFit = fitTemplate2D(meanR, buildGaussianBasis(xs, S2, offsetPx, wideSigma), V, -1);
      const wideRatio = best.deltaRss / Math.max(wideFit.deltaRss, 1e-6);

      // 4c) 双侧近肩回弹与同色检查（基于中位剖面，抗单个异常切片）
      const shoulderIn = Math.max(1.5, 1.5 * best.sigma);
      const shoulderOut = Math.min(halfPx, shoulderIn + Math.max(2.0, 1.5 * best.sigma));
      const leftShIdx = [], rightShIdx = [];
      for (let j = 0; j < K; j++) {
        const d = xs[j] - offsetPx;
        if (d <= -shoulderIn + 1e-6 && d >= -shoulderOut - 1e-6) leftShIdx.push(j);
        else if (d >= shoulderIn - 1e-6 && d <= shoulderOut + 1e-6) rightShIdx.push(j);
      }

      // 4d) 面内平行控制线反事实竞争 H_ctrl
      const exclPx = Math.max(3.0, 2.5 * best.sigma);
      const edgeMarginPx = Math.max(1.5, 1.2 * best.sigma);
      const ctrlIndices = [];
      for (let j = 0; j < K; j++) {
        if (Math.abs(xs[j] - offsetPx) >= exclPx - 1e-6 && Math.abs(xs[j]) <= halfPx - edgeMarginPx + 1e-6) {
          ctrlIndices.push(j);
        }
      }

      if (leftShIdx.length < 2 || rightShIdx.length < 2 || ctrlIndices.length < 2) {
        failReason = 'insufficient-control';
      } else {
        const pickMed = (arr, idxs) => median(idxs.map((j) => arr[j]));
        const lL = pickMed(medL, leftShIdx), aL = pickMed(medA, leftShIdx), bL = pickMed(medB, leftShIdx);
        const lR = pickMed(medL, rightShIdx), aR = pickMed(medA, rightShIdx), bR = pickMed(medB, rightShIdx);
        const lCore = medL[best.idx];
        const bilateralRaw = Math.min(lL - lCore, lR - lCore);

        const rL = pickMed(medR, leftShIdx), rR = pickMed(medR, rightShIdx), rCore = medR[best.idx];
        const bilateralDet = Math.min(rL - rCore, rR - rCore);

        // 外基准面（排除缝核后的左右全部外侧点）
        const outerLeftIdx = [], outerRightIdx = [];
        for (let j = 0; j < K; j++) {
          const d = xs[j] - offsetPx;
          if (d <= -exclPx + 1e-6) outerLeftIdx.push(j);
          else if (d >= exclPx - 1e-6) outerRightIdx.push(j);
        }
        const outerL = outerLeftIdx.length ? pickMed(medL, outerLeftIdx) : lL;
        const outerR = outerRightIdx.length ? pickMed(medL, outerRightIdx) : lR;
        const outerLA = outerLeftIdx.length ? pickMed(medA, outerLeftIdx) : aL;
        const outerLB = outerLeftIdx.length ? pickMed(medB, outerLeftIdx) : bL;
        const outerRA = outerRightIdx.length ? pickMed(medA, outerRightIdx) : aR;
        const outerRB = outerRightIdx.length ? pickMed(medB, outerRightIdx) : bR;
        const outerFlankDE = Math.hypot(outerL - outerR, outerLA - outerRA, outerLB - outerRB);
        const outerRL = outerLeftIdx.length ? pickMed(medR, outerLeftIdx) : rL;
        const outerRR = outerRightIdx.length ? pickMed(medR, outerRightIdx) : rR;
        const outerDepthDet = 0.5 * (outerRL + outerRR) - rCore;
        const recoveryRatio = bilateralDet / Math.max(outerDepthDet, 1e-6);

        const nearFlankDE = Math.hypot(lL - lR, aL - aR, bL - bR);
        const nearChromaDE = Math.hypot(aL - aR, bL - bR);

        // 扫描平行控制线 H_ctrl（暗谷 + 对照区背景残差）
        let ctrlMaxAmp = 0;
        let ctrlMaxDeltaRss = 0;
        for (const cIdx of ctrlIndices) {
          for (const sigma of sigmas) {
            const fit = fitTemplate2D(meanR, getGauss(cIdx, sigma), V, -1);
            if (fit.amp > ctrlMaxAmp) ctrlMaxAmp = fit.amp;
            if (fit.deltaRss > ctrlMaxDeltaRss) ctrlMaxDeltaRss = fit.deltaRss;
          }
        }
        let bgSqSum = 0, bgCount = 0;
        for (let j = 0; j < K; j++) {
          if (Math.abs(xs[j] - offsetPx) >= exclPx - 1e-6) {
            bgSqSum += meanR[j] * meanR[j];
            bgCount++;
          }
        }
        const ctrlBgRms = bgCount ? Math.sqrt(bgSqSum / bgCount) : 0;

        // 2D 残差解释率与信噪比
        const r2 = best.deltaRss / Math.max(rss0, 1e-6);
        const rss1 = Math.max(0, rss0 - best.deltaRss);
        const dof = Math.max(1, V * (K - 2) - 1);
        const residRms = Math.sqrt(rss1 / dof);
        const snr = best.amp / Math.max(residRms, 0.25);

        // 中位剖面振幅（防止单个极端异常切片拉高均值）
        const medAmp = fitTemplate2D(medR, best.basis, 1, -1).amp;

        // 4e) 沿缝逐切片一致性与防斜线漂移检查
        const sliceAmps = new Array(V);
        const sliceOffsets = [];
        const firstHalfOffsets = [], secondHalfOffsets = [];
        const sliceThresh = Math.max(2.5, 0.40 * best.amp);
        const localWinSteps = Math.max(1, Math.round(2.5 / stepPx));
        let supCount = 0, leftSup = 0, rightSup = 0;

        for (let i = 0; i < V; i++) {
          const r = sliceResids[i];
          const sFit = fitTemplate2D(r, best.basis, 1, -1);
          sliceAmps[i] = sFit.amp;
          if (sFit.amp >= sliceThresh) {
            supCount++;
            if (slices[i].t < 0.5) leftSup++;
            if (slices[i].t > 0.5) rightSup++;
            const lo = Math.max(0, best.idx - localWinSteps);
            const hi = Math.min(K - 1, best.idx + localWinSteps);
            let peakIdx = best.idx, peakAmp = -1;
            for (let j = lo; j <= hi; j++) {
              const cand = fitTemplate2D(r, getGauss(j, best.sigma), 1, -1);
              if (cand.amp > peakAmp) { peakAmp = cand.amp; peakIdx = j; }
            }
            const off = xs[peakIdx];
            sliceOffsets.push(Math.abs(off - offsetPx));
            if (slices[i].t < 0.5) firstHalfOffsets.push(off);
            if (slices[i].t > 0.5) secondHalfOffsets.push(off);
          }
        }

        const supportRatio = supCount / V;
        const leftHalfRatio = leftSup / leftHalfValid;
        const rightHalfRatio = rightSup / rightHalfValid;
        const q25Amp = quantileSorted(sortedCopy(sliceAmps), 0.25);
        const offsetJitterPx = sliceOffsets.length ? median(sliceOffsets) : Infinity;
        const halfDriftPx = (firstHalfOffsets.length && secondHalfOffsets.length)
          ? Math.abs(median(secondHalfOffsets) - median(firstHalfOffsets))
          : Infinity;
        const maxHalfDriftPx = Math.max(MIN_HALF_DRIFT_PX, HALF_DRIFT_CELL_FRAC * crossPerp);

        // 逐项检验反事实硬门禁
        const colorStepOk = stepRatio >= MIN_STEP_RATIO
          && nearFlankDE <= MAX_NEAR_FLANK_DE
          && nearChromaDE <= MAX_NEAR_CHROMA_DE
          && nearFlankDE <= MAX_NEAR_STEP_RATIO * best.amp
          && outerChromaDE <= MAX_OUTER_CHROMA_DE
          && outerFlankDE <= MAX_OUTER_FLANK_DE
          && Math.abs(medSlopeL) <= MAX_SHADING_SLOPE_L
          && bilateralRaw >= MIN_BILATERAL_RAW_L
          && bilateralDet >= MIN_BILATERAL_DET_L;

        const narrowOk = wideRatio >= MIN_WIDE_RATIO
          && recoveryRatio >= MIN_RECOVERY_RATIO
          && medAmp >= 0.70 * MIN_SEAM_AMP_L;

        const exclusiveOk = best.amp >= MIN_CTRL_AMP_RATIO * ctrlMaxAmp
          && best.deltaRss >= MIN_CTRL_RSS_RATIO * ctrlMaxDeltaRss
          && best.amp >= MIN_CTRL_BG_RATIO * ctrlBgRms;

        const snrOk = r2 >= MIN_R2_2D && snr >= MIN_SNR_2D;

        const alignedOk = offsetJitterPx <= MAX_OFFSET_JITTER_PX && halfDriftPx <= maxHalfDriftPx;
        const consistentOk = supportRatio >= MIN_SLICE_SUPPORT
          && leftHalfRatio >= MIN_HALF_SUPPORT
          && rightHalfRatio >= MIN_HALF_SUPPORT
          && q25Amp >= Math.max(2.0, 0.35 * best.amp);

        if (colorStepOk && narrowOk && exclusiveOk && snrOk && alignedOk && consistentOk) {
          const strengthScore = clamp01((best.amp - 4.0) / (STRONG_AMP_L - 4.0));
          const exclusivityScore = clamp01(1 - ctrlMaxAmp / Math.max(best.amp, 1e-6))
            * clamp01((r2 - 0.12) / 0.68);
          const localizationScore = clamp01(1 - Math.abs(offsetStud) / SEARCH_CELL_FRAC)
            * clamp01(1 - offsetJitterPx / (MAX_OFFSET_JITTER_PX + 0.5));
          const coherenceScore = clamp01((supportRatio - 0.5) / 0.5)
            * clamp01(1 - halfDriftPx / (maxHalfDriftPx + 0.5));
          const score = clamp01(
            0.30 * strengthScore
            + 0.35 * exclusivityScore
            + 0.20 * localizationScore
            + 0.15 * coherenceScore,
          );
          const ctrlRatio = Math.min(99, best.amp / Math.max(ctrlMaxAmp, 0.05));
          return {
            verdict: 'seam',
            reason: 'counterfactual-seam',
            face: face ?? null,
            score,
            depthL: best.amp,
            r2,
            ctrlRatio,
            offsetPx,
            offsetStud,
          };
        }

        // 明确归因（先判近肩色阶/单侧跌落，再判平行控制线竞争、宽暗带与沿缝不稳）
        const flankOrBilateralOk = nearFlankDE <= MAX_NEAR_FLANK_DE
          && nearChromaDE <= MAX_NEAR_CHROMA_DE
          && nearFlankDE <= MAX_NEAR_STEP_RATIO * best.amp
          && outerChromaDE <= MAX_OUTER_CHROMA_DE
          && Math.abs(medSlopeL) <= MAX_SHADING_SLOPE_L
          && bilateralRaw >= MIN_BILATERAL_RAW_L
          && bilateralDet >= MIN_BILATERAL_DET_L;
        if (!flankOrBilateralOk) failReason = 'step-or-shading-edge';
        else if (!narrowOk) failReason = 'wide-dark-band';
        else if (!exclusiveOk) failReason = 'parallel-control-rival';
        else if (!colorStepOk) failReason = 'step-or-shading-edge';
        else if (!alignedOk) failReason = 'oblique-or-misaligned';
        else if (!consistentOk) failReason = 'inconsistent-along-seam';
        else failReason = 'low-snr';
      }
    }
  }

  // 5) 未通过 H1：核验是否明确支持基线无缝假设 H0（反证）
  const h0Rms = Math.sqrt(rss0 / Math.max(1, V * (K - 2)));
  const isSeamlessH0 = anyMaxAmp < H0_MAX_ANY_AMP_L
    && anyMaxBright < H0_MAX_BRIGHT_L
    && h0Rms < H0_MAX_RMS_2D
    && maxSliceAbsResid < H0_MAX_SLICE_RESID
    && outerChromaDE < H0_MAX_OUTER_CHROMA_DE
    && maxProfileChromaDev < H0_MAX_PROFILE_CHROMA_DEV
    && Math.abs(medSlopeL) <= H0_MAX_SLOPE_L;

  if (isSeamlessH0) {
    return { verdict: 'seamless', reason: 'seamless-refuted', face: face ?? null };
  }
  return { verdict: 'unclear', reason: failReason, face: face ?? null };
}

// ───────────────────────── 单组独立缝的多段与多视角汇总 ─────────────────────────

function pickPrimaryReason(reasons, fallback) {
  for (const r of REASON_PRIORITY) {
    if (reasons.includes(r)) return r;
  }
  return reasons[0] ?? fallback;
}

function assessGroup(group, viewsById, budget) {
  if (!group || typeof group !== 'object' || !Array.isArray(group.observations)) {
    return { valid: false, score: 0, reason: 'invalid-diagnosis' };
  }

  // 按 photoId 聚合同组在各机位上的逐段测量
  const byPhoto = new Map();
  for (const obs of group.observations) {
    if (!obs || typeof obs !== 'object') continue;
    const photoId = typeof obs.photoId === 'string' ? obs.photoId : '';
    if (!photoId) continue;
    let bucket = byPhoto.get(photoId);
    if (!bucket) {
      bucket = { photoId, dir: obs.dir, results: [] };
      byPhoto.set(photoId, bucket);
    }
    if (obs.state === 'unusable' || !obs.frame) {
      bucket.results.push({ verdict: 'unusable', reason: obs.why || 'unusable' });
      continue;
    }
    const view = viewsById.get(photoId);
    if (!view) {
      bucket.results.push({ verdict: 'unusable', reason: 'missing-view' });
      continue;
    }
    const res = assessObservation({ view, frame: obs.frame, face: obs.face, budget });
    if (res.verdict === 'budget') return { valid: false, score: 0, reason: 'budget-exceeded' };
    bucket.results.push(res);
  }

  const supportingViews = [];
  const viewFailReasons = [];
  let seamlessRefuted = false;

  for (const bucket of byPhoto.values()) {
    const measured = bucket.results.filter((r) => r.verdict !== 'unusable');
    if (!measured.length) continue;

    // 任一清晰可测段明确支持基线无缝假设 H0 → 反证否决
    if (measured.some((r) => r.verdict === 'seamless')) {
      seamlessRefuted = true;
      continue;
    }

    const seamObs = measured.filter((r) => r.verdict === 'seam');
    if (!seamObs.length) {
      viewFailReasons.push(pickPrimaryReason(measured.map((r) => r.reason), 'weak-contrast'));
      continue;
    }

    // 同视角多段（如多片高砖）须至少半数可测段支持，防止单段局部暗斑冒充整条砖缝
    if (seamObs.length < Math.ceil(measured.length * 0.5)) {
      viewFailReasons.push('partial-unit-support');
      continue;
    }

    // 同面多段须在横向位置上对齐，否则非同一直线砖缝
    const byFace = new Map();
    for (const o of seamObs) {
      const fk = o.face ?? 'default';
      if (!byFace.has(fk)) byFace.set(fk, []);
      byFace.get(fk).push(o);
    }
    let unitAligned = true;
    for (const list of byFace.values()) {
      if (list.length < 2) continue;
      const offs = list.map((o) => o.offsetStud);
      const pxs = list.map((o) => o.offsetPx);
      const spanStud = Math.max(...offs) - Math.min(...offs);
      const spanPx = Math.max(...pxs) - Math.min(...pxs);
      if (spanStud > MAX_WITHIN_VIEW_OFFSET_STUD && spanPx > MAX_WITHIN_VIEW_OFFSET_PX) {
        unitAligned = false;
        break;
      }
    }
    if (!unitAligned) {
      viewFailReasons.push('unit-offset-mismatch');
      continue;
    }

    const dir = unitDir(bucket.dir);
    if (!dir) {
      viewFailReasons.push('invalid-view-dir');
      continue;
    }
    const continuityFactor = 0.75 + 0.25 * (seamObs.length / measured.length);
    supportingViews.push({
      photoId: bucket.photoId,
      dir,
      score: clamp01(median(seamObs.map((o) => o.score)) * continuityFactor),
      offsetStud: median(seamObs.map((o) => o.offsetStud)),
      depthL: median(seamObs.map((o) => o.depthL)),
      ctrlRatio: median(seamObs.map((o) => o.ctrlRatio)),
      r2: median(seamObs.map((o) => o.r2)),
    });
  }

  if (seamlessRefuted) {
    return { valid: false, score: 0, reason: 'seamless-refuted' };
  }
  if (supportingViews.length < 2) {
    const reason = supportingViews.length === 1
      ? 'insufficient-independent-views'
      : pickPrimaryReason(viewFailReasons, 'no-visible-seam');
    return { valid: false, score: 0, reason };
  }

  // 寻找非共线且 3D 偏移一致的独立视角对
  let hasNonCollinear = false;
  let severeMismatchCount = 0;
  let totalNonCollinear = 0;
  let bestPair = null;
  const consistentViewIds = new Set();

  for (let i = 0; i < supportingViews.length; i++) {
    for (let j = i + 1; j < supportingViews.length; j++) {
      const a = supportingViews[i], b = supportingViews[j];
      const cos = Math.abs(a.dir[0] * b.dir[0] + a.dir[1] * b.dir[1] + a.dir[2] * b.dir[2]);
      if (cos > NONCOLLINEAR_COS) continue;
      hasNonCollinear = true;
      totalNonCollinear++;
      const offDiff = Math.abs(a.offsetStud - b.offsetStud);
      if (offDiff > SEVERE_CROSS_VIEW_OFFSET_STUD) severeMismatchCount++;
      if (offDiff > MAX_CROSS_VIEW_OFFSET_STUD) continue;
      consistentViewIds.add(a.photoId);
      consistentViewIds.add(b.photoId);
      const pairAlign = clamp01(1 - offDiff / (MAX_CROSS_VIEW_OFFSET_STUD + 0.04));
      const pairScore = clamp01(Math.min(a.score, b.score) * (0.75 + 0.25 * pairAlign));
      if (!bestPair || pairScore > bestPair.score) {
        bestPair = { a, b, score: pairScore, offDiff };
      }
    }
  }

  if (!hasNonCollinear) {
    return { valid: false, score: 0, reason: 'collinear-views' };
  }
  if (!bestPair || (totalNonCollinear > 0 && severeMismatchCount * 2 > totalNonCollinear)) {
    return { valid: false, score: 0, reason: 'cross-view-offset-mismatch' };
  }

  const extraBonus = consistentViewIds.size >= 3 ? Math.min(0.05, 0.025 * (consistentViewIds.size - 2)) : 0;
  const groupScore = clamp01(bestPair.score + extraBonus);
  if (!(groupScore > 0)) {
    return { valid: false, score: 0, reason: 'weak-contrast' };
  }

  return {
    valid: true,
    score: groupScore,
    reason: 'supported',
    viewIds: [...consistentViewIds],
    depthL: Math.min(bestPair.a.depthL, bestPair.b.depthL),
    ctrlRatio: Math.min(bestPair.a.ctrlRatio, bestPair.b.ctrlRatio),
    r2: Math.min(bestPair.a.r2, bestPair.b.r2),
    maxOffsetStud: Math.max(Math.abs(bestPair.a.offsetStud), Math.abs(bestPair.b.offsetStud)),
  };
}

// ───────────────────────── 单条候选的反事实评分 ─────────────────────────

function makeRowOutput(id, valid, score, reason, diag = {}) {
  const s = valid && Number.isFinite(score) ? cleanNum(clamp01(score), 4) ?? 0 : 0;
  return {
    id,
    valid: Boolean(valid && s > 0),
    score: valid && s > 0 ? s : 0,
    reason,
    diagnostics: {
      groupCount: Number.isInteger(diag.groupCount) ? diag.groupCount : 0,
      supportedGroups: Number.isInteger(diag.supportedGroups) ? diag.supportedGroups : 0,
      corroboratingViews: Number.isInteger(diag.corroboratingViews) ? diag.corroboratingViews : 0,
      minDepthL: cleanNum(diag.minDepthL, 2),
      minCtrlRatio: cleanNum(diag.minCtrlRatio, 2),
      minR2: cleanNum(diag.minR2, 3),
      maxOffsetStud: cleanNum(diag.maxOffsetStud, 3),
    },
  };
}

function assessCandidate({ id, candidate, baseline, grid, catalog, viewsById }) {
  if (!baseline || !catalog?.parts || !grid) {
    return makeRowOutput(id, false, 0, 'invalid-input');
  }
  if (!viewsById.size) {
    return makeRowOutput(id, false, 0, 'no-view-data');
  }

  const inspection = inspectCandidateSeams({ model: baseline, candidate, grid, catalog });
  if (!inspection || inspection.reason !== 'ok' || !Array.isArray(inspection.groups)) {
    const why = typeof inspection?.reason === 'string' && inspection.reason
      ? `inspect-${inspection.reason}`
      : 'inspect-invalid-diagnosis';
    return makeRowOutput(id, false, 0, why);
  }

  const newGroups = inspection.groups.filter((g) => g?.change === 'new');
  const goneGroups = inspection.groups.filter((g) => g?.change === 'gone');
  if (!newGroups.length) return makeRowOutput(id, false, 0, 'no-new-seam');
  if (goneGroups.length) return makeRowOutput(id, false, 0, 'gone-seam-unprovable');

  const totalObs = newGroups.reduce((n, g) => n + (Array.isArray(g.observations) ? g.observations.length : 0), 0);
  if (totalObs > MAX_OBS_PER_CANDIDATE) {
    return makeRowOutput(id, false, 0, 'budget-exceeded', { groupCount: newGroups.length });
  }

  const budget = { work: 0 };
  const results = newGroups.map((g) => assessGroup(g, viewsById, budget));
  const supported = results.filter((r) => r.valid);

  if (supported.length !== newGroups.length) {
    const failed = results.find((r) => !r.valid);
    return makeRowOutput(id, false, 0, failed?.reason ?? 'insufficient-evidence', {
      groupCount: newGroups.length,
      supportedGroups: supported.length,
    });
  }

  const viewUnion = new Set();
  for (const r of supported) for (const vid of r.viewIds) viewUnion.add(vid);
  const score = Math.min(...supported.map((r) => r.score));
  return makeRowOutput(id, true, score, 'counterfactual-supported', {
    groupCount: newGroups.length,
    supportedGroups: supported.length,
    corroboratingViews: viewUnion.size,
    minDepthL: Math.min(...supported.map((r) => r.depthL)),
    minCtrlRatio: Math.min(...supported.map((r) => r.ctrlRatio)),
    minR2: Math.min(...supported.map((r) => r.r2)),
    maxOffsetStud: Math.max(...supported.map((r) => r.maxOffsetStud)),
  });
}

// ───────────────────────── 主入口 ─────────────────────────

/**
 * 对比基线无缝假设与候选有缝假设的局部像素反事实评分。
 *
 * @param {object} input
 * @param {object} input.replay  `tools/candidate-replay.mjs` 的返回（含 `baseline` 与 `candidates`）
 * @param {object} input.grid    原始网格或其 `Object.create` 派生对象（含非枚举方法与 `colorViews`）
 * @param {object} input.catalog `{ parts }`
 * @param {Array}  input.rows    `tools/seam-selection.mjs` `selectBySeams` 的原始 `rows` 数组
 * @returns {Array<{id:string,valid:boolean,score:number,reason:string,diagnostics:object}>}
 *          与 `rows` 同序等长的纯 JSON 数组；不修改任何输入。
 */
export function assessSeamAlternatives({ replay, grid, catalog, rows } = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows 必须是数组 (input-invalid)');
  }
  if (!rows.length) return [];

  // 按 id 索引 replay.candidates（与 seam-selection.mjs 同口径补齐缺省 id，重复 id 标为歧义）
  const AMBIGUOUS = Symbol('ambiguous');
  const candidateById = new Map();
  if (Array.isArray(replay?.candidates)) {
    replay.candidates.forEach((cand, index) => {
      const cid = cand && typeof cand.id === 'string' && cand.id ? cand.id : `candidate-${index + 1}`;
      candidateById.set(cid, candidateById.has(cid) ? AMBIGUOUS : cand);
    });
  }

  const viewsById = collectColorViews(grid);
  const baseline = replay?.baseline ?? null;

  return rows.map((row) => {
    const id = row && typeof row.id === 'string' ? row.id : '';
    if (!row || typeof row !== 'object' || row.eligible !== true) {
      return makeRowOutput(id, false, 0, 'b3-ineligible');
    }
    if (!id || !candidateById.has(id)) {
      return makeRowOutput(id, false, 0, 'candidate-not-found');
    }
    const candidate = candidateById.get(id);
    if (candidate === AMBIGUOUS) {
      return makeRowOutput(id, false, 0, 'duplicate-candidate-id');
    }
    if (candidate?.physical?.valid !== true) {
      return makeRowOutput(id, false, 0, 'physical-invalid');
    }
    if (candidate?.kind !== 'split') {
      return makeRowOutput(id, false, 0, 'kind-not-split');
    }
    try {
      return assessCandidate({ id, candidate, baseline, grid, catalog, viewsById });
    } catch {
      return makeRowOutput(id, false, 0, 'invalid-input');
    }
  });
}
