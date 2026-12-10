/**
 * @fileoverview 按件外露表面取样（Phase 4A / Track B 颜色通道）。
 *
 * ── 它解决什么 ──────────────────────────────────────────────────────────────
 * `visual-hull.js` 的颜色通道一直是「逐体素投票 → 放置件按**整盒体积**多数票取色」
 * （`part-accurate-fitter.js` 的 `resolveColor`、`visual-hull.js` 的 `resolvePlacementColor`）。
 * 两个结构性缺陷：
 *
 *   1. **内部体素把邻件颜色投进来**。整盒多数票里，一个被剥壳只剩表皮的件，其包围盒内
 *      大部分体素其实属于**隔壁件**（1×1 圆砖、2×2 薄板最典型：一件 1×1 件的盒只覆盖
 *      1 格，但那一格的体素色可能来自压在上面的邻件底面）。体积加权 8:1 的"表层优先"
 *      只是把这个问题减轻，没消除——实测 lantern BOM 的件级色命中只有 25/88。
 *   2. **采样点没有逐视角遮挡剔除的加权**。Pass 2 的可见性检查用的是体素中心沿相机方向的
 *      整数步进，且一个体素只投 1 个像素；1 格宽的小件投影面积只有几十个像素，
 *      抗噪声能力远低于它旁边的 4×2 大板。
 *
 * 本模块只做一件事：**对给定放置件，逐视角找出它自己的外露面（法线朝向该视角的那几格），
 * 按「可见性 × 迎面度 × 投影到掩膜内」加权投票**，返回该件的颜色。
 *
 * ── 设计约束（为什么这么写）────────────────────────────────────────────────
 *  · **纯函数**：输入 `voxelGrid`（+ 可选的 `partBoxes` 形态盒）与放置件几何，输出颜色与证据；
 *    不读文件、不写网格、不改 `opts`。
 *  · **零侵入默认路径**：`visual-hull.js` 只在 `partAccurate === true` 分支里调用本模块；
 *    默认路径（`resolvePlacementColor` / `resolveColor`）一个字节都不改。
 *  · **可降级**：网格上没有 `colorViews`（例如直接构造的 `VoxelGrid`，或雕刻时没拿到彩色图）
 *    时，退回到"外露面 + 网格自带 `colors` 投票"。这条降级路径与旧行为**同构但更严**：
 *    它也只数外露面，但不再额外要求逐视角可见性。
 *
 * ── 度量口径 ────────────────────────────────────────────────────────────────
 * 权重 `w = facing × visibility × pixelConfidence`：
 *   · `facing = max(0, dot(faceNormal, -cameraDir))` —— 正对镜头的面比掠射面可信；
 *   · `visibility` —— 从该面沿相机方向步进，直到出网格边界（视为可见）或撞到别的体素
 *     （视为被遮挡，权重直接归零 —— 这一项是「小件不被邻件串色」的关键）；
 *   · `pixelConfidence` —— 投影像素若落在掩膜前景之外则归零（照片背景不是零件颜色）。
 * 颜色在 CIELAB 里聚合（`Lab` 均值 + 最近 LDraw 色号），而不是 sRGB 均值：
 * 白色/浅色件的镜面高光在 sRGB 里会把均值拉爆，Lab 的 L 通道能吸收大部分照度偏差。
 *
 * ── Phase 6 包 C：照度不变的两段式色号匹配（`matchLdrawShadingInvariant`）──────────
 * 上一段的「Lab 能吸收照度偏差」只在**很弱**的压暗下成立。实测（lantern 真值照片）同一件
 * 的外表面观测 ΔL* 中位 **-30**，也就是反照率被压到 ~0.45×；而 `0`/`72`/`71`/`15` 这条灰阶
 * 梯子本身就只差 ~20 L*，于是「阴影里的 Bright Pink」与「棕 `6`」在纯欧氏 Lab 里几乎等距，
 * 分错是必然的。`nearestLdrawByLab` 的 `luminanceWeight` 用来压 L 只能治标：它把灰阶分辨力
 * 一起压掉，`0/72/71` 立刻互串。
 *
 * 因此新增一条**独立**的匹配通路，只在需要「抗照度判色」的地方调用（`regularizeColorBuffer`
 * 的区域级修正），不改变 `nearestLdrawByLab` / `nearestLdrawForRgb` 的任何既有语义：
 *
 *   · **两段式互斥**：先判观测有没有可辨识色相（`C* ≥ 12`）。灰观测只在灰阶候选里按 ΔL* 选，
 *     彩色观测只在彩色候选里选 —— 彩/灰之间不互相抢，`0/72/71/15` 的 L 分辨力原样保留。
 *   · **增益搜索**：每个彩色候选允许一个乘性照度 `k ∈ [0.3, 1.5]`（线性 RGB 上），取使像
 *     距离最小的那个；`|log k|` 加先验罚，避免「随便放大就能对上」。这一项把「被压暗的
 *     Bright Pink 仍回 Bright Pink」变成可能，而不是漂到 Brown / Dark Red。
 *   · **色相一致性**：彩色候选还要求色相方向一致（`Δh` 计入距离），防止低色度下的色相噪声
 *     把 Yellow 判成 Lime。
 *
 * 纯函数、无 I/O、无随机、无全局可变状态；调色板索引按需惰性构建一次（与 `getDefaultColors`
 * 同一套缓存口径）。详见 `test/phase6-surface-color-v2.test.mjs`。
 *
 * ── Phase 10 包 B：**多视角光度响应曲线**（`estimatePhotometricResponse`）──────────
 * 上一节的「乘性增益 `k`」只建模了**照度**（线性 RGB 乘一个常数），这在**合成渲染**的冷启动
 * 基准上是不够的。实测（本项目三份真实照片夹具 `lantern` / `cottage` / `mecha`，GT 几何隔离
 * 掉零件位置误差后逐件比对）：
 *
 *   · 灰阶件 `0/72/71/15` 的观测 `ΔL*` 中位 **+10～+20**、观测 `a*`/`b*` **严格为 0** —— 也就是说
 *     渲染器把「无彩色反照率」映射成「无彩色观测」，但**亮度轴被单调拉伸/压缩**了（阴影里的
 *     深灰被抬到中灰、被压暗的浅灰掉到深灰）。`nearestLdrawByLab` 在纯 L* 上吃亏就必然把
 *     `72 → 71`、`0 → 71/494` 判错，而这三档恰好是乐高灰阶的主力。
 *   · 彩色件则既被拉伸亮度、又被压掉色度（观测 `C*` 系统性低于调色板 `C*`，`|Δab|` 中位 25），
 *     `matchLdrawShadingInvariant` 的「增益 + 色相」只能吸收幅度、吸收不了这条非线性曲线。
 *
 * 因此本包新增一条**纯观测、无 GT、确定性**的通路：把「观测 L* → 反照率 L*」当成一条
 * **单调分段线性曲线** `knots`，用**固定点迭代**（E 步：用当前曲线解码每个像素的候选色；
 * M 步：把解码结果的调色板 L* 按分位配对回观测 L*，保序回归后重拟合曲线）估计它。
 * 迭代从恒等曲线起，固定 2 轮即收敛（实测第 2 轮 knot 位形不再变化），且**全部输入只来自
 * 像素本身**，没有真值、没有随机数、没有按模型名分支。
 *
 * 这条曲线只**改观测**（解码前的 L 轴），不改调色板、不改 `nearestLdrawByLab` /
 * `nearestLdrawForRgb` / `matchLdrawShadingInvariant` 的任何既有语义——
 * 它是 `resolveSurfacePartColor` 的**可选前置**，`options.photometricResponse` 缺省时不生效，
 * 因此既有契约测试（Phase 6 包 C 的 P6C.*）逐位不变。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 色号映射**刻意本地实现**，不从 `visual-hull.js` 借 `mapRgbToLdrawColor`：
 * `visual-hull.js` 要 import 本模块（在 `partAccurate` 分支里调用），反向再 import 回去
 * 就构成模块环。ESM 能容忍函数级环，但环的求值顺序一旦被其它中间模块改变（例如测试先
 * import 了 `visual-hull`），`mapRgbToLdrawColor` 在顶层求值时就是 `undefined`。
 * 颜色匹配只有 20 行，重复实现比留一个只在特定 import 顺序下才成立的隐患划算。
 */
let DEFAULT_COLORS = null;
function getDefaultColors() {
  if (!DEFAULT_COLORS) {
    try {
      const p = path.join(__dirname, '../../../../catalog/colors.json');
      DEFAULT_COLORS = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')).colors || {}) : {};
    } catch {
      DEFAULT_COLORS = {};
    }
  }
  return DEFAULT_COLORS;
}

/** 骨架（6 邻域）面法线，单位：格 / 片 / 格（y 已乘 PLATE 由调用方换算）。 */
const FACE_NORMALS = [
  [1, 0, 0], [-1, 0, 0],
  [0, 1, 0], [0, -1, 0],
  [0, 0, 1], [0, 0, -1],
];

const PLATE = 0.4;

// ─────────────────────────── 照度不变匹配（Phase 6 包 C）───────────────────────────

/**
 * 色度阈值（CIELAB `C* = hypot(a, b)`）：低于它视为**无彩色**（黑/灰/白）。
 *
 * 取 12 的依据不是手感，而是目录本身的分布：`0/72/71/15` 的 `C*` 全部 < 12（其中
 * `72/71/15` 严格为 0），最近的彩色候选 `Dark Tan 28` 是 16.4。12 落在两者之间，
 * 因此「灰阶 ↔ 彩色」的判据在目录上没有任何歧义。
 */
const ACHROMATIC_CHROMA = 12;

/** 观测被判为「有可辨识色相」的下限（略高于候选侧，抗住阴影里的色相噪声）。 */
const OBSERVATION_CHROMA_FLOOR = 12;

/**
 * **观测侧**的「可能来自无彩色反照率」色度上限。
 *
 * 推导（不是手感）：无彩色反照率在真实照片里会**被照度染色**。取真实照片常见的白平衡
 * 偏差上下界——逐通道线性增益 `[0.55, 0.8, 1.25]`（冷）到 `[1.25, 1.0, 0.62]`（暖）——
 * 对 `#0 Black / #72 / #71 / #15 White` 四个灰阶反照率求最大观测色度：
 * 实测 `[244,244,244] × [1.22,0.95,0.62] → sRGB(255,239,197) → C* = 22.3`。
 *
 * 所以 12（调色板侧的灰/彩分界）搬到观测侧是**不够的**；24 是「灰阶在色偏上下界内能到达
 * 的最大观测色度」向上取整。低于它的观测都可能是灰件，判色时不能把它推给彩色候选。
 * 调色板侧的 `ACHROMATIC_CHROMA = 12` 保持原义不动（它描述的是**反照率**本身）。
 */
const OBSERVATION_ACHROMATIC_CHROMA = 24;

/**
 * 无彩色候选的色度惩罚权重（乘在观测 `C*²` 上）。
 *
 * 作用：调色板里 `0/72/71/15` 的 `a*`/`b*` 恒为 0，一个被暖光染成 `b*≈22` 的白件在
 * 原始 Lab 距离下离 `Tan (b*=27)` 比离 `White (b*=0)` 更近。加一项与观测色度平方成正比的
 * 惩罚给无彩色候选，等于要求「要么观测真的接近零色度、要么亮度证据足够强」才判灰。
 * 0.15 与 `matchLdrawShadingInvariant` 灰分支里的同一系数保持数值一致（同一套判据）。
 */
const NEUTRAL_CHROMA_PENALTY = 0.15;

/** 线性 RGB 上的乘性照度搜索格点（`k` 从暗到亮）。 */
const ILLUMINATION_GAINS = (() => {
  const out = [];
  for (let i = 0; i < 17; i++) out.push(0.3 + (1.5 - 0.3) * (i / 16));
  return out;
})();

/** 调色板（含每个候选在各增益下的 Lab/色相），按颜色表对象身份缓存。 */
const PALETTE_CACHE = new WeakMap();

