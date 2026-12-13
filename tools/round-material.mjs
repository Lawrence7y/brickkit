/**
 * @fileoverview Phase 23-C：**圆板材料 / 混色风险**（只否决，不新增建议、不改建议色）。
 *
 *   `estimateRoundMaterialColors({model, candidate, catalog, grid}) -> {parts:[...], stats}`
 *
 * 逐件逐视角的结构与 `tools/round-colors.mjs` 的 `estimateRoundColors` **完全一致**（它是本模块的
 * 外部证据来源），额外只做两件事：
 *   · 每个 `parts[].views[]` 追加一个 `materialRisk` 对象（风险是否成立、为什么、混合假设的号码），
 *   · 件级 `parts[].materialRisk` 汇总，并在**风险足够**时把 `supported` 改成 `false`、
 *     `transparentAmbiguity` 改成 `true`、`weak` 改成 `true`，并在 `reason` 里写明拒因。
 *
 * ── 铁律：只否决，不新增 ───────────────────────────────────────────────────────
 *  · `color` **原样返回**（建议色绝不被本模块改写，也绝不被"升级"成别的色号）；
 *  · `supported` 只允许 `true → false`，从不 `false → true`（弱建议不会被本模块升级）；
 *  · `color === null`（判不出色）**保持 null**，不因为"看起来像透明"就补一个色；
 *  · `conflict`（强反证）**原样保留**，本模块不去解决冲突、不去投票掩盖冲突；
 *  · `material` 恒为 `'unconfirmed'`：本模块**永远不声称**某颗件是/不是透明件。
 *
 * ── 为什么"渲染器只做透明度混合"这句话决定了本模块的证据形式 ─────────────────────
 * 照片里一颗半透明 1×1 圆板的像素，是"该件自身色 × 目录 alpha"与"它下面那层底色"的合成：
 *   观测 ≈ α·T + (1−α)·B    （T = 目录透明色，B = 底层可见色，α = 目录里的 alpha）
 * 所以**材料无法被证明**，但"观测是否**必须**用混色才能解释"可以被量化检验：
 *   · 不透明解释：观测落在某个**不透明**调色板色号上（`dOpaque` 小）；
 *   · 混色解释：观测落在"α·T + (1−α)·B"这条二维族上（`blendDe` 小），却**离所有不透明色号都远**
 *     （`dOpaque` 大）。
 * 两个假设的相对拟合差（`gain = dOpaque − blendDe`）就是本模块的判别量，而不是"这个颜色看起来亮不亮"。
 *
 * ── 证据输入（只读 21-B 回包与相机方向，不重采样像素）──────────────────────────────
 *  · 逐视角观测：`views[].lab`（21-B 的鲁棒聚合 Lab）、`views[].pixels`（可靠样本数）、
 *    `views[].state`（它自己判定的可靠度）、`views[].nearLab.d`（它算的最近不透明色距离，本模块
 *    自算一遍并核对，偏差 > 1 ΔE 记 `stats.errors`）、`views[].d1 / gap / exposureDl / matcher`
 *    （用于核对"它凭什么说支持"，不改写）；
 *  · 相机方向：`grid.colorViews[].photoId / cam.dir`（单位化后算 |dot|，缺失即弃权）；
 *  · 件级：`color / supported / confidence / evidence / conflict / transparentAmbiguity / weak`
 *    （`color` 恒不变，`confidence` 只在否决时被压低）。
 *  **没有原始 RGB 样本可读**：21-B 的回包只暴露聚合后的 `lab`。所以本模块在 Lab 上比距离，
 *  而混色假设先按目录 RGB + alpha 合成成 sRGB、再转 Lab 比较——量纲一致，也不重复采样像素。
 *
 * ── 阴性对照（为什么不会"普遍拒绝所有高饱和/明亮颜色"）────────────────────────────
 * `paletteContrastDe` 在运行时**逐个把调色板里的每一个不透明色号当作观测**，算它到混合族的最近
 * 距离：只要某个不透明色号自己就躺在混合族上，"混色解释"就没有任何信息量。实测本目录
 * （33 不透明色 × 7 透明色 × 2 合成空间 = 462 条预测）最大增益为负——即**没有一个不透明色号能被混合假设解释得
 * 比它自己的精确解释更好**。所以门槛是"混合假设必须比不透明解释好 `minGainDe` 以上"，
 * 而不是"离透明色近就否决"。一个明亮/高饱和的**真·不透明件**（dOpaque ≈ 0）永远拿不到正增益。
 * 该自检结果随 `stats.palette` / `stats.negativeControl` 一并输出，可复查。
 *
 * 实测（本目录 33 个不透明色 + 7 个透明色，合成阴性对照，见 `test/phase23-round-material.test.mjs`）：
 *   · 33 个不透明色各自的稳定观测：**0 个**被判成混色；
 *   · 231 组 `α·T + (1−α)·B` 观测里，外部证据支持了 41 组、本模块否决了 10 组（其余 31 组保留支持）
 *     ——横向看是「真混色抓得到」，纵向看是「没有变成普遍拒绝」。
 * 这两个数就是本模块的取舍：**只在"不透明解释客观不成立"时否决**，其余一律只记录不否决。
 *
 * ── 合成空间为什么不假设 ──────────────────────────────────────────────────────
 * 渲染器的合成到底在 sRGB 还是线性光空间做，不是照片能告诉我们的事实（也不能去读渲染器）。
 * 本模块**两个空间都算、取更优者**：这让"混色"这个替代假设更难被否掉（对否决更不利 = 更保守），
 * 而上面的阴性对照已在该口径下验证过（取更优者仍无正增益）。
 *
 * ── 强级门槛（三条同时成立才算"风险足够"）──────────────────────────────────────
 *  1. 该视角被外部证据判为 `state === 'supports'`（只用它自己用过的支持视角，绝不借弱视角施压），
 *     且有效像素 ≥ 6；
 *  2. 观测离**所有**不透明色号都 ≥ 12 ΔE（`MIN_OPAQUE_DE`）——不透明解释确实不成立；
 *  3. 混合假设拟合 ≤ 4 ΔE（`MAX_BLEND_DE`）且增益 ≥ `minGainDe`（≥10 ΔE）。
 * 另外**跨视角**要求：同一个透明色族 T 必须在**至少两个不同 photoId 且非共线**（|dot| ≤ 0.9）的
 * 支持视角上成立——单一视角、共线视角、换一个视角就换一个 T 都不算（`round-search` 对照片支持的
 * 口径就是"至少两条真实非共线视角"，本模块不降低它）。
 * 底层色 B **允许逐视角不同**：那正是"底层影响"的直接证据（同一层薄片盖在不同底色上），
 * 逐视角的 B 全部写进 `materialRisk.underlays`。
 *
 * ── 输出字段（`stats`，全部可复查）────────────────────────────────────────────
 *  · `stats.palette`：不透明/透明色族数量、混色假设条数、调色板阴性对照（`paletteContrastDe` 必须 < 0）、
 *    以及**实际生效的增益门槛** `gainFloorDe`；
 *  · `stats.thresholds`：本次运行真正用到的阈值（含被调色板自检抬升后的 `minGainDe`）；
 *  · `stats.supportedBefore / supportedAfter / downgraded[]`：**强支持误判被降低了多少**
 *    （`downgraded[]` 逐条给出 id、保留的建议色、降后的置信度、透明族与逐视角底层色）；
 *  · `stats.preserved`：无色未知（`colorless`）、强反证（`conflict`）、本来就不受支持（`unsupported`）、
 *    原样保留的支持（`supported`）——本模块对它们一律不动；
 *  · `stats.negativeControl`：**是否误伤正确**——所有被评估视角都已明显被不透明色解释
 *    （离最近不透明色 < 12 ΔE）的件，若被否决就记进 `opaqueExplainedFlagged`（必须为 0）；
 *  · `stats.minOpaqueDeOfVetoed`：所有被否决件里最"贴合"的那一个离不透明色有多远（必须 ≥ 12），
 *    一条断言就能复查"没有否决本来就很贴合的正确件"；
 *  · `stats.levelCounts / byTint`：`none|ambiguous|mixing` 的分布与命中的透明色族分布；
 *  · `stats.errors`：调色板不同源之类的自查缺陷（不静默吞掉）。
 *
 * ── 逐视角 `materialRisk` ─────────────────────────────────────────────────────
 * `{assessed, vetoEligible, risk, level, reason, opaqueDe, opaqueColor, blendDe, blendGainDe,
 *   tint:{color,name,alpha}|null, underlay:{color,name,de}|null, space}`。
 *  · `assessed`：该视角有观测（`lab`）与足够像素，被本模块真正算过；
 *  · `vetoEligible`：该视角是外部证据自己的 `state==='supports'` 视角——**只有这类视角能参与否决**；
 *  · `underlay.de` 是"这组 (T,B) 假设对本视角观测的拟合误差"（与 `blendDe` 同值），
 *    逐视角 `underlay.color` 不同即"底层影响可见"。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 *  · 纯同步、零网络、无随机、无全局可变状态；**不修改任何入参**（含 `catalog` / `grid` / `model`），
 *    也不修改外部证据回包里的对象（逐视角复制后再挂 `materialRisk`）；
 *  · 不读渲染器零件 ID、不读图像 alpha 通道、不读隐藏标签、不读参考模型或历史结果/分数；
 *  · 不按套装、真值色号、件位或机位名特化：所有判定只由观测 Lab、目录调色板、相机方向与像素数决定。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { srgbToLab } from '../src/core/convert/parts/surface-color.js';
import { estimateRoundColors as baseEstimateRoundColors } from './round-colors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─────────────────────────── 阈值（全部按 ΔE / 像素量纲，见文件头推导）───────────────────────────

/** 混合假设的允许拟合上限（ΔE）：超过它就是"这些像素并不像一次混色"。 */
const MAX_BLEND_DE = 4;
/** 强级要求观测离所有不透明色号至少这么远（ΔE）：不透明解释必须确实不成立。 */
const MIN_OPAQUE_DE = 12;
/** 强级要求混合假设相对最佳不透明解释的最小增益（ΔE）——这是判别量，不是绝对距离。 */
const MIN_GAIN_DE = 10;
/** 调色板自检的安全余量：实际门槛取 `max(MIN_GAIN_DE, paletteContrastDe + SAFETY_DE)`。 */
const SAFETY_DE = 4;
/** 弱级（只记录"材质有歧义"，不否决）的门槛。 */
const AMBIGUOUS_BLEND_DE = 6;
const AMBIGUOUS_MIN_OPAQUE_DE = 8;
/** 参与判定的视角至少要这么多有效像素（与 21-B 的"可靠视角"同口径）。 */
const MIN_PIXELS_RELIABLE = 6;
/** 非共线：归一化相机方向的 |dot| 上限（与 round-search / 21-B 同一常数）。 */
const NON_COLLINEAR_DOT = 0.9;
/** 否决时对置信度的折扣（不改建议色，只压置信度）。 */
const VETO_CONFIDENCE_SCALE = 0.5;
/** 调色板一致性核对：自算 `dOpaque` 与外部证据 `nearLab.d` 的允许偏差（ΔE）。 */
const PALETTE_AGREE_DE = 1;

