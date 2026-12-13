/**
 * @fileoverview Phase 24-C：**圆板材料 / 混色风险复核**（只做诊断与进一步降级，绝不新增、升级或改色）。
 *
 *   `reviewRoundMaterial({model, candidate, catalog, grid}) -> {parts:[...], stats}`
 *
 * 它**先原样调用 23-C** 的 `estimateRoundMaterialColors`（`tools/round-material.mjs`），拿它的
 * 回包作为唯一基线；然后只追加两样东西：
 *   · 每个 `parts[].views[]` 一个 `view.mixture`（逐机位的**可解释**混色诊断，含"不适用"）；
 *   · 件级 `parts[].mixture` 汇总，并且**只有**在"至少两条真实非共线可靠视角都各自判出充分混色风险、
 *     且底色有照片与几何支撑"时才把 `supported` 从 `true` 再压到 `false`（透明族归属是否一致只记录）。
 *
 * ── 铁律（与 23-C 同向，且更严）────────────────────────────────────────────
 *  · `color`（建议色号）、`evidence`（证据 ID）、`views`（原字段）、`conflict`（强反证）、
 *    `materialRisk`（23-C 的诊断）**全部原样保留**，本模块一个字节都不改；
 *  · `supported` 只允许 `true → false`；`false` 永远不会变成 `true`；`color === null` 保持 null；
 *  · `material` 恒为 `'unconfirmed'`——本模块**识别风险，不证实透明度**；
 *  · 阈值不为任何样本/套装/机位名/历史色号调整；零降级是正常结果。
 *
 * ── 它到底多做了一步什么 ─────────────────────────────────────────────────────
 * 23-C 的混色假设把"底层色 B"取成**目录里任意不透明色号**，只要某个 (T, B) 能解释观测就记风险。
 * 这在物理上过宽：B 可以是照片里根本看不到的颜色。本模块把 B **收窄到有照片与几何支撑的候选**：
 *
 *   1. **几何**：从**候选模型** `candidate.model.parts`（替换后的完整候选）里找出**直接托住**
 *      这颗圆板的那件（世界多盒在水平面上与圆板足印有面积交集、顶面 y 恰好接在圆板底面），
 *      它才是"光穿过圆板后落在什么上"的物理候选。
 *      **原 `model` 只是"原方板基线"**：它里面没有新增圆板，只能作为 23-C 的输入基线；
 *      新增件的几何/遮挡/托底一律只读候选模型。`removedIds` 里的旧方板既不托底也不遮挡，
 *      `addedIds` 里的新增件只可能遮挡、**永远不会被当成托底**；
 *   2. **照片**：在该件**顶面**上取样（避开圆板自己的足印盒），逐点过前景掩膜、3×3 均匀闸门、
 *      逐点射线遮挡检查（用真实多盒，除它自己之外任何件的实体交点都算遮挡），
 *      再用 `robustAggregateLab` 聚合出该机位**实际可见的底色观测**（Lab 与 RGB 都保留）；
 *      这个**照片实测 RGB**（已含该处照明/阴影）本身就是一个混色假设的底层 B —— 23-C 只有
 *      目录反照率、没有逐视角照明，因此抓不到"底层被压暗之后的混色"（见 `LIGHTING` 与测试 24-C.2）；
 *   3. **不确定性**：底色候选不只一个——照片匹配出的色号、重建模型给该件记录的颜色、
 *      以及观测附近若干同样解释得通的邻近色号，全部进候选集，并逐条给出到观测的 ΔE。
 *      照片与模型不一致时显式记 `modelAgrees:false`，**不把任何一方当真值**；
 *   4. 底色**没有**可见像素（被完全盖住/被挡住/没有可读照片）时，`mixture.applicable=false`，
 *      本视角不参与否决——"看不到底层"不等于"底层是某个颜色"。
 *
 * ── 为什么照明也必须是多个假设 ───────────────────────────────────────────────
 * 一张照片里的基色既不是反照率，也不是目录色：它是"反照率 × 该处照明"。阴影、掠射面、整体
 * 曝光都会把同一件压暗。若只按 k=1 比较，"阴影里的一颗不透明件"会被误当成混色。因此本模块对
 * **两种解释对称地**枚举照明缩放 `k ∈ {1, 0.85, 0.7, 0.55}`（线性光域乘性缩放），
 * 不透明解释与混色解释各取自己的最优 k：谁都不占便宜，照明差异不会单方面变成混色证据。
 *
 * ── 判"风险足够"的三道闸（逐视角，全部同时成立）────────────────────────────────
 *  1. 该视角被 23-C/21-B 自己判为 `state === 'supports'`（不借弱视角/反证视角施压），
 *     有效像素 ≥ 6，且底色有照片+几何支撑（`applicable`）；
 *  2. 不透明解释**客观不成立**：观测离**所有**不透明色号（含全部照明）都 ≥ 12 ΔE；
 *  3. 混色解释**几乎精确**：最佳 (T, B, 合成空间, 照明) 拟合 ≤ 4 ΔE，且相对最佳不透明解释的
 *     增益 ≥ `gainFloorDe`（≥10 ΔE，并被调色板阴性对照抬升）。
 *
 * ── 件级：只在"至少两条真实非共线可靠视角"上否决 ─────────────────────────────
 *  · 必须有**两个不同 photoId**、都被 21-B 判 `supports`、都满足上面三道闸、且归一化
 *    `|dot(dir_i, dir_j)| ≤ 0.9`（真实注册的非共线机位）；方向缺失/不可归一化一律不算；
 *  · **一张照片、或两条共线照片永远不构成否决**（"不能一刀切"的那条硬约束）；
 *  · 否决的是"观测根本不像一颗不透明件、而像叠在**照片里实际可见**的底色上的一次混色"这件事，
 *    **不要求**两台机位把透明族归属到同一个 T：透明族归属的歧义/不一致只写进
 *    `tintAlternatives` 与 `crossView.inconsistent`，并在 `reason` 里明说"只判风险、不归属"；
 *  · **相近色多解**只会让判定更保守、绝不会让它更激进：观测靠近某个不透明色号时 `dOpaque` 变小
 *    ⇒ 不透明解释成立 ⇒ 无风险；同一视角里两个 T 几乎同样好时记 `tintAmbiguous`，该视角只记
 *    `level:'ambiguous'`、**不投风险票**（"透明族不唯一"不能当成"这是一次混色"的证明）；
 *  · 底色 B 允许逐视角不同——同一层薄片盖在不同底色上，逐视角的底色差异本身就是"底层影响可见"。
 *  · 与 23-C 的包含关系：23-C 的逐视角判定用**整个目录不透明族**当 B 且没有照明假设，
 *    所以它给出的风险票是 24-C 的超集；24-C 不会因为"限制更严"以外的原因多投票，但它多了
 *    **照片实测底色 × 逐视角照明**这一族假设，因此可以抓到 23-C 因"没有照明假设"而漏掉的
 *    带阴影混色（见测试 24-C.2）——这正是"增强"而不是"放宽"。
 *
 * ── 输入合同（真实联测 680/680 `plate-not-in-model` 的教训）──────────────────────
 *  · `model`：**替换前**的原模型（含待替换的方板，不含新增圆板）——原样传给 23-C，不参与几何；
 *  · `candidate.model.parts`：**替换后**的完整候选（旧方板已删，新增圆板在）——本模块唯一的
 *    几何来源；21-B 也优先用它（`partsOf(candidate?.model) || partsOf(model)`），两边口径一致；
 *  · 物理有效（`candidate.physical.valid === true`）的候选里，新增件 ID **缺失**（含
 *    `candidate.model.parts` 整个缺失）或**重复**（同一 ID 出现多次，或 `addedIds` 自身重复）
 *    时**显式抛错**，绝不当成"不适用"静默吞掉；物理不合格的候选只把这些缺陷写进
 *    `stats.errors` 并把逐视角诊断标为不可用（它本来就不会得到颜色支持）。
 *
 * ── 与 23-C 的关系（为什么这里更保守而不是更激进）────────────────────────────
 *  · 23-C 用整个不透明调色板当 B 也能抓到真混色；本模块把 B 限制在**照片可见的托底件**上，
 *    所以它能覆盖的件更少、误伤更少（照片-模型不一致、底色被挡、单视角时全部弃权）；
 *  · 它**不撤销** 23-C 已经做的降级，也**不恢复** 23-C 撤销过的支持：只可能再降一层；
 *  · 若 23-C 已经否决，本模块只记录 `alreadyUnsupported`，不再改任何字段（避免二次折扣）；
 *  · `materialRisk` 是 23-C 的诊断，原样保留；本模块自己的结论只在 `views[].mixture` /
 *    `parts[].mixture` 与追加的 `reason` 文本里。
 *
 * ── 不读什么 ────────────────────────────────────────────────────────────────
 *  · 不读图像 alpha 通道（4 字节像素只取 RGB）、不读零件 ID 图、不读隐藏标签、不读透明材质标记；
 *  · 不读参考模型、历史结果、评分、真值色号，也不按样本/坐标/机位名特化；
 *  · 只用 `grid.colorViews` 的**可见 RGB + 二值前景 mask**、`grid.projectVoxelToView` 的标定、
 *    `catalog.parts` 的真实多盒、`catalog.colors` 的真实 RGB/alpha，以及 23-C 的回包。
 *
 * ── 输出（`views[].mixture`，逐机位，含不适用）──────────────────────────────
 * `{schema, applicable, reason, photoId, vetoEligible,
 *   underlay:{available, source, partIds, photoId, observedLab, observedRgb,
 *             matched:{color,name,de,lighting}, modelColor, modelAgrees,
 *             candidates:[{color,name,de,kind,lighting}], uncertaintyDe,
 *             samples, occluded, dropped, reason},
 *   opaque:{de, color, name, lighting, alternatives:[...]},
 *   blend:{de, tint:{color,name,alpha},
 *         underlay:{color,name,kind:'observed'|'albedo'}, space, lighting},
 *   gainDe, tintAmbiguous, tintAlternatives, level:'none'|'ambiguous'|'mixing', risk,
 *   reason, note}`
 *  · `reason` **恒为非空字符串**：适用时只取 `MIXTURE_REASONS` 的稳定判定码
 *    （`opaque-explained` / `ambiguous-blend` / `tint-ambiguous` / `mixed` / `blend-fit-poor`），
 *    不适用时是具体原因（`underlay-occluded（…）`、`few-reliable-pixels（…）` 等）；
 *  · `note` 保留人可读的数值解释（ΔE、k、ΔE 增益、候选色号），判断逻辑与数值字段都不因
 *    "reason 改成码"而改变；
 * 件级 `parts[].mixture`：`{schema, assessed, applicableViews, riskViews, level, risk, vetoed,
 *   reason, tint, photoIds, maxAbsDot, crossView:{tints, inconsistent}, underlays, edit}`
 * `stats`（全部可复查）：`schema` / `baseSchema`（基线是 23-C）、`thresholds`（含实际生效的
 * `gainFloorDe` 与照明假设集合）、`palette`（阴性对照 `paletteContrastDe` 必须 < 0）、
 * `partCount`、`mixtureAssessedParts`、`applicableViews`、`riskViews`、`riskParts`、
 * `furtherVetoedParts`（本模块追加的降级数）、`alreadyUnsupportedRiskParts`（23-C 已否决、
 * 本模块不再二次折扣的件数）、`crossViewInconsistentParts`、`tintAmbiguousViews`、
 * `levelCounts`、`preserved`（原样保留的支持/不支持/无色/强反证计数）、`downgraded[]`
 * （逐条 id、保留的建议色、降前/降后置信度、透明族、逐视角底色）、`errors[]`（显式失败）。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 *  · 纯同步、零网络、无随机；跨调用只有**按目录对象缓存的纯记忆化**（调色板/阴性对照/混合预测，
 *    键是入参对象，结果只依赖它），没有任何参与判定的可变状态；不修改任何入参
 *    （含 `catalog` / `grid` / `model` 与 23-C 回包里的对象——逐层复制后再挂诊断）；
 *  · 失败显式：23-C 回包结构缺陷、候选几何合同缺陷（物理有效时直接抛错；物理不合格时写进
 *    `stats.errors` 并把诊断标为不可用）、`partBoxes` 抛错等都写进 `stats.errors`，
 *    不静默当成"无风险"（"无风险"与"无法判断"是两件事，分别记在 `reason` 里）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { srgbToLab, robustAggregateLab } from '../src/core/convert/parts/surface-color.js';
import {
  estimateRoundMaterialColors as baseEstimateRoundMaterialColors,
} from './round-material.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─────────────────────────── 阈值（全部是 ΔE / 像素 / 几何量纲）───────────────────────────

/** 混色解释允许的拟合上限（ΔE）。 */
const MAX_BLEND_DE = 4;
/** 风险要求观测离**所有**不透明色号至少这么远（ΔE）：不透明解释必须客观不成立。 */
const MIN_OPAQUE_DE = 12;
/** 风险要求混色相对不透明的最小增益（ΔE）——判别量，不是绝对距离。 */
const MIN_GAIN_DE = 10;
/** 调色板阴性对照的安全余量。 */
const SAFETY_DE = 4;
/** 弱级（只记歧义）：混合解释明显更好但未达风险门槛。 */
const AMBIGUOUS_BLEND_DE = 6;
const AMBIGUOUS_GAIN_DE = 6;
/** 两个不同透明族的最佳拟合差 ≤ 它 ⇒ 近色多解，不归属、不否决。 */
const TINT_AMBIGUITY_DE = 1.5;
/** 参与判定的视角至少这么多有效像素（与 21-B 可靠视角同口径）。 */
const MIN_PIXELS_RELIABLE = 6;
/** 非共线：归一化相机方向 |dot| 上限（与 round-search / 21-B 同一常数）。 */
const NON_COLLINEAR_DOT = 0.9;
/** 进一步否决时的置信度折扣（与 23-C 同口径；不改建议色）。 */
const VETO_CONFIDENCE_SCALE = 0.5;
/** 底色取样：3×3 邻域闸门与 21-B 相同的边缘容差（ΔE）与半径。 */
const EDGE_BLOCK_RADIUS = 1;
const PIXEL_EDGE_TOLERANCE_DE = 12;
/** 底色观测至少这么多有效像素才算"照片支撑"（低于它不据此否决）。 */
const MIN_UNDERLAY_PIXELS = 3;
/** 底色取样点在件顶面内缩（格），避开边棱抗锯齿。 */
const UNDERLAY_INSET = 0.12;
/** 底色取样点步长（格）。 */
const UNDERLAY_STEP = 0.25;
/** 圆板足印外扩（格）：足印盒内的像素一律不算"可见底色"（保守）。 */
const PLATE_FOOTPRINT_MARGIN = 0.03;
/** 托底件顶面与圆板底面的允许高度差（世界单位，BE = 0.4）。 */
const SUPPORT_EPS = 0.02;
/** 托底件与圆板足印的最小交叠（格²）：太小说明只是角上蹭到，不算托住。 */
const MIN_SUPPORT_OVERLAP = 0.1;
/** 底色观测到其色号反照率（含照明假设）的最大允许 ΔE：超过它照片就不支持这个底色色号。 */
const UNDERLAY_MAX_DE = 12;
/** 底色候选的不确定性扩张：匹配色号周边这么近的色号都算"同样解释得通"。 */
const UNDERLAY_NEAR_DE = 4;
const UNDERLAY_MAX_CANDIDATES = 3;
/** 3×3 邻域/前景读取的射线遮挡 ε。 */
const OCCLUSION_EPS = 1e-3;