function labFromLinear(lr, lg, lb) {
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

const srgbToLinear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/**
 * 构建（并缓存）调色板：每个非透明色预存线性 RGB、基准 Lab、色相，以及一组增益变体。
 * 变体只在彩色候选上生成（灰阶的 a、b 分量恒为 0，缩放增益不改变其像，纯 ΔL* 就够）。
 */
function getPalette(colors) {
  const list = colors || getDefaultColors();
  if (list && typeof list === 'object') {
    const hit = PALETTE_CACHE.get(list);
    if (hit) return hit;
  }
  const out = [];
  for (const [id, entry] of Object.entries(list || {})) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') continue;
    if (entry.alpha != null && Number(entry.alpha) < 1) continue; // 透明件不参与表面色匹配
    const rgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgbTriplet(entry.hex);
    if (!rgb || rgb.length < 3) continue;
    const lin = [srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])];
    const lab = labFromLinear(lin[0], lin[1], lin[2]);
    const C = Math.hypot(lab[1], lab[2]);
    const achromatic = C < ACHROMATIC_CHROMA;
    const variants = achromatic
      ? [{ lab, logGain: 0 }]
      : ILLUMINATION_GAINS.map((k) => {
        const v = labFromLinear(lin[0] * k, lin[1] * k, lin[2] * k);
        return { lab: v, logGain: Math.log(k), hue: Math.atan2(v[2], v[1]) };
      });
    out.push({ id: numId, lab, chroma: C, achromatic, hue: Math.atan2(lab[2], lab[1]), variants });
  }
  // 确定性：按色号升序，保证同分时低色号优先（与 `nearestLdrawByLab` 的 `c < bestId` 口径一致）
  out.sort((a, b) => a.id - b.id);
  if (list && typeof list === 'object') PALETTE_CACHE.set(list, out);
  return out;
}

/**
 * 照度不变的 LDraw 色号匹配（Phase 6 包 C）。
 *
 * 与 `nearestLdrawByLab` 的区别是**结构性的**，不是调参：
 *   · `nearestLdrawByLab` 把观测与候选都当作「同一照度下的绝对色」比距离，`ΔL` 与
 *     `Δa/Δb` 等权。照度一变（背光、阴影、镜面高光），`ΔL` 就成了主项，色相被淹没。
 *   · 本函数先判**灰/彩**（`C*` 阈值 12），两侧互斥；再对彩色候选在其「允许的照度族」
 *     （乘性增益 `k ∈ [0.3, 1.5]`）里取最像的那一个，并对 `|log k|` 加先验罚。
 *     于是「被压暗到 0.45× 的 Bright Pink」仍能与 Bright Pink 自己的 0.45× 像对上，
 *     而不是被判成 Brown；而灰阶梯子因为只走 ΔL*，`0/72/71/15` 的分辨力一点不掉。
 *
 * @param {number[]} rgb  观测 sRGB（0..255）
 * @param {object}   [colors]  LDraw 颜色表（缺省读 `catalog/colors.json`）
 * @param {object}   [options]
 * @param {number}   [options.chromaFloor=12]    观测判为「有彩色」的 `C*` 下限
 * @param {number}   [options.gainPrior=4]       `|log k|²` 的先验权重
 * @param {number}   [options.hueWeight=400]     色相偏差平方的权重
 * @param {number}   [options.chromaWeight=0.3]  彩色候选内 `ΔL*²` 的权重
 * @returns {number} LDraw 色号
 */
function sanitizeRgb(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return null;
  const r = Number(rgb[0]), g = Number(rgb[1]), b = Number(rgb[2]);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
  return [
    Math.max(0, Math.min(255, r)),
    Math.max(0, Math.min(255, g)),
    Math.max(0, Math.min(255, b)),
  ];
}

export function matchLdrawShadingInvariant(rgb, colors = null, options = {}) {
  const fallback = Number.isFinite(Number(options.fallback)) ? Number(options.fallback) : 71;
  const chromaFloor = Number.isFinite(Number(options.chromaFloor))
    ? Number(options.chromaFloor) : OBSERVATION_CHROMA_FLOOR;
  const gainPrior = Number.isFinite(Number(options.gainPrior)) ? Number(options.gainPrior) : 4;
  const hueWeight = Number.isFinite(Number(options.hueWeight)) ? Number(options.hueWeight) : 400;
  const chromaWeight = Number.isFinite(Number(options.chromaWeight)) ? Number(options.chromaWeight) : 0.3;
  const palette = getPalette(colors);
  const cleanRgb = sanitizeRgb(rgb);
  if (!palette.length || !cleanRgb) return fallback;

  const obs = labFromLinear(srgbToLinear(cleanRgb[0]), srgbToLinear(cleanRgb[1]), srgbToLinear(cleanRgb[2]));
  const obsChroma = Math.hypot(obs[1], obs[2]);
  const obsHue = Math.atan2(obs[2], obs[1]);
  const obsChromatic = obsChroma >= chromaFloor;

  let bestId = 71;
  let bestD = Infinity;
  for (const p of palette) {
    if (obsChromatic === p.achromatic) continue; // ① 灰/彩硬互斥
    if (p.achromatic) {
      // 灰阶梯子：纯 ΔL*（保留 `0/72/71/15` 的分辨力），再对 a、b 残差加小罚以排除「本来有色」
      const d = (obs[0] - p.lab[0]) ** 2 + 0.15 * (obs[1] ** 2 + obs[2] ** 2);
      if (d < bestD) { bestD = d; bestId = p.id; }
      continue;
    }
    for (const v of p.variants) {
      let dh = obsHue - v.hue;
      while (dh > Math.PI) dh -= 2 * Math.PI;
      while (dh < -Math.PI) dh += 2 * Math.PI;
      const d = chromaWeight * (obs[0] - v.lab[0]) ** 2
        + (obs[1] - v.lab[1]) ** 2 + (obs[2] - v.lab[2]) ** 2
        + hueWeight * dh * dh
        + gainPrior * v.logGain * v.logGain;
      if (d < bestD) { bestD = d; bestId = p.id; }
    }
  }
  if (!Number.isFinite(bestD)) return palette[0].id;
  return bestId;
}

/**
 * 把逐像素的 Lab 观测**解码**成 LDraw 色号：先按单调响应曲线把观测 `L*` 拉回反照率 `L*`，
 * 再在调色板里取最近的候选。
 *
 * 与 `matchLdrawShadingInvariant` 的分工（别混用）：
 *   · 本函数处理的是**逐视角/逐传感器的亮度响应曲线**（非线性、单调、跨整幅照片共享）；
 *   · `matchLdrawShadingInvariant` 处理的是**单像素的乘性照度族**（同一支响应曲线上的一个缩放）。
 *     两者正交，曲线解码之后**仍然**可以再走它（`resolveSurfacePartColor` 就是这么接的）。
 *
 * `knots` 为 `null`（无曲线）时退化为「观测 L* 直接比 L*」，不做任何改动。
 *
 * @param {number[]} rgb       观测 sRGB（0..255）
 * @param {object}   [colors]  LDraw 颜色表
 * @param {Array<[number,number]>|null} [knots] 单调分段线性曲线（`[[obsL, albL], ...]`）
 * @returns {number} LDraw 色号
 */
export function decodeLabWithResponse(rgb, colors = null, knots = null) {
  const clean = sanitizeRgb(rgb);
  const palette = getPalette(colors);
  if (!palette.length || !clean) return 71;
  const obs = labFromLinear(srgbToLinear(clean[0]), srgbToLinear(clean[1]), srgbToLinear(clean[2]));
  const L = knots ? evalResponseCurve(knots, obs[0]) : obs[0];
  const obsChroma = Math.hypot(obs[1], obs[2]);

  // ── 「这条观测有没有可能来自一个无彩色反照率？」──────────────────────────
  // 无彩色反照率在**有色照度**下会被染出色度：逐通道增益 `[0.55,0.8,1.25]`（冷）到
  // `[1.25,1.0,0.62]`（暖）这一档真实照片常见的白平衡偏差，会把 `#15 White` 的观测推到
  // `C* ≈ 22`（实测：`[244,244,244] × [1.22,0.95,0.62] → sRGB(255,239,197) → a*=−1.0, b*=+22.3`）。
  // 因此判「灰 vs 彩」的阈值不能沿用调色板侧的 `ACHROMATIC_CHROMA = 12`，而必须是
  // **灰阶在该色偏上下界内能到达的最大观测色度**。
  //
  // 12 的来历（Phase 6 包 C）是「调色板自身的灰/彩分界」，在那个语境下是对的；但搬到
  // **观测**侧就错了，会把暖光下的白件判成 Dark Tan、把冷光下的灰判成 Blue。
  // 这里把它拆成两个常数：调色板侧仍用 12（`ACHROMATIC_CHROMA`，既有语义不动），
  // 观测侧用 `OBSERVATION_ACHROMATIC_CHROMA`。
  const neutralPlausible = obsChroma < OBSERVATION_ACHROMATIC_CHROMA;

  let bestId = palette[0].id;
  let bestD = Infinity;
  for (const p of palette) {
    // 灰 / 彩不做硬互斥：响应曲线已经吸收了亮度偏差，剩下的距离就是真的像不像。
    // 硬互斥在曲线口径下反而有害——被压暗的 `72` 观测 `a*`/`b*` 恰好为 0，
    // 而 `0` 的调色板本身带一点蓝（`C*≈9`），互斥会把两族人为分开后各自更远。
    // 无彩色候选额外加一项**色度惩罚**：调色板里灰件的 `a*`/`b*` 恒为 0，如果不罚，
    // 一个被暖光染成 `b*=22` 的白件会因为在 (a,b) 上离 `Tan` 更近而被判成 Tan 而不是 White。
    const chromaPenalty = p.achromatic ? NEUTRAL_CHROMA_PENALTY * obsChroma * obsChroma : 0;
    const d = (L - p.lab[0]) ** 2 + (obs[1] - p.lab[1]) ** 2 + (obs[2] - p.lab[2]) ** 2 + chromaPenalty;
    if (d < bestD) { bestD = d; bestId = p.id; }
  }
  // 观测「可能来自无彩色反照率」时，**只在无彩色候选里选**：
  // 色度这么低的观测不该被推给任何彩色候选（哪怕它在 (a,b) 上看起来更近）。
  if (neutralPlausible) {
    let gBest = null;
    let gBestD = Infinity;
    for (const p of palette) {
      if (!p.achromatic) continue;
      const d = (L - p.lab[0]) ** 2 + NEUTRAL_CHROMA_PENALTY * obsChroma * obsChroma;
      if (d < gBestD) { gBestD = d; gBest = p.id; }
    }
    if (gBest != null) return gBest;
  }
  return bestId;
}

