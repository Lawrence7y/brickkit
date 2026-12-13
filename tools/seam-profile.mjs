/**
 * @fileoverview Phase 18-B / 任务 B2 —— 纯像素同色积木砖缝窄暗线探测器。
 *
 * ── 定位与接口 ──────────────────────────────────────────────────────────────
 * 同步纯函数 `measureSeamProfile({ view, frame })`：
 *   · `view` ：仓库 `grid.colorViews` 单张视图 `{ w, h, colorImg, mask, ... }`，兼容 RGB（3 通道）与 RGBA（4 通道）。
 *   · `frame`：已通过面朝向与遮挡筛选的像素窗口 `{ p0: [u, v], p1: [u, v], cross: [du, dv] }`，
 *              `p0 → p1` 为投影缝段端点，`cross` 为横跨一整格的投影像素向量（非单位向量）。
 *   · 返回可 JSON 序列化的 `{ state, score, offsetPx, reason, diagnostics }`：
 *       - `state`    : `'seam' | 'flat' | 'unclear' | 'unusable'`
 *       - `score`    : `[0, 1]` 有限置信度（`seam` / `flat` 与结论同向，`unclear` / `unusable` 为 `0`）
 *       - `offsetPx` : 仅在 `state === 'seam'` 时返回有符号像素偏移（沿垂直于缝且朝 `+cross` 一侧的法向 `n`），
 *                      其余状态一律为 `null`
 *       - `reason`   : 稳定可读的判据/拒绝原因码
 *       - `diagnostics`: 少量有限值诊断量（无数组膨胀、无 NaN/Infinity/-0）
 *
 * ── 物理建模与相对旧判据（boundary-evidence / structure-evidence）的改进 ────────
 *  1. **面内平行四边形参数化（防斜视跨面采样）**：
 *     在斜视投影中 `cross` 与缝方向 `along = p1 - p0` 往往不正交。采样点按面内坐标
 *     `P(t, d) = p0 + t * along + (d / crossPerp) * cross` 铺设，其中 `crossPerp = dot(cross, n)`
 *     为横跨一整格的垂直像素距，`t ∈ [tMargin, 1 - tMargin]`、`|d / crossPerp| ≤ 0.70`。
 *     由此保证：
 *       (a) 每条等 `d` 线都严格平行于缝段且垂距恰好等于 `d` 像素；
 *       (b) 所有取样点严格留在当前两颗积木外露面的投影平行四边形内部，既不越过端点 `p0/p1`
 *           采到上下相邻层/相邻面，也不越过 `±1` 格采到邻居砖缝或背景。
 *  2. **线性光双线性亚像素插值（抗锯齿与倾斜线）**：
 *     抛弃 `Math.round` 最近邻采样，在 sRGB 解伽马后的线性光空间做双线性插值再转 CIELAB，
 *     消除倾斜线锯齿抖动，同时避免 sRGB 直接插值在互补色交界处制造虚假暗边。
 *  3. **有极性的双侧窄暗谷（区分真暗缝 vs 亮边 / 色阶 / 宽阴影）**：
 *     真实同色积木砖缝是微缝隙环境光遮蔽造成的窄暗谷：
 *       · 两侧近肩均须显著亮于谷底（`bilateralDepth = min(L_L - L_core, L_R - L_core) ≥ 5.0 L*`），
 *         线性渐变与颜色阶跃的 `bilateralDepth ≤ 0`，亮高光线为负值，天然排除；
 *       · 两侧近肩与外侧基准面须保持同色（近肩 ΔE、外侧色度差与总色差均受限），排除异色交界；
 *       · 相对外侧拟合直线的去趋势暗谷半高全宽 `FWHM` 受分辨率约束且近肩快速回弹
 *         （`recoveryRatio ≥ 0.62`），排除宽暗带与宽阴影；
 *       · 搜索半径有界（`searchR = min(5.0, 0.18 * crossPerp)`）且要求谷底为真实局部极小，
 *         支持有界小幅投影偏差，同时拒绝越界邻线或靠边界拖尾冒充真缝。
 *  4. **两侧平行对照 + 沿线一致性（排除邻线、条纹与局部噪点）**：
 *     谷深须显著压过外侧对照区的暗谷/残差与每切片噪声；沿线各有效切片在**同一偏移**处
 *     需达到高支持率（≥70%）、前后半段均有支持、下四分位为正且偏移抖动小，彻底滤除局部噪点与交叉线。
 *  5. **严格区分 `flat` 与 `unclear`（不确定不冒充平坦）**：
 *     只有全剖面无暗谷/无亮脊、亮度与色差平坦、切片噪声低且搜索区内无局部异常尖峰时才判 `flat`；
 *     色阶、宽渐变、阴影、邻线、高噪、局部斑点与弱对比一律保守归入 `unclear`。
 *
 * ── 局限性（显式说明）────────────────────────────────────────────────────────
 *  · 依赖 `frame` 提供的投影端点与 `cross` 尺度：当真实缝偏移超出 `min(5px, 0.18 * crossPerp)`、
 *    或缝方向旋转偏差过大导致切片偏移不一致时，会保守归入 `unclear` 而非强行追缝。
 *  · 依赖同色窄暗线假设：强反光完全冲白缝隙、纯黑低反照率积木（L* 接近 0 无暗化余量）、
 *    或缝隙恰好被斜向高光/贴纸纹理淹没时，会保守退回 `unclear`。
 *  · 顶面密集凸点若恰好压在极低分辨率（`crossPerp ≈ 10..12px`）的外侧对照区且明暗极强时，
 *    可能抬高对照区起伏而使真缝偏保守落入 `unclear`（宁漏不误）。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  同步、纯函数、零外部导入、零 I/O、零随机、零全局可变状态、不修改任何入参、工作量有硬上限。
 */