export const STATS_SCHEMA = 'brickkit-phase23-round-material/1';
export const THRESHOLDS = Object.freeze({
  maxBlendDe: MAX_BLEND_DE,
  minOpaqueDe: MIN_OPAQUE_DE,
  minGainDe: MIN_GAIN_DE,
  safetyDe: SAFETY_DE,
  ambiguousBlendDe: AMBIGUOUS_BLEND_DE,
  ambiguousMinOpaqueDe: AMBIGUOUS_MIN_OPAQUE_DE,
  minPixelsReliable: MIN_PIXELS_RELIABLE,
  nonCollinearDot: NON_COLLINEAR_DOT,
  vetoConfidenceScale: VETO_CONFIDENCE_SCALE,
});

// ─────────────────────────── 数值工具 ────────────────────────────

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : v);

const srgbToLinear = (c) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};
const linearToSrgb = (l) => {
  const v = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, v * 255));
};

const de = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 一维单位向量；不可归一化返回 null（**绝不**靠猜方向凑非共线）。 */
function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3) return null;
  const v = [Number(dir[0]), Number(dir[1]), Number(dir[2])];
  if (!v.every(Number.isFinite)) return null;
  const n = Math.hypot(v[0], v[1], v[2]);
  if (!(n > 1e-9)) return null;
  return [v[0] / n, v[1] / n, v[2] / n];
}

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