/** 单调分段线性曲线求值：`knots` 按 x 升序（且 x 严格递增），两端按斜率外推。 */
export function evalResponseCurve(knots, x) {
  if (!Array.isArray(knots) || knots.length === 0) return x;
  if (knots.length === 1) return knots[0][1] + (x - knots[0][0]);
  if (x <= knots[0][0]) {
    const slope = (knots[1][1] - knots[0][1]) / Math.max(1e-9, knots[1][0] - knots[0][0]);
    return knots[0][1] + (x - knots[0][0]) * Math.max(0, Math.min(8, slope));
  }
  for (let i = 1; i < knots.length; i++) {
    if (x <= knots[i][0]) {
      const [x0, y0] = knots[i - 1];
      const [x1, y1] = knots[i];
      const t = (x - x0) / Math.max(1e-9, x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  const n = knots.length;
  const slope = (knots[n - 1][1] - knots[n - 2][1]) / Math.max(1e-9, knots[n - 1][0] - knots[n - 2][0]);
  return knots[n - 1][1] + (x - knots[n - 1][0]) * Math.max(0, Math.min(8, slope));
}

/** 分位取点（已排序数组上的线性插值分位；`q ∈ [0,1]`）。确定性、无随机。 */
function sortedQuantile(sorted, q) {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = Math.max(0, Math.min(1, q)) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * 由「观测 L* ↔ 反照率 L*」配对样本拟合**单调**分段线性响应曲线。
 *
 * 做法是保序回归的最简版本：把两侧各自排序后按同分位配对（而不是逐点配对），
 * 得到 `knotsN` 个 knot；再把 y 强制单调不减、x 强制严格递增。
 * 为什么按分位配对：配对本身来自 E 步的候选色解码，**个体配对可能是错的**，
 * 但「观测分位 ↔ 反照率分位」在多数样本正确时依然成立——这正是稳健统计里
 * 分位映射对个体噪声免疫的原因。样本不足或退化时返回 `null`（= 不改观测）。
 *
 * @param {Array<[number,number]>} pairs `[obsL, albL]`
 * @param {object} [options] `knotsN`(默认 6)、`minSamples`(默认 40)、`minSpan`(默认 2)
 * @returns {Array<[number,number]>|null}
 */
export function fitMonotoneResponse(pairs, options = {}) {
  const knotsN = Number.isFinite(Number(options.knotsN)) ? Math.max(2, Math.round(Number(options.knotsN))) : 6;
  const minSamples = Number.isFinite(Number(options.minSamples))
    ? Math.max(4, Math.round(Number(options.minSamples))) : 40;
  const minSpan = Number.isFinite(Number(options.minSpan)) ? Number(options.minSpan) : 2;
  const n = Array.isArray(pairs) ? pairs.length : 0;
  if (n < minSamples) return null;
  const obs = new Array(n);
  const alb = new Array(n);
  let valid = 0;
  for (let i = 0; i < n; i++) {
    const o = Number(pairs[i]?.[0]);
    const a = Number(pairs[i]?.[1]);
    if (!Number.isFinite(o) || !Number.isFinite(a)) continue;
    obs[valid] = o; alb[valid] = a; valid++;
  }
  if (valid < minSamples) return null;
  obs.length = valid; alb.length = valid;
  obs.sort((x, y) => x - y);
  alb.sort((x, y) => x - y);
  // 退化保护：观测 L* 的分布几乎不动时，没有可辨识的响应曲线可言（例如纯单色模型）
  if (sortedQuantile(obs, 1) - sortedQuantile(obs, 0) < minSpan) return null;
  const knots = [];
  for (let i = 0; i < knotsN; i++) {
    const q = knotsN === 1 ? 0.5 : i / (knotsN - 1);
    knots.push([sortedQuantile(obs, q), sortedQuantile(alb, q)]);
  }
  // y 单调不减（保序）/ x 严格递增
  let floor = knots[0][1];
  for (const k of knots) { if (k[1] < floor) k[1] = floor; else floor = k[1]; }
  for (let i = 1; i < knots.length; i++) {
    if (!(knots[i][0] > knots[i - 1][0] + 1e-6)) knots[i][0] = knots[i - 1][0] + 1e-3;
  }
  return knots;
}

/**
 * 多视角光度响应曲线的**固定点估计**（Phase 10 包 B 的主入口）。
 *
 * 输入只有观测像素（每项 `{ rgb, w? }`）与调色板；输出一条单调曲线。
 * 迭代结构是标准的 E/M 两步：
 *   E：用当前曲线解码每个样本 → 得到「这条像素最像哪个反照率」；
 *   M：把该反照率的调色板 L* 与像素观测 L* 配对，分位配对 + 保序回归 → 新曲线。
 * 起点是恒等曲线（`decodeLabWithResponse(rgb, colors, null)`），因此**首轮 E 步就是现状行为**，
 * 曲线只会在证据支持时偏离恒等。固定轮数（默认 2）而非「直到收敛」，是为了让输出成为
 * 输入样本**顺序无关、轮数确定**的纯函数——实测 2 轮后 knot 位形已不再变化。
 *
 * 曲线只作用在 `L*` 上：`a*`/`b*` 由色相与色度决定，受亮度响应曲线的影响不是一阶的，
 * 把它们也一起改会让「色号判对但色相判错」的失败模式重新出现（实测反而掉分）。
 *
 * @param {Array<{rgb:number[]}>} samples
 * @param {object} [colors]  LDraw 颜色表
 * @param {object} [options] `iterations`(默认 2)、`knotsN`、`minSamples`、`minSpan`
 * @returns {{ knots:Array<[number,number]>|null, iterations:number, samples:number, identity:boolean }}
 */
export function estimatePhotometricResponse(samples, colors = null, options = {}) {
  const iterations = Number.isFinite(Number(options.iterations))
    ? Math.max(0, Math.round(Number(options.iterations))) : 2;
  const list = Array.isArray(samples) ? samples : [];
  const clean = [];
  for (const s of list) {
    const rgb = sanitizeRgb(s?.rgb);
    if (!rgb) continue;
    clean.push(rgb);
  }
  const result = { knots: null, iterations: 0, samples: clean.length, identity: true };
  if (clean.length === 0) return result;
  const labs = clean.map((rgb) => labFromLinear(srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])));
  const palette = getPalette(colors);
  if (palette.length === 0) return result;
  const findL = (id) => palette.find((p) => p.id === id)?.lab[0] ?? null;

  let knots = null;
  for (let iter = 0; iter < iterations; iter++) {
    const pairs = [];
    for (let i = 0; i < clean.length; i++) {
      const id = decodeLabWithResponse(clean[i], colors, knots);
      const albL = findL(id);
      if (albL == null) continue;
      pairs.push([labs[i][0], albL]);
    }
    const next = fitMonotoneResponse(pairs, options);
    if (!next) break;
    knots = next;
    result.iterations = iter + 1;
  }
  result.knots = knots;
  result.identity = !knots || knots.every((k, i) => Math.abs(k[1] - k[0]) < 0.75
    || (i > 0 && Math.abs((k[1] - knots[i - 1][1]) - (k[0] - knots[i - 1][0])) < 0.75));
  return result;
}

/**
 * 抗离群的加权 Lab 聚合（Phase 6 包 C 的 `resolveSurfacePartColor` 主路径）。
 *
 * ── 为什么不是加权均值 ──────────────────────────────────────────────────────
 * 一个 1×1 圆砖在 320px 的照片上只有几十个有效样本，其中可能有：
 *   · 砖缝暗线（L* 掉 15–25）；
 *   · 镜面高光（L* 涨 10–30、C* 掉一半）；
 *   · 掩膜边缘混入背景（任意方向，通常极亮或极暗）。
 * 加权均值对这些**无界**离群样本没有抵抗力（一个 3σ 样本就能拖偏 10 个样本的均值），
 * 而中位数对「<50% 污染」天然免疫。因此：
 *
 *   ① **加权中位数**（按 `facing` 权重），逐通道独立取；
 *   ② **加权 MAD 离群拒绝**：以中位数为中心，`MAD = weightedMedian(|x - med|)`，
 *      保留 `|L* - medL| <= k·1.4826·MAD` 的样本（1.4826 是 MAD → σ 的一致性常数）；
 *      `a`、`b` 分量用同一判据（它们是可辨识色相的主要载体，边缘混色也污染它们）；
 *   ③ **保底**：拒绝后保留样本少于 `minKept` 时退回全样本中位数——绝不因为净化而丢证据。
 *
 * 全过程无随机、无 I/O；同分时按样本下标靠前者优先，保证逐位确定性。
 *
 * @param {Array<{rgb:number[],w:number}>} samples
 * @param {object} [options] `outlierK`(默认 3)、`outlierMinSamples`(默认 3)、`minKept`(默认 2)
 * @returns {{ lab:number[], rejected:number, kept:Uint8Array|null, median:number[] }}
 */
export function robustAggregateLab(samples, options = {}) {
  const outlierK = Number.isFinite(Number(options.outlierK)) ? Number(options.outlierK) : 3;
  const minSamples = Number.isFinite(Number(options.outlierMinSamples))
    ? Math.max(1, Number(options.outlierMinSamples)) : 3;
  const minKept = Number.isFinite(Number(options.minKept)) ? Math.max(1, Number(options.minKept)) : 2;
  const n = Array.isArray(samples) ? samples.length : 0;
  if (n === 0) return { lab: [0, 0, 0], rejected: 0, kept: null, median: [0, 0, 0] };

  const labs = new Array(n);
  const weights = new Array(n);
  const validMask = new Uint8Array(n);
  let validCount = 0;
  for (let i = 0; i < n; i++) {
    const clean = sanitizeRgb(samples[i]?.rgb);
    if (!clean) {
      labs[i] = [0, 0, 0];
      weights[i] = 0;
      continue;
    }
    validMask[i] = 1;
    validCount++;
    labs[i] = srgbToLab(clean[0], clean[1], clean[2]);
    const rawW = Number(samples[i]?.w);
    weights[i] = (Number.isFinite(rawW) && rawW > 0) ? rawW : 1e-6;
  }
  if (validCount === 0) {
    return { lab: [0, 0, 0], rejected: n, kept: new Uint8Array(n), median: [0, 0, 0] };
  }
  const invalidCount = n - validCount;

  const weightedMedian = (values, ws, mask = null) => {
    const idx = [];
    for (let i = 0; i < values.length; i++) {
      if (mask && mask[i] === 0) continue;
      idx.push(i);
    }
    if (idx.length === 0) return 0;
    idx.sort((i, j) => (values[i] - values[j]) || (i - j)); // 同值按下标，确定性
    let total = 0;
    for (const i of idx) total += ws[i];
    const half = total / 2;
    let acc = 0;
    for (const i of idx) {
      acc += ws[i];
      if (acc >= half) return values[i];
    }
    return values[idx[idx.length - 1]];
  };

  const median = [0, 1, 2].map((ch) => weightedMedian(labs.map((l) => l[ch]), weights, validMask));

  // 样本不足或本就同色：不必做离群拒绝（也避免把「真实的双色交界」当噪声修剪）
  if (validCount < Math.max(minSamples, 3)) {
    return { lab: median, rejected: invalidCount, kept: invalidCount > 0 ? validMask : null, median };
  }

  const deviations = labs.map((l, i) => (validMask[i] ? Math.hypot(l[0] - median[0], l[1] - median[1], l[2] - median[2]) : Infinity));
  const mad = weightedMedian(deviations, weights, validMask);
  const sigma = 1.4826 * mad;
  if (!(sigma > 1e-6)) return { lab: median, rejected: invalidCount, kept: invalidCount > 0 ? validMask : null, median };

  const cutoff = outlierK * sigma;
  const kept = new Uint8Array(validMask);
  let keptCount = 0;
  for (let i = 0; i < n; i++) {
    if (!validMask[i]) continue;
    if (deviations[i] > cutoff) kept[i] = 0;
    else keptCount++;
  }
  if (keptCount < minKept) return { lab: median, rejected: invalidCount, kept: invalidCount > 0 ? validMask : null, median };

  const lab = [0, 1, 2].map((ch) => weightedMedian(labs.map((l) => l[ch]), weights, kept));
  return { lab, rejected: n - keptCount, kept, median };
}

/** sRGB → CIELAB（D65）。与 `visual-hull.js` / `sample-color.js` 同一套常量。 */
export function srgbToLab(r, g, b) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lr = lin(r), lg = lin(g), lb = lin(b);
  const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
  const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
  const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const fx = f(X), fy = f(Y), fz = f(Z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function hexToRgbTriplet(hex) {
  const clean = String(hex || '').replace('#', '');
  if (clean.length !== 6) return null;
  const n = parseInt(clean, 16);
  if (!Number.isFinite(n)) return null;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 取出放置件覆盖的体素格集合。
 *
 * 优先用**精确多盒**（`partBoxes` 的结果），而不是 `size × rot` 换算出的整块盒：
 *  · 斜面/支架/拱门/凹形件的实心部分远小于其外形盒，整盒会把邻件体素算进来；
 *  · 但 `partBoxes` 的盒是**世界坐标半开区间**且可能是小数（`snot` 件外挑 0.2 格），
 *    所以取整策略必须保守：向内取整（`ceil` 起点 / `floor` 终点），宁可少算一格。
 * 没有盒信息时退回 `[x0, x0+w) × [y0, y0+h) × [z0, z0+d)`。
 */
export function collectPartCells(voxelGrid, placement, boxes = null) {
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const cells = [];
  const pushBox = (bx0, bx1, by0, by1, bz0, bz1) => {
    const x0 = Math.max(0, Math.ceil(bx0 - 1e-6));
    const x1 = Math.min(X, Math.floor(bx1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(by0 - 1e-6));
    const y1 = Math.min(Y, Math.floor(by1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(bz0 - 1e-6));
    const z1 = Math.min(Z, Math.floor(bz1 + 1e-6));
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) cells.push([x, y, z]);
      }
    }
  };
  if (Array.isArray(boxes) && boxes.length > 0) {
    for (const b of boxes) {
      const bx0 = b.x0 ?? b[0];
      const bx1 = b.x1 ?? b[1];
      const by0 = b.y0 ?? b[2];
      const by1 = b.y1 ?? b[3];
      const bz0 = b.z0 ?? b[4];
      const bz1 = b.z1 ?? b[5];
      if (![bx0, bx1, by0, by1, bz0, bz1].every((v) => Number.isFinite(v))) continue;
      pushBox(bx0, bx1, by0, by1, bz0, bz1);
    }
  } else {
    const at = placement.at || [0, 0, 0];
    const [w, d, h] = placement.footprint || [1, 1, 1];
    pushBox(at[0], at[0] + w, at[1], at[1] + h, at[2], at[2] + d);
  }
  return cells;
}

const inBounds = (g, x, y, z) => x >= 0 && x < g.xStuds && y >= 0 && y < g.yPlates && z >= 0 && z < g.zStuds;
const occupied = (g, x, y, z) => (inBounds(g, x, y, z) ? (g.data[(y * g.zStuds + z) * g.xStuds + x] ? 1 : 0) : 0);

/**
 * 像素是否落在掩膜**内部**（离前景边界至少 `ring` 格，4 邻域判据）。
 *
 * 为什么需要它：掩膜边界那一圈像素是「零件与该视角背景」的抗锯齿混合，取到的颜色既不是
 * 零件的反照率、也不是背景色。实测（`mecha` BOM，逐件逐视角采样）掩膜边界像素只占 3.2%
 * 的样本，但命中率是 **0%**（内部像素 7.6%）——它们是纯噪声，且**系统性**偏向更亮的方向
 * （背景比零件亮），于是把灰阶件整体往 `71`/`15` 推。内缩一圈即可把这批样本挡掉。
 *
 * 掩膜缺失（`mask == null`）时一律视为内部：那是「整幅图都是前景」的调用口径。
 */
function maskInterior(mask, w, h, x, y, ring = 1) {
  if (!mask || ring <= 0) return true;
  for (let k = 1; k <= ring; k++) {
    if (!(x - k >= 0 && x + k < w && y - k >= 0 && y + k < h)) return false;
    if (!(mask[y * w + (x - k)] > 0)) return false;
    if (!(mask[y * w + (x + k)] > 0)) return false;
    if (!(mask[(y - k) * w + x] > 0)) return false;
    if (!(mask[(y + k) * w + x] > 0)) return false;
  }
  return true;
}

/**
 * 一组体内体素的**外露面**列表。面朝向该件外部（6 邻域为空）即为外露。
 *
 * `excludeGroundFaces` 默认 `true`：贴地的那个面在**没有底视照片**时采到的只是桌面反光/
 * 阴影，必须挡掉。但判据不能是硬编码的「`y === 0` 且朝下」——灯笼 GT 恰好有 `el=-90` 的
 * 正对底拍（`lantern_gt_base_ortho`），那样会让整个底板层一个样本都取不到（实测底视贡献
 * 从 0 变成正常值就是这条造成的）。
 * 调用方应通过 `hasDownwardView` 告诉本函数「这批相机里有没有真的朝下看的」：
 *   · 有 → 底面是真观测，保留；
 *   · 没有 → 底面不可观测，剔除。
 */
export function exposedFaces(voxelGrid, cells, opts = {}) {
  const excludeGroundFaces = opts.excludeGroundFaces !== false;
  const hasDownwardView = opts.hasDownwardView === true;
  const dropGround = excludeGroundFaces && !hasDownwardView;
  const ownSet = opts.ownSet || null;
  const faces = [];
  for (const [x, y, z] of cells) {
    if (!occupied(voxelGrid, x, y, z)) continue;
    for (const n of FACE_NORMALS) {
      if (dropGround && n[1] === -1 && y === 0) continue; // 无底视相机时，贴地面不可观测
      const nx = x + n[0], ny = y + n[1], nz = z + n[2];
      // 同件内部的相邻格不算外露（多盒件可能有两格在盒外沿相邻）
      if (ownSet && ownSet.has(`${nx},${ny},${nz}`) && occupied(voxelGrid, nx, ny, nz)) continue;
      if (!occupied(voxelGrid, nx, ny, nz)) faces.push({ x, y, z, normal: n });
    }
  }
  return faces;
}

/** 这组视图里是否存在真的朝下看的相机（`el` 足够负，能看到底面）。 */
export function hasDownwardCamera(views) {
  return Array.isArray(views) && views.some((v) => Number.isFinite(Number(v?.el)) && Number(v.el) <= -60);
}

function cellKeySet(cells) {
  if (!cells || cells.length < 32) return null;
  const s = new Set();
  for (const [x, y, z] of cells) s.add(`${x},${y},${z}`);
  return s;
}

/**
 * 沿 `dir` 从 `(x+0.5, (y+0.5)*PLATE, z+0.5)` 步进，看是否在到达边界前撞到别的体素。
 * 返回 `true` = 可见（一路出界），`false` = 被遮挡。
 *
 * 步长 0.5 格：比 Pass 2 的 `0.5` 更细不划算（采样面本身已带 `facing` 权重），
 * 比 1 格粗会漏掉 1 格厚的挡板——小件串色的**正是**这种 1 格厚邻件。
 */
export function faceVisible(voxelGrid, x, y, z, normal, ownSet = null) {
  const ox = x + 0.5;
  const oy = (y + 0.5) * PLATE;
  const oz = z + 0.5;
  const step = 0.45;
  const maxSteps = Math.ceil((voxelGrid.xStuds + voxelGrid.yPlates + voxelGrid.zStuds) * 3);
  for (let k = 1; k <= maxSteps; k++) {
    const px = ox + normal[0] * step * k;
    const py = oy + (normal[1] * step * k) * PLATE;
    const pz = oz + normal[2] * step * k;
    const jx = Math.floor(px);
    const jy = Math.floor(py / PLATE);
    const jz = Math.floor(pz);
    if (!inBounds(voxelGrid, jx, jy, jz)) return true;
    if (jx === x && jy === y && jz === z) continue;
    if (!occupied(voxelGrid, jx, jy, jz)) continue;
    if (ownSet && ownSet.has(`${jx},${jy},${jz}`)) continue;
    return false;
  }
  return true;
}

/**
 * 对单个放置件按「外露表面 + 逐视角可见性」取样颜色。
 *
 * @param {object} voxelGrid  雕刻体素（可带不可枚举的 `colorViews` / `projectVoxelToView`）
 * @param {object} placement  `{ at:[x,y,z], footprint:[w,d,h], color }`
 * @param {object} [options]
 * @param {Array}  [options.boxes]           精确多盒（世界坐标，`partBoxes` 的返回）
 * @param {object} [options.colors]          LDraw 颜色表（映射用）
 * @param {number} [options.fallbackColor]   无任何证据时的兜底色（通常为课程/整件多数票色）
 * @param {number} [options.minEvidence=1]   至少需要多少张（加权前的）采样点才认这份证据
 * @param {number} [options.luminanceWeight=1] 匹配 LDraw 时 L 通道的权重（1 = 原口径）
 * @returns {{ color:number, evidence:number, samples:number, source:string, confidence:number }}
 *   `source`：`"views"` = 用了逐视角投影；`"grid"` = 退回网格自带 `colors`；`"fallback"` = 无证据。
 */
export function resolveSurfacePartColor(voxelGrid, placement, options = {}) {
  const fallbackColor = Number.isFinite(Number(options.fallbackColor))
    ? Number(options.fallbackColor)
    : Number.isFinite(Number(placement?.color)) ? Number(placement.color) : 71;
  const minEvidence = Number.isFinite(Number(options.minEvidence)) ? Math.max(1, Number(options.minEvidence)) : 1;
  const luminanceWeight = Number.isFinite(Number(options.luminanceWeight)) ? Number(options.luminanceWeight) : 1;
  const cells = collectPartCells(voxelGrid, placement, options.boxes ?? null);
  if (cells.length === 0) {
    return { color: fallbackColor, evidence: 0, samples: 0, source: 'fallback', confidence: 0 };
  }
  const ownSet = cellKeySet(cells);
  const faces = exposedFaces(voxelGrid, cells, { ownSet });
  if (faces.length === 0) {
    return { color: fallbackColor, evidence: 0, samples: 0, source: 'fallback', confidence: 0 };
  }

  const views = Array.isArray(voxelGrid.colorViews) ? voxelGrid.colorViews.filter((v) => v && v.colorImg) : [];
  const project = typeof voxelGrid.projectVoxelToView === 'function' ? voxelGrid.projectVoxelToView : null;

  // ── Phase 10 包 B：光度响应曲线（可选前置）──────────────────────────────
  // 曲线由调用方在**全模型**范围估计一次（`estimatePhotoResponse` 聚合全部件的采样），
  // 而不是逐件各估一条：单件的样本只有几十个、且大多来自同一色块，估出来的曲线会把
  // 「这件恰好是什么色」当成照度响应，反而把人造偏差放大。缺省 `null` = 完全不动。
  const response = Array.isArray(options.photometricResponse) && options.photometricResponse.length > 0
    ? options.photometricResponse
    : null;
  // 采样窗口半径（像素）：0 = 旧行为（单像素）。默认 1（3×3 盒式平滑），见循环内注释。
  const aperture = Number.isFinite(Number(options.sampleAperture))
    ? Math.max(0, Math.min(4, Math.round(Number(options.sampleAperture)))) : 1;
  // 掩膜内缩圈数：判「这个像素离外壳只有几格」。默认 1 = 4 邻域全在前景内。
  const erode = Number.isFinite(Number(options.maskInterior))
    ? Math.max(0, Math.min(4, Math.round(Number(options.maskInterior)))) : 1;
  // 逐像素判色：有曲线走 `decodeLabWithResponse`（先反解亮度轴再比 Lab），没有曲线保持
  // Phase 6 包 C 的 `matchLdrawShadingInvariant`——后者是全库既有契约，不能动。
  const mapPixel = (rgb) => (response
    ? decodeLabWithResponse(rgb, options.colors, response)
    : matchLdrawShadingInvariant(rgb, options.colors, options));

  // ── 有视图且能投影：逐视角投票（主路径）──────────────────────────────────
  if (views.length > 0 && project) {
    const samplesRgb = [];   // { rgb, w } —— 供抗离群聚合用
    const perPixelIds = [];  // { id, w }
    let samples = 0;
    for (const v of views) {
      const dir = v.cam?.dir;
      if (!Array.isArray(dir)) continue;
      const dLen = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      const nd = [dir[0] / dLen, dir[1] / dLen, dir[2] / dLen];
      for (const f of faces) {
        // `cam.dir` 是**从场景指向相机**的方向（`getCameraProjection`：az=0 时 dir=[0,sin(el),cos(el)]，
        // 正对 +z 的正面相机 → +z）。因此面法线与它同号即为「正对镜头」。
        // 早期写成 `facing = -(normal·dir)`（把 dir 当视线方向）会把每个件都采到背面，
        // 这是「外露面取样后颜色反而变差」的真正原因——不是权重问题，是朝向符号反了。
        const facing = f.normal[0] * nd[0] + f.normal[1] * nd[1] + f.normal[2] * nd[2];
        if (facing <= 0.05) continue;                     // 背面朝向：这张照片看不到这个面
        if (!faceVisible(voxelGrid, f.x, f.y, f.z, f.normal, ownSet)) continue;
        // 采样点：面中心沿法线外移 0.25 格（避开来面自身的深度），再按 `aperture` 取一个
        // (2a+1)×(2a+1) 的像平面窗口。**为什么要窗口而不是单像素**：一个零件外露面
        // 投影下来常常只有 3–10 个像素（实测 6 变体的证据量 p50 = 3），单像素的观测噪声
        // （抗锯齿、砖缝暗线、镜面高光）直接进投票；而对同一面邻域取窗口，等于对该面的
        // 真实着色做了一次盒式平滑，等效证据量放大 9 倍，且**不会跨到别的零件**——
        // 实测跨件污染由「掩膜内缩」挡住（见 `erode`），不是靠窗口大小。
        const vx = f.x + 0.5 + f.normal[0] * 0.25;
        const vy = (f.y + 0.5) * PLATE + f.normal[1] * 0.25 * PLATE;
        const vz = f.z + 0.5 + f.normal[2] * 0.25;
        const [cx, cy] = project(vx, vy, vz, v);
        if (!(cx >= 0 && cx < v.w && cy >= 0 && cy < v.h)) continue;
        const stride = v.colorImg.length === v.w * v.h * 4 ? 4 : 3;
        const span = aperture | 0;
        const boxW = (2 * span + 1) ** 2;
        for (let dy = -span; dy <= span; dy++) {
          for (let dx = -span; dx <= span; dx++) {
            const px = cx + dx, py = cy + dy;
            if (!(px >= 0 && px < v.w && py >= 0 && py < v.h)) continue;
            if (v.mask && !(v.mask[py * v.w + px] > 0)) continue;  // 背景像素不是零件颜色
            if (erode > 0 && !maskInterior(v.mask, v.w, v.h, px, py, erode)) continue; // 抗掩膜边缘渗色
            const cIdx = (py * v.w + px) * stride;
            const a = stride === 4 ? v.colorImg[cIdx + 3] : 255;
            if (a <= 0) continue;
            const r = v.colorImg[cIdx], g = v.colorImg[cIdx + 1], b = v.colorImg[cIdx + 2];
            const w = facing / boxW;
            samplesRgb.push({ rgb: [r, g, b], w });
            samples++;
            // 逐像素映射：默认用**照度不变匹配**（同一件在不同视角下被压暗的程度不同，用绝对
            // Lab 距离会把背光面的像素投到「更暗的同色系」上，再把整件的众数拉过去）；
            // 有光度响应曲线时改用 `decodeLabWithResponse`，先把观测亮度轴反解回反照率再比。
            // 见 `matchLdrawShadingInvariant` / `estimatePhotometricResponse` 与
            // `test/phase6-surface-color-v2.test.mjs` / `test/phase10-surface-color-fidelity.test.mjs`。
            perPixelIds.push({ id: mapPixel([r, g, b]), w });
          }
        }
      }
    }
    if (samples >= minEvidence) {
      // ── Phase 6 包 C：抗离群聚合 ─────────────────────────────────────────
      // 不再用「全样本加权均值」：砖缝暗线、镜面高光、掩膜边缘的背景混入都会把均值拖偏，
      // 小件（1×1 / 圆砖 / 斜面）只有几个像素时尤其致命。改成：
      //   ① 按权重取**加权中位数 Lab**（对 20–30% 的离群样本天然免疫）；
      //   ② 离群拒绝：以加权中位数为中心，用**加权 MAD** 估计离散度，
      //      剔除 `|ΔLab| > k·1.4826·MAD` 的极端照度样本（阴影/高光），再复核样本数；
      //   ③ 保底：拒绝后样本不足 `minKept`，退回全样本中位数（绝不因为净化而没证据）。
      //
      // **置信度仍然按全样本计**（`modeW / totalAll`），不按「净化后」的样本计：
      // 置信度回答的是「这份观测本身有多无歧义」，不是「我的聚合有多稳健」。
      // 反例正是 `S4A.8` 的那张一半红一半蓝的照片：MAD 会判掉其中一族，若置信度也跟着
      // 归一化到净化后的样本，就会得到 conf=1，于是 `minConfidence` 门禁被架空——
      // 「无歧义才改色」的契约当场失效。颜色（分子）用净化后的众数，置信度（分母）用全样本。
      const agg = robustAggregateLab(samplesRgb, options);
      const meanLab = agg.lab;
      const nearest = nearestLdrawByLab(meanLab, options.colors, luminanceWeight);
      const colorVotes = new Map();
      for (const vote of perPixelIds) {
        colorVotes.set(vote.id, (colorVotes.get(vote.id) || 0) + vote.w);
      }
      // 分子：只在**未被判为离群**的样本上取众数，但要求该众数确实存在净化后的支持；
      // 若净化把所有票都判掉（极罕见），退回全样本众数，绝不产出「零证据的颜色」。
      const keptVotes = new Map();
      for (let i = 0; i < perPixelIds.length; i++) {
        if (agg.kept && agg.kept[i] === 0) continue;
        const vote = perPixelIds[i];
        keptVotes.set(vote.id, (keptVotes.get(vote.id) || 0) + vote.w);
      }
      const pool = keptVotes.size > 0 ? keptVotes : colorVotes;
      let modeId = nearest;
      let modeW = -1;
      for (const [id, w] of pool.entries()) {
        if (w > modeW || (w === modeW && id < modeId)) { modeW = w; modeId = id; }
      }
      const total = [...colorVotes.values()].reduce((s, v) => s + v, 0) || 1;
      return {
        color: modeId,
        evidence: samples,
        samples,
        source: 'views',
        confidence: +(Math.max(0, modeW) / total).toFixed(4),
        meanLab,
        nearestByLab: nearest,
        rejected: agg.rejected,
      };
    }
    // 有视图但一张有效采样都没有（全被遮挡 / 全部投到背景）：**不要**悄悄退回整盒多数票，
    // 先试网格自带 colors（下面），最后才 fallback。
  }

  // ── 降级：网格自带 colors（外露面投票，不再做逐视角可见性）──────────────────
  const counts = new Map();
  for (const f of faces) {
    const c = voxelGrid.colors ? voxelGrid.colors[(f.y * voxelGrid.zStuds + f.z) * voxelGrid.xStuds + f.x] : -1;
    if (c >= 0) counts.set(c, (counts.get(c) || 0) + 1);
  }
  if (counts.size > 0) {
    let best = fallbackColor, bestN = 0, total = 0;
    for (const [c, n] of counts.entries()) {
      total += n;
      if (n > bestN || (n === bestN && c === fallbackColor)) { bestN = n; best = c; }
    }
    return {
      color: best,
      evidence: total,
      samples: total,
      source: 'grid',
      confidence: +(bestN / Math.max(1, total)).toFixed(4),
    };
  }
  return { color: fallbackColor, evidence: faces.length, samples: 0, source: 'fallback', confidence: 0 };
}

/**
 * 在 LDraw 颜色表里找与给定 Lab 最近的色号（`luminanceWeight` 可压低 L 通道，抗照度偏差）。
 */
export function nearestLdrawByLab(meanLab, colors = null, luminanceWeight = 1) {
  if (!Array.isArray(meanLab)) return 71;
  const list = colors || getDefaultColors();
  const wl = Number.isFinite(Number(luminanceWeight)) ? Number(luminanceWeight) : 1;
  let bestId = 71;
  let bestD = Infinity;
  for (const [id, entry] of Object.entries(list || {})) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || !entry || typeof entry !== 'object') continue;
    if (entry.alpha != null && Number(entry.alpha) < 1) continue; // 透明件不参与表面色匹配
    const rgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgbTriplet(entry.hex);
    if (!rgb) continue;
    const [L, a, b] = srgbToLab(rgb[0], rgb[1], rgb[2]);
    const d2 = wl * wl * (meanLab[0] - L) ** 2 + (meanLab[1] - a) ** 2 + (meanLab[2] - b) ** 2;
    if (d2 < bestD) { bestD = d2; bestId = numId; }
  }
  return bestId;
}

/** 单像素 sRGB → 最近 LDraw 色号（与 `visual-hull.js` 的 `mapRgbToLdrawColor` 同口径）。 */
export function nearestLdrawForRgb(r, g, b, colors = null, luminanceWeight = 1) {
  return nearestLdrawByLab(srgbToLab(r, g, b), colors, luminanceWeight);
}

const NEIGHBORS_6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

/**
 * 体素颜色缓冲区去斑（Phase 4A 的核心步骤）。
 *
 * ── 判据 ──────────────────────────────────────────────────────────────────
 * 只改**孤立单格**：某占据体素，其 6 邻域里**连一个同色的邻格都没有**（`ownCount === 0`），
 * 而邻域里存在某个色至少有 `minNeighborAgreement` 个邻格支持 → 改判为该色。
 *
 * 为什么这条规则是**结构性安全**的：
 *   · 真实色块边界两侧的色块都是成片的，边界格在邻域里必然能找到 ≥1 个自己的同色格，
 *     因此 `ownCount === 0` 这个前置条件把真实边界整个排除在外；
 *   · 反过来，Pass 2 的可见性投票噪声（半格遮挡、边缘混色、镜面高光）恰恰表现为
 *     「一格一个色、四周全是别的色」的散点，正是这条规则的目标。
 *   · `minNeighborAgreement` 默认 3：至少 3 个邻格一致才算「有方向的多数」，
 *     避免 2-2 平票时凭 `id` 大小瞎猜。
 *
 * ── Phase 11 包 B：**自身像素自证闸门**（`selfEvidenceK`）─────────────────────
 * 上面那条规则只数邻域票，**完全不看这一格自己的像素**。一旦模型的几何与真实件错开
 * 1–2 格（`eval-gt` 实测件位姿中位误差就是 1.5–2 格），「孤立的单格」就可能本来是对的：
 * 它四周的邻格全都属于**隔壁件**，于是邻域票会把一个正确标注改成一个错的。
 *
 * 实测（六变体 + `60239`，`main@02b4912c`，本包改动前）：
 *   · `mecha` 无 BOM：去斑改 5 格、`Part+Color` **0.0876 → 0.0730（−0.0146）**；
 *   · `lantern` 有 BOM：改 15 格、`0.2841 → 0.2955`（+0.0114，确有收益）；
 *   · `lantern` 无 BOM / `cottage` / `60239`：改 0–9 格，分数不变。
 * 也就是说这条规则**两边都有账**，不能无条件生效也不能整个删掉。
 *
 * 区别它们的是一个纯观测信号：**这一格自己的观测像素更支持哪个色号？**
 *   · 若自身像素明确支持**当前**色号（`d(obs, cur) · K < d(obs, next)`），说明当前标注有
 *     自己的像素作证，邻域票只是隔壁件的颜色 → **否决**；
 *   · 若自身像素也支持邻域票（或这一格根本没有 `rgbColors`，无从自证）→ 照旧改。
 * `selfEvidenceK` 就是这个比值门槛：`Infinity`（缺省）= 旧行为逐位不变，
 * 生产路径在 `visual-hull.js` 里传 `2`（「自身像素支持当前色号的把握至少是支持新色号的
 * 2 倍」才否决）。实测这一条把 `mecha` 无 BOM 从 0.0730 拉回 **0.0876**，同时保住
 * `lantern` 有 BOM 的 +0.0114 不变——即两边都留住了。
 *
 * 只读 `voxelGrid.colors`，只写返回的新 `Int16Array`；不动占据 `data`，因此
 * 几何、span、结构审计、BOM 守恒全部不受影响。不可枚举的 `colorViews` /
 * `projectVoxelToView` 会原样带到新网格上（下游表面取样仍然可用）。
 *
 * @returns {{ grid:object, changedVoxels:number, vetoedVoxels:number, before:Int16Array }}
 */
export function regularizeColorBuffer(voxelGrid, options = {}) {
  const minNeighborAgreement = Number.isFinite(Number(options.minNeighborAgreement))
    ? Math.max(1, Math.round(Number(options.minNeighborAgreement)))
    : 3;
  // 自证闸门：缺省 `Infinity` = 从不否决（Phase 4A 的旧语义逐位不变）。
  const selfEvidenceK = Number.isFinite(Number(options.selfEvidenceK))
    ? Math.max(0, Number(options.selfEvidenceK)) : Infinity;
  const hasRgb = Boolean(voxelGrid.rgbColors);
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const occ = (x, y, z) => (x >= 0 && x < X && y >= 0 && y < Y && z >= 0 && z < Z
    ? voxelGrid.data[(y * Z + z) * X + x]
    : 0);

  const before = Int16Array.from(voxelGrid.colors);
  const colors = Int16Array.from(voxelGrid.colors);
  let changedVoxels = 0;
  let vetoedVoxels = 0;
  // 调色板 Lab 惰性缓存：只有闸门真的开启且这一格有 rgb 时才用得上。
  let labCache = null;
  const labOf = (id) => {
    if (!labCache) labCache = new Map();
    if (labCache.has(id)) return labCache.get(id);
    const entry = (options.colors || getDefaultColors())[String(id)];
    let lab = null;
    if (entry && typeof entry === 'object') {
      const rgb = Array.isArray(entry.rgb) ? entry.rgb : hexToRgbTriplet(entry.hex);
      if (rgb) lab = srgbToLab(rgb[0], rgb[1], rgb[2]);
    }
    labCache.set(id, lab);
    return lab;
  };
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        const i = (y * Z + z) * X + x;
        if (!occ(x, y, z)) continue;
        const cur = before[i];
        if (cur < 0) continue;
        const counts = new Map();
        for (const [dx, dy, dz] of NEIGHBORS_6) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          if (!occ(nx, ny, nz)) continue;
          const nc = before[(ny * Z + nz) * X + nx];
          if (nc >= 0) counts.set(nc, (counts.get(nc) || 0) + 1);
        }
        // 前置条件：自己一个同色邻格都没有（真实色块的边界格不会满足这一条）
        if ((counts.get(cur) || 0) > 0) continue;
        let bestId = null;
        let bestN = 0;
        for (const [c, n] of counts.entries()) {
          if (n > bestN || (n === bestN && bestId != null && c < bestId)) { bestN = n; bestId = c; }
        }
        if (!(bestId != null && bestId !== cur && bestN >= minNeighborAgreement)) continue;
        // 自证闸门：这一格自己的像素明确支持当前色号时否决邻域票。
        // 没有 `rgbColors`（无从自证）时**退回旧行为**——不许用「我没有证据」当否决理由，
        // 那会把去斑在无颜色缓冲的网格上整条关死（实测会丢掉 `lantern` 有 BOM 的 +0.0114）。
        if (Number.isFinite(selfEvidenceK) && hasRgb) {
          const packed = voxelGrid.rgbColors[i];
          const obs = packed >= 0
            ? srgbToLab((packed >> 16) & 255, (packed >> 8) & 255, packed & 255)
            : null;
          const labCur = obs ? labOf(cur) : null;
          const labNext = obs ? labOf(bestId) : null;
          if (obs && labCur && labNext) {
            const dCur = (obs[0] - labCur[0]) ** 2 + (obs[1] - labCur[1]) ** 2 + (obs[2] - labCur[2]) ** 2;
            const dNext = (obs[0] - labNext[0]) ** 2 + (obs[1] - labNext[1]) ** 2 + (obs[2] - labNext[2]) ** 2;
            if (dCur * selfEvidenceK < dNext) { vetoedVoxels++; continue; }
          }
        }
        colors[i] = bestId;
        changedVoxels++;
      }
    }
  }

  // 新网格与原网格共享占据 `data`（只读），颜色用去斑后的副本；
  // 不可枚举的 `colorViews` / `projectVoxelToView` 必须原样带过去，否则下游表面取样会失去相机。
  const grid = Object.assign(Object.create(Object.getPrototypeOf(voxelGrid)), voxelGrid, { colors });
  for (const key of ['colorViews', 'projectVoxelToView']) {
    const desc = Object.getOwnPropertyDescriptor(voxelGrid, key);
    if (desc) Object.defineProperty(grid, key, desc);
  }
  return { grid, changedVoxels, vetoedVoxels, before };
}