// ───────────────────────── 几何与采样硬参数 ─────────────────────────
const MIN_VIEW_DIM = 8;
const MIN_ALONG_PX = 6;
const MIN_CROSS_PERP_PX = 10;
const MIN_SIN_ANGLE = 0.30;          // 低于约 17.5° 的极端剪切投影视为退化
const MIN_ALPHA = 250;               // RGBA 仅接受不透明像素，保守拒绝透明与半透明混合边

const STEP_PX = 0.5;                 // 横向剖面采样步长（像素）
const MAX_PROFILE_HALF_PX = 18;      // 横向剖面最大半宽（像素），保证工作量 O(1)
const PROFILE_CELL_FRAC = 0.70;      // 横向剖面不超过 ±0.70 格，远离 ±1.0 格处的邻砖接缝/面边界
const MAX_SEARCH_PX = 5.0;           // 允许的最大有界投影偏移（像素）
const SEARCH_CELL_FRAC = 0.18;       // 允许的最大有界投影偏移（占单格垂直投影比例）

const MIN_ALONG_SLICES = 7;
const MAX_ALONG_SLICES = 17;
const MIN_VALID_SLICES = 5;
const MIN_VALID_SLICE_RATIO = 0.60;
const MIN_HALF_VALID_SLICES = 2;     // 缝段前后两半各自至少需要的有效切片数

// ───────────────────────── 物理判据阈值（CIELAB）─────────────────────────
const SEAM_MIN_DEPTH = 5.0;          // 窄暗谷双侧最小亮度降幅（L*）
const STRONG_DEPTH = 18.0;           // 置信度归一化参考深度（L*）
const MIN_RECOVERY_RATIO = 0.62;     // 近肩相对外侧基准线的最小回弹比例（排宽阴影）
const CONTROL_DOMINANCE = 2.0;       // 缝谷深须 ≥ 对照区竞争响应的倍数
const NOISE_SNR_RATIO = 2.2;         // 缝谷深须 ≥ 沿线切片噪声 σ 的倍数
const CONTROL_MAD_RATIO = 2.5;       // 缝谷深须 ≥ 对照区 MAD 的倍数

const MAX_NEAR_FLANK_DE = 8.5;       // 缝两侧近肩最大色差（排颜色交界）
const MAX_NEAR_STEP_RATIO = 0.60;    // 近肩色差不得超过谷深的该比例
const MAX_OUTER_CHROMA_DE = 8.0;     // 两侧外基准面最大色度差（排异色，容许轻微单色照度渐变）
const MAX_OUTER_FLANK_DE = 12.0;     // 两侧外基准面最大总色差
const MAX_SEAM_SLOPE_L = 0.60;       // 允许叠加在真缝上的最大线性照度斜率（L*/px）

const MIN_SUPPORT_RATIO = 0.70;      // 沿线支持该偏移暗谷的有效切片最低占比
const MIN_HALF_SUPPORT_RATIO = 0.50; // 缝段前半与后半各自的最低支持占比
const MAX_OFFSET_JITTER_PX = 1.25;   // 支持切片的局部极小偏移中位抖动上限（排交叉线/噪点）

// 严格平坦判据（未满足全部条件的非 seam 样本一律归入 unclear，不得冒充 flat）
const FLAT_MAX_VALLEY = 2.0;         // 搜索区内最大双侧暗谷上限（L*）
const FLAT_MAX_PROFILE_VALLEY = 2.5; // 全剖面（含对照区）最大暗谷上限（排邻线）
const FLAT_MAX_BRIGHT = 2.5;         // 全剖面最大亮脊上限（排亮高光线）
const FLAT_MAX_RANGE_L = 4.0;        // 中位剖面亮度峰峰值上限（排渐变/阴影）
const FLAT_MAX_DE = 4.5;             // 中位剖面各点偏离中位色的最大 ΔE
const FLAT_MAX_STEP_DE = 4.0;        // 左右外侧基准面色差上限（排色阶）
const FLAT_MAX_NOISE_L = 2.5;        // 沿线切片亮度噪声 σ 上限（排高噪表面）
const FLAT_MAX_NOISE_E = 4.0;        // 沿线切片 ΔE 噪声 σ 上限
const FLAT_MAX_P90_SLICE_DIP = 3.5;  // 搜索区切片暗谷 90 分位上限（排局部斑点）
const FLAT_MAX_SLICE_DIP = 6.0;      // 搜索区单切片最大暗谷上限（排孤立强噪点）
const FLAT_MAX_SLICE_DEV = 6.5;      // 搜索区单切片相对中位剖面的最大亮度偏离（排宽斑点/局部污染）

// 预计算只读 sRGB 8-bit → 线性光查找表（避免全局可变状态，兼顾物理精度与速度）
const SRGB_TO_LINEAR_LUT = Object.freeze(
  Array.from({ length: 256 }, (_, i) => {
    const v = i / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }),
);

// ───────────────────────── 基础数学与颜色工具 ─────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