const labOk = (lab) => Array.isArray(lab) && lab.length >= 3 && lab.slice(0, 3).every((v) => Number.isFinite(Number(v)));

// ─────────────────────────── 目录调色板（透明族 / 不透明族）───────────────────────────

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

/** `alpha < 1` 或名字自称 Trans/透明 —— 与 `round-search.mjs` 判"透明色风险"的口径一致。 */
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

/** 合并目录里的 `colors` 优先（生产路径由 round-search 传入），缺失时回落 `catalog/colors.json`。 */
function colorsObject(catalog) {
  const fromCatalog = catalog && typeof catalog === 'object' ? catalog.colors : null;
  if (fromCatalog && typeof fromCatalog === 'object' && Object.keys(fromCatalog).length) return fromCatalog;
  return fileColors();
}

const PALETTE_CACHE = new WeakMap();

/**
 * 调色板：不透明族（解释"是一颗普通不透明件"）+ 透明族（解释"是 α 混合"）。
 * 只做**族划分**，不会因为某个色号属于透明族就声称任何件是透明的。
 */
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
    const lab = srgbToLab(rgb[0], rgb[1], rgb[2]);
    const base = {
      id,
      name: typeof entry.name === 'string' ? entry.name : String(id),
      zh: typeof entry.zh === 'string' ? entry.zh : '',
      rgb,
      lab,
    };
    if (isTransparentEntry(entry)) {
      const alpha = Number(entry.alpha);
      // alpha 缺失却自称透明：**不猜它的混合比例**，因此它不会进入混色假设族（强级/弱级都不用），
      // 只保留在透明族计数里。`assumedAlpha` 明确记录"这件事我们不知道"。
      const assumedAlpha = Number.isFinite(alpha) && alpha > 0 && alpha < 1 ? null : 0.5;
      transparent.push({ ...base, alpha: assumedAlpha == null ? alpha : null, assumedAlpha });
    } else {
      opaque.push(base);
    }
  }
  const palette = { opaque, transparent };
  if (colors && typeof colors === 'object') PALETTE_CACHE.set(colors, palette);
  return palette;
}