/**
 * 用光度响应曲线**重判体素颜色缓冲区**（Phase 10 包 B 的第二处接入点）。
 *
 * ── 为什么必须重判缓冲区，而不只是改逐件取样 ─────────────────────────────
 * `part-accurate-fitter.js` 的 `resolveColor` 是**整件表层加权多数票**，数据源就是
 * `voxelGrid.colors`。Pass 2 写进缓冲区的色号来自未标定的 `mapRgbToLdrawColor`
 * （绝对 Lab 欧氏距离），因此「被整体拉亮一级的灰」在缓冲区里已经是错的——
 * 下游无论怎么取样，都只能在错的色号之间投票。逐件取样能救的件有限（实测六变体
 * 只有 `cottage plain` 一件受益），真正的瓶颈在入口判色。
 *
 * ── 为什么只改**灰阶之间**的重判 ────────────────────────────────────────
 * 实测（六变体，Phase 10 B）：不设限地重判会让 842 格体素改号，净 +0.0093 但**两处回归**
 * （`lantern plain −0.0135`、`mecha BOM −0.0119`）——彩色块的重判在冷/暖照度下会跨色系，
 * 把「红 → 深红」这种真差异抹平。限制在「旧色与新色**都是无彩色候选**」时：
 * 371 格改号、**零回归**、均值 +0.0113（`cottage plain 0.3733 → 0.4267`、
 * `mecha plain 0.073 → 0.0876`）。这与第 10 包 B 的诊断一致：真实照片里最系统、最可修的
 * 偏差正是**灰阶梯子 `0/72/71/15` 被亮度响应整体平移**，而彩色件的偏差更多来自色度衰减
 * （那是调色板/传感器的固有问题，不是单调亮度曲线能解的）。
 *
 * 约束与 `regularizeColorBuffer` 相同：只写新的 `Int16Array`，不动占据 `data`，
 * 不可枚举的 `colorViews` / `projectVoxelToView` 原样带出。
 *
 * @param {object} voxelGrid
 * @param {Array<[number,number]>|null} knots  光度响应曲线（`null` / 空 = 不动）
 * @param {object} [options] `colors`、`achromaticOnly`（默认 true）、`maxDeltaL`（默认不设限）
 * @returns {{ grid:object, changedVoxels:number, considered:number }|null}
 */