/**
 * 合理照明假设：线性光域的乘性增益。**两种解释对称使用**（见文件头）。
 * 只压暗（k ≤ 1），不凭空提亮——提亮会让混色更容易拟合，从而变成不保守的放宽。
 */
const LIGHTING = Object.freeze([1, 0.85, 0.7, 0.55]);
const COMPOSITE_SPACES = Object.freeze(['srgb', 'linear']);

export const STATS_SCHEMA = 'brickkit-phase24-round-material-review/1';
export const MIXTURE_SCHEMA = 'brickkit-phase24-round-mixture/1';

/**
 * `views[].mixture.reason` 的**稳定判定码**（每个视角都有一个非空字符串，`24-E` 的
 * `assertGuardedMixtures` 与 F 都按"非空字符串且不等于 `plate-not-in-model`"硬校验）。
 * 适用（`applicable:true`）的四个码只看**判定结果**，数值解释仍在 `note` 与各数值字段里；
 * 不适用时 reason 仍带具体原因（如 `underlay-not-visible（…）`），同样是确定性字符串。
 */
export const MIXTURE_REASONS = Object.freeze({
  /** 不透明解释成立：观测能被某个不透明色号（含照明假设）解释，无混色风险。 */
  OPAQUE_EXPLAINED: 'opaque-explained',
  /** 混色解释更好但未达风险门槛（拟合/增益/不透明距离有一条不够）。 */
  AMBIGUOUS_BLEND: 'ambiguous-blend',
  /** 混色解释几乎精确，但两个透明族同样好：只记多解，不归属、不投票。 */
  TINT_AMBIGUOUS: 'tint-ambiguous',
  /** 充分混色风险：不透明解释客观不成立 + 混色拟合 ≤ 4 ΔE + 增益达标。 */
  MIXED: 'mixed',
  /** 不透明解释不足以解释观测，但混色拟合也不够好：两种解释都不成立（无风险、无多解）。 */
  BLEND_FIT_POOR: 'blend-fit-poor',
});
export const THRESHOLDS = Object.freeze({
  maxBlendDe: MAX_BLEND_DE,
  minOpaqueDe: MIN_OPAQUE_DE,
  minGainDe: MIN_GAIN_DE,
  safetyDe: SAFETY_DE,
  ambiguousBlendDe: AMBIGUOUS_BLEND_DE,
  ambiguousGainDe: AMBIGUOUS_GAIN_DE,
  tintAmbiguityDe: TINT_AMBIGUITY_DE,
  minPixelsReliable: MIN_PIXELS_RELIABLE,
  nonCollinearDot: NON_COLLINEAR_DOT,
  vetoConfidenceScale: VETO_CONFIDENCE_SCALE,
  minUnderlayPixels: MIN_UNDERLAY_PIXELS,
  underlayMaxDe: UNDERLAY_MAX_DE,
  underlayNearDe: UNDERLAY_NEAR_DE,
  lighting: LIGHTING.slice(),
});