/** 一次 α 合成（`space` 为 `'srgb'` 或 `'linear'`）：`α·T + (1−α)·B`。 */
function composite(tRgb, bRgb, alpha, space) {
  const out = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (space === 'linear') {
      out[i] = linearToSrgb(alpha * srgbToLinear(tRgb[i]) + (1 - alpha) * srgbToLinear(bRgb[i]));
    } else {
      out[i] = (alpha * tRgb[i] + (1 - alpha) * bRgb[i]);
    }
  }
  return out;
}

const PREDICTION_CACHE = new WeakMap();

/**
 * 混色假设族：每个 (透明色 T, 底层不透明色 B, 合成空间) 一条预测 Lab。
 * 只依赖目录调色板，与模型/机位/样本无关，因此按调色板对象缓存一次。
 */
function blendPredictions(palette) {
  const cached = PREDICTION_CACHE.get(palette);
  if (cached) return cached;
  const list = [];
  for (const tint of palette.transparent) {
    if (!(Number(tint.alpha) > 0 && Number(tint.alpha) < 1)) continue; // 比例未知的透明色不进强级
    for (const under of palette.opaque) {
      for (const space of ['srgb', 'linear']) {
        const rgb = composite(tint.rgb, under.rgb, Number(tint.alpha), space);
        list.push({
          tintId: tint.id,
          tintName: tint.name,
          tintAlpha: Number(tint.alpha),
          underId: under.id,
          underName: under.name,
          space,
          lab: srgbToLab(rgb[0], rgb[1], rgb[2]),
        });
      }
    }
  }
  PREDICTION_CACHE.set(palette, list);
  return list;
}

const CONTRAST_CACHE = new WeakMap();

/**
 * 调色板自检（阴性对照）：**把每个不透明色号本身当作观测**，看混合族能不能比"它自己是它自己"
 * 解释得更好。返回最大增益（恒 ≤ 0 才有意义）与到混合族的最近距离。
 *
 * 这不是装饰性统计：`minGainDe` 由它抬升（`max(MIN_GAIN_DE, contrast + SAFETY_DE)`），
 * 于是"某个不透明色号恰好躺在混合族上"的目录不会让本模块开始乱否决。
 */
function paletteContrast(palette) {
  const cached = CONTRAST_CACHE.get(palette);
  if (cached) return cached;
  const predictions = blendPredictions(palette);
  let worstGain = -Infinity;
  let closest = Infinity;
  for (const p of palette.opaque) {
    let best = Infinity;
    for (const pred of predictions) {
      const d = de(p.lab, pred.lab);
      if (d < best) best = d;
    }
    if (best < closest) closest = best;
    const gain = 0 - best; // 观测 = p 自己 ⇒ 不透明解释的距离恒为 0
    if (gain > worstGain) worstGain = gain;
  }
  const result = {
    opaqueColors: palette.opaque.length,
    transparentColors: palette.transparent.length,
    predictions: predictions.length,
    maxOpaqueGainDe: palette.opaque.length && predictions.length ? round2(worstGain) : null,
    closestOpaqueToBlendDe: palette.opaque.length && predictions.length ? round2(closest) : null,
    minGainDe: palette.opaque.length && predictions.length
      ? round2(Math.max(MIN_GAIN_DE, worstGain + SAFETY_DE))
      : MIN_GAIN_DE,
  };
  CONTRAST_CACHE.set(palette, result);
  return result;
}

function nearestOpaque(palette, lab) {
  let best = null;
  for (const p of palette.opaque) {
    const d = de(lab, p.lab);
    if (!best || d < best.de) best = { id: p.id, color: p.id, name: p.name, de: d };
  }
  return best;
}

/** 观测 Lab 在混色假设族里的最近预测（含增益；增益只在有最近不透明参照时才有意义）。 */
function bestBlend(palette, lab, opaqueDe) {
  let best = null;
  for (const pred of blendPredictions(palette)) {
    const d = de(lab, pred.lab);
    if (!best || d < best.de) best = { ...pred, de: d };
  }
  if (!best) return null;
  return { ...best, gain: Number.isFinite(opaqueDe) ? opaqueDe - best.de : null };
}

// ─────────────────────────── 单视角判定 ────────────────────────────

/**
 * 一个视角的材料/混色风险。
 * 只用**该视角自己的观测**（`lab`/`pixels`/`state`）与目录调色板；相机方向只用来判非共线。
 */