function cleanNum(v, digits = 4) {
  if (!Number.isFinite(v)) return null;
  const factor = 10 ** digits;
  const rounded = Math.round(v * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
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

function deltaE(l1, a1, b1, l2, a2, b2) {
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

function sortedCopy(arr) {
  return [...arr].sort((x, y) => x - y);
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
  if (!values.length) return 0;
  return quantileSorted(sortedCopy(values), 0.5);
}

function isVec2(v) {
  if (!v || (!Array.isArray(v) && !ArrayBuffer.isView(v))) return false;
  if (v.length !== 2) return false;
  return Number.isFinite(v[0]) && Number.isFinite(v[1]);
}

function isIndexable(arr) {
  return Boolean(arr) && typeof arr === 'object' && Number.isInteger(arr.length) && arr.length >= 0;
}

function makeOutput(state, score, offsetPx, reason, diagnostics = {}) {
  const s = Number.isFinite(score) ? cleanNum(clamp01(score), 4) : 0;
  const off = state === 'seam' && Number.isFinite(offsetPx) ? cleanNum(offsetPx, 3) : null;
  return {
    state,
    score: s ?? 0,
    offsetPx: off,
    reason,
    diagnostics,
  };
}

// ───────────────────────── 线性光双线性取样（带严格掩膜/透明守卫）─────────────────────────

/**
 * 读取单个整数像素的线性 RGB。越界、掩膜外或离前景边界 <1px、半透明/全透明、非法数值均返回失败码。
 */
function readInteriorLinearPixel(view, stride, px, py) {
  const { w, h, mask, colorImg } = view;
  if (px < 0 || py < 0 || px >= w || py >= h) return { ok: false, why: 'out-of-bounds' };
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return { ok: false, why: 'masked-out' };
  const p = py * w + px;
  if (!(mask[p] > 0) || !(mask[p - 1] > 0) || !(mask[p + 1] > 0)
    || !(mask[p - w] > 0) || !(mask[p + w] > 0)) {
    return { ok: false, why: 'masked-out' };
  }
  const idx = p * stride;
  const r = colorImg[idx];
  const g = colorImg[idx + 1];
  const b = colorImg[idx + 2];
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)
    || r < 0 || r > 255 || g < 0 || g > 255 || b < 0 || b > 255) {
    return { ok: false, why: 'invalid-pixel' };
  }
  if (stride === 4) {
    const a = colorImg[idx + 3];
    if (!Number.isFinite(a) || a < 0 || a > 255) return { ok: false, why: 'invalid-pixel' };
    if (a < MIN_ALPHA) return { ok: false, why: 'transparent' };
  }
  return { ok: true, lr: srgbToLinear(r), lg: srgbToLinear(g), lb: srgbToLinear(b) };
}

/**
 * 在连续像素坐标 `(u, v)` 做线性光双线性插值并转为 CIELAB。
 * 所有非零权重的角点都必须通过严格掩膜内部与不透明检查。
 */
function sampleBilinearLab(view, stride, u, v) {
  if (!Number.isFinite(u) || !Number.isFinite(v)) return { ok: false, why: 'out-of-bounds' };
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const fx = u - x0;
  const fy = v - y0;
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
    const pix = readInteriorLinearPixel(view, stride, corners[i][0], corners[i][1]);
    if (!pix.ok) return pix;
    lr += pix.lr * weight;
    lg += pix.lg * weight;
    lb += pix.lb * weight;
    wSum += weight;
  }
  if (!(wSum > 0)) return { ok: false, why: 'out-of-bounds' };
  const lab = linearRgbToLab(lr / wSum, lg / wSum, lb / wSum);
  return { ok: true, lab };
}

// ───────────────────────── 剖面窄暗谷评估原语 ─────────────────────────

function sliceMedian(arr, start, end) {
  const vals = [];
  for (let i = start; i <= end; i++) vals.push(arr[i]);
  return median(vals);
}

/**
 * 在给定索引 `centerIdx`、肩部内缘步距 `rSteps`、肩宽 `bandSteps` 上评估双侧暗谷指标。
 * 越界时返回 `null`。
 */
function evalValley(L, a, b, centerIdx, rSteps, bandSteps) {
  const K = L.length;
  const l0 = centerIdx - rSteps - bandSteps;
  const l1 = centerIdx - rSteps;
  const r0 = centerIdx + rSteps;
  const r1 = centerIdx + rSteps + bandSteps;
  if (l0 < 0 || r1 >= K) return null;

  const lL = sliceMedian(L, l0, l1);
  const aL = sliceMedian(a, l0, l1);
  const bL = sliceMedian(b, l0, l1);
  const lR = sliceMedian(L, r0, r1);
  const aR = sliceMedian(a, r0, r1);
  const bR = sliceMedian(b, r0, r1);

  const lCore = L[centerIdx];
  const dipLeft = lL - lCore;
  const dipRight = lR - lCore;
  const bilateralDepth = Math.min(dipLeft, dipRight);
  const brightPeak = Math.min(lCore - lL, lCore - lR);
  const shoulderStepE = deltaE(lL, aL, bL, lR, aR, bR);
  return {
    bilateralDepth,
    brightPeak,
    dipLeft,
    dipRight,
    shoulderStepE,
    lL,
    lR,
    lCore,
  };
}

/**
 * 计算外侧基准直线与去趋势暗谷剖面 `D[idx] = L_outerBase(x) - medL[idx]`，
 * 并提取半高全宽（FWHM）和两侧外基准面色差。
 */