// ─────────────────────────── 数值工具 ────────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);
const de = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const labOk = (lab) => Array.isArray(lab) && lab.length >= 3 && lab.slice(0, 3).every((v) => Number.isFinite(Number(v)));

const srgbToLinear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const linearToSrgb = (l) => {
  const v = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, v * 255));
};

/** 线性光域乘性照明：`k · rgb`（两种解释共用，见文件头）。 */
function shadeRgb(rgb, k) {
  if (k === 1) return rgb;
  return rgb.map((c) => linearToSrgb(k * srgbToLinear(c)));
}

/** `α·T + (1−α)·B`，`space` 为 `'srgb'` 或 `'linear'`（合成空间不是照片能说的事实）。 */
function compositeRgb(tRgb, bRgb, alpha, space) {
  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    out[i] = space === 'linear'
      ? linearToSrgb(alpha * srgbToLinear(tRgb[i]) + (1 - alpha) * srgbToLinear(bRgb[i]))
      : alpha * tRgb[i] + (1 - alpha) * bRgb[i];
  }
  return out;
}

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const v = [Number(dir[0]), Number(dir[1]), Number(dir[2])];
  if (!v.every(Number.isFinite)) return null;
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!(n > 1e-9)) return null;
  return [v[0] / n, v[1] / n, v[2] / n];
}
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// ─────────────────────────── 目录调色板 ────────────────────────────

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

/** `alpha < 1` 或自称 Trans/透明 —— 与 `round-search.mjs` / 23-C 同口径。 */
function isTransparentEntry(entry) {
  const alpha = Number(entry?.alpha);
  if (Number.isFinite(alpha) && alpha < 1) return true;
  const name = typeof entry?.name === 'string' ? entry.name : '';
  const zh = typeof entry?.zh === 'string' ? entry.zh : '';
  return /^Trans\b/i.test(name) || zh.includes('透明');
}

let FILE_COLORS = null;
function fileColors() {
  if (FILE_COLORS !== null) return FILE_COLORS;
  try {
    const p = path.join(__dirname, '../catalog/colors.json');
    FILE_COLORS = fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, 'utf8')).colors || {}) : {};
  } catch {
    FILE_COLORS = {};
  }
  return FILE_COLORS;
}

function colorsObject(catalog) {
  const fromCatalog = catalog && typeof catalog === 'object' ? catalog.colors : null;
  if (fromCatalog && typeof fromCatalog === 'object' && Object.keys(fromCatalog).length) return fromCatalog;
  return fileColors();
}

const PALETTE_CACHE = new WeakMap();

function paletteOf(colors) {
  if (colors && typeof colors === 'object' && PALETTE_CACHE.has(colors)) return PALETTE_CACHE.get(colors);
  const opaque = [];
  const transparent = [];
  const ids = Object.keys(colors || {}).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  for (const id of ids) {
    const entry = colors[String(id)];
    if (!entry || typeof entry !== 'object') continue;
    const rgb = entryRgb(entry);
    if (!rgb) continue;
    const base = {
      id,
      name: typeof entry.name === 'string' ? entry.name : String(id),
      rgb,
      lab: srgbToLab(rgb[0], rgb[1], rgb[2]),
    };
    if (isTransparentEntry(entry)) {
      const alpha = Number(entry.alpha);
      // 比例未知（缺 alpha）的透明色**不猜混合比**，因此不进混色假设族。
      if (Number.isFinite(alpha) && alpha > 0 && alpha < 1) transparent.push({ ...base, alpha });
    } else {
      opaque.push(base);
    }
  }
  const palette = { opaque, transparent };
  if (colors && typeof colors === 'object') PALETTE_CACHE.set(colors, palette);
  return palette;
}

/** 观测在"某个不透明色号 + 某种照明"下的最佳拟合。 */
function bestOpaqueFit(palette, lab) {
  let best = null;
  for (const entry of palette.opaque) {
    for (const k of LIGHTING) {
      const d = de(lab, srgbToLab(...shadeRgb(entry.rgb, k)));
      if (!best || d < best.de) best = { de: d, color: entry.id, name: entry.name, lighting: k };
    }
  }
  if (!best) return null;
  // 近色多解：与最佳解释同样好（+1.5 ΔE）的**其他**不透明色号也列出来（只记录，不改变判定）。
  const alternatives = [];
  for (const entry of palette.opaque) {
    if (entry.id === best.color) continue;
    let d = Infinity;
    for (const k of LIGHTING) d = Math.min(d, de(lab, srgbToLab(...shadeRgb(entry.rgb, k))));
    if (d <= best.de + TINT_AMBIGUITY_DE) alternatives.push({ color: entry.id, name: entry.name, de: round2(d) });
  }
  alternatives.sort((a, b) => a.de - b.de);
  return { ...best, alternatives: alternatives.slice(0, 4) };
}

/**
 * 观测在"透明族 × 底色候选 × 合成空间 × 照明"下的最佳拟合。
 * 逐透明族再取一次最优，用于"相近色多解"判定。
 */
function bestBlendFit(palette, lab, underlayCandidates) {
  const perTint = new Map();
  let best = null;
  for (const tint of palette.transparent) {
    const alpha = Number(tint.alpha);
    let tintBest = null;
    for (const under of underlayCandidates) {
      for (const space of COMPOSITE_SPACES) {
        for (const k of LIGHTING) {
          // 两种底层假设（见文件头）：
          //  · `observed`：底层 RGB 是**这台照片里实测**的（已含该处照明），只对透明层反照率乘 k；
          //  · `albedo`  ：底层只有目录反照率，整块贴片一起乘 k（k=1 时与 23-C 完全一致）。
          const predRgb = under.kind === 'observed'
            ? compositeRgb(shadeRgb(tint.rgb, k), under.rgb, alpha, space)
            : shadeRgb(compositeRgb(tint.rgb, under.rgb, alpha, space), k);
          const d = de(lab, srgbToLab(predRgb[0], predRgb[1], predRgb[2]));
          if (!tintBest || d < tintBest.de) {
            tintBest = { de: d, tint, under, space, lighting: k };
          }
        }
      }
    }
    if (!tintBest) continue;
    perTint.set(tint.id, tintBest);
    if (!best || tintBest.de < best.de) best = tintBest;
  }
  if (!best) return null;
  const tintAlternatives = [...perTint.values()]
    .filter((t) => t.tint.id !== best.tint.id && t.de <= best.de + TINT_AMBIGUITY_DE)
    .map((t) => ({ color: t.tint.id, name: t.tint.name, de: round2(t.de), underlay: t.under.color }))
    .sort((a, b) => a.de - b.de);
  return {
    de: best.de,
    tint: { color: best.tint.id, name: best.tint.name, alpha: Number(best.tint.alpha) },
    underlay: { color: best.under.id, name: best.under.name, kind: best.under.kind },
    space: best.space,
    lighting: best.lighting,
    tintAlternatives,
  };
}

const CONTRAST_CACHE = new WeakMap();