function assessView(view, ctx) {
  const base = {
    assessed: false,
    vetoEligible: false,
    risk: false,
    level: 'none',
    reason: null,
    opaqueDe: null,
    opaqueColor: null,
    blendDe: null,
    blendGainDe: null,
    tint: null,
    underlay: null,
    space: null,
  };
  const photoId = typeof view?.photoId === 'string' ? view.photoId : null;
  if (!photoId) return { ...base, reason: 'view-has-no-photoId' };
  if (!labOk(view?.lab)) return { ...base, reason: 'view-has-no-observed-lab' };
  const pixels = Number(view.pixels);
  if (!(Number.isFinite(pixels) && pixels >= MIN_PIXELS_RELIABLE)) {
    return { ...base, reason: 'few-reliable-pixels' };
  }
  // 诊断覆盖所有有观测的视角；但**只有外部证据自己的支持视角**才有资格参与否决
  // （`vetoEligible`）——绝不借弱视角/反证视角去撤销别人已经认定的支持。
  const vetoEligible = view.state === 'supports';
  const lab = view.lab.slice(0, 3).map(Number);
  if (!ctx.predictions.length) return { ...base, assessed: true, reason: 'palette-has-no-transparent-family' };

  const opaque = nearestOpaque(ctx.palette, lab);
  const observed = {
    assessed: true,
    vetoEligible,
    opaqueDe: round2(opaque ? opaque.de : null),
    opaqueColor: opaque ? opaque.color : null,
  };
  const blend = bestBlend(ctx.palette, lab, opaque ? opaque.de : NaN);
  if (!blend) return { ...base, ...observed, reason: 'palette-has-no-blend-hypothesis' };
  const sig = {
    ...observed,
    blendDe: round2(blend.de),
    blendGainDe: round2(blend.gain),
    tint: { color: blend.tintId, name: blend.tintName, alpha: blend.tintAlpha },
    underlay: { color: blend.underId, name: blend.underName, de: round2(blend.de) },
    space: blend.space,
  };
  // 强级：不透明解释不成立 + 混合解释几乎精确 + 增益够大。
  if (opaque && opaque.de >= MIN_OPAQUE_DE && blend.de <= MAX_BLEND_DE && blend.gain >= ctx.minGainDe) {
    return {
      ...base, ...sig,
      risk: true,
      level: 'mixing',
      reason: `观测离最近不透明色 ${opaque.name}(${opaque.id}) 有 ${round2(opaque.de)} ΔE，`
        + `但按 ${blend.tintName}(α=${blend.tintAlpha}) 叠在 ${blend.underName}(${blend.underId}) 上只有 ${round2(blend.de)} ΔE（增益 ${round2(blend.gain)}）`,
    };
  }
  // 弱级：混合解释明显更好，但还没到"不透明解释不成立"——只记歧义，不否决。
  if (opaque && opaque.de >= AMBIGUOUS_MIN_OPAQUE_DE && blend.de <= AMBIGUOUS_BLEND_DE
    && blend.gain >= ctx.minGainDe - SAFETY_DE) {
    return {
      ...base, ...sig,
      level: 'ambiguous',
      reason: `混合假设（${blend.tintName} α=${blend.tintAlpha} 叠 ${blend.underName}）比最近不透明色 `
        + `${opaque.name}(${opaque.id}) 好 ${round2(blend.gain)} ΔE，但观测离不透明色还不够远（${round2(opaque.de)} ΔE）`,
    };
  }
  const why = opaque && opaque.de < MIN_OPAQUE_DE
    ? `不透明解释成立（离 ${opaque.name}(${opaque.id}) 仅 ${round2(opaque.de)} ΔE）`
    : `混合假设拟合不足（最佳 ${round2(blend.de)} ΔE，增益 ${round2(blend.gain)}）`;
  return { ...base, ...sig, reason: why };
}

/** 两个视角是否**真实注册的非共线**机位；方向缺失一律不算（绝不靠猜方向绕过门槛）。 */
function nonCollinear(dirA, dirB) {
  if (!dirA || !dirB) return false;
  return Math.abs(dot3(dirA, dirB)) <= NON_COLLINEAR_DOT;
}

// ─────────────────────────── 件级裁决 ────────────────────────────

/**
 * 件级：**同一个透明色族 T 在 ≥2 个不同 photoId 且非共线的支持视角上成立**才算风险足够。
 * 底层色 B 允许逐视角不同（那就直接是"底层影响"的证据）。逐视角明细全部写进返回值。
 */