function analyzeOuterFlanks(xs, medL, medA, medB, bestIdx, coreExcludePx) {
  const K = xs.length;
  const xCenter = xs[bestIdx];
  const leftIdx = [];
  const rightIdx = [];
  for (let i = 0; i < K; i++) {
    if (xs[i] <= xCenter - coreExcludePx + 1e-6) leftIdx.push(i);
    else if (xs[i] >= xCenter + coreExcludePx - 1e-6) rightIdx.push(i);
  }
  if (leftIdx.length < 2 || rightIdx.length < 2) return null;

  const pick = (arr, indices) => median(indices.map((i) => arr[i]));
  const xL = pick(xs, leftIdx);
  const xR = pick(xs, rightIdx);
  if (!(xR - xL > 1e-6)) return null;

  const outerL = [pick(medL, leftIdx), pick(medA, leftIdx), pick(medB, leftIdx)];
  const outerR = [pick(medL, rightIdx), pick(medA, rightIdx), pick(medB, rightIdx)];
  const slopeL = (outerR[0] - outerL[0]) / (xR - xL);

  const D = new Array(K);
  for (let i = 0; i < K; i++) {
    const baseL = outerL[0] + slopeL * (xs[i] - xL);
    D[i] = baseL - medL[i];
  }

  const outerDepth = D[bestIdx];
  const outerFlankStepE = deltaE(outerL[0], outerL[1], outerL[2], outerR[0], outerR[1], outerR[2]);
  const outerChromaStep = Math.hypot(outerL[1] - outerR[1], outerL[2] - outerR[2]);

  // 计算半高全宽（相对外侧拟合基线）
  let fwhmPx = Infinity;
  let crossedBoth = false;
  if (outerDepth > 1e-6) {
    const half = 0.5 * outerDepth;
    let xLeft = xs[0];
    let leftCrossed = false;
    for (let i = bestIdx - 1; i >= 0; i--) {
      if (D[i] <= half) {
        const dPrev = D[i + 1];
        const dCurr = D[i];
        const frac = dPrev > dCurr ? (dPrev - half) / (dPrev - dCurr) : 0;
        xLeft = xs[i + 1] + (xs[i] - xs[i + 1]) * clamp01(frac);
        leftCrossed = true;
        break;
      }
    }
    let xRight = xs[K - 1];
    let rightCrossed = false;
    for (let i = bestIdx + 1; i < K; i++) {
      if (D[i] <= half) {
        const dPrev = D[i - 1];
        const dCurr = D[i];
        const frac = dPrev > dCurr ? (dPrev - half) / (dPrev - dCurr) : 0;
        xRight = xs[i - 1] + (xs[i] - xs[i - 1]) * clamp01(frac);
        rightCrossed = true;
        break;
      }
    }
    crossedBoth = leftCrossed && rightCrossed;
    fwhmPx = xRight - xLeft;
  }

  // 亚像素谷心：在峰周围的半高以上连通核上求超额加权质心
  let offsetPx = xCenter;
  if (outerDepth > 1e-6) {
    const floor = 0.35 * outerDepth;
    const maxSpanSteps = Math.max(2, Math.round(coreExcludePx / STEP_PX));
    let wSum = 0;
    let xSum = 0;
    for (let i = bestIdx; i >= Math.max(0, bestIdx - maxSpanSteps); i--) {
      if (D[i] <= floor) break;
      const w = D[i] - floor;
      wSum += w;
      xSum += xs[i] * w;
    }
    for (let i = bestIdx + 1; i <= Math.min(K - 1, bestIdx + maxSpanSteps); i++) {
      if (D[i] <= floor) break;
      const w = D[i] - floor;
      wSum += w;
      xSum += xs[i] * w;
    }
    if (wSum > 0) offsetPx = xSum / wSum;
  }

  // 对照区统计（左、右外侧基准区内）
  const controlIndices = [...leftIdx, ...rightIdx];
  let controlMaxDip = 0;
  let controlMaxBright = 0;
  const absControl = [];
  for (const i of controlIndices) {
    if (D[i] > controlMaxDip) controlMaxDip = D[i];
    if (-D[i] > controlMaxBright) controlMaxBright = -D[i];
    absControl.push(Math.abs(D[i]));
  }
  const controlMadL = 1.4826 * median(absControl);

  return {
    D,
    outerDepth,
    slopeL,
    outerFlankStepE,
    outerChromaStep,
    fwhmPx,
    crossedBoth,
    offsetPx,
    controlIndices,
    controlMaxDip,
    controlMaxBright,
    controlMadL,
  };
}

// ───────────────────────── 主检测流程 ─────────────────────────