/**
 * 调色板阴性对照：把**每个不透明色号自己**当作观测（k=1 精确解释距离 0），看混色假设族能不能
 * 比它自己解释得更好（B 取全不透明族 = 最坏情况）。最大增益恒 ≤ 0 才有意义；实际生效的
 * `gainFloorDe = max(MIN_GAIN_DE, maxOpaqueGainDe + SAFETY_DE)`，于是"调色板里本来就有近似混色
 * 色的色号"不会让本模块开始乱否决。
 */
function paletteContrast(palette) {
  const cached = CONTRAST_CACHE.get(palette);
  if (cached) return cached;
  let worstGain = -Infinity;
  let closest = Infinity;
  if (palette.opaque.length && palette.transparent.length) {
    for (const obs of palette.opaque) {
      let best = Infinity;
      for (const tint of palette.transparent) {
        const alpha = Number(tint.alpha);
        for (const under of palette.opaque) {
          for (const space of COMPOSITE_SPACES) {
            const baseRgb = compositeRgb(tint.rgb, under.rgb, alpha, space);
            for (const k of LIGHTING) {
              const d = de(obs.lab, srgbToLab(...shadeRgb(baseRgb, k)));
              if (d < best) best = d;
            }
          }
        }
      }
      if (best < closest) closest = best;
      // 观测 = obs 自己：不透明解释在 k=1 时距离恒为 0。
      const gain = 0 - best;
      if (gain > worstGain) worstGain = gain;
    }
  }
  const result = {
    opaqueColors: palette.opaque.length,
    transparentColors: palette.transparent.length,
    maxOpaqueGainDe: Number.isFinite(worstGain) ? round2(worstGain) : null,
    closestOpaqueToBlendDe: Number.isFinite(closest) ? round2(closest) : null,
    minGainDe: Number.isFinite(worstGain) ? round2(Math.max(MIN_GAIN_DE, worstGain + SAFETY_DE)) : MIN_GAIN_DE,
  };
  CONTRAST_CACHE.set(palette, result);
  return result;
}

// ─────────────────────────── 可见托底件 / 底色观测 ────────────────────────────

const bytesPerPixel = (view) => {
  const img = view?.colorImg;
  if (!img || typeof img.length !== 'number') return 0;
  const total = view.w * view.h;
  if (img.length === total * 4) return 4;
  if (img.length === total * 3) return 3;
  return 0;
};

const viewShapeOk = (view) => !!view && typeof view === 'object'
  && Number.isFinite(view.w) && Number.isFinite(view.h) && view.w > 0 && view.h > 0
  && !!view.mask && view.mask.length >= view.w * view.h;

/** 读前景像素（**只取 RGB**，4 字节像素的 alpha 通道不参与任何判断）。 */
function readPixel(view, bpp, px, py) {
  const x = Math.round(px);
  const y = Math.round(py);
  if (x < 0 || y < 0 || x >= view.w || y >= view.h) return null;
  const p = y * view.w + x;
  if (!view.mask[p]) return null;
  if (view.holes && view.holes[p]) return null;
  const i = p * bpp;
  const img = view.colorImg;
  const rgb = [Number(img[i]), Number(img[i + 1]), Number(img[i + 2])];
  if (!rgb.every(Number.isFinite)) return null;
  return { rgb, p };
}

/** 3×3 全前景 + 与中心像素 ΔE ≤ 12：避开零件缝暗线、边缘混色与高光。 */
function neighbourhoodOk(view, bpp, px, py) {
  const x = Math.round(px);
  const y = Math.round(py);
  const r = EDGE_BLOCK_RADIUS;
  const center = readPixel(view, bpp, px, py);
  if (!center) return false;
  const centerLab = srgbToLab(center.rgb[0], center.rgb[1], center.rgb[2]);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= view.w || ny >= view.h) return false;
      const p = ny * view.w + nx;
      if (!view.mask[p]) return false;
      if (view.holes && view.holes[p]) return false;
      const i = p * bpp;
      const lab = srgbToLab(view.colorImg[i], view.colorImg[i + 1], view.colorImg[i + 2]);
      if (!(de(lab, centerLab) <= PIXEL_EDGE_TOLERANCE_DE)) return false;
    }
  }
  return true;
}

/**
 * 射线 vs 轴对齐盒（slab 法）：返回 {tmin, tmax}（未命中 null）。
 * 遮挡判据用 `tmax`：起点落在盒面/盒内、射线**进入**实体（tmax > ε）就算被挡；
 * 起点在盒的背面且射线离开（tmax ≤ 0）不算。
 */