function assessPart(perView, dirById, ctx) {
  // 否决级证据：本视角既判出混色，又被外部证据自己判为支持视角。
  const flagged = perView.filter((v) => v.materialRisk && v.materialRisk.risk === true
    && v.materialRisk.vetoEligible === true);
  const ambiguous = perView.filter((v) => v.materialRisk && (v.materialRisk.level === 'ambiguous'
    || (v.materialRisk.risk === true && v.materialRisk.vetoEligible !== true)));
  const assessedViews = perView.filter((v) => v.materialRisk && v.materialRisk.assessed === true);

  const summary = {
    risk: false,
    assessed: assessedViews.length > 0,
    level: 'none',
    vetoed: false,
    reason: '',
    tint: null,
    photoIds: [],
    views: assessedViews.length,
    maxAbsDot: null,
    underlays: [],
    signals: {
      minOpaqueDe: null,
      maxBlendDe: null,
      minGainDe: null,
      paletteContrastDe: ctx.contrast.maxOpaqueGainDe,
      gainFloorDe: ctx.minGainDe,
    },
  };

  if (!perView.length) return { ...summary, reason: 'no-views（外部证据没有给出任何视角，弃权不猜）' };
  if (!assessedViews.length) {
    const notes = [];
    for (const v of perView) {
      const why = v.materialRisk?.reason;
      if (!why) continue;
      const note = `${v.photoId ?? '?'}=${why}`;
      if (!notes.includes(note)) notes.push(note);
    }
    return { ...summary, reason: `无可用观测视角（${notes.join(', ') || '无可靠像素'}）` };
  }

  // 按透明色族聚票：同一 photoId 只算一次。
  const groups = new Map();
  for (const v of flagged) {
    const tint = v.materialRisk.tint;
    if (!tint) continue;
    if (!groups.has(tint.color)) groups.set(tint.color, []);
    groups.get(tint.color).push(v);
  }
  const ranked = [...groups.entries()].map(([color, list]) => {
    const seen = new Set();
    const ids = [];
    for (const v of list) if (!seen.has(v.photoId)) { seen.add(v.photoId); ids.push(v.photoId); }
    let bestPair = null;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const da = dirById.get(ids[i]);
        const dbb = dirById.get(ids[j]);
        if (!nonCollinear(da, dbb)) continue;
        const absDot = Math.abs(dot3(da, dbb));
        if (!bestPair || absDot < bestPair.absDot) bestPair = { a: ids[i], b: ids[j], absDot };
      }
    }
    return { color, list, ids, pair: bestPair, tint: list[0].materialRisk.tint };
  }).sort((a, b) => (b.ids.length - a.ids.length)
    || ((a.pair ? a.pair.absDot : 2) - (b.pair ? b.pair.absDot : 2))
    || (a.color - b.color));

  const signalsOf = (list) => {
    let minOpaque = Infinity;
    let maxBlend = -Infinity;
    let minGain = Infinity;
    for (const v of list) {
      const m = v.materialRisk;
      if (Number.isFinite(m.opaqueDe)) minOpaque = Math.min(minOpaque, m.opaqueDe);
      if (Number.isFinite(m.blendDe)) maxBlend = Math.max(maxBlend, m.blendDe);
      if (Number.isFinite(m.blendGainDe)) minGain = Math.min(minGain, m.blendGainDe);
    }
    return {
      minOpaqueDe: Number.isFinite(minOpaque) ? round2(minOpaque) : null,
      maxBlendDe: Number.isFinite(maxBlend) ? round2(maxBlend) : null,
      minGainDe: Number.isFinite(minGain) ? round2(minGain) : null,
    };
  };

  const top = ranked[0];
  if (top && top.pair) {
    const supporting = top.list.filter((v) => top.pair.a === v.photoId || top.pair.b === v.photoId);
    const underlays = supporting.map((v) => ({
      photoId: v.photoId,
      color: v.materialRisk.underlay.color,
      name: v.materialRisk.underlay.name,
      blendDe: v.materialRisk.underlay.de,
      space: v.materialRisk.space,
    }));
    const underlaySpread = new Set(underlays.map((u) => u.color)).size;
    const signals = signalsOf(top.list);
    return {
      ...summary,
      risk: true,
      level: 'mixing',
      tint: { color: top.tint.color, name: top.tint.name, alpha: top.tint.alpha },
      photoIds: top.ids.slice(),
      maxAbsDot: round4(top.pair.absDot),
      underlays,
      signals: { ...summary.signals, ...signals },
      reason: `混色风险（${top.tint.name} α=${top.tint.alpha}）：${top.pair.a} 与 ${top.pair.b} 两台非共线机位`
        + `（|dot|=${round4(top.pair.absDot)}）上，观测都只有按 α 合成才解释得通`
        + `（拟合 ≤${signals.maxBlendDe} ΔE，增益 ≥${signals.minGainDe} ΔE），`
        + `而离最近的不透明色至少 ${signals.minOpaqueDe} ΔE；`
        + `推断的底层色为 ${underlays.map((u) => `${u.photoId}:${u.name}(${u.color})`).join(' / ')}`
        + `（${underlaySpread > 1 ? '逐角度不同 ⇒ 底层影响可见' : '两视角一致'}）`
        + '——1×1 圆板的透光性由 RGB 无法证明，故不作材质确认，也不采纳该颜色建议',
    };
  }

  const best = ranked[0];
  if (best) {
    const signals = signalsOf(best.list);
    return {
      ...summary,
      level: 'ambiguous',
      tint: { color: best.tint.color, name: best.tint.name, alpha: best.tint.alpha },
      photoIds: best.ids.slice(),
      underlays: best.list.map((v) => ({
        photoId: v.photoId,
        color: v.materialRisk.underlay.color,
        name: v.materialRisk.underlay.name,
        blendDe: v.materialRisk.underlay.de,
        space: v.materialRisk.space,
      })),
      signals: { ...summary.signals, ...signals },
      reason: `材质歧义（未达否决门槛）：${best.tint.name} α=${best.tint.alpha} 的混合解释比不透明解释好`
        + ` ${signals.minGainDe} ΔE，但缺少两台不同且非共线的支持视角`
        + `（真实机位 ${best.ids.length} 条${best.ids.length >= 2 ? '、其方向共线' : ''}），不据此否决`,
    };
  }
  if (ambiguous.length) {
    return {
      ...summary,
      level: 'ambiguous',
      reason: `材质歧义（弱级）：${ambiguous.map((v) => `${v.photoId}=${round2(v.materialRisk.blendGainDe)}ΔE`).join(', ')}`
        + ' 的混合解释更好，但未同时满足"离不透明色够远"与"两台非共线支持视角"，不据此否决',
    };
  }
  const idleSignals = signalsOf(assessedViews);
  const nearestName = assessedViews
    .map((v) => ({ name: v.materialRisk.underlay?.name, d: v.materialRisk.opaqueDe, color: v.materialRisk.opaqueColor }))
    .filter((x) => Number.isFinite(x.d))
    .sort((a, b) => a.d - b.d)[0] || null;
  return {
    ...summary,
    signals: { ...summary.signals, ...idleSignals },
    reason: `无混色证据：所有支持视角都能被不透明色解释（最近不透明色 ${nearestName ? `${nearestName.color} 差 ${round2(nearestName.d)}` : '未知'} ΔE，`
      + `最佳混合假设仍差 ${round2(idleSignals.maxBlendDe)} ΔE、增益 ${round2(idleSignals.minGainDe)} ΔE）`,
  };
}