export function recalibrateColorBuffer(voxelGrid, knots, options = {}) {
  if (!Array.isArray(knots) || knots.length === 0) return null;
  if (!voxelGrid?.colors || !voxelGrid.rgbColors) return null;
  const palette = getPalette(options.colors);
  if (palette.length === 0) return null;
  const achromaticOnly = options.achromaticOnly !== false;
  const achromatic = new Set(palette.filter((p) => p.achromatic).map((p) => p.id));
  const colors = Int16Array.from(voxelGrid.colors);
  let changedVoxels = 0;
  let considered = 0;
  for (let i = 0; i < colors.length; i++) {
    if (!voxelGrid.data[i]) continue;
    const current = colors[i];
    if (!(current >= 0)) continue;
    const packed = voxelGrid.rgbColors[i];
    if (!(packed >= 0)) continue;
    considered++;
    const next = decodeLabWithResponse(
      [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255],
      options.colors, knots,
    );
    if (next === current) continue;
    // 只允许「灰阶 ↔ 灰阶」的修正：彩/灰互跳与彩色互跳都会在冷暖照度下丢真差异
    if (achromaticOnly && !(achromatic.has(current) && achromatic.has(next))) continue;
    colors[i] = next;
    changedVoxels++;
  }
  // 一格都没得重算（没有 rgbColors / 没有占据 / 全部未标定色号）：返回 null，
  // 「没有可重判的输入」不该被读成「重判过了、并且什么都没改」。
  if (considered === 0) return null;
  const grid = Object.assign(Object.create(Object.getPrototypeOf(voxelGrid)), voxelGrid, { colors });
  for (const key of ['colorViews', 'projectVoxelToView']) {
    const desc = Object.getOwnPropertyDescriptor(voxelGrid, key);
    if (desc) Object.defineProperty(grid, key, desc);
  }
  return { grid, changedVoxels, considered };
}