function evaluate(input) {
  if (!input || typeof input !== 'object') {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }
  const { view, frame } = input;
  if (!view || typeof view !== 'object' || !frame || typeof frame !== 'object') {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }

  const { w, h, colorImg, mask } = view;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN_VIEW_DIM || h < MIN_VIEW_DIM) {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }
  if (!isIndexable(mask) || mask.length !== w * h) {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }
  if (!isIndexable(colorImg)) {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }
  const pxCount = w * h;
  const stride = colorImg.length === pxCount * 4 ? 4 : (colorImg.length === pxCount * 3 ? 3 : 0);
  if (!stride) {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }

  const { p0, p1, cross } = frame;
  if (!isVec2(p0) || !isVec2(p1) || !isVec2(cross)) {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }

  // 1) 投影几何校验：缝段长度、横跨向量长度、夹角与垂直分辨率
  const alongX = p1[0] - p0[0];
  const alongY = p1[1] - p0[1];
  const alongPx = Math.hypot(alongX, alongY);
  const crossLen = Math.hypot(cross[0], cross[1]);
  if (!(alongPx > 1e-6) || !(crossLen > 1e-6)) {
    return makeOutput('unusable', 0, null, 'degenerate-projection');
  }
  if (alongPx < MIN_ALONG_PX) {
    return makeOutput('unusable', 0, null, 'short-segment', { alongPx: cleanNum(alongPx, 2) });
  }

  const ax = alongX / alongPx;
  const ay = alongY / alongPx;
  // 法向 n 垂直于缝段且指向 +cross 一侧（dot(n, cross) > 0）
  const n0x = -ay;
  const n0y = ax;
  const signedCrossPerp = cross[0] * n0x + cross[1] * n0y;
  const crossPerp = Math.abs(signedCrossPerp);
  const sinAngle = crossPerp / crossLen;
  if (!(sinAngle >= MIN_SIN_ANGLE)) {
    return makeOutput('unusable', 0, null, 'degenerate-projection', {
      alongPx: cleanNum(alongPx, 2),
      crossPerpPx: cleanNum(crossPerp, 2),
      sinAngle: cleanNum(sinAngle, 3),
    });
  }
  if (crossPerp < MIN_CROSS_PERP_PX) {
    return makeOutput('unusable', 0, null, 'low-resolution', {
      alongPx: cleanNum(alongPx, 2),
      crossPerpPx: cleanNum(crossPerp, 2),
    });
  }

  // 2) 自适应剖面与搜索窗口（受限于 ±0.70 格与像素硬上限）
  const profileHalfPx = Math.min(MAX_PROFILE_HALF_PX, PROFILE_CELL_FRAC * crossPerp);
  const M = Math.floor(profileHalfPx / STEP_PX);
  const K = 2 * M + 1;
  const xs = new Array(K);
  for (let i = 0; i < K; i++) xs[i] = (i - M) * STEP_PX;

  const searchR = Math.min(MAX_SEARCH_PX, SEARCH_CELL_FRAC * crossPerp);
  const searchHalfSteps = Math.floor(searchR / STEP_PX);
  const searchStart = M - searchHalfSteps;
  const searchEnd = M + searchHalfSteps;

  // 沿缝向两端留边距，避开砖端垂直交缝（防跨面采样）
  const tMargin = Math.max(0.12, Math.min(0.22, 1.5 / alongPx));
  const spanPx = alongPx * (1 - 2 * tMargin);
  const nAlong = Math.min(MAX_ALONG_SLICES, Math.max(MIN_ALONG_SLICES, Math.round(spanPx / 1.5) + 1));

  // 3) 逐切片面内双线性采样
  const validSlices = [];
  const failReasons = new Map();
  let leftHalfValid = 0;
  let rightHalfValid = 0;

  for (let sIdx = 0; sIdx < nAlong; sIdx++) {
    const t = tMargin + (1 - 2 * tMargin) * (sIdx / (nAlong - 1));
    const baseU = p0[0] + t * alongX;
    const baseV = p0[1] + t * alongY;
    const L = new Array(K);
    const a = new Array(K);
    const b = new Array(K);
    let ok = true;
    for (let j = 0; j < K; j++) {
      const sCell = xs[j] / crossPerp;
      const u = baseU + sCell * cross[0];
      const v = baseV + sCell * cross[1];
      const sample = sampleBilinearLab(view, stride, u, v);
      if (!sample.ok) {
        if (sample.why === 'invalid-pixel') {
          return makeOutput('unusable', 0, null, 'invalid-pixel', {
            alongPx: cleanNum(alongPx, 2),
            crossPerpPx: cleanNum(crossPerp, 2),
          });
        }
        failReasons.set(sample.why, (failReasons.get(sample.why) ?? 0) + 1);
        ok = false;
        break;
      }
      L[j] = sample.lab[0];
      a[j] = sample.lab[1];
      b[j] = sample.lab[2];
    }
    if (ok) {
      validSlices.push({ t, L, a, b });
      if (t < 0.5) leftHalfValid++;
      if (t > 0.5) rightHalfValid++;
    }
  }

  const minRequiredSlices = Math.max(MIN_VALID_SLICES, Math.ceil(MIN_VALID_SLICE_RATIO * nAlong));
  if (validSlices.length < minRequiredSlices
    || leftHalfValid < MIN_HALF_VALID_SLICES
    || rightHalfValid < MIN_HALF_VALID_SLICES) {
    const priority = ['invalid-pixel', 'transparent', 'out-of-bounds', 'masked-out'];
    let why = 'masked-out';
    let bestCount = -1;
    for (const key of priority) {
      const c = failReasons.get(key) ?? 0;
      if (c > bestCount) {
        bestCount = c;
        why = key;
      }
    }
    return makeOutput('unusable', 0, null, why, {
      alongPx: cleanNum(alongPx, 2),
      crossPerpPx: cleanNum(crossPerp, 2),
      validSlices: validSlices.length,
      totalSlices: nAlong,
    });
  }

  // 4) 沿线中位剖面与去均值切片噪声估计（对沿缝方向的缓变光照不变）
  const V = validSlices.length;
  const medL = new Array(K);
  const medA = new Array(K);
  const medB = new Array(K);
  for (let j = 0; j < K; j++) {
    medL[j] = median(validSlices.map((s) => s.L[j]));
    medA[j] = median(validSlices.map((s) => s.a[j]));
    medB[j] = median(validSlices.map((s) => s.b[j]));
  }

  const sliceErrL = [];
  const sliceErrE = [];
  for (let i = 0; i < V; i++) {
    const sl = validSlices[i];
    const diffL = new Array(K);
    for (let j = 0; j < K; j++) diffL[j] = sl.L[j] - medL[j];
    const shiftL = median(diffL);
    for (let j = 0; j < K; j++) {
      const dl = (sl.L[j] - shiftL) - medL[j];
      const da = sl.a[j] - medA[j];
      const db = sl.b[j] - medB[j];
      sliceErrL.push(Math.abs(dl));
      sliceErrE.push(Math.hypot(dl, da, db));
    }
  }
  const sliceNoiseL = 1.4826 * median(sliceErrL);
  const sliceNoiseE = 1.4826 * median(sliceErrE);

  // 5) 多尺度窄暗谷搜索（肩部内缘随 crossPerp 自适应，覆盖 1px 细线到 3.5px 抗锯齿缝）
  const maxCoreRadiusPx = Math.min(3.0, Math.max(1.5, 0.14 * crossPerp));
  const scales = [];
  for (let rPx = 1.5; rPx <= maxCoreRadiusPx + 1e-6; rPx += 0.5) {
    const rSteps = Math.round(rPx / STEP_PX);
    const bandSteps = rPx <= 1.5 ? 2 : 3; // 1.0px ~ 1.5px 肩宽
    scales.push({ rPx, rSteps, bandSteps });
  }

  let best = null;
  for (let idx = searchStart; idx <= searchEnd; idx++) {
    let idxBest = null;
    for (const sc of scales) {
      const m = evalValley(medL, medA, medB, idx, sc.rSteps, sc.bandSteps);
      if (!m) continue;
      // 仅当更宽尺度带来明显深度增益（>0.8 L*）时才切换，避免无谓扩大缝核
      if (!idxBest || m.bilateralDepth > idxBest.bilateralDepth + 0.8) {
        idxBest = { idx, sc, ...m };
      }
    }
    if (idxBest && (!best || idxBest.bilateralDepth > best.bilateralDepth)) {
      best = idxBest;
    }
  }

  // 全剖面扫描（含对照区）：用于检测邻线、亮脊与验证平坦性
  let anyProfileValley = 0;
  let maxBrightPeak = 0;
  let outsideSearchMaxValley = 0;
  for (let idx = 0; idx < K; idx++) {
    for (const sc of scales) {
      const m = evalValley(medL, medA, medB, idx, sc.rSteps, sc.bandSteps);
      if (!m) continue;
      if (m.bilateralDepth > anyProfileValley) anyProfileValley = m.bilateralDepth;
      if (m.brightPeak > maxBrightPeak) maxBrightPeak = m.brightPeak;
      if ((idx < searchStart || idx > searchEnd) && m.bilateralDepth > outsideSearchMaxValley) {
        outsideSearchMaxValley = m.bilateralDepth;
      }
    }
  }

  // 全剖面颜色/亮度起伏与左右端色差（判断色阶、渐变与平坦性）
  const medProfileL = median(medL);
  const medProfileA = median(medA);
  const medProfileB = median(medB);
  let minL = Infinity, maxL = -Infinity, profileMaxDeltaE = 0;
  for (let j = 0; j < K; j++) {
    if (medL[j] < minL) minL = medL[j];
    if (medL[j] > maxL) maxL = medL[j];
    const de = deltaE(medL[j], medA[j], medB[j], medProfileL, medProfileA, medProfileB);
    if (de > profileMaxDeltaE) profileMaxDeltaE = de;
  }
  const profileRangeL = maxL - minL;
  const qSpan = Math.max(2, Math.floor(K / 4));
  const leftEndLab = [
    sliceMedian(medL, 0, qSpan - 1),
    sliceMedian(medA, 0, qSpan - 1),
    sliceMedian(medB, 0, qSpan - 1),
  ];
  const rightEndLab = [
    sliceMedian(medL, K - qSpan, K - 1),
    sliceMedian(medA, K - qSpan, K - 1),
    sliceMedian(medB, K - qSpan, K - 1),
  ];
  const endToEndDeltaE = deltaE(
    leftEndLab[0], leftEndLab[1], leftEndLab[2],
    rightEndLab[0], rightEndLab[1], rightEndLab[2],
  );
  const endToEndChromaStep = Math.hypot(leftEndLab[1] - rightEndLab[1], leftEndLab[2] - rightEndLab[2]);

  // 搜索区内每切片最大暗谷与相对中位剖面的最大偏离（识别任意宽度的局部噪点/斑点，防止其冒充 flat）
  const sliceMaxSearchDips = new Array(V);
  let maxSliceSearchDev = 0;
  for (let i = 0; i < V; i++) {
    const sl = validSlices[i];
    const diffL = new Array(K);
    for (let j = 0; j < K; j++) diffL[j] = sl.L[j] - medL[j];
    const shiftL = median(diffL);
    let maxDip = 0;
    for (let idx = searchStart; idx <= searchEnd; idx++) {
      const dev = Math.abs((sl.L[idx] - shiftL) - medL[idx]);
      if (dev > maxSliceSearchDev) maxSliceSearchDev = dev;
      for (const sc of scales) {
        const m = evalValley(sl.L, sl.a, sl.b, idx, sc.rSteps, sc.bandSteps);
        if (m && m.bilateralDepth > maxDip) maxDip = m.bilateralDepth;
      }
    }
    sliceMaxSearchDips[i] = maxDip;
  }
  const sortedSliceMaxDips = sortedCopy(sliceMaxSearchDips);
  const p90SliceDip = quantileSorted(sortedSliceMaxDips, 0.90);
  const maxSliceDip = sortedSliceMaxDips[V - 1];

  const baseDiag = {
    alongPx: cleanNum(alongPx, 2),
    crossPerpPx: cleanNum(crossPerp, 2),
    validSlices: V,
    searchRadiusPx: cleanNum(searchR, 2),
    depthL: cleanNum(best ? best.bilateralDepth : 0, 2),
    sliceNoiseL: cleanNum(sliceNoiseL, 2),
    profileRangeL: cleanNum(profileRangeL, 2),
    endToEndDeltaE: cleanNum(endToEndDeltaE, 2),
  };

  // 6) 若搜索区内存在候选暗谷，做完整的 5 重物理验证（局部极小、外侧基线与宽度、同色、对照区、沿线一致）
  let seamRejectReason = null;
  if (best && best.bilateralDepth >= SEAM_MIN_DEPTH) {
    // 6a) 局部极小检查：防止搜索窗外的邻线拖尾在边界处伪造峰值
    const atLeftEdge = best.idx === searchStart && best.idx > 0 && medL[best.idx - 1] < medL[best.idx] - 0.35;
    const atRightEdge = best.idx === searchEnd && best.idx < K - 1 && medL[best.idx + 1] < medL[best.idx] - 0.35;
    // 还要检查更远处 1~2 步是否继续明显变暗（说明真正的谷心在搜索窗外）
    const descendingLeft = best.idx === searchStart && best.idx >= 2
      && Math.min(medL[best.idx - 1], medL[best.idx - 2]) < medL[best.idx] - 0.5;
    const descendingRight = best.idx === searchEnd && best.idx <= K - 3
      && Math.min(medL[best.idx + 1], medL[best.idx + 2]) < medL[best.idx] - 0.5;

    const coreExcludePx = Math.min(profileHalfPx - 2.0, Math.max(best.sc.rPx + 1.0, 2.5));
    const outer = analyzeOuterFlanks(xs, medL, medA, medB, best.idx, coreExcludePx);

    if (atLeftEdge || atRightEdge || descendingLeft || descendingRight
      || (outer && Math.abs(outer.offsetPx) > searchR + 1e-6)) {
      seamRejectReason = 'offset-out-of-range';
    } else if (!outer) {
      seamRejectReason = 'insufficient-flanks';
    } else {
      // 对照区双侧窄谷（与缝同尺度家族）
      let controlMaxValley = 0;
      for (const cIdx of outer.controlIndices) {
        for (const sc of scales) {
          if (sc.rPx > best.sc.rPx + 1e-6) continue;
          const m = evalValley(medL, medA, medB, cIdx, sc.rSteps, sc.bandSteps);
          if (m && m.bilateralDepth > controlMaxValley) controlMaxValley = m.bilateralDepth;
        }
      }

      const maxFwhmPx = Math.min(4.8, Math.max(2.6, 0.22 * crossPerp));
      const recoveryRatio = best.bilateralDepth / Math.max(outer.outerDepth, 1e-6);

      // 沿线一致性（在固定候选偏移 best.idx 上逐切片量双侧暗谷，并检查各切片谷心抖动）
      const sliceDips = new Array(V);
      const sliceOffsetErrs = [];
      const sliceThresh = Math.max(2.5, 0.40 * best.bilateralDepth);
      let supportCount = 0;
      let leftSupport = 0;
      let rightSupport = 0;
      const localHalfWin = Math.round(2.5 / STEP_PX);

      for (let i = 0; i < V; i++) {
        const sl = validSlices[i];
        const m = evalValley(sl.L, sl.a, sl.b, best.idx, best.sc.rSteps, best.sc.bandSteps);
        const dip = m ? m.bilateralDepth : 0;
        sliceDips[i] = dip;
        if (dip >= sliceThresh) {
          supportCount++;
          if (sl.t < 0.5) leftSupport++;
          if (sl.t > 0.5) rightSupport++;
          const lo = Math.max(0, best.idx - localHalfWin);
          const hi = Math.min(K - 1, best.idx + localHalfWin);
          let minIdx = best.idx;
          for (let j = lo; j <= hi; j++) {
            if (sl.L[j] < sl.L[minIdx]) minIdx = j;
          }
          sliceOffsetErrs.push(Math.abs(xs[minIdx] - outer.offsetPx));
        }
      }

      const supportRatio = supportCount / V;
      const leftHalfSupportRatio = leftSupport / leftHalfValid;
      const rightHalfSupportRatio = rightSupport / rightHalfValid;
      const q25Dip = quantileSorted(sortedCopy(sliceDips), 0.25);
      const offsetJitter = sliceOffsetErrs.length ? median(sliceOffsetErrs) : Infinity;

      const controlCompeting = Math.max(controlMaxValley, 0.85 * outer.controlMaxDip);

      const seamDiag = {
        ...baseDiag,
        outerDepthL: cleanNum(outer.outerDepth, 2),
        fwhmPx: cleanNum(outer.fwhmPx, 2),
        recoveryRatio: cleanNum(recoveryRatio, 3),
        nearFlankDeltaE: cleanNum(best.shoulderStepE, 2),
        outerFlankDeltaE: cleanNum(outer.outerFlankStepE, 2),
        controlCompetingL: cleanNum(controlCompeting, 2),
        supportRatio: cleanNum(supportRatio, 3),
        offsetJitterPx: cleanNum(offsetJitter, 2),
      };

      // 依次检查 5 项物理硬门禁
      const colorOk = best.shoulderStepE <= MAX_NEAR_FLANK_DE
        && best.shoulderStepE <= MAX_NEAR_STEP_RATIO * best.bilateralDepth
        && outer.outerChromaStep <= MAX_OUTER_CHROMA_DE
        && outer.outerFlankStepE <= MAX_OUTER_FLANK_DE
        && Math.abs(outer.slopeL) <= MAX_SEAM_SLOPE_L;
      const narrowOk = outer.outerDepth >= SEAM_MIN_DEPTH
        && outer.crossedBoth
        && outer.fwhmPx <= maxFwhmPx
        && recoveryRatio >= MIN_RECOVERY_RATIO;
      const isolatedOk = best.bilateralDepth >= CONTROL_DOMINANCE * controlCompeting
        && best.bilateralDepth >= CONTROL_MAD_RATIO * outer.controlMadL;
      const noiseOk = best.bilateralDepth >= NOISE_SNR_RATIO * sliceNoiseL;
      const consistentOk = supportRatio >= MIN_SUPPORT_RATIO
        && leftHalfSupportRatio >= MIN_HALF_SUPPORT_RATIO
        && rightHalfSupportRatio >= MIN_HALF_SUPPORT_RATIO
        && q25Dip >= Math.max(2.0, 0.35 * best.bilateralDepth)
        && offsetJitter <= MAX_OFFSET_JITTER_PX;

      if (colorOk && narrowOk && isolatedOk && noiseOk && consistentOk) {
        const strengthScore = clamp01((best.bilateralDepth - 2.5) / (STRONG_DEPTH - 2.5));
        const isolationScore = clamp01(1 - controlCompeting / Math.max(best.bilateralDepth, 1e-6));
        const consistencyScore = clamp01((supportRatio - 0.5) / 0.5)
          * clamp01(1 - offsetJitter / (MAX_OFFSET_JITTER_PX + 0.5));
        const colorScore = clamp01(1 - best.shoulderStepE / (MAX_NEAR_FLANK_DE * 1.2));
        const score = clamp01(
          0.40 * strengthScore
          + 0.25 * isolationScore
          + 0.20 * consistencyScore
          + 0.15 * colorScore,
        );
        return makeOutput('seam', score, outer.offsetPx, 'narrow-dark-seam', seamDiag);
      }

      // 失败归因（按最具体的物理原因排序）
      if (!colorOk) {
        seamRejectReason = outer.outerChromaStep > MAX_OUTER_CHROMA_DE || best.shoulderStepE > MAX_NEAR_FLANK_DE
          ? 'color-step'
          : 'gradient-or-shadow';
      } else if (!narrowOk) {
        seamRejectReason = 'wide-dark-band';
      } else if (!isolatedOk) {
        seamRejectReason = 'adjacent-line';
      } else if (!noiseOk) {
        seamRejectReason = 'noisy-surface';
      } else {
        seamRejectReason = 'inconsistent-along-seam';
      }
      return makeOutput('unclear', 0, null, seamRejectReason, seamDiag);
    }
  }

  // 7) 未判为 seam：严格核验是否可可靠判为 flat（任何不确定特征均归入 unclear）
  const bestDepth = best ? best.bilateralDepth : 0;
  const isFlat = bestDepth < FLAT_MAX_VALLEY
    && anyProfileValley < FLAT_MAX_PROFILE_VALLEY
    && maxBrightPeak < FLAT_MAX_BRIGHT
    && profileRangeL < FLAT_MAX_RANGE_L
    && profileMaxDeltaE < FLAT_MAX_DE
    && endToEndDeltaE < FLAT_MAX_STEP_DE
    && sliceNoiseL < FLAT_MAX_NOISE_L
    && sliceNoiseE < FLAT_MAX_NOISE_E
    && p90SliceDip < FLAT_MAX_P90_SLICE_DIP
    && maxSliceDip < FLAT_MAX_SLICE_DIP
    && maxSliceSearchDev < FLAT_MAX_SLICE_DEV;

  if (isFlat) {
    const quietProfile = clamp01(1 - Math.max(
      Math.max(0, bestDepth) / FLAT_MAX_VALLEY,
      anyProfileValley / FLAT_MAX_PROFILE_VALLEY,
      maxBrightPeak / FLAT_MAX_BRIGHT,
      profileRangeL / FLAT_MAX_RANGE_L,
    ));
    const quietNoise = clamp01(1 - Math.max(
      sliceNoiseL / FLAT_MAX_NOISE_L,
      sliceNoiseE / FLAT_MAX_NOISE_E,
      maxSliceDip / FLAT_MAX_SLICE_DIP,
      maxSliceSearchDev / FLAT_MAX_SLICE_DEV,
    ));
    const colorUniform = clamp01(1 - Math.max(
      endToEndDeltaE / FLAT_MAX_STEP_DE,
      profileMaxDeltaE / FLAT_MAX_DE,
    ));
    const score = clamp01(0.45 * quietProfile + 0.30 * quietNoise + 0.25 * colorUniform);
    return makeOutput('flat', score, null, 'flat-surface', {
      ...baseDiag,
      anyProfileValleyL: cleanNum(anyProfileValley, 2),
      maxSliceDipL: cleanNum(maxSliceDip, 2),
      maxSliceDevL: cleanNum(maxSliceSearchDev, 2),
    });
  }

  // 8) 归入 unclear 并给出具体物理原因（按物理显著性排序）
  let unclearReason = seamRejectReason;
  if (!unclearReason) {
    if (endToEndChromaStep > MAX_OUTER_CHROMA_DE
      || (endToEndDeltaE >= FLAT_MAX_STEP_DE && bestDepth < FLAT_MAX_VALLEY
        && profileRangeL >= 6.0 && endToEndDeltaE >= 0.70 * profileRangeL)) {
      // 区分锐利色阶 vs 平滑宽渐变：比较中段梯度与全剖面平均梯度
      const midGrad = Math.abs(medL[Math.min(K - 1, M + 2)] - medL[Math.max(0, M - 2)]) / 2;
      const avgGrad = profileRangeL / Math.max(1, 2 * profileHalfPx);
      unclearReason = (endToEndChromaStep > MAX_OUTER_CHROMA_DE || midGrad > 2.2 * avgGrad)
        ? 'color-step'
        : 'gradient-or-shadow';
    } else if ((sliceNoiseL >= FLAT_MAX_NOISE_L || sliceNoiseE >= FLAT_MAX_NOISE_E)
      && outsideSearchMaxValley < Math.max(SEAM_MIN_DEPTH, NOISE_SNR_RATIO * sliceNoiseL)) {
      unclearReason = 'noisy-surface';
    } else if (maxBrightPeak >= FLAT_MAX_BRIGHT && bestDepth < FLAT_MAX_VALLEY
      && (maxBrightPeak >= SEAM_MIN_DEPTH || maxBrightPeak >= 0.65 * profileRangeL)) {
      unclearReason = 'bright-line';
    } else if (outsideSearchMaxValley >= FLAT_MAX_PROFILE_VALLEY) {
      unclearReason = 'adjacent-line';
    } else if (profileRangeL >= FLAT_MAX_RANGE_L || profileMaxDeltaE >= FLAT_MAX_DE) {
      unclearReason = endToEndDeltaE >= FLAT_MAX_STEP_DE
        ? 'gradient-or-shadow'
        : (maxBrightPeak >= FLAT_MAX_BRIGHT ? 'bright-line' : 'wide-dark-band');
    } else if (maxSliceSearchDev >= FLAT_MAX_SLICE_DEV
      || (maxSliceDip >= FLAT_MAX_SLICE_DIP && maxSliceDip - Math.max(0, bestDepth) >= 3.5)
      || (p90SliceDip >= FLAT_MAX_P90_SLICE_DIP && p90SliceDip - Math.max(0, bestDepth) >= 2.0)) {
      unclearReason = 'local-anomaly';
    } else if (maxBrightPeak >= FLAT_MAX_BRIGHT) {
      unclearReason = 'bright-line';
    } else {
      unclearReason = 'weak-contrast';
    }
  }

  return makeOutput('unclear', 0, null, unclearReason, {
    ...baseDiag,
    anyProfileValleyL: cleanNum(anyProfileValley, 2),
    maxSliceDipL: cleanNum(maxSliceDip, 2),
    maxSliceDevL: cleanNum(maxSliceSearchDev, 2),
  });
}

/**
 * 独立测量单张照片局部投影窗口内的同色积木砖缝窄暗线。
 *
 * @param {object} input
 * @param {object} input.view  `grid.colorViews` 单张视图 `{ w, h, colorImg, mask, ... }`（支持 RGB / RGBA）
 * @param {object} input.frame 已通过面朝向与遮挡筛选的像素窗口 `{ p0: [u, v], p1: [u, v], cross: [du, dv] }`
 * @returns {{
 *   state: 'seam' | 'flat' | 'unclear' | 'unusable',
 *   score: number,
 *   offsetPx: number | null,
 *   reason: string,
 *   diagnostics: object
 * }}
 */
export function measureSeamProfile(input = {}) {
  try {
    if (!input || typeof input !== 'object') {
      return makeOutput('unusable', 0, null, 'invalid-input');
    }
    const { view, frame } = input;
    return evaluate({ view, frame });
  } catch {
    return makeOutput('unusable', 0, null, 'invalid-input');
  }
}