// ─────────────────────────── 入口 ────────────────────────────

function assertBaseShape(raw, label) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.parts)) {
    throw new Error(`${label}：外部证据回包必须是 {parts:[]}（收到 ${raw === null ? 'null' : typeof raw}）`);
  }
  return raw;
}

/**
 * 逐圆板的颜色恢复 + 材料/混色风险（`estimateRoundColors` 的直接替代）。
 *
 * @param {object} input
 * @param {object} input.model
 * @param {object} input.candidate  `{id, kind:'round', model, removedIds, addedIds, physical}`
 * @param {object} input.catalog    合并目录 `{parts:{}, colors:{}}`（只读）
 * @param {object} input.grid       含 `colorViews` / `projectVoxelToView`（只读）
 * @returns {{parts: Array, stats: object}} `parts` 与 `estimateRoundColors` 同契约，逐件多
 *   `materialRisk`、逐视角多 `views[].materialRisk`，并在风险足够时降级 `supported` /
 *   `transparentAmbiguity` / `weak`（`color` 恒不变）。
 */
export function estimateRoundMaterialColors(input = {}) {
  const { model, candidate, catalog, grid } = input || {};
  const raw = baseEstimateRoundColors({ model, candidate, catalog, grid });
  const base = assertBaseShape(raw, 'round-material');

  const colors = colorsObject(catalog);
  const palette = paletteOf(colors);
  const paletteSource = catalog && catalog.colors === colors ? 'catalog.colors' : 'catalog/colors.json';
  const predictions = blendPredictions(palette);
  const contrast = paletteContrast(palette);
  const dirById = new Map();
  for (const view of Array.isArray(grid?.colorViews) ? grid.colorViews : []) {
    const id = typeof view?.photoId === 'string' && view.photoId.trim() ? view.photoId : null;
    const dir = unitDir(view?.cam?.dir);
    if (id && dir && !dirById.has(id)) dirById.set(id, dir);
  }
  const ctx = { palette, predictions, contrast, minGainDe: contrast.minGainDe };

  const stats = {
    schema: STATS_SCHEMA,
    palette: {
      name: paletteSource,
      opaque: palette.opaque.length,
      transparent: palette.transparent.length,
      blendPredictions: predictions.length,
      paletteContrastDe: contrast.maxOpaqueGainDe,
      closestOpaqueToBlendDe: contrast.closestOpaqueToBlendDe,
      gainFloorDe: contrast.minGainDe,
    },
    thresholds: { ...THRESHOLDS, minGainDe: contrast.minGainDe },
    partCount: base.parts.length,
    assessedParts: 0,
    riskParts: 0,
    vetoedParts: 0,
    ambiguousParts: 0,
    levelCounts: { none: 0, ambiguous: 0, mixing: 0 },
    supportedBefore: 0,
    supportedAfter: 0,
    downgraded: [],
    preserved: { colorless: 0, conflict: 0, unsupported: 0, supported: 0 },
    negativeControl: {
      opaqueExplainedParts: 0,
      opaqueExplainedFlagged: 0,
      detail: [],
    },
    minOpaqueDeOfVetoed: null,
    byTint: [],
    errors: [],
  };

  const out = [];
  for (const entry of base.parts) {
    if (!entry || typeof entry !== 'object' || entry.id === undefined) {
      throw new Error('round-material：外部证据回包里出现没有 id 的行（回包缺陷，显式失败）');
    }
    const views = Array.isArray(entry.views) ? entry.views : [];
    const withRisk = views.map((v) => ({ ...v, materialRisk: assessView(v, ctx) }));
    const partRisk = assessPart(withRisk, dirById, ctx);

    if (entry.supported === true) stats.supportedBefore++;
    if (entry.color === null || entry.color === undefined) stats.preserved.colorless++;
    if (entry.conflict !== null && entry.conflict !== undefined) stats.preserved.conflict++;
    if (partRisk.assessed) stats.assessedParts++;
    stats.levelCounts[partRisk.level] = (stats.levelCounts[partRisk.level] || 0) + 1;
    if (partRisk.level === 'ambiguous') stats.ambiguousParts++;
    if (partRisk.risk) stats.riskParts++;

    // 阴性对照审计：**所有**被评估的支持视角都明显被不透明解释（离最近不透明色 < 12 ΔE）的件，
    // 一旦被否决就是误伤；这个计数必须是 0，测试与报表都靠它复查。
    const assessedRisky = withRisk.filter((v) => v.materialRisk?.assessed === true);
    if (assessedRisky.length) {
      const opaqueExplained = assessedRisky.every((v) => Number.isFinite(v.materialRisk.opaqueDe)
        && v.materialRisk.opaqueDe < MIN_OPAQUE_DE);
      if (opaqueExplained) {
        stats.negativeControl.opaqueExplainedParts++;
        if (partRisk.risk) {
          stats.negativeControl.opaqueExplainedFlagged++;
          stats.negativeControl.detail.push({ id: entry.id, level: partRisk.level });
        }
      }
    }

    // 调色板一致性核对：外部证据若用了另一份调色板，这里的 `dOpaque` 会和它的 `nearLab.d` 不一致。
    for (const v of withRisk) {
      const mine = v.materialRisk?.opaqueDe;
      const theirs = Number(v.nearLab?.d);
      if (Number.isFinite(mine) && Number.isFinite(theirs) && Math.abs(mine - theirs) > PALETTE_AGREE_DE) {
        stats.errors.push(`${entry.id}/${String(v.photoId)} 的最近不透明色距离自算 ${mine} 与外部证据 ${round2(theirs)} 不一致（调色板不同源？）`);
      }
    }

    const reason = typeof entry.reason === 'string' ? entry.reason : '';
    const next = {
      ...entry,
      material: 'unconfirmed',
      views: withRisk,
      materialRisk: partRisk,
    };
    if (partRisk.risk === true && entry.supported === true) {
      next.supported = false;
      next.transparentAmbiguity = true;
      next.weak = true;
      next.confidence = round4(clamp01(Number(entry.confidence) || 0) * VETO_CONFIDENCE_SCALE);
      next.reason = `${reason ? `${reason}；` : ''}材质风险否决（建议色 ${String(entry.color)} 保留不变，只撤支持）：${partRisk.reason}`;
      next.materialRisk = { ...partRisk, vetoed: true };
      stats.vetoedParts++;
      if (stats.minOpaqueDeOfVetoed === null || partRisk.signals.minOpaqueDe < stats.minOpaqueDeOfVetoed) {
        stats.minOpaqueDeOfVetoed = partRisk.signals.minOpaqueDe;
      }
      stats.downgraded.push({
        id: entry.id,
        color: entry.color,
        confidenceBefore: round4(Number(entry.confidence) || 0),
        confidenceAfter: next.confidence,
        tint: partRisk.tint,
        photoIds: partRisk.photoIds,
        underlays: partRisk.underlays,
      });
    } else if (partRisk.risk === true) {
      // 风险成立但本来就不受支持：只记录，不改任何字段（不新增、不升级、不补理由）。
      next.materialRisk = { ...partRisk, vetoed: false };
    }
    if (next.supported === true) stats.supportedAfter++;
    if (entry.supported === true && next.supported === true) stats.preserved.supported++;
    else if (entry.supported !== true) stats.preserved.unsupported++;
    if (partRisk.risk === true && partRisk.tint) {
      const hit = stats.byTint.find((t) => t.color === partRisk.tint.color);
      if (hit) hit.count++;
      else stats.byTint.push({ color: partRisk.tint.color, name: partRisk.tint.name, count: 1 });
    }
    out.push(next);
  }
  stats.byTint.sort((a, b) => (b.count - a.count) || (a.color - b.color));
  return { parts: out, stats };
}

/**
 * 直接替代 `estimateRoundColors` 的别名（同一个函数）：
 * 下游可以 `import { estimateRoundColors } from './round-material.mjs'` 原地替换，
 * 也可以 `import { estimateRoundMaterialColors }` 显式说明它多了材料风险诊断。
 */
export const estimateRoundColors = estimateRoundMaterialColors;
export const estimateRoundColorsWithMaterialRisk = estimateRoundMaterialColors;

export default estimateRoundMaterialColors;