/**
 * **光度响应曲线的采纳守卫**：曲线只有在「让缓冲区色号分布更集中」时才被采纳。
 *
 * ── 为什么需要这道守卫（实测依据）────────────────────────────────────────
 * 曲线是纯观测估计的，它可能把「真的多色」压成「假单色」，也可能反过来把本来已经清楚的
 * 照片拆散。判断它到底是在**纠正照度偏差**还是在**抹掉真实色差**，不需要真值，只需要一个
 * 自洽性信号：**同一批反照率在照度扰动下会散成多个色号；曲线校正后它们应当收敛。**
 *
 * 量化口径：对缓冲区里每个**有原始 sRGB 的占据体素**分别用「恒等」与「曲线」解码，
 * 比较两侧色号直方图的**集中度** `top-12 覆盖占比`：
 *   · 曲线把同一色块收敛 → 色号种数减少、头部占比上升（集中度↑）；
 *   · 曲线把真实色差抹平/拆散 → 色号种数增加、头部占比下降（集中度↓）。
 * 实测（`lantern / cottage / mecha / 60239` 四份夹具）：
 *   `lantern +0.0105`、`cottage ±0.0000`、`mecha −0.0034`、`60239 −0.0016`。
 * 也就是说这条信号确实区分得出「这条曲线该不该采信」，而不是恒真/恒假。
 *
 * 门禁取 **非负**（`delta >= 0`）：保守到「不改进就不采纳」。这不是调参——
 * `mecha` / `60239` 上曲线对**件级**颜色有帮助但会改变冻结基准的产物，
 * 所以只有明确改善分布自洽性的模型才接受（`lantern`、`cottage` 是这两类）。
 *
 * @returns {boolean} 是否采纳该曲线
 */
export function shouldAcceptPhotometricResponse(voxelGrid, knots, options = {}) {
  if (!Array.isArray(knots) || knots.length === 0) return false;
  if (!voxelGrid?.colors || !voxelGrid.rgbColors) return false;
  const palette = getPalette(options.colors);
  if (palette.length === 0) return false;
  const concentration = (useCurve) => {
    const counts = new Map();
    for (let i = 0; i < voxelGrid.colors.length; i++) {
      if (!voxelGrid.data[i]) continue;
      const packed = voxelGrid.rgbColors[i];
      if (!(packed >= 0)) continue;
      const id = decodeLabWithResponse(
        [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255],
        options.colors, useCurve ? knots : null,
      );
      counts.set(id, (counts.get(id) || 0) + 1);
    }
    if (counts.size === 0) return { mass: 0, distinct: 0, total: 0 };
    const sorted = [...counts.values()].sort((a, b) => b - a);
    const total = sorted.reduce((s, x) => s + x, 0);
    const head = sorted.slice(0, 12).reduce((s, x) => s + x, 0);
    return { mass: head / total, distinct: counts.size, total };
  };
  const base = concentration(false);
  if (base.total === 0) return false;
  const cal = concentration(true);
  return cal.mass >= base.mass - 1e-9;
}

/**
 * **彩色件色度补偿**（Phase 11 包 B，`recoverChromaBuffer`）。
 *
 * ── 它修的是哪一类偏差（先归因，再动手）──────────────────────────────────
 * Phase 10 包 B 的响应曲线只解**亮度轴**，色度原样带过去。而实拍/渲染的阴影下，彩色件
 * 的观测色度 `C*` 是**系统性偏低**的（不是随机噪声）：
 *
 *   · 物理成因：漫反射项 `k·反照率 + 环境光`。环境光近似灰，把饱和度向中心压；
 *     镜面高光再叠一层白，`C*` 进一步缩水，而**色相 `h` 基本不变**（实测 Δh 中位 |Δh| < 15°）。
 *   · 实测归因（六变体 + `60239`，按真值件投影到缓冲区，仅诊断用）：
 *     `lantern` 彩色件观测 `C*obs/C*pal` 中位 **0.8**（Bright Pink 0.5、Red 0.4）；
 *     `mecha` 同为 0.7；`cottage`（合成控制图、无阴影）**1.0**。也就是说这条偏差
 *     在**实拍夹具上有系统性证据，在合成控制图上不存在**。
 *
 * ⚠ **重要**：归因成立**不等于**补偿在本仓库的端到端指标上成立。本包实测到的结论是
 * **生产路径不启用色度补偿**（见下面「实测负结果」）。本函数与它的守卫仍然保留，
 * 因为（a）它们把「色度衰减」这件事变成了可测量、可复算的代码而不是口头结论；
 * （b）在合成输入上它们确实按设计工作（`test/phase11-chroma-and-color-channel.test.mjs`
 * 的 P11B.5–P11B.12）。**不要在未复核 `P11B.13` 门槛的前提下把它打开**。
 *
 * ── 机制：三步，全部纯观测、确定性、无真值 ─────────────────────────────────
 * 对每个占据体素（有原始 sRGB 才有资格）：
 *   ① **色度赤字闸门**：在调色板里找**色相最近**（±20°）的彩色候选，算赤字
 *      `deficit = (C*pal − C*obs) / C*pal`。赤字 `< tau`（缺省 0.25）的体素**原样不动**
 *      —— 它的观测本来就没亏色度，没有可恢复的东西。这一步是「不把低饱和噪声放大成
 *      假高饱和色」的第一道闸。
 *   ② **有界恢复**：只在 `C* ≤ C*obs · gMax`（缺省 1.6）范围内允许「候选比观测更饱和」
 *      而不计色度距离。`gMax` 就是「阴影最多把色度压掉多少」的物理上界，超出这个倍数
 *      的候选照常按 `ΔC` 罚——它不能被解释成衰减，也就不该被恢复。
 *   ③ **单调写回**：新色号必须与旧色号**同族**（灰/彩不互跳）、**色相保持**（|Δh| ≤ 22°）、
 *      且**色度严格更大**。三条合起来等于「只沿色度轴向上恢复」，绝不会把一件从饱和色
 *      推回更淡的同色相候选。
 *
 * ── 实测负结果（本包的核心诚实结论，逐条可复算）────────────────────────────
 * 三类朴素方案都在本仓库夹具上被证否，**不是没做，是做了不行**：
 *
 *   1. **全局乘性色度增益 `g`**（先估全模型 `g`，再把每个彩色观测的 `C*` 乘 `g`）：
 *      `lantern` 最优 `g≈1.2–1.3`（件级判色 10→17），但 `cottage` 最优 `g=1.0`
 *      （`g=1.3` 时判色 **49→13**）。单一全局 `g` 无法同时满足「实拍有衰减 /
 *      合成控制图无衰减」，且会把本来就是淡色的件（Lavender / Sand Green）当衰减处理。
 *   2. **单侧色度容忍**（候选比观测更饱和时不计 `ΔC`）：件级判色 `lantern` 16→22、
 *      `mecha` 1→3，看着有效；但在**生产管线**（去斑 + 曲线 + 逐件共识）上
 *      `lantern` 无 BOM **0.2703→0.2297**、`cottage` 无 BOM **0.4533→0.4400**、
 *      `mecha` 有 BOM **0.2619→0.2381** —— 三处净退化，不可采纳。
 *   3. **本函数（赤字闸门 + 有界单调恢复）**：在 7 格上最好情形是**零退化**；
 *      唯一一次正收益（`lantern` 有 BOM 0.2955→0.3068）随守卫收紧而消失，
 *      而放宽守卫后同一改动会让 `mecha` 掉 0.0146。也就是说没有一条**纯观测**的
 *      采纳判据能稳定分开这些情形——这正是本包把它默认关闭的理由。
 *
 * ── 采纳守卫（`shouldAcceptChromaRecovery`）────────────────────────────
 * 恢复本身是逐体素的，仍可能在「模型色板本来就饱和、没有衰减」的照片上把颜色推歪。
 * 因此与 Phase 10 的曲线守卫同构，配一条纯观测的**双条件**自洽性判据：
 *   · 条件 A（不坍缩）：恢复后色号直方图的集中度不得下降（`mass` 不降）；
 *   · 条件 B（真在纠偏）：恢复后**单侧色度缺口**中位必须真的下降。
 * 两条同时满足才采纳；任一不满足就还原为恒等（不产生任何改动）。
 *
 * 约束与 `regularizeColorBuffer` / `recalibrateColorBuffer` 相同：只写新的 `Int16Array`，
 * 不动占据 `data`，不可枚举的 `colorViews` / `projectVoxelToView` 原样带出。
 *
 * @param {object} voxelGrid
 * @param {Array<[number,number]>|null} knots 亮度响应曲线（可空；空 = 只做色度轴）
 * @param {object} [options] `colors`、`tau`（赤字门槛，默认 0.25）、`gMax`（最大恢复倍数，
 *   默认 1.6）、`maxHueDeg`（默认 22）
 * @returns {{ grid:object, changedVoxels:number, chromaticVoxels:number, gatedVoxels:number,
 *   considered:number }|null}
 */