function rayBox(origin, dir, box) {
  let tmin = -Infinity;
  let tmax = Infinity;
  const lo = [box.x0, box.y0, box.z0];
  const hi = [box.x1, box.y1, box.z1];
  for (let i = 0; i < 3; i++) {
    const o = origin[i];
    const d = dir[i];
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
  return tmax < 0 ? null : { tmin, tmax };
}

/** 世界多盒（`y` 从片换算成世界单位）；零件/姿态不受支持时返回 null（显式记录，不猜）。 */
function worldBoxesOf(part, partsCatalog, errors) {
  if (!part || typeof part !== 'object' || part.part == null) return [];
  const def = partsCatalog ? partsCatalog[part.part] : null;
  if (!def) return [];
  try {
    return partBoxes(part, def).map((b) => ({
      x0: Number(b.x0), x1: Number(b.x1),
      y0: Number(b.y0) * PLATE, y1: Number(b.y1) * PLATE,
      z0: Number(b.z0), z1: Number(b.z1),
    }));
  } catch (err) {
    const msg = `partBoxes(${String(part.id ?? part.part)}) 失败：${err && err.message ? err.message : String(err)}`;
    if (!errors.includes(msg)) errors.push(msg);
    return [];
  }
}

const unionBox = (boxes) => {
  let out = null;
  for (const b of boxes) {
    if (!out) { out = { ...b }; continue; }
    out.x0 = Math.min(out.x0, b.x0); out.x1 = Math.max(out.x1, b.x1);
    out.y0 = Math.min(out.y0, b.y0); out.y1 = Math.max(out.y1, b.y1);
    out.z0 = Math.min(out.z0, b.z0); out.z1 = Math.max(out.z1, b.z1);
  }
  return out;
};

/**
 * 直接托住圆板的那件（几何候选）：水平足印有交叠、顶面 y 接在圆板底面。
 * 只认**直接接触**——"隔一层"的件不可能是穿透过来的底色。
 */
function findSupportCell(platePart, plateBoxes, modelBoxes, excludedIds) {
  const plate = unionBox(plateBoxes);
  if (!plate) return { support: null, reason: 'plate-has-no-geometry' };
  let best = null;
  for (const { part, boxes } of modelBoxes) {
    if (!part || part.id == null) continue;
    if (excludedIds.has(String(part.id))) continue;
    if (String(part.id) === String(platePart.id)) continue;
    for (const b of boxes) {
      const ox = Math.min(b.x1, plate.x1) - Math.max(b.x0, plate.x0);
      const oz = Math.min(b.z1, plate.z1) - Math.max(b.z0, plate.z0);
      if (!(ox > 0 && oz > 0)) continue;
      if (Math.abs(b.y1 - plate.y0) > SUPPORT_EPS) continue;
      const overlap = ox * oz;
      if (overlap < MIN_SUPPORT_OVERLAP) continue;
      if (!best || overlap > best.overlap) best = { part, box: b, overlap };
    }
  }
  return best ? { support: best, reason: null } : { support: null, reason: 'no-supporting-part（圆板下方没有直接接触的件）' };
}

/**
 * 在托底件**顶面**上取样它**实际可见**的颜色（避开圆板足印盒、逐点遮挡检查）。
 * 返回聚合观测；没有足够可见像素时 `available:false` 并给出原因（"看不到"≠"是某色"）。
 */
function observeUnderlay(support, plateBox, view, dir, project, modelBoxes) {
  const part = support.part;
  const top = support.box.y1;
  const samples = [];
  const seen = new Set();
  let occluded = 0;
  let dropped = 0;
  const bpp = bytesPerPixel(view);
  if (!viewShapeOk(view) || !bpp) {
    return { available: false, reason: 'underlay-no-photo-pixels（该机位没有可读的颜色/掩膜）', samples: 0, occluded: 0, dropped: 0 };
  }
  const sampleDir = unitDir(dir);
  if (!sampleDir) {
    return { available: false, reason: 'underlay-unavailable（缺相机方向，不猜底色）', samples: 0, occluded: 0, dropped: 0 };
  }
  const others = [];
  for (const { part: other, boxes } of modelBoxes) {
    if (!other || other.id == null || String(other.id) === String(part.id)) continue;
    for (const b of boxes) others.push(b);
  }
  const px0 = Math.min(plateBox.x0, plateBox.x1) - PLATE_FOOTPRINT_MARGIN;
  const px1 = Math.max(plateBox.x0, plateBox.x1) + PLATE_FOOTPRINT_MARGIN;
  const pz0 = Math.min(plateBox.z0, plateBox.z1) - PLATE_FOOTPRINT_MARGIN;
  const pz1 = Math.max(plateBox.z0, plateBox.z1) + PLATE_FOOTPRINT_MARGIN;
  const x0 = support.box.x0 + UNDERLAY_INSET;
  const x1 = support.box.x1 - UNDERLAY_INSET;
  const z0 = support.box.z0 + UNDERLAY_INSET;
  const z1 = support.box.z1 - UNDERLAY_INSET;
  for (let x = x0; x <= x1 + 1e-9; x += UNDERLAY_STEP) {
    for (let z = z0; z <= z1 + 1e-9; z += UNDERLAY_STEP) {
      if (x >= px0 && x <= px1 && z >= pz0 && z <= pz1) continue; // 圆板足印盒内一律不算
      const point = [x, top - 1e-3, z];
      const [px, py] = project(point[0], point[1], point[2], view, (t) => t);
      if (!Number.isFinite(px) || !Number.isFinite(py)) { dropped++; continue; }
      const pixel = readPixel(view, bpp, px, py);
      if (!pixel) { dropped++; continue; }
      if (!neighbourhoodOk(view, bpp, px, py)) { dropped++; continue; }
      if (seen.has(pixel.p)) continue;
      let blocked = false;
      for (const box of others) {
        const hit = rayBox(point, sampleDir, box);
        if (hit !== null && hit.tmax > OCCLUSION_EPS) { blocked = true; break; }
      }
      if (blocked) { occluded++; continue; }
      seen.add(pixel.p);
      samples.push({ rgb: pixel.rgb, w: 1 });
    }
  }
  if (samples.length < MIN_UNDERLAY_PIXELS) {
    return {
      available: false,
      reason: occluded > 0
        ? `underlay-occluded（${occluded} 个取样点被其它件挡住）`
        : 'underlay-not-visible（该机位看不到托底件顶面）',
      samples: samples.length,
      occluded,
      dropped,
    };
  }
  return { available: true, reason: null, samples, occluded, dropped };
}

// 投影标定由调用方逐次传入（`grid.projectVoxelToView`）；本模块不使用任何全局可变状态。

/**
 * 底色候选集：照片匹配色号 + 重建模型记录色 + 观测附近的邻近色号；逐条核对"照片是否支持它"
 * （存在某个照明 k 使 |shade(albedo,k) − 观测| ≤ 12）。任何一方都不当真值。
 */
function underlayCandidates(palette, observedLab, observedRgb, modelColorId) {
  const nearest = [];
  for (const entry of palette.opaque) {
    let d = Infinity;
    let lighting = 1;
    for (const k of LIGHTING) {
      const dk = de(observedLab, srgbToLab(...shadeRgb(entry.rgb, k)));
      if (dk < d) { d = dk; lighting = k; }
    }
    nearest.push({ entry, de: d, lighting });
  }
  nearest.sort((a, b) => a.de - b.de);
  const best = nearest[0] || null;
  const chosen = new Map();
  const push = (item) => {
    if (!item || !item.entry) return;
    if (chosen.has(item.entry.id)) return;
    if (!(item.de <= UNDERLAY_MAX_DE)) return;
    chosen.set(item.entry.id, item);
  };
  push(best);
  if (Number.isFinite(modelColorId)) {
    push(nearest.find((n) => n.entry.id === modelColorId) || null);
  }
  for (const item of nearest.slice(0, UNDERLAY_MAX_CANDIDATES + 2)) {
    if (chosen.size >= UNDERLAY_MAX_CANDIDATES) break;
    if (best && item.de <= best.de + UNDERLAY_NEAR_DE) push(item);
  }
  const list = [...chosen.values()].map((item) => ({
    id: item.entry.id,
    name: item.entry.name,
    rgb: item.entry.rgb,
    de: item.de,
    lighting: item.lighting,
    kind: 'albedo',
  }));
  // 照片实测底色：**这台照片里**托底件可见像素的鲁棒聚合 RGB（已含该处照明/阴影）。
  // 它只是"底层影响"的直接观测，同样只是一个候选（见 `candidates`），不是真值。
  if (Array.isArray(observedRgb) && observedRgb.length >= 3 && observedRgb.every(Number.isFinite) && best) {
    list.unshift({
      id: best.entry.id,
      name: `${best.entry.name}(照片实测)`,
      rgb: observedRgb.slice(0, 3),
      de: 0,
      lighting: 1,
      kind: 'observed',
      measured: true,
    });
  }
  const spread = list.length > 1
    ? round2(Math.max(...list.map((c) => c.de)) - Math.min(...list.map((c) => c.de)))
    : 0;
  return { best, list, uncertaintyDe: spread };
}

// ─────────────────────────── 逐视角混色诊断 ────────────────────────────

const notApplicable = (extra) => ({
  schema: MIXTURE_SCHEMA,
  applicable: false,
  reason: null,
  level: 'none',
  risk: false,
  vetoEligible: false,
  ...extra,
});

/**
 * 一个视角的混色诊断。只用该视角自己的观测（`lab`/`pixels`/`state`）、目录调色板、
 * 以及该视角照片里**可见**的托底件取样；相机方向只用于跨视角非共线判定。
 */
function assessView(view, ctx) {
  const photoId = typeof view?.photoId === 'string' ? view.photoId : null;
  const base = {
    schema: MIXTURE_SCHEMA,
    applicable: false,
    reason: null,
    photoId,
    vetoEligible: false,
    underlay: null,
    opaque: null,
    blend: null,
    gainDe: null,
    tintAmbiguous: false,
    tintAlternatives: [],
    level: 'none',
    risk: false,
    note: null,
  };
  if (!photoId) return notApplicable({ ...base, reason: 'view-has-no-photoId' });
  // 候选几何合同缺陷（只在物理不合格的候选里会走到这里；物理合格时入口已显式抛错）。
  if (ctx.geometryFailure) return notApplicable({ ...base, reason: ctx.geometryFailure });
  if (!ctx.platePart) {
    return notApplicable({ ...base, reason: 'added-part-missing（candidate.model.parts 里找不到这颗新增圆板）' });
  }
  if (!labOk(view?.lab)) return notApplicable({ ...base, reason: 'view-has-no-observed-lab' });
  const pixels = Number(view.pixels);
  if (!(Number.isFinite(pixels) && pixels >= MIN_PIXELS_RELIABLE)) {
    return notApplicable({ ...base, reason: 'few-reliable-pixels（有效像素不足，不据此判定）' });
  }
  if (!ctx.palette.transparent.length) {
    return notApplicable({ ...base, reason: 'palette-has-no-transparent-family' });
  }
  const under = ctx.underlayFor(view);
  if (!under.available) {
    return notApplicable({
      ...base,
      reason: under.reason,
      // 不适用也要把"为什么没有底色证据"写清楚（看不到 / 被挡 / 没有照片），不是静默弃权。
      underlay: under.summary || {
        available: false,
        reason: under.reason,
        samples: Number.isFinite(under.samples) ? under.samples : null,
        occluded: Number.isFinite(under.occluded) ? under.occluded : null,
        dropped: Number.isFinite(under.dropped) ? under.dropped : null,
      },
    });
  }
  const lab = view.lab.slice(0, 3).map(Number);
  const opaque = bestOpaqueFit(ctx.palette, lab);
  const blend = bestBlendFit(ctx.palette, lab, under.candidates.map((c) => ({
    id: c.id, name: c.name, rgb: c.rgb, kind: c.kind,
  })));
  if (!opaque) return notApplicable({ ...base, reason: 'palette-has-no-opaque-color', underlay: under.summary });
  if (!blend) return notApplicable({ ...base, reason: 'palette-has-no-blend-hypothesis', underlay: under.summary });
  const gain = opaque.de - blend.de;
  const tintAmbiguous = blend.tintAlternatives.length > 0;
  const vetoEligible = view.state === 'supports';
  const common = {
    ...base,
    applicable: true,
    vetoEligible,
    underlay: under.summary,
    opaque: {
      de: round2(opaque.de),
      color: opaque.color,
      name: opaque.name,
      lighting: opaque.lighting,
      alternatives: opaque.alternatives,
    },
    blend: {
      de: round2(blend.de),
      tint: blend.tint,
      underlay: {
        color: blend.underlay.color,
        name: blend.underlay.name,
        kind: blend.underlay.kind,
        lighting: blend.underlay.kind === 'observed' ? null : blend.lighting,
      },
      space: blend.space,
      lighting: blend.lighting,
    },
    gainDe: round2(gain),
    tintAmbiguous,
    tintAlternatives: blend.tintAlternatives,
  };
  const strong = vetoEligible
    && opaque.de >= MIN_OPAQUE_DE
    && blend.de <= MAX_BLEND_DE
    && gain >= ctx.gainFloor;
  if (strong && !tintAmbiguous) {
    return {
      ...common,
      reason: MIXTURE_REASONS.MIXED,
      level: 'mixing',
      risk: true,
      note: `不透明解释不成立（最近 ${opaque.name}(${opaque.color}) 还差 ${round2(opaque.de)} ΔE，照明 k=${opaque.lighting}），`
        + `而 ${blend.tint.name}(α=${blend.tint.alpha}) 叠在可见底色 ${blend.underlay.name}(${blend.underlay.color}) 上`
        + `只要 ${round2(blend.de)} ΔE（k=${blend.lighting}，${blend.space} 合成，增益 ${round2(gain)} ΔE）`,
    };
  }
  if (strong && tintAmbiguous) {
    return {
      ...common,
      reason: MIXTURE_REASONS.TINT_AMBIGUOUS,
      level: 'ambiguous',
      risk: false,
      note: `混色解释成立但透明族不唯一（${blend.tint.name} 与 `
        + `${blend.tintAlternatives.map((t) => `${t.name}(${t.color})`).join('/')} 相差 ≤${THRESHOLDS.tintAmbiguityDe} ΔE），`
        + '相近色多解 ⇒ 不归属、不据此否决',
    };
  }
  if (blend.de <= AMBIGUOUS_BLEND_DE && gain >= AMBIGUOUS_GAIN_DE) {
    return {
      ...common,
      reason: MIXTURE_REASONS.AMBIGUOUS_BLEND,
      level: 'ambiguous',
      risk: false,
      note: `混色解释比不透明解释好 ${round2(gain)} ΔE（拟合 ${round2(blend.de)} ΔE），`
        + `但不满足"不透明解释客观不成立"（最近 ${opaque.name} 差 ${round2(opaque.de)} ΔE）或未达增益门槛 ${ctx.gainFloor} ΔE，不据此否决`,
    };
  }
  const opaqueExplained = opaque.de < MIN_OPAQUE_DE;
  const why = opaqueExplained
    ? `不透明解释成立（离 ${opaque.name}(${opaque.color}) 仅 ${round2(opaque.de)} ΔE）`
    : `混色拟合不足（最佳 ${round2(blend.de)} ΔE，增益 ${round2(gain)} ΔE）`;
  return {
    ...common,
    reason: opaqueExplained ? MIXTURE_REASONS.OPAQUE_EXPLAINED : MIXTURE_REASONS.BLEND_FIT_POOR,
    level: 'none',
    risk: false,
    note: why,
  };
}

// ─────────────────────────── 件级裁决（只允许再降级）───────────────────────────

function nonCollinear(dirA, dirB) {
  if (!dirA || !dirB) return false;
  return Math.abs(dot3(dirA, dirB)) <= NON_COLLINEAR_DOT;
}

function decidePart(views, dirById) {
  const mixtureViews = views.map((v) => v.mixture).filter((m) => m && m.applicable === true);
  const risky = mixtureViews.filter((m) => m.risk === true && m.vetoEligible === true);
  const summary = {
    schema: MIXTURE_SCHEMA,
    assessed: mixtureViews.length > 0,
    applicableViews: mixtureViews.length,
    riskViews: risky.length,
    level: 'none',
    risk: false,
    vetoed: false,
    reason: '',
    tint: null,
    photoIds: [],
    maxAbsDot: null,
    crossView: { tints: [], inconsistent: false },
    underlays: [],
    edit: null,
  };
  if (!views.length) return { ...summary, reason: 'no-views（外部证据没有给出任何视角，弃权不猜）' };
  if (!mixtureViews.length) {
    const notes = [];
    for (const v of views) {
      const why = v.mixture?.reason;
      if (!why) continue;
      const note = `${v.photoId ?? '?'}=${why}`;
      if (!notes.includes(note)) notes.push(note);
    }
    return { ...summary, reason: `无可用混色诊断（${notes.join(', ') || '无可靠观测/底色支撑'}）` };
  }

  // 风险票：同一 photoId 只算一次。**归属哪个透明族不是否决前提**（见文件头）：否决的是
  // "观测根本不像一颗不透明件，而像叠在照片可见底色上的一次混色"这件事；透明族归属的歧义
  // 只记录在 crossView / tintAlternatives 里，不拿"近色多解"当否决理由，也不拿它当否决前置。
  const byPhoto = new Map();
  for (const m of risky) {
    if (!m.photoId || byPhoto.has(m.photoId)) continue;
    byPhoto.set(m.photoId, m);
  }
  const ids = [...byPhoto.keys()];
  let pair = null;
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const da = dirById.get(ids[i]);
      const dbb = dirById.get(ids[j]);
      if (!nonCollinear(da, dbb)) continue;
      const absDot = Math.abs(dot3(da, dbb));
      if (!pair || absDot < pair.absDot) pair = { a: ids[i], b: ids[j], absDot };
    }
  }
  const tintList = [];
  for (const m of byPhoto.values()) {
    const t = m.blend && m.blend.tint;
    if (!t) continue;
    const hit = tintList.find((x) => x.color === t.color);
    if (hit) hit.photoIds.push(m.photoId);
    else tintList.push({ color: t.color, name: t.name, photoIds: [m.photoId] });
  }
  const crossView = {
    tints: tintList.map((t) => ({ ...t, photoIds: t.photoIds.slice() })),
    inconsistent: tintList.length > 1,
  };
  const underlaysOf = (list) => list.map((m) => ({
    photoId: m.photoId,
    color: m.blend.underlay.color,
    name: m.blend.underlay.name,
    source: m.underlay && m.underlay.source,
    observedDe: m.underlay && m.underlay.matched ? m.underlay.matched.de : null,
    uncertaintyDe: m.underlay ? m.underlay.uncertaintyDe : null,
    blendDe: m.blend.de,
    lighting: m.blend.lighting,
  }));
  const allUnderlays = underlaysOf([...byPhoto.values()]);
  const inconsistentNote = crossView.inconsistent
    ? `；跨机位归属不一致（${tintList.map((t) => `${t.name}(${t.color})@${t.photoIds.join('+')}`).join(' vs ')}），`
      + '故只判"混色风险"、不归属某一透明色'
    : tintList.length
      ? `；两台机位都指向 ${tintList[0].name}(${tintList[0].color}) α=${tintList[0].alpha ?? byPhoto.get(tintList[0].photoIds[0])?.blend.tint.alpha}`
      : '';

  if (pair) {
    const tintOf = byPhoto.get(pair.a).blend.tint;
    return {
      ...summary,
      assessed: true,
      level: 'mixing',
      risk: true,
      tint: tintList.length === 1 ? { color: tintOf.color, name: tintOf.name, alpha: tintOf.alpha } : null,
      photoIds: ids.slice(),
      maxAbsDot: round4(pair.absDot),
      crossView,
      underlays: allUnderlays,
      reason: `混色风险：${pair.a} 与 ${pair.b} 两台非共线支持机位（|dot|=${round4(pair.absDot)}）上，`
        + `观测都只有按 α 合成解释才通（拟合 ≤${MAX_BLEND_DE} ΔE），而离所有不透明色号都 ≥${MIN_OPAQUE_DE} ΔE；`
        + `底色来自各自照片里实际可见的托底件（${allUnderlays.map((u) => `${u.photoId}:${u.name}(${u.color})`).join(' / ')}）`
        + inconsistentNote
        + '——这是风险识别，不是透明度证明；建议色原样保留，只撤支持',
    };
  }
  if (tintList.length || mixtureViews.some((m) => m.level === 'ambiguous')) {
    const detail = ids.length
      ? `${ids.length} 条可靠混色视角${ids.length >= 2 ? '的机位共线' : '（单张照片不能投票）'}`
      : '没有可靠的支持视角同时满足混色风险门槛';
    return {
      ...summary,
      assessed: true,
      level: 'ambiguous',
      tint: tintList.length === 1 ? byPhoto.get(tintList[0].photoIds[0]).blend.tint : null,
      photoIds: ids.slice(),
      crossView,
      underlays: allUnderlays,
      reason: `材质歧义（未达否决门槛）：${detail}`
        + `，且${mixtureViews.filter((m) => m.level === 'mixing' || m.level === 'ambiguous').map((m) => `${m.photoId}=${m.gainDe}ΔE`).join(', ') || '无'}`
        + `${crossView.inconsistent ? '；跨机位归属不一致，只记风险' : ''}，不据此否决`,
    };
  }
  return {
    ...summary,
    assessed: true,
    crossView,
    reason: '无混色证据：列视角的观测都能用某种不透明色号（含照明假设）解释，不否决',
  };
}