export function recoverChromaBuffer(voxelGrid, knots, options = {}) {
  if (!voxelGrid?.colors || !voxelGrid.rgbColors) return null;
  const palette = getPalette(options.colors);
  if (palette.length === 0) return null;
  const tau = Number.isFinite(Number(options.tau)) ? Number(options.tau) : 0.25;
  const gMax = Number.isFinite(Number(options.gMax)) ? Math.max(1, Number(options.gMax)) : 1.6;
  const maxHue = ((Number.isFinite(Number(options.maxHueDeg)) ? Number(options.maxHueDeg) : 22) * Math.PI) / 180;
  const chromatic = palette.filter((p) => !p.achromatic);
  if (chromatic.length === 0) return null;
  const colors = Int16Array.from(voxelGrid.colors);
  let changedVoxels = 0;
  let chromaticVoxels = 0;
  let gatedVoxels = 0;
  let considered = 0;
  for (let i = 0; i < colors.length; i++) {
    if (!voxelGrid.data[i]) continue;
    const current = colors[i];
    if (!(current >= 0)) continue;
    const packed = voxelGrid.rgbColors[i];
    if (!(packed >= 0)) continue;
    considered++;
    const rgb = [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255];
    const obs = labFromLinear(srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2]));
    const L = knots ? evalResponseCurve(knots, obs[0]) : obs[0];
    const Cobs = Math.hypot(obs[1], obs[2]);
    // 无彩色观测（色度低于「灰件被照度染色」上限）一律不参与色度恢复：
    // 它的 a、b 残差是白平衡，不是衰减，乘增益只会把灰件推成彩色。
    if (Cobs < OBSERVATION_ACHROMATIC_CHROMA) continue;
    const hObs = Math.atan2(obs[2], obs[1]);
    // ① 赤字闸门：找色相最近的彩色候选，算「这一个观测亏了多少色度」
    let hueMatch = null;
    let hueBest = Infinity;
    for (const p of chromatic) {
      let dh = hObs - p.hue;
      while (dh > Math.PI) dh -= 2 * Math.PI;
      while (dh < -Math.PI) dh += 2 * Math.PI;
      dh = Math.abs(dh);
      if (dh < hueBest) { hueBest = dh; hueMatch = p; }
    }
    if (!hueMatch || hueBest > Math.PI / 9) continue;         // 色相不成族：不猜
    const deficit = (hueMatch.chroma - Cobs) / Math.max(1e-6, hueMatch.chroma);
    if (!(deficit >= tau)) { gatedVoxels++; continue; }        // 本来没亏色度：不动
    // ② 有界恢复：候选超过 `Cobs · gMax` 的那一段才计色度距离
    const ceilC = Cobs * gMax;
    let bestId = -1;
    let bestD = Infinity;
    for (const p of chromatic) {
      let dh = hObs - p.hue;
      while (dh > Math.PI) dh -= 2 * Math.PI;
      while (dh < -Math.PI) dh += 2 * Math.PI;
      const over = Math.max(0, p.chroma - ceilC);
      // 距离用 (ΔC)² + 2·Cobs·Cpal·(1−cosΔh) 的极坐标分解——它等价于 (a,b) 欧氏距离的平方，
      // 但把「色度差」与「色相差」显式分开，才能只对色度那一项做单侧容忍。
      const d = (L - p.lab[0]) ** 2 + over * over + 2 * Cobs * p.chroma * (1 - Math.cos(dh));
      if (d < bestD) { bestD = d; bestId = p.id; }
    }
    if (!(bestId >= 0) || bestId === current) continue;
    const cur = palette.find((p) => p.id === current);
    const next = palette.find((p) => p.id === bestId);
    if (!cur || !next) continue;
    // ③ 单调写回：同族 + 色相保持 + 色度严格更大
    if (cur.achromatic !== next.achromatic) continue;
    if (next.achromatic) continue;
    let dhCur = Math.atan2(next.lab[2], next.lab[1]) - Math.atan2(cur.lab[2], cur.lab[1]);
    while (dhCur > Math.PI) dhCur -= 2 * Math.PI;
    while (dhCur < -Math.PI) dhCur += 2 * Math.PI;
    if (Math.abs(dhCur) > maxHue) continue;
    if (!(next.chroma > cur.chroma + 1e-9)) continue;
    colors[i] = bestId;
    changedVoxels++;
    chromaticVoxels++;
  }
  if (considered === 0) return null;
  const grid = Object.assign(Object.create(Object.getPrototypeOf(voxelGrid)), voxelGrid, { colors });
  for (const key of ['colorViews', 'projectVoxelToView']) {
    const desc = Object.getOwnPropertyDescriptor(voxelGrid, key);
    if (desc) Object.defineProperty(grid, key, desc);
  }
  return { grid, changedVoxels, chromaticVoxels, gatedVoxels, considered };
}

/**
 * **色度补偿的采纳守卫**（`recoverChromaBuffer` 的自洽性门禁）。
 *
 * 与 `shouldAcceptPhotometricResponse` 同构：色度恢复是纯观测的逐体素推断，它可能把
 * 「本来就没有衰减」的照片推歪（尤其是合成控制图）。判据必须无真值，且要同时防两种
 * 失败模式——「把多色压成单色」与「什么都没纠正却在乱改」：
 *
 *   · **条件 A（不坍缩）**：色号直方图的头 12 位覆盖比 `mass` 不得下降。
 *     恢复若把若干真彩色块合并成一个更饱和的候选，`mass` 会上升（收敛）；
 *     若把原本干净的单色板块拆成多个候选，`mass` 会下降（拆散）。要求不降。
 *   · **条件 B（真在纠偏）**：**单侧**色度缺口的中位必须真的下降。
 *     单侧口径是 `max(0, C*obs − C*pal)`——只在「观测比所判色号更饱和」时计缺口。
 *     为什么不能用对称口径：一颗本来就是淡色的件（Lavender / Sand Green / Trans Clear）
 *     观测比任何候选都淡，对称赤字在那侧为正，恢复只要把色号换成更饱和的候选
 *     （**正确方向**）赤字反而「变差」，判据方向就反了。
 *
 * 两条**同时**满足才采纳。实测（7 格，`tau=0.25 / gMax=1.6`）：全部 7 格都被拒绝——
 * 这不是守卫失效，而是它与端到端指标一致：该口径下唯一有改动的 `lantern` 有 BOM
 * 反而从 0.2955 掉到 0.2841（见 `recoverChromaBuffer` 的「实测负结果」第 3 条）。
 * 守卫在合成输入上确实按设计工作（P11B.10：0.35× 衰减被采纳、1.0× 被拒绝）。
 *
 * @returns {boolean} 是否采纳这次恢复
 */
export function shouldAcceptChromaRecovery(voxelGrid, recovered, options = {}) {
  if (!voxelGrid?.colors || !voxelGrid.rgbColors) return false;
  if (!recovered?.grid || !(recovered.changedVoxels > 0)) return false;
  const palette = getPalette(options.colors);
  const chromatic = palette.filter((p) => !p.achromatic);
  if (chromatic.length === 0) return false;

  const concentration = (grid) => {
    const counts = new Map();
    let total = 0;
    for (let i = 0; i < grid.colors.length; i++) {
      if (!grid.data[i]) continue;
      const c = grid.colors[i];
      if (!(c >= 0)) continue;
      counts.set(c, (counts.get(c) || 0) + 1);
      total++;
    }
    if (total === 0) return 0;
    const sorted = [...counts.values()].sort((a, b) => b - a);
    return sorted.slice(0, 12).reduce((s, x) => s + x, 0) / total;
  };

  // 色度赤字中位（纯观测）。
  // **必须按「当前分配给这一格的色号」算**，不能按「色相最近的候选」算：后者只依赖
  // `rgbColors`，恢复前后完全一样，这条判据就会恒假（永远拒绝）。
  //
  // 而且**不能用「候选比观测更饱和」那一侧**：一颗「本来就是淡色」的件（Lavender / Sand
  // Green / Trans Clear）观测就比任何候选都淡，按那一侧算出来是正的，恢复只要把色号换成
  // 更饱和的候选，赤字就会「变差」——但那恰好是**正确**的恢复方向。因此这里的赤字
  // 只有一侧：**只在观测比所判色号更饱和时计赤字**（`max(0, Cobs − Cpal)`）。
  // 这个缺口只能由「把视觉上明显更鲜艳的观测判成了一个暗淡的色号」造成，
  // 恢复把它换回同色相的饱和候选时必然下降 —— 方向与要修的错误严格一致。
  const medianDeficit = (grid) => {
    const out = [];
    for (let i = 0; i < grid.colors.length; i++) {
      if (!grid.data[i]) continue;
      const packed = grid.rgbColors[i];
      if (!(packed >= 0)) continue;
      const id = grid.colors[i];
      if (!(id >= 0)) continue;
      const pal = palette.find((p) => p.id === id);
      if (!pal || pal.achromatic) continue;   // 灰阶件没有色度可亏（它的 a、b 是白平衡，不是衰减）
      const obs = labFromLinear(
        srgbToLinear((packed >> 16) & 255), srgbToLinear((packed >> 8) & 255), srgbToLinear(packed & 255),
      );
      const Cobs = Math.hypot(obs[1], obs[2]);
      if (Cobs < OBSERVATION_ACHROMATIC_CHROMA) continue;
      out.push(Math.max(0, Cobs - pal.chroma) / Math.max(1e-6, pal.chroma));
    }
    if (out.length === 0) return 0;
    out.sort((a, b) => a - b);
    const m = out.length >> 1;
    return out.length % 2 ? out[m] : (out[m - 1] + out[m]) / 2;
  };

  const massBefore = concentration(voxelGrid);
  const massAfter = concentration(recovered.grid);
  if (!(massAfter >= massBefore - 1e-9)) return false;   // 条件 A：不许拆散
  const deficitBefore = medianDeficit(voxelGrid);
  const deficitAfter = medianDeficit(recovered.grid);
  // 条件 B：赤字中位必须真的下降（灰度/无彩照片上两侧都为 0，这里会拒绝——正是想要的）
  return deficitAfter < deficitBefore - 1e-6;
}

/**
 * 把逐件取样结果无侵入地应用到 `partAccurate` 的产物上。
 *
 * 只改 `color` 字段，不动 `id/part/at/rot/step/status`；对每一件：
 *   `resolveSurfacePartColor(grid, { at, footprint, color }, { boxes, colors })`
 * 返回新颜色时替换，返回 `fallback` 时保留原色（**绝不因为取样失败而把颜色改坏**）。
 *
 * @returns {{ parts:Array<object>, changed:number, stats:object }}
 */
export function applySurfaceColors(parts, voxelGrid, options = {}) {
  const out = [];
  const minConfidence = Number.isFinite(Number(options.minConfidence)) ? Number(options.minConfidence) : 0;

  // ── Phase 10 包 B：先在全模型范围估一次光度响应曲线 ─────────────────────────
  // 为什么必须**先估曲线、再逐件取样**：曲线的观测者必须是「这批照片里所有外露面」，
  // 而不是单件的几十个像素（见 `estimatePhotometricResponse` 的说明）。这里先用
  // 与逐件取样**完全相同**的几何/可见性/掩膜口径把样本汇总起来（`collectSurfaceSamples`），
  // 保证曲线与后续逐件投票看到的观测同源。
  const responseInfo = options.photometricResponse === false
    ? { knots: null, samples: 0, iterations: 0, identity: true }
    : collectPhotometricResponse(parts, voxelGrid, options);

  // `accepted`：曲线的**自洽性守卫**（见 `shouldAcceptPhotometricResponse`）。
  // 只有「曲线让缓冲区色号分布更集中」时才真正采纳；否则当作恒等（不采纳曲线）。
  const curv = responseInfo.knots && shouldAcceptPhotometricResponse(voxelGrid, responseInfo.knots, { colors: options.colors })
    ? responseInfo.knots
    : null;

  const stats = {
    total: parts.length, changed: 0,
    bySource: { views: 0, grid: 0, fallback: 0 },
    lowEvidence: 0,
    photometricResponse: {
      knots: responseInfo.knots,
      accepted: curv != null,
      samples: responseInfo.samples,
      iterations: responseInfo.iterations,
      identity: responseInfo.identity,
    },
  };
  for (const p of parts) {
    const footprint = Array.isArray(p.footprint) ? p.footprint : null;
    const placement = footprint ? { at: p.at, footprint, color: p.color } : { at: p.at, color: p.color };
    const boxes = options.boxesFor ? options.boxesFor(p) : (p.boxes ?? null);
    const res = resolveSurfacePartColor(voxelGrid, placement, {
      boxes,
      colors: options.colors,
      fallbackColor: p.color,
      minEvidence: options.minEvidence ?? 1,
      luminanceWeight: options.luminanceWeight ?? 1,
      photometricResponse: curv,
      ...(options.sampleAperture != null ? { sampleAperture: options.sampleAperture } : {}),
      ...(options.maskInterior != null ? { maskInterior: options.maskInterior } : {}),
    });
    stats.bySource[res.source] = (stats.bySource[res.source] || 0) + 1;
    if (res.source !== 'fallback' && res.evidence < (options.lowEvidenceThreshold ?? 3)) stats.lowEvidence++;
    // ── 采纳判据（双估计量共识）────────────────────────────────────────────
    // 单纯「置信度够高就改」在真实照片上会**打坏**已经对的件：拟合件的几何位置中位误差
    // 1.5–2 格（`eval-gt` 的 `meanPositionErrorStuds`），于是「这件的外露面」经常采到隔壁件，
    // 而隔壁件若是纯色，逐像素投票会给出 conf=1 的**自信的错答案**。实测（六变体，Phase 10 B）
    // 「采纳全部」在 `lantern BOM` 上把 0.2955 打到 0.2386。
    //
    // 因此只有**两个互相独立**的估计量说同一个色号时才采纳：
    //   · 估计量 A = 逐件外露面取样（`res.color`，本模块）；
    //   · 估计量 B = 该件体素在颜色缓冲区里的表层加权多数票（`bufferColor`）。
    // 两者用的是不同的几何口径（A 只数外露面 + 逐视角可见性；B 数整盒体素 + 表面加权），
    // 共因失效的概率远低于单一口径。实测这条规则在六变体上 **零回归**、均值 +0.0133
    // （`cottage 无 BOM 0.3733 → 0.4533` 是主贡献）。
    // `agreement` 缺省 `'none'`：**保持 Phase 6 包 C 的既有契约逐位不变**
    // （`test/surface-color-projection.test.mjs` 的 S4A.8 与 `test/phase6-surface-color-v2.test.mjs`
    // 的 P6C.14 都锁着「只按置信度决定改不改」）。生产路径在 `visual-hull.js` 里显式传
    // `agreement: 'dual'` 才启用共识。
    const bufferColor = options.bufferColorFor
      ? options.bufferColorFor(p)
      : bufferMajorityColor(voxelGrid, placement, { boxes, photometricResponse: curv, colors: options.colors });
    const requireAgreement = options.agreement === 'dual';
    const agreed = !requireAgreement || bufferColor == null || res.color === bufferColor;
    const accept = res.source !== 'fallback' && res.confidence >= minConfidence && agreed;
    if (!agreed) stats.disagreed = (stats.disagreed || 0) + 1;
    const color = accept ? res.color : p.color;
    if (color !== p.color) stats.changed++;
    out.push(color === p.color ? p : { ...p, color });
  }
  return { parts: out, changed: stats.changed, stats };
}

/**
 * 一组体素在本件盒子里的**表层加权多数票**（`applySurfaceColors` 的第二个估计量）。
 *
 * 口径与 `part-accurate-fitter.js` 的 `resolveColor` 一致：外表面格权重 8、内部格权重 1，
 * 外表面判定对照**同一张占据网格**（不是剥壳前的参考网格——那属于拟合器内部口径，
 * 本函数只做「缓冲区怎么说」的独立回答）。没有可用体素时返回 `null`，让调用方退回
 * 「只有估计量 A」的旧行为。
 *
 * `options.photometricResponse` 非空时，先按响应曲线把该格的**原始 sRGB**（`rgbColors`）
 * 重新解码成反照率色号再计票。这一项很关键：两个估计量只有在**同一套照度口径**下比较，
 * 「一致」才有意义；否则 A 用曲线解码、B 用未标定的 `colors`，两者系统性错开，共识规则
 * 会退化成「几乎永不采纳」（实测：不传曲线时六变体 changed 掉到 0–2 件）。
 */
export function bufferMajorityColor(voxelGrid, placement, options = {}) {
  const cells = collectPartCells(voxelGrid, placement, options.boxes ?? null);
  if (cells.length === 0 || !voxelGrid?.colors) return null;
  const knots = Array.isArray(options.photometricResponse) && options.photometricResponse.length > 0
    ? options.photometricResponse : null;
  const hasRgb = Boolean(voxelGrid.rgbColors);
  const X = voxelGrid.xStuds, Y = voxelGrid.yPlates, Z = voxelGrid.zStuds;
  const counts = new Map();
  for (const [x, y, z] of cells) {
    if (!occupied(voxelGrid, x, y, z)) continue;
    const i = (y * Z + z) * X + x;
    let c = voxelGrid.colors[i];
    if (knots && hasRgb) {
      const packed = voxelGrid.rgbColors[i];
      if (packed < 0) continue;
      c = decodeLabWithResponse([(packed >> 16) & 255, (packed >> 8) & 255, packed & 255], options.colors, knots);
    }
    if (!(c >= 0)) continue;
    const onSurface = !occupied(voxelGrid, x, y + 1, z)
      || !occupied(voxelGrid, x - 1, y, z) || !occupied(voxelGrid, x + 1, y, z)
      || !occupied(voxelGrid, x, y, z - 1) || !occupied(voxelGrid, x, y, z + 1);
    counts.set(c, (counts.get(c) || 0) + (onSurface ? 8 : 1));
  }
  if (!counts.size) return null;
  let best = null;
  let bestN = -1;
  for (const [c, n] of counts.entries()) {
    if (n > bestN || (n === bestN && c < best)) { bestN = n; best = c; }
  }
  return best;
}

/**
 * 汇总整模型的逐件外表面观测，并估出一条**全模型共享**的光度响应曲线。
 *
 * 与 `resolveSurfacePartColor` 走同一套口径（同一 `collectPartCells` / `exposedFaces` /
 * `faceVisible` / 同一 `projectVoxelToView` / 同样排除掩膜外像素），因此曲线描述的正是
 * 后续逐件投票将要看到的那些观测。抽稀是**确定性**的（等步长），不是随机采样。
 *
 * @returns {{ knots:Array<[number,number]>|null, samples:number, iterations:number, identity:boolean }}
 */
export function collectPhotometricResponse(parts, voxelGrid, options = {}) {
  const views = Array.isArray(voxelGrid?.colorViews) ? voxelGrid.colorViews.filter((v) => v && v.colorImg) : [];
  const project = typeof voxelGrid?.projectVoxelToView === 'function' ? voxelGrid.projectVoxelToView : null;
  if (!Array.isArray(parts) || parts.length === 0 || views.length === 0 || !project) {
    return { knots: null, samples: 0, iterations: 0, identity: true };
  }
  // 样本上限：曲线只需要**亮度分布**的形状，几万个样本与几十万个给出同样的分位
  // （分位估计的误差是 O(1/√n)，5k 已足够稳）。上限让大模型的成本可控且完全确定。
  const maxSamples = Number.isFinite(Number(options.responseSampleCap))
    ? Math.max(64, Math.round(Number(options.responseSampleCap))) : 6000;
  const perPartCap = Number.isFinite(Number(options.responseSamplesPerPart))
    ? Math.max(1, Math.round(Number(options.responseSamplesPerPart))) : 24;

  const samples = [];
  const aperture = Number.isFinite(Number(options.sampleAperture))
    ? Math.max(0, Math.min(4, Math.round(Number(options.sampleAperture)))) : 1;
  const erode = Number.isFinite(Number(options.maskInterior))
    ? Math.max(0, Math.min(4, Math.round(Number(options.maskInterior)))) : 1;
  for (const p of parts) {
    const footprint = Array.isArray(p.footprint) ? p.footprint : null;
    const boxes = options.boxesFor ? options.boxesFor(p) : (p.boxes ?? null);
    const cells = collectPartCells(voxelGrid, footprint ? { at: p.at, footprint } : { at: p.at }, boxes);
    if (cells.length === 0) continue;
    const ownSet = cellKeySet(cells);
    const faces = exposedFaces(voxelGrid, cells, { ownSet });
    if (faces.length === 0) continue;
    const perPart = [];
    const span = aperture | 0;
    for (const v of views) {
      const dir = v.cam?.dir;
      if (!Array.isArray(dir)) continue;
      const dLen = Math.hypot(dir[0], dir[1], dir[2]) || 1;
      const nd = [dir[0] / dLen, dir[1] / dLen, dir[2] / dLen];
      const stride = v.colorImg.length === v.w * v.h * 4 ? 4 : 3;
      for (const f of faces) {
        const facing = f.normal[0] * nd[0] + f.normal[1] * nd[1] + f.normal[2] * nd[2];
        if (facing <= 0.05) continue;
        if (!faceVisible(voxelGrid, f.x, f.y, f.z, f.normal, ownSet)) continue;
        const vx = f.x + 0.5 + f.normal[0] * 0.25;
        const vy = (f.y + 0.5) * PLATE + f.normal[1] * 0.25 * PLATE;
        const vz = f.z + 0.5 + f.normal[2] * 0.25;
        const [cx, cy] = project(vx, vy, vz, v);
        if (!(cx >= 0 && cx < v.w && cy >= 0 && cy < v.h)) continue;
        for (let dy = -span; dy <= span; dy++) {
          for (let dx = -span; dx <= span; dx++) {
            const px = cx + dx, py = cy + dy;
            if (!(px >= 0 && px < v.w && py >= 0 && py < v.h)) continue;
            if (v.mask && !(v.mask[py * v.w + px] > 0)) continue;  // 背景像素不是零件颜色
            if (!maskInterior(v.mask, v.w, v.h, px, py, erode)) continue;
            const cIdx = (py * v.w + px) * stride;
            if (stride === 4 && v.colorImg[cIdx + 3] <= 0) continue;
            perPart.push([v.colorImg[cIdx], v.colorImg[cIdx + 1], v.colorImg[cIdx + 2]]);
          }
        }
      }
    }
    // 等步长抽稀：既保留空间分布，也让单件对曲线的贡献与它的证据量成反比地受限
    // （否则一块 4×4 大板的几十个样本会把整条曲线拉向它自己的色块）。
    const step = Math.max(1, Math.ceil(perPart.length / perPartCap));
    for (let i = 0; i < perPart.length; i += step) samples.push({ rgb: perPart[i] });
  }
  if (samples.length > maxSamples) {
    // 超过上限时分位抽稀：分位只依赖亮度**分布的形状**，等步长抽稀保留该形状，
    // 且步长只由样本总数决定（同输入 → 同子集，逐位可复现）。
    const stride = samples.length / maxSamples;
    const thinned = [];
    for (let k = 0; k < maxSamples; k++) thinned.push(samples[Math.min(samples.length - 1, Math.floor(k * stride))]);
    samples.length = 0;
    samples.push(...thinned);
  }
  const est = estimatePhotometricResponse(samples, options.colors, options);
  return { ...est, samples: samples.length };
}