// ─────────────────────────── 入口 ────────────────────────────

function assertBaseShape(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.parts)) {
    throw new Error(`round-material-review：23-C 回包必须是 {parts:[]}（收到 ${raw === null ? 'null' : typeof raw}）`);
  }
  return raw;
}

/**
 * 圆板材料/混色风险复核（23-C 的进一步诊断与**仅降级**）。
 *
 * @param {object} input
 * @param {object} input.model **替换前**的原模型（原样传给 23-C；不含新增圆板，不参与新增件几何）
 * @param {object} input.candidate `{id,kind:'round',model,removedIds,addedIds,physical}`；
 *   `candidate.model.parts` 是**替换后**的完整候选，是本模块唯一的几何来源
 * @param {object} input.catalog  合并目录 `{parts:{}, colors:{}}`（只读）
 * @param {object} input.grid     含 `colorViews` / `projectVoxelToView`（只读）
 * @returns {{parts: Array, stats: object}} `parts` 与 23-C 同契约；逐视角多 `mixture`、
 *   逐件多 `mixture`，并在**风险足够**时把 `supported` 再降为 `false`（`color` 恒不变）。
 */
export function reviewRoundMaterial(input = {}) {
  const { model, candidate, catalog, grid } = input || {};
  const base = assertBaseShape(baseEstimateRoundMaterialColors({ model, candidate, catalog, grid }));

  const colors = colorsObject(catalog);
  const palette = paletteOf(colors);
  const contrast = paletteContrast(palette);
  const gainFloor = contrast.minGainDe;
  const partsCatalog = catalog && catalog.parts ? catalog.parts : {};
  const errors = [];

  // ── 候选几何合同（真实调用里 `model` 是"原方板基线"，新增件只存在于 `candidate.model`）──
  // 原 `model` 只作为 23-C 的输入基线（原样传给 `estimateRoundMaterialColors`，不改动）；
  // **新增件的几何、遮挡与托底一律只看替换后的候选模型 `candidate.model.parts`**：
  //  · 原 `model.parts` 里根本没有圆板（那就是"680 个 plate-not-in-model"的根因），
  //    拿它当索引会把每一颗都判成"找不到几何"；
  //  · `removedIds` 里的旧方板在候选模型里已被删掉：既不当托底、也不当遮挡；
  //  · `addedIds` 里的新增件只可能挡住别的取样点，**永远不能当托底**。
  const physicalValid = candidate?.physical?.valid === true;
  const addedIds = Array.isArray(candidate?.addedIds) ? candidate.addedIds : [];
  const removedIds = Array.isArray(candidate?.removedIds) ? candidate.removedIds : [];
  const candidateParts = Array.isArray(candidate?.model?.parts) ? candidate.model.parts : null;
  const contractFailures = [];
  const reportContractFailure = (msg) => {
    const text = `候选几何合同缺陷：${msg}`;
    if (!contractFailures.includes(text)) contractFailures.push(text);
    if (!errors.includes(text)) errors.push(text);
  };
  if (base.parts.length && candidateParts === null) {
    reportContractFailure('缺少 candidate.model.parts（替换后完整候选），无法定位新增件几何');
  }
  {
    const seen = new Set();
    for (const id of addedIds) {
      const key = String(id);
      if (seen.has(key)) { reportContractFailure(`addedIds 重复：${key}`); break; }
      seen.add(key);
    }
  }
  const addedKeySet = new Set(addedIds.map(String));
  const removedKeySet = new Set(removedIds.map(String));
  const candidatePartList = candidateParts || [];
  const byId = new Map();
  const byIdCount = new Map();
  for (const part of candidatePartList) {
    if (!part || part.id == null) continue;
    const key = String(part.id);
    byId.set(key, part);
    byIdCount.set(key, (byIdCount.get(key) || 0) + 1);
  }
  // 逐件解析：只认新增件在**候选模型**里的那一件；缺失/重复都是候选缺陷（不是"不适用"）。
  const resolvedById = new Map();
  if (candidateParts !== null) {
    for (const entry of base.parts) {
      if (!entry || typeof entry !== 'object' || entry.id === undefined) continue;
      const key = String(entry.id);
      const count = byIdCount.get(key) || 0;
      if (removedKeySet.has(key)) {
        reportContractFailure(`新增件 ${key} 同时出现在 removedIds（同一件既删又加）`);
        continue;
      }
      if (count === 0) reportContractFailure(`新增件 ${key} 不在 candidate.model.parts（新增件几何缺失）`);
      else if (count > 1) reportContractFailure(`新增件 ${key} 在 candidate.model.parts 中出现 ${count} 次（重复新增 ID）`);
      else resolvedById.set(key, byId.get(key));
    }
  }
  // 物理有效候选出现合同缺陷 ⇒ **显式失败**，绝不静默降级成"不适用"。
  if (physicalValid && contractFailures.length) {
    throw new Error(`round-material-review：${contractFailures.join('；')}（candidate.physical.valid=true）`);
  }
  const contractReason = contractFailures.length ? contractFailures.join('；') : null;
  // 防御性排除：即使某个候选把已删的旧件仍留在 candidate.model 里，也既不托底也不遮挡。
  const geometryParts = candidatePartList
    .filter((p) => p && p.id != null && !removedKeySet.has(String(p.id)));

  // 新增件永远不能当托底（`excluded` 只用于托底搜索，不用于遮挡）。
  const excluded = new Set(addedKeySet);

  const dirById = new Map();
  const colorViews = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  for (const view of colorViews) {
    const id = typeof view?.photoId === 'string' && view.photoId.trim() ? view.photoId : null;
    const dir = unitDir(view?.cam?.dir);
    if (id && dir && !dirById.has(id)) dirById.set(id, dir);
  }
  const viewByPhotoId = new Map();
  for (const view of colorViews) {
    if (typeof view?.photoId === 'string' && !viewByPhotoId.has(view.photoId)) viewByPhotoId.set(view.photoId, view);
  }

  const project = typeof grid?.projectVoxelToView === 'function' ? grid.projectVoxelToView : null;

  // 几何多盒**按件只算一次**（与机位无关）；逐视角取样只读这份缓存。
  // 来源是**候选模型**（已剔除 removedIds、保留 addedIds 作为真实遮挡物）。
  const modelBoxes = geometryParts
    .map((p) => ({ part: p, boxes: worldBoxesOf(p, partsCatalog, errors) }));

  const ctx = {
    palette,
    gainFloor,
    platePart: null,
    geometryFailure: contractReason,
    underlayFor: () => ({ available: false, reason: 'no-underlay-computed' }),
  };

  const stats = {
    schema: STATS_SCHEMA,
    baseSchema: base.stats && typeof base.stats.schema === 'string' ? base.stats.schema : null,
    thresholds: { ...THRESHOLDS, gainFloorDe: gainFloor },
    palette: {
      opaque: palette.opaque.length,
      transparent: palette.transparent.length,
      paletteContrastDe: contrast.maxOpaqueGainDe,
      closestOpaqueToBlendDe: contrast.closestOpaqueToBlendDe,
      gainFloorDe: gainFloor,
    },
    partCount: base.parts.length,
    geometry: {
      source: 'candidate.model.parts',
      candidateModelPresent: candidateParts !== null,
      candidateParts: candidatePartList.length,
      addedIds: [...addedKeySet],
      removedIds: [...removedKeySet],
      removedExcluded: true,
      resolvedAddedParts: resolvedById.size,
      contractFailures: contractFailures.slice(),
    },
    mixtureAssessedParts: 0,
    applicableViews: 0,
    riskViews: 0,
    riskParts: 0,
    furtherVetoedParts: 0,
    alreadyUnsupportedRiskParts: 0,
    crossViewInconsistentParts: 0,
    tintAmbiguousViews: 0,
    levelCounts: { none: 0, ambiguous: 0, mixing: 0 },
    preserved: { supported: 0, unsupported: 0, colorless: 0, conflict: 0 },
    downgraded: [],
    errors,
  };

  const out = [];
  for (const entry of base.parts) {
    if (!entry || typeof entry !== 'object' || entry.id === undefined) {
      throw new Error('round-material-review：23-C 回包里出现没有 id 的行（回包缺陷，显式失败）');
    }
    const entryKey = String(entry.id);
    const platePart = resolvedById.get(entryKey) || null;
    const plateBoxes = platePart ? worldBoxesOf(platePart, partsCatalog, errors) : [];
    const plateBox = unionBox(plateBoxes);
    const supportInfo = plateBoxes.length
      ? findSupportCell(platePart, plateBoxes, modelBoxes, excluded)
      : { support: null, reason: 'plate-has-no-geometry（模型里这颗圆板没有多盒）' };

    // 逐视角底色观测（每台照片各算一次；同一视角只算一次）。
    const underlayCache = new Map();
    const underlayFor = (view) => {
      const photoId = typeof view?.photoId === 'string' ? view.photoId : null;
      if (photoId && underlayCache.has(photoId)) return underlayCache.get(photoId);
      let result;
      const liveView = photoId ? viewByPhotoId.get(photoId) || view : view;
      if (!plateBox || !liveView || typeof liveView !== 'object') {
        result = { available: false, reason: 'underlay-unavailable（缺底面色几何或照片）' };
      } else if (!supportInfo.support) {
        result = { available: false, reason: supportInfo.reason || 'no-supporting-part' };
      } else {
        const dir = unitDir(liveView?.cam?.dir);
        if (!dir || typeof project !== 'function') {
          result = { available: false, reason: 'underlay-unavailable（缺相机方向/投影标定，不猜底色）' };
        } else {
          const obs = observeUnderlay(supportInfo.support, plateBox, liveView, dir, project, modelBoxes);
          if (!obs.available) {
            result = { available: false, reason: obs.reason, samples: obs.samples, occluded: obs.occluded, dropped: obs.dropped };
          } else {
            const agg = robustAggregateLab(obs.samples, { outlierK: 3, outlierMinSamples: 3, minKept: 2 });
            const observedLab = agg.lab.slice(0, 3);
            // 照片实测底色的 RGB：只用**未被鲁棒聚合判为离群**的同一批样本（权重均值）。
            let sumW = 0;
            const sumRgb = [0, 0, 0];
            for (let i = 0; i < obs.samples.length; i++) {
              if (agg.kept && agg.kept[i] === 0) continue;
              const w = Number(obs.samples[i].w) > 0 ? Number(obs.samples[i].w) : 1;
              sumW += w;
              sumRgb[0] += obs.samples[i].rgb[0] * w;
              sumRgb[1] += obs.samples[i].rgb[1] * w;
              sumRgb[2] += obs.samples[i].rgb[2] * w;
            }
            const observedRgb = sumW > 0 ? sumRgb.map((v) => v / sumW) : null;
            const modelColorRaw = supportInfo.support.part.color;
            const modelColorId = Number.isFinite(Number(modelColorRaw)) ? Number(modelColorRaw) : null;
            const cands = underlayCandidates(palette, observedLab, observedRgb, modelColorId);
            if (!cands.best || cands.best.de > UNDERLAY_MAX_DE) {
              result = {
                available: false,
                reason: `underlay-match-poor（可见底色离所有不透明色号都 >${UNDERLAY_MAX_DE} ΔE，照片不支持任何候选底色）`,
                samples: obs.samples,
                occluded: obs.occluded,
                dropped: obs.dropped,
              };
            } else {
              const modelEntry = modelColorId != null
                ? palette.opaque.find((p) => p.id === modelColorId) || null
                : null;
              const matched = cands.best.entry;
              result = {
                available: true,
                reason: null,
                summary: {
                  available: true,
                  source: 'photo-visible-support-part',
                  partIds: [String(supportInfo.support.part.id)],
                  photoId,
                  observedLab: observedLab.map((v) => round2(v)),
                  observedRgb: observedRgb ? observedRgb.map((v) => round2(v)) : null,
                  measuredRgbRole: 'photo-measured-underlay（已含该处照明；仅作候选，非真值）',
                  matched: { color: matched.id, name: matched.name, de: round2(cands.best.de), lighting: cands.best.lighting },
                  modelColor: modelEntry ? modelEntry.id : (modelColorId != null ? modelColorId : null),
                  modelColorName: modelEntry ? modelEntry.name : null,
                  modelAgrees: modelEntry ? modelEntry.id === matched.id : null,
                  candidates: cands.list.map((c) => ({
                    color: c.id,
                    name: c.name,
                    de: round2(c.de),
                    kind: c.kind,
                    lighting: c.lighting,
                  })),
                  uncertaintyDe: cands.uncertaintyDe,
                  samples: obs.samples.length,
                  occluded: obs.occluded,
                  dropped: obs.dropped,
                },
                candidates: cands.list,
              };
            }
          }
        }
      }
      if (photoId) underlayCache.set(photoId, result);
      return result;
    };
    ctx.platePart = platePart;
    ctx.underlayFor = underlayFor;

    const views = Array.isArray(entry.views) ? entry.views : [];
    // 统一走 `assessView`：几何合同缺陷 / 新增件缺失都由它给出**非空 reason**
    // （绝不使用 `plate-not-in-model`——那会被 24-E 判成"诊断没看到这颗圆板"的错误）。
    const withMixture = views.map((v) => ({ ...v, mixture: assessView(v, ctx) }));
    const decision = decidePart(withMixture, dirById);
    ctx.underlayFor = () => ({ available: false, reason: 'no-underlay-computed' });

    // 统计
    if (entry.supported === true) stats.preserved.supported++;
    else stats.preserved.unsupported++;
    if (entry.color === null || entry.color === undefined) stats.preserved.colorless++;
    if (entry.conflict !== null && entry.conflict !== undefined) stats.preserved.conflict++;
    for (const v of withMixture) {
      if (v.mixture && v.mixture.applicable === true) stats.applicableViews++;
      if (v.mixture && v.mixture.risk === true) stats.riskViews++;
      if (v.mixture && v.mixture.tintAmbiguous === true) stats.tintAmbiguousViews++;
    }
    if (decision.assessed) stats.mixtureAssessedParts++;
    if (decision.risk) stats.riskParts++;
    stats.levelCounts[decision.level] = (stats.levelCounts[decision.level] || 0) + 1;
    if (decision.crossView && decision.crossView.inconsistent) stats.crossViewInconsistentParts++;

    const next = { ...entry, views: withMixture, mixture: decision };
    // 只允许再降级：base 已撤销支持的件不再改（不二次折扣）；color/evidence/conflict/materialRisk 不动。
    if (decision.risk === true && entry.supported === true) {
      next.supported = false;
      next.weak = true;
      next.transparentAmbiguity = true;
      const before = Number(entry.confidence) || 0;
      next.confidence = round4(clamp01(before) * VETO_CONFIDENCE_SCALE);
      const reason = typeof entry.reason === 'string' ? entry.reason : '';
      next.reason = `${reason ? `${reason}；` : ''}24-C 混色风险进一步否决（建议色 ${String(entry.color)} 保留不变）：${decision.reason}`;
      next.mixture = {
        ...decision,
        vetoed: true,
        edit: { supported: 'true->false', confidenceBefore: round4(before), confidenceAfter: next.confidence },
      };
      stats.furtherVetoedParts++;
      stats.downgraded.push({
        id: entry.id,
        color: entry.color,
        confidenceBefore: round4(before),
        confidenceAfter: next.confidence,
        tint: decision.tint,
        photoIds: decision.photoIds,
        underlays: decision.underlays,
      });
    } else if (decision.risk === true) {
      // 风险成立但本来就不受支持：只记录，不改任何字段（不新增、不升级）。
      if (entry.supported !== true) stats.alreadyUnsupportedRiskParts++;
    }
    out.push(next);
  }
  return { parts: out, stats };
}

/**
 * 与 23-C 同名导出：下游可以把它当作 `estimateRoundMaterialColors` 的原地替代。
 * 语义上它只是"多了逐视角 `mixture` 诊断、且只可能再降一层支持"。
 */
export const estimateRoundMaterialColors = reviewRoundMaterial;
export const reviewRoundMaterialColors = reviewRoundMaterial;
export default reviewRoundMaterial;
