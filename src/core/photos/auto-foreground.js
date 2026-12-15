/**
 * @fileoverview 通用、可选、离线的实拍主体分割增强（auto-foreground）。
 *
 * ## 它解决什么
 * 既有的 `extractPhotoMask`（src/core/diff/mask-extract.js）用「背景基准色 + 全幅容差洪泛」：
 * 一幅照片只允许一个（或少数几个）背景颜色族。实拍里背景常常是**多色且带纹理**的
 * （桌面 + 桌布 + 键盘 + 纸面 + 投影），此时洪泛要么把模型啃掉、要么把背景整片当模型。
 * 本模块换一条路：把分割写成一个**带空间先验的能量最小化**问题——
 *   一元项：像素多像「背景颜色模型」、多像「前景颜色模型」（Lab 空间 GMM，逐像素取最近簇）；
 *   二元项：只有**颜色相近**的相邻像素才互相拉扯（对比度敏感 Potts 势）。
 * 于是零件与桌面的硬边界不会被抹平（细翼保住），背景透上来的内部空隙也不会被合上
 * （内部孔洞保住）——这两件事恰恰是"再做一次颜色阈值"永远做不到的。
 *
 * ## 输入只有原图 + 粗主体框
 * `photos[].subject`（归一化 [x,y,w,h]）是唯一的先验，它只被用来**取背景/前景的初始样本**
 * 和给一个很弱的"框内偏前景、框外偏背景"偏置。模块不读、也不接受人工轮廓、渲染参考图、
 * 模型几何或任何外部掩膜；不存在按图名、尺寸、模型类型的分支（同一套参数跑所有输入）。
 *
 * ## 诚实性契约
 *   1) 输出掩膜一律 `reviewed: false`。本模块**绝不**替人签字，读取侧（external-photo-mask.js）
 *      只有 `reviewed === true` 才解除降权，所以这里产出的东西天生是"待审"证据。
 *   2) 双 SHA256 绑定：掩膜字节 `sha256` + 照片字节 `photoSha256`，落盘后立刻用
 *      `loadExternalPhotoMask()` 回读自检，任何一条 EXTERNAL_MASK_ERROR_CODES 命中即删文件报错。
 *   3) `report` 里的每一个"降级 / 裁切 / 无法判定"都必须能被数字复核（边界梯度比、环带泄漏率、
 *      主体框切边率、前景区间），不允许只给一句"效果不错"。
 *   4) 不做二次美化：不填洞、不做开闭环（会吃细翼）、不在失败时回退成椭圆保底冒充结果。
 *
 * ## 性能（本机 512 高工作分辨率，单张实测见 docs/auto-foreground.md）
 * 解码一次 + 2 轮模型重估 + 粗/细两级 ICM，串行跑完 17 张实拍（原图 3060×4080）约 15.5 s、
 * 单张 0.62~1.33 s（实测见 docs/auto-foreground.md §5.4）；内存峰值由
 * `maxPixels`（默认 64 万像素）封顶，大图先等比缩到工作高度再处理，不整幅进内存。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decodeRGBA, rgbaToLab, MASK_HEIGHT } from '../diff/mask-extract.js';
import { loadExternalPhotoMask, EXTERNAL_MASK_ERROR_CODES } from '../external-photo-mask.js';
import {
  AF_MODEL_VERSION, AF_POLICY_VERSION, AF_EDGE_SCALE,
  rectFromSubject, buildSeedRegions, indicesOf, clusterLab, gmmCostMap, gmmCostMapWithBias, labGradient,
  minimaxBarrier, otsuThreshold, relabelSamples,
  medianOf, bgDeviationMap, clusterBackgroundDevs, dominantClusterIndex, softForegroundModel,
} from './auto-foreground-model.js';
import {
  AF_REGION_VERSION, AF_PAIRWISE_SIGMA,
  buildUnary, poolHalf, upsampleLabels, refineLabels, pruneComponents, holeStats, auditMask,
  boxCoverage, rescueThinRidges,
} from './auto-foreground-region.js';
import {
  AF_REFINE_VERSION, gateReestimateAdditions, reestimateGateCut,
} from './foreground-refine.js';
import {
  SUBJECT_CANDIDATE_DEFAULTS, permissiveUnionBox, buildSubjectCandidates, selectSubjectCandidate,
} from './subject-candidates.js';

/** 报告/复现口径的 schema 版本：语义变更时递增。 */
export const AUTO_FOREGROUND_SCHEMA = 'auto-foreground/1';

/** 写进 `photos[].foregroundMask.method` 与返回值 maskPath 的方法标识。 */
export const AUTO_FOREGROUND_METHOD = 'auto-foreground/lab-gmm-icm';
export const AUTO_FOREGROUND_MASK_PATH = 'auto-foreground/lab-gmm-icm';

/** Phase 29 可选策略的方法标识（默认策略仍是上面的 `…/lab-gmm-icm`，字节不变）。 */
export const AUTO_FOREGROUND_METHOD_P29 = 'auto-foreground/lab-gmm-icm+p29';
export const AUTO_FOREGROUND_MASK_PATH_P29 = 'auto-foreground/lab-gmm-icm+p29';

/** 策略名。`v1` = 原有算法（默认，行为不变）；`p29` = 显式开启的软证据策略。 */
export const AUTO_FOREGROUND_POLICY_V1 = 'v1';
export const AUTO_FOREGROUND_POLICY_P29 = 'p29';
export const AUTO_FOREGROUND_POLICIES = Object.freeze([AUTO_FOREGROUND_POLICY_V1, AUTO_FOREGROUND_POLICY_P29]);

/**
 * Phase 29 策略参数（只在 `policy: 'p29'` 时生效，默认策略完全不受影响）。
 * 所有阀值要么是「Lab 单位」而明确写出语义，要么是从当前图像自己的分布上算出来的，
 * 不存在按图名/尺寸/模型类型的分支。
 */
export const AUTO_FOREGROUND_P29_DEFAULTS = Object.freeze({
  // —— 证据强度分诊 ——
  strongSep: 12,           // 主导前景簇到最近背景簇的 Lab 距离 ≥ 此值 → 颜色证据充分（沿用原有颜色模型）
  widenSep: 3.0,           // 框中心所有前景簇的分离度最大値 < 此值 → 扩样到框内"被边界包围"的像素
  // —— 软证据前景模型 ——
  softPenalty: 2.0,        // 近背景簇的逐簇 GMM 偏置惩罚上限（能量单位）
  devScaleK: 0.6,          // 惩罚降衰减尺度 = devScaleK × 本图前景簇分离度中位数
  minClusterWeight: 0.015, // 低于此占比的簇当作噪声丢掉（不参与建模）
  // —— 空间先验标定 ——
  barrierCutK: 0.5,        // 屏障阈值 = barrierCutK × 主导簇分离度（颜色越弱，阈值越低）
  barrierCutFloor: 2.0,    // 屏障阈值下限（Lab 单位）
  shadingK: 1.0,           // 屏障阈值下限 = shadingK × 全图非零梯度中位数（软阴影尺度）
  weakSigma: 3,            // 弱证据下的成对项高斯尺度（Lab）；强证据仍用原默认
  corePriorGate: 2.0,      // "框中心偏前景"先验只在像素与背景色差 ≥ 此值时生效
  // —— 细脊救援 ——
  rescueWindow: 4,
  rescueMargin: 3.0,       // 与局部背景中位色的 Lab 距离下限（孔洞/阴影与背景同色 → 被排除）
  rescueMinFill: 0.55,     // 局部窗口里背景标签像素占比下限（低于 → 不是薄脊）
  rescueMaxThickness: 4,   // 厚度 = 2·面积/周长 的上限（细翼 ≈1~3，成片背景块 ≫ 4）
  rescueMaxShare: 0.15,    // 翻转总量上限（占当前前景面积）；超限则整组不执行并报 capped
  // —— 颜色闸门（默认关闭；只有显式开启才改变 bgPrior 强度）——
  // 见 bgPrior 处的注释：空间屏障在“颜色明显不像背景”的像素上证据力更弱，应按色差衰减。
  colorGate: 0,            // >0 时按 devPx 衰减 bgPrior；0 = 关闭（默认，p29 既有行为不变）
  // —— 重估门控（第三轮；默认 0 = 关闭，p29 既有行为不变）——
  // 迭代重估里 `0 → 1`（背景改判前景）的像素必须通过独立的空间屏障证据：
  // 屏障 < reestimateGate × priorCut 的像素不许被重估翻成前景（防背景泄漏）；`1 → 0` 不受限。
  // 颜色证据弱时 priorCut 已按本图标定得很小 → 门自动收紧（等价少做/不做，安全回退）。
  reestimateGate: 0,
  // —— 诚实性闸门 ——
  boxCoverageMin: 0.05,    // 粗框内前景覆盖率下限（低于 → subject-box-empty，降级）
  weakColorSep: 6.0,       // 主导簇分离度 < 此值 → color-separation-weak（置信度封顶）
});

const resolvePolicy = (policy) => (policy === AUTO_FOREGROUND_POLICY_P29 ? AUTO_FOREGROUND_POLICY_P29 : AUTO_FOREGROUND_POLICY_V1);

/**
 * 主体策略：`off`（默认）= 调用方给的 subject 原样使用；`auto` = 显式开启的候选框搜索。
 * 用独立开关而不是新 policy，保证 `v1`/`p29`/`--proposed-subject` 的全部既有语义不变。
 */
export const AUTO_FOREGROUND_SUBJECT_OFF = 'off';
export const AUTO_FOREGROUND_SUBJECT_AUTO = 'auto';

/** 自动主体搜索的默认参数（只在 `subjectStrategy: 'auto'` 时生效）。 */
export const AUTO_FOREGROUND_SUBJECT_SEARCH_DEFAULTS = Object.freeze({
  colorGate: 0.35,            // union 候选使用的颜色闸门强度（见 p29.colorGate 注释）
  permissiveHeight: SUBJECT_CANDIDATE_DEFAULTS.permissiveHeight,
  minFragmentShare: SUBJECT_CANDIDATE_DEFAULTS.minFragmentShare,
  unionPad: SUBJECT_CANDIDATE_DEFAULTS.unionPad,
  ringLeakTol: SUBJECT_CANDIDATE_DEFAULTS.ringLeakTol,
  borderEdgeTol: SUBJECT_CANDIDATE_DEFAULTS.borderEdgeTol,
  maxFloodRatio: SUBJECT_CANDIDATE_DEFAULTS.maxFloodRatio,
  maxCandidates: 3,           // base + permissive + permissive-anchored
});

/** 生成侧标识（`photos[].foregroundMask.source`）。 */
export const AUTO_FOREGROUND_SOURCE = 'auto-foreground';

/** 默认参数。全部与具体数据无关；调参只允许改这里，不允许按图写分支。 */
export const AUTO_FOREGROUND_DEFAULTS = Object.freeze({
  height: MASK_HEIGHT,        // 工作高度（等比缩放到该高度，宽度随纵横比）
  maxPixels: 640000,          // 内存上限：像素数超过时自动降低工作高度
  kBg: 8,                     // 背景颜色簇个数（多色背景：桌面/桌布/键盘/纸面/投影）
  kFg: 5,                     // 前景颜色簇个数（模型的多色零件）
  seed: 7,                    // k-means 初始化种子（确定性）
  coarsePasses: 8,            // 粗网格 ICM 扫描次数
  finePasses: 6,              // 细网格 ICM 扫描次数
  refineRounds: 2,            // 用当前标签重估模型再精修的轮数
  pairwiseSigma: AF_PAIRWISE_SIGMA,
  pairwiseLambda: 1.15,
  outPrior: 9,                // 屏障低处的"偏背景"强度（能量单位，阈值自适应）
  barrierLoScale: 0.5,        // 屏障 ≤ Otsu × 该值 → 偏背景拉满
  barrierHiScale: 1.4,        // 屏障 ≥ Otsu × 该值 → 偏背景为 0
  corePrior: 1.6,             // 框中心"偏前景"的强度（弱先验，只是打破平局）
  clip: 24,                   // 一元能量的截断上限（防单个像素主导）
  minComponentAbs: 24,        // 去噪：分量面积绝对下限（px）
  minComponentShare: 0.02,    // 去噪：分量面积占前景总面积的比例下限
  ringRatio: 0.12,            // 环带宽度 = 主体框短边 × 该比例
  coreInset: 0.25,            // 前景种子区 = 主体框中心收缩该比例
});

/** 降级/裁切判据门槛（全部可在 report 里对照实测值复盘）。 */
const AF_GATES = Object.freeze({
  minBoundaryEdgeRatio: 1.25,   // 掩膜边界处的梯度 / 全图平均梯度 低于此值 → 轮廓没压在真实边缘上
  maxRingLeak: 0.12,            // 环带被判成前景的比例上限
  minFgRatio: 0.004,            // 前景占比下限（低于它说明模型被啃掉了）
  maxFgRatio: 0.93,             // 前景占比上限（高于它说明背景没剥掉）
  maxBorderFg: 0.02,            // 画面边框被判成前景的比例上限（超了就是模型出画）
  cropRectEdgeFg: 0.45,         // 主体框四条边上被判为前景的比例（超了 = 粗框切断了模型）
  minFgSamples: 200,            // 重估前景模型需要的最小像素数
  minBgSamples: 200,            // 重估背景模型需要的最小像素数
});

let sharpPromise = null;
async function loadSharp() {
  if (!sharpPromise) {
    sharpPromise = import('sharp').then((m) => m.default).catch(() => {
      throw new Error('auto-foreground 需要 sharp（npm i sharp），当前环境无法动态加载');
    });
  }
  return sharpPromise;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** 掩膜/叠加图文件名：与 mask-gen.js 同口径（photoId 里的分隔符清掉，避免写出 outDir 之外）。 */
export function afMaskFileName(photoId) {
  const safe = String(photoId).replace(/[\\/:*?"<>|]/g, '_');
  if (!safe) throw new Error('afMaskFileName：photoId 不能为空');
  return `${safe}.mask.png`;
}
export function afOverlayFileName(photoId) {
  return `${String(photoId).replace(/[\\/:*?"<>|]/g, '_')}.overlay.png`;
}

/** 把 1=前景 的掩膜编码成 0/255 单通道 PNG（灰度、不透明、无抗锯齿——读取侧只认纯黑白）。 */
async function encodeMaskPng(mask, w, h) {
  const sharp = await loadSharp();
  const raw = Buffer.allocUnsafe(w * h);
  for (let i = 0; i < w * h; i++) raw[i] = mask[i] ? 255 : 0;
  return sharp(raw, { raw: { width: w, height: h, channels: 1 } }).png({ compressionLevel: 9 }).toBuffer();
}

/** 审阅叠加图：前景偏绿、背景偏红（半透明），供肉眼核对"细翼/孔洞有没有丢"。 */
async function encodeOverlayPng(rgba, mask, w, h) {
  const sharp = await loadSharp();
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const tint = mask[i] ? [0, 200, 80] : [220, 30, 30];
    const a = mask[i] ? 0.34 : 0.26;
    out[i * 3] = Math.round(rgba[p] * (1 - a) + tint[0] * a);
    out[i * 3 + 1] = Math.round(rgba[p + 1] * (1 - a) + tint[1] * a);
    out[i * 3 + 2] = Math.round(rgba[p + 2] * (1 - a) + tint[2] * a);
  }
  return sharp(out, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

/** 取簇中心到"最近背景簇中心"的距离（Lab）——用来把"其实是背景色"的前景簇剔掉。 */
function nearestCenterDistance(centers, kFrom, centersRef, kRef) {
  let best = Infinity;
  const L = centers[kFrom * 3], A = centers[kFrom * 3 + 1], B = centers[kFrom * 3 + 2];
  for (let c = 0; c < kRef; c++) {
    const dl = L - centersRef[c * 3], da = A - centersRef[c * 3 + 1], db = B - centersRef[c * 3 + 2];
    const d = dl * dl + da * da + db * db;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/** 从 k-means 结果里剔除"与背景族几乎重合"的簇，得到一个更干净的前景模型。 */
function dropBackgroundLikeClusters(fgModel, bgModel, minSep = 7) {
  const keep = [];
  for (let c = 0; c < fgModel.k; c++) {
    if (bgModel.k && nearestCenterDistance(fgModel.centers, c, bgModel.centers, bgModel.k) < minSep) continue;
    keep.push(c);
  }
  if (!keep.length) return null;
  const out = {
    k: keep.length,
    centers: new Float64Array(keep.length * 3),
    sigmas: new Float64Array(keep.length),
    weights: new Float64Array(keep.length),
  };
  let wsum = 0;
  for (const c of keep) wsum += fgModel.weights[c];
  for (let j = 0; j < keep.length; j++) {
    const c = keep[j];
    out.centers[j * 3] = fgModel.centers[c * 3];
    out.centers[j * 3 + 1] = fgModel.centers[c * 3 + 1];
    out.centers[j * 3 + 2] = fgModel.centers[c * 3 + 2];
    out.sigmas[j] = fgModel.sigmas[c];
    out.weights[j] = fgModel.weights[c] / wsum;
  }
  return out;
}

/**
 * Phase 29 的「前景模型 + 空间先验标定」阶段（只在 `policy: 'p29'` 时调用）。
 *
 * 三件事，全部由本图自己的分布驱动（无按图名/尺寸/模型类型分支）：
 *   1) **证据强度分诊**：主导前景簇到最近背景簇的 Lab 距离 `devDominant`。
 *      ≥ `strongSep` → 颜色证据充分，沿用原有 `dropBackgroundLikeClusters` + Otsu 屏障阀值；
 *      < `strongSep` → 启用软证据模型（逐簇偏置惩罚）与按证据强度标定的屏障阀值。
 *   2) **扩样**：框中心所有簇的分离度最大値 < `widenSep` 时，把“框内被真实边界包围（barrier ≥ 软阴影尺度）”
 *      的像素也加进前景取样。镂空/笼状结构的粗框中心常常落在**孔里**（实测 see-through 夹具
 *      的核心区全是背景色），只取框中心会把背景学成前景色。
 *   3) **屏障阀值标定**：`cut = min(otsu, max(shadingFloor, barrierCutK × devDominant))`。
 *      单一全局 Otsu 在重尾分布上会被“几条极强边”抬得很高（white-light 实测 10.0，而零件边界
 *      只有 3.2 ΔE），于是零件内部被背景先验压死；反之在强色场景（T5 multi-bg）Otsu 就必须保留，
 *      否则被强边围住的阴影块会被当成前景。
 */
function buildP29ForegroundStage({
  lab, n, w, h, rect, seeds, bgModel, gradient, barrier, barrierCut, cfg,
}) {
  const p29 = cfg.p29;
  const devPx = bgDeviationMap(lab, n, bgModel);
  const clustersOf = (indices) => clusterLab(lab, indices, cfg.kFg, { seed: cfg.seed });
  const info = (fgModel) => {
    const devs = clusterBackgroundDevs(fgModel, bgModel);
    const dom = dominantClusterIndex(fgModel);
    const domDev = dom >= 0 && Number.isFinite(devs[dom]) ? devs[dom] : 0;
    const maxDev = devs.length ? Math.max(...Array.from(devs).filter((d) => Number.isFinite(d)), 0) : 0;
    return { devs, dom, domDev, maxDev };
  };

  const coreIndices = indicesOf(seeds.core, n);
  const gradientNonZero = [];
  for (let i = 0; i < n; i++) if (gradient[i] > 0) gradientNonZero.push(gradient[i]);
  const shadingFloor = Math.max(p29.barrierCutFloor, p29.shadingK * medianOf(gradientNonZero));

  let fgRaw = clustersOf(coreIndices);
  let stats = fgRaw.k ? info(fgRaw) : { devs: new Float64Array(0), dom: -1, domDev: 0, maxDev: 0 };
  let widened = false;
  let widenedPixels = 0;
  if (fgRaw.k && stats.maxDev < p29.widenSep) {
    // 扩样：把框内“被真实边界包住”的像素加进来（只用来学颜色模型，不直接当标签）
    const extra = [];
    for (let y = rect.y0; y <= rect.y1; y++) {
      for (let x = rect.x0; x <= rect.x1; x++) {
        const i = y * w + x;
        if (seeds.core[i]) continue;
        if (!Number.isFinite(barrier[i]) || barrier[i] < shadingFloor) continue;
        extra.push(i);
      }
    }
    if (extra.length) {
      widened = true;
      widenedPixels = extra.length;
      fgRaw = clustersOf(coreIndices.concat(extra));
      stats = fgRaw.k ? info(fgRaw) : stats;
    }
  }

  const strongEvidence = fgRaw.k > 0 && stats.domDev >= p29.strongSep;
  const priorCut = strongEvidence
    ? barrierCut
    : Math.min(barrierCut, Math.max(shadingFloor, p29.barrierCutK * stats.domDev));

  let model = null;
  let cost = null;
  if (fgRaw.k) {
    if (strongEvidence) {
      model = dropBackgroundLikeClusters(fgRaw, bgModel);
      if (model) cost = gmmCostMap(lab, n, model);
    } else {
      const soft = softForegroundModel(fgRaw, bgModel, {
        penScale: p29.softPenalty, devScaleK: p29.devScaleK, minWeight: p29.minClusterWeight,
      });
      model = soft.model;
      if (model) cost = gmmCostMapWithBias(lab, n, model);
    }
  }
  const fallbackModel = model || (fgRaw.k ? fgRaw : null);

  return {
    model,
    fallbackModel,
    fgCost: cost,
    devPx,
    priorCut,
    strongEvidence,
    devDominant: +stats.domDev.toFixed(3),
    dominantDevScale: +Math.max(0, stats.maxDev).toFixed(3),
    widen: { applied: widened, pixels: widenedPixels },
    corePriorGate: p29.corePriorGate,
    shadingFloor: +shadingFloor.toFixed(3),
    strongSep: p29.strongSep,
    weakColorSep: p29.weakColorSep,
  };
}

/**
 * 对**单张照片**做通用前景分割（纯函数：不改输入、不写盘）。
 *
 * @param {Buffer|Uint8Array} photoBuf 原始照片字节
 * @param {object} [opts] 见 AUTO_FOREGROUND_DEFAULTS；另支持 `subject`（归一化粗框）
 * @returns {Promise<{
 *   mask: Uint8Array, rgba: Buffer, w: number, h: number, photoWidth: number, photoHeight: number,
 *   maskPath: string, degraded: boolean, undecidable: boolean, crop: {suspect: boolean, sides: string[]},
 *   reasons: Array<{code: string, msg: string}>, stats: object, report: object
 * }>}
 */
export async function extractAutoForeground(photoBuf, opts = {}) {
  const t0 = Date.now();
  const policy = resolvePolicy(opts.policy);
  const isP29 = policy === AUTO_FOREGROUND_POLICY_P29;
  const cfg = {
    ...AUTO_FOREGROUND_DEFAULTS,
    ...opts,
    p29: { ...AUTO_FOREGROUND_P29_DEFAULTS, ...(opts.p29 || {}) },
  };
  const subject = opts.subject ?? null;

  // ---- 1) 工作分辨率：按高度 + 像素上限（内存封顶），等比缩放，不裁切、不补边 ----
  const sharp = await loadSharp();
  let meta;
  try {
    meta = await sharp(photoBuf).metadata();
  } catch {
    throw new Error('auto-foreground：照片无法解码（拿不到尺寸）');
  }
  if (!(meta.width > 0) || !(meta.height > 0)) throw new Error('auto-foreground：照片缺少有效尺寸');
  const photoWidth = meta.width;
  const photoHeight = meta.height;
  const maxHeightForArea = Math.floor(Math.sqrt((cfg.maxPixels * photoHeight) / photoWidth));
  const workHeight = Math.max(64, Math.min(Math.round(cfg.height), maxHeightForArea));
  const { data: rgba, w, h } = await decodeRGBA(photoBuf, workHeight);
  const n = w * h;
  const lab = rgbaToLab(rgba, n);
  const gradient = labGradient(lab, w, h);

  // ---- 2) 粗主体框 → 采样区 ----
  const rectInfo = rectFromSubject(subject, w, h);
  const rect = rectInfo.rect;
  const seeds = buildSeedRegions({
    w, h, rect, ringRatio: cfg.ringRatio, coreInset: cfg.coreInset,
  });
  const reasons = [];
  const addReason = (code, msg) => reasons.push({ code, msg });
  if (rectInfo.code !== 'ok') addReason(`subject-${rectInfo.code}`, rectInfo.reason);

  // ---- 2b) 空间连通信号：从背景种子出发的「最小最大屏障」 ----
  // 它把"桌面上的像素"与"模型内部像素"区分开，即使两者颜色接近：
  // 到达后者必须先跨过模型轮廓那条边。阈值用 Otsu 自适应，而不是死值。
  const barrier = minimaxBarrier(gradient, w, h, seeds.ring);
  const barrierSample = [];
  for (let i = 0; i < n; i += 3) if (Number.isFinite(barrier[i])) barrierSample.push(barrier[i]);
  const barrierCut = Math.max(2, otsuThreshold(barrierSample));

  // ---- 3) 背景模型：只从框外环带学（那是"模型旁边的背景"） ----
  const bgIndices = indicesOf(seeds.ring, n);
  const bgModel = clusterLab(lab, bgIndices, cfg.kBg, { seed: cfg.seed });
  let degenerate = false;
  if (!bgModel.k) {
    throw new Error('auto-foreground：取不到背景样本（环带为空且画面边框为空），无法建模');
  }
  const bgCost = gmmCostMap(lab, n, bgModel);

  // ---- 4) 前景模型 + 空间先验标定 ----
  let fgModel;
  let fgCost;
  let priorCut = barrierCut;
  let p29Stage = null;
  if (isP29) {
    p29Stage = buildP29ForegroundStage({
      lab, n, w, h, rect, seeds, bgModel, gradient, barrier, barrierCut, cfg,
    });
    fgModel = p29Stage.model;
    fgCost = p29Stage.fgCost;
    priorCut = p29Stage.priorCut;
    if (!fgModel) {
      degenerate = true;
      fgModel = p29Stage.fallbackModel;
      addReason('foreground-model-degenerate',
        '前景取样区与背景颜色族重合（没有可用的前景颜色证据）：前景先验不可信');
    }
  } else {
    //  曾尝试把「框内 bgCost 高分位的像素」也并进前景取样（想让深色腿/细翼进模型），
    //  实测反而变差：6 张实拍的均值 IoU 从 0.375 降到 0.360（4 降 1 升），因此不保留。
    //  这类“看起来更聪明”的取样很容易把阴影拉进前景模型，所以此处以实测为准。
    const coreIndices = indicesOf(seeds.core, n);
    const fgRaw = clusterLab(lab, coreIndices, cfg.kFg, { seed: cfg.seed });
    fgModel = fgRaw.k ? dropBackgroundLikeClusters(fgRaw, bgModel) : null;
    if (!fgModel) {
      // 取样区全是背景色：说明粗框没框住模型（或框给反了）。不假装成功：
      // 退回用取样得到的弱前景模型并把结果标成 degenerate，交给上层决定是否采用。
      degenerate = true;
      fgModel = fgRaw.k ? fgRaw : null;
      addReason('foreground-model-degenerate',
        `前景取样区与背景颜色族重合（${fgRaw.k} 个簇全部落在背景色附近）：前景先验不可信`);
    }
    fgCost = fgModel ? gmmCostMap(lab, n, fgModel) : null;
  }
  if (!fgModel) {
    throw new Error('auto-foreground：主体框内取不到任何前景样本，无法建模（请检查清单的 subject 框）');
  }

  const loCut = priorCut * cfg.barrierLoScale;
  const hiCut = Math.max(loCut + 1e-6, priorCut * cfg.barrierHiScale);
  const bgPrior = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const b = Number.isFinite(barrier[i]) ? barrier[i] : hiCut;
    const t = b <= loCut ? 1 : (b >= hiCut ? 0 : (hiCut - b) / (hiCut - loCut));
    bgPrior[i] = cfg.outPrior * t;
  }
  // Phase 29 颜色闸门（默认 0 = 关闭）：`bgPrior` 的证据是“沿平滑区可达背景”，
  // 但这条证据只在**像素颜色与背景相容**时成立。深色/大块平滑机身（devPx 15~33 ΔE）的边界梯度
  // 很弱（实测 2.6~3.7 ΔE），屏障因此偏低而被压死——这是侧视角漏检的主要原因。
  // 开启后按 `w = 1 / (1 + (devPx/sepRef)²)` 衰减 `bgPrior`：背景色像素（devPx≈0）几乎不衰减，
  // 明显不像背景的像素只保留一部分空间惩罚，让颜色证据重新参与裁决。
  let colorGateRef = null;
  if (isP29 && p29Stage && cfg.p29.colorGate > 0) {
    colorGateRef = Math.max(3, cfg.p29.colorGate * Math.max(1, p29Stage.dominantDevScale || 0, p29Stage.devDominant || 0));
    for (let i = 0; i < n; i++) {
      const d = p29Stage.devPx[i] / colorGateRef;
      bgPrior[i] *= 1 / (1 + d * d);
    }
  }

  // ---- 5) 一元能量 + 粗/细两级 ICM ----
  const priors = { corePrior: cfg.corePrior, clip: cfg.clip };
  // Phase 29：框中心"偏前景"先验必须过色差闸门（孔洞=背景色 → 不给先验，否则会把透景孔填死）
  const makeUnary = (bgC, fgC) => {
    const u = buildUnary({ n, bgCost: bgC, fgCost: fgC, bgPrior, core: seeds.core, priors });
    if (p29Stage == null || p29Stage.strongEvidence) return u;
    const gate = p29Stage.corePriorGate;
    const clip = cfg.clip;
    for (let i = 0; i < n; i++) {
      if (!seeds.core[i] || p29Stage.devPx[i] >= gate) continue;
      const v = u.eFg[i] + cfg.corePrior;      // 撤回 buildUnary 里加上的框中心先验
      u.eFg[i] = v > clip ? clip : (v < 0 ? 0 : v);
    }
    return u;
  };
  const pairwiseSigma = p29Stage != null && !p29Stage.strongEvidence ? cfg.p29.weakSigma : cfg.pairwiseSigma;
  let { eFg, eBg } = makeUnary(bgCost, fgCost);

  let labels = new Uint8Array(n);
  for (let i = 0; i < n; i++) labels[i] = eFg[i] < eBg[i] ? 1 : 0;

  const coarse = poolHalf({ lab, eFg, eBg, w, h });
  const labelsCoarse = new Uint8Array(coarse.w * coarse.h);
  for (let y = 0; y < coarse.h; y++) {
    for (let x = 0; x < coarse.w; x++) {
      const o = y * coarse.w + x;
      labelsCoarse[o] = coarse.eFg[o] < coarse.eBg[o] ? 1 : 0;
    }
  }
  refineLabels(labelsCoarse, {
    lab: coarse.lab, w: coarse.w, h: coarse.h, eFg: coarse.eFg, eBg: coarse.eBg,
    sigma: pairwiseSigma, lambda: cfg.pairwiseLambda, passes: cfg.coarsePasses,
  });
  labels = upsampleLabels(labelsCoarse, coarse.w, coarse.h, w, h);
  refineLabels(labels, {
    lab, w, h, eFg, eBg, sigma: pairwiseSigma, lambda: cfg.pairwiseLambda, passes: cfg.finePasses,
  });

  // ---- 6) 迭代重估（GrabCut 式）：用当前标签重新学背景/前景，再精修 ----
  // 第三轮可选：重估门控（`reestimateGate > 0` 时生效，默认 0 = 关闭）。
  // 只影响**重估阶段**里 `0 → 1` 的翻转：屏障（从背景环带出发的最小最大梯度）低于
  // `reestimateGate × priorCut` 的像素不许被这次重估翻成前景（防背景模型被前轮污染后吞背景）。
  // 解除/撤销统计逐轮写进 `stats.reestimateGate`，供复核。
  const refineGateCut = isP29 && p29Stage && cfg.p29.reestimateGate > 0
    ? reestimateGateCut(cfg.p29.reestimateGate, priorCut) : 0;
  const reestimateGateStats = refineGateCut > 0
    ? { enabled: true, cut: +refineGateCut.toFixed(3), k: cfg.p29.reestimateGate, rounds: [] }
    : { enabled: false };
  let refineApplied = 0;
  for (let round = 0; round < cfg.refineRounds; round++) {
    const bgIdx = relabelSamples(labels, w, h, 0, { limit: 60000 });
    const fgIdx = relabelSamples(labels, w, h, 1, { limit: 60000 });
    if (bgIdx.length < AF_GATES.minBgSamples || fgIdx.length < AF_GATES.minFgSamples) {
      addReason('refine-skewed',
        `第 ${round + 1} 轮重估跳过：背景/前景样本不足（bg ${bgIdx.length} / fg ${fgIdx.length} 像素）`);
      break;
    }
    const bg2 = clusterLab(lab, bgIdx, cfg.kBg, { seed: cfg.seed + 11 * (round + 1) });
    const fg2raw = clusterLab(lab, fgIdx, cfg.kFg, { seed: cfg.seed + 7 * (round + 1) });
    let fg2;
    let fgCost2;
    if (isP29 && p29Stage) {
      // Phase 29：重估也走同一套“证据强度”判据（强→原硬阀值；弱→软偏置惩罚）
      if (p29Stage.strongEvidence) {
        fg2 = dropBackgroundLikeClusters(fg2raw, bg2) || fg2raw;
        fgCost2 = gmmCostMap(lab, n, fg2);
      } else {
        const soft2 = softForegroundModel(fg2raw, bg2, {
          penScale: cfg.p29.softPenalty, devScaleK: cfg.p29.devScaleK, minWeight: cfg.p29.minClusterWeight,
        });
        fg2 = soft2.model || fg2raw;
        fgCost2 = soft2.model ? gmmCostMapWithBias(lab, n, fg2) : gmmCostMap(lab, n, fg2);
      }
    } else {
      fg2 = dropBackgroundLikeClusters(fg2raw, bg2) || fg2raw;
      fgCost2 = gmmCostMap(lab, n, fg2);
    }
    if (!bg2.k || !fg2.k) break;
    const bgCost2 = gmmCostMap(lab, n, bg2);
    ({ eFg, eBg } = makeUnary(bgCost2, fgCost2));
    let gateRound = null;
    if (refineGateCut > 0) {
      const beforeRound = refineGateCut > 0 ? labels.slice() : null;
      refineLabels(labels, {
        lab, w, h, eFg, eBg, sigma: pairwiseSigma, lambda: cfg.pairwiseLambda, passes: cfg.finePasses,
      });
      // 只在重估里把「背景→前景」且屏障不足的像素撤销（就地改 labels）
      gateRound = gateReestimateAdditions(labels, { before: beforeRound, barrier, cut: refineGateCut });
      reestimateGateStats.rounds.push({
        round: round + 1, considered: gateRound.considered, blocked: gateRound.blocked,
      });
    } else {
      refineLabels(labels, {
        lab, w, h, eFg, eBg, sigma: pairwiseSigma, lambda: cfg.pairwiseLambda, passes: cfg.finePasses,
      });
    }
    refineApplied++;
  }

  // ---- 6b) 细脊救援（仅 p29）：救回被成对项平滑掉的浅色细翼/细杆；不填洞、不膨胀 -------
  let rescue = null;
  if (isP29 && p29Stage) {
    rescue = rescueThinRidges(labels, {
      lab, w, h, barrier, cut: p29Stage.shadingFloor, rect,
      margin: cfg.p29.rescueMargin, windowR: cfg.p29.rescueWindow,
      minFill: cfg.p29.rescueMinFill, maxThickness: cfg.p29.rescueMaxThickness,
      maxShare: cfg.p29.rescueMaxShare,
    });
  }

  // ---- 7) 去噪（保守：只删孤立碎块，细长件门槛减半，最大分量永不删） ----
  const pruned = pruneComponents(labels, w, h, { minAbs: cfg.minComponentAbs, minShare: cfg.minComponentShare });

  // ---- 8) 审计：数字化的可信度证据（不改变掩膜） ----
  const holes = holeStats(labels, w, h);
  const audit = auditMask({ mask: labels, gradient, w, h, rect, ring: seeds.ring });
  const ms = Date.now() - t0;

  // ---- 9) 降级 / 裁切 / 无法判定 ----
  const cropSides = [];
  if (audit.borderFg != null && audit.borderFg > AF_GATES.maxBorderFg) {
    const by = Math.max(1, Math.round(h * 0.02));
    const bx = Math.max(1, Math.round(w * 0.02));
    const sideHits = { top: 0, bottom: 0, left: 0, right: 0 };
    const sideTot = { top: 0, bottom: 0, left: 0, right: 0 };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (y < by) { sideTot.top++; if (labels[i]) sideHits.top++; }
        if (y >= h - by) { sideTot.bottom++; if (labels[i]) sideHits.bottom++; }
        if (x < bx) { sideTot.left++; if (labels[i]) sideHits.left++; }
        if (x >= w - bx) { sideTot.right++; if (labels[i]) sideHits.right++; }
      }
    }
    for (const side of ['top', 'bottom', 'left', 'right']) {
      if (sideTot[side] && sideHits[side] / sideTot[side] > AF_GATES.maxBorderFg) cropSides.push(side);
    }
    addReason('foreground-touches-border',
      `前景压到画面边缘（${cropSides.join('/') || '边框'}）：模型可能出画，掩膜在出画侧被截断`);
  }
  if (audit.rectEdgeFg != null && audit.rectEdgeFg > AF_GATES.cropRectEdgeFg) {
    addReason('subject-crop-suspect',
      `主体框四条边有 ${(audit.rectEdgeFg * 100).toFixed(1)}% 被判为前景：粗框可能切断了模型（裁切风险）`);
  }
  if (audit.ringLeak != null && audit.ringLeak > AF_GATES.maxRingLeak) {
    addReason('ring-leak',
      `主体框外的环带有 ${(audit.ringLeak * 100).toFixed(1)}% 被判成前景：背景模型没覆盖住，前景可能被撑大`);
  }
  if (audit.fgRatio < AF_GATES.minFgRatio) {
    addReason('foreground-collapsed',
      `前景只占 ${(audit.fgRatio * 100).toFixed(2)}%：模型很可能被大面积误判成背景`);
  } else if (audit.fgRatio > AF_GATES.maxFgRatio) {
    addReason('foreground-overflow',
      `前景占 ${(audit.fgRatio * 100).toFixed(1)}%：背景没剥干净，掩膜接近满幅`);
  }
  const boundaryOk = audit.boundaryEdgeRatio != null && audit.boundaryEdgeRatio >= AF_GATES.minBoundaryEdgeRatio;
  if (!boundaryOk) {
    addReason('boundary-unverifiable',
      audit.boundaryEdgeRatio == null
        ? '掩膜没有边界像素或整幅无梯度：无法判断轮廓位置'
        : `掩膜边界处梯度只有全图平均的 ${audit.boundaryEdgeRatio.toFixed(2)} 倍（门槛 ${AF_GATES.minBoundaryEdgeRatio}）：`
          + '轮廓多半没压在真实边缘上，这份掩膜不能当定论');
  }
  if (degenerate) {
    // 已在上面记过 foreground-model-degenerate
  }

  // ---- 9b) Phase 29 诚实性闸门（只在显式策略下启用；不降低、不改动任何既有门槛）--------
  let boxFg = null;
  let weakColor = false;
  if (isP29 && p29Stage) {
    boxFg = boxCoverage(labels, w, h, rect, { fullFrame: rectInfo.code === 'full-frame' });
    if (rectInfo.code === 'ok' && boxFg != null && boxFg < cfg.p29.boxCoverageMin) {
      addReason('subject-box-empty',
        `粗框内只有 ${(boxFg * 100).toFixed(1)}% 被判为前景（下限 ${(cfg.p29.boxCoverageMin * 100).toFixed(0)}%）：`
        + '要么粗框标错了，要么模型被当成背景吃掉了——这份掩膜不能当定论');
    }
    weakColor = p29Stage.devDominant < cfg.p29.weakColorSep;
    if (weakColor) {
      addReason('color-separation-weak',
        `主导前景材料与最近背景色只差 ${p29Stage.devDominant.toFixed(1)} ΔE（下限 ${cfg.p29.weakColorSep}）：`
        + '颜色证据不足，分割结果主要靠空间连通先验，人工核对前不应直接采用');
    }
  }

  const severe = new Set([
    'subject-missing', 'subject-invalid-rect', 'subject-rect-too-small', 'subject-full-frame',
    'foreground-model-degenerate', 'foreground-collapsed', 'foreground-overflow',
    'ring-leak', 'boundary-unverifiable', 'foreground-touches-border',
    'subject-box-empty', 'color-separation-weak',
  ]);
  const degradeReasons = reasons.filter((r) => severe.has(r.code));
  const degraded = degradeReasons.length > 0;

  // 置信度：把几条可复核的证据线性加权（0..1）。它是"这份掩膜有多值得信"的启发式摘要，
  // **不是**分割正确率，也不参与任何评分公式。
  const norm = (v, lo, hi) => (v == null ? 0 : Math.max(0, Math.min(1, (v - lo) / (hi - lo))));
  let confidence = +(
    0.40 * norm(audit.boundaryEdgeRatio, 1.0, 2.2)
    + 0.25 * (audit.ringLeak == null ? 0 : 1 - Math.min(1, audit.ringLeak / AF_GATES.maxRingLeak))
    + 0.15 * (rectInfo.code === 'ok' ? 1 : 0)
    + 0.20 * (degenerate ? 0 : 1)
  ).toFixed(3);
  // 诚实降权：任何降级项都不允许被“看起来很高”的分项掩盖。
  // （旧实现在 degrade 状态下仍能报 conf=1.0，这在审查时是误导。）
  if (degraded) confidence = Math.min(confidence, 0.5);
  if (audit.fgRatio < AF_GATES.minFgRatio) confidence = Math.min(confidence, 0.2);
  // Phase 29：颜色证据不足 / 粗框内几乎空白时，再压一档（不允许高置信掩盖“靠几何猜”的事实）
  if (weakColor) confidence = Math.min(confidence, 0.45);
  if (isP29 && boxFg != null && boxFg < cfg.p29.boxCoverageMin) confidence = Math.min(confidence, 0.3);

  const stats = {
    width: w,
    height: h,
    foregroundRatio: +audit.fgRatio.toFixed(4),
    foregroundPixels: Math.round(audit.fgRatio * n),
    components: pruned.kept,
    removedComponents: pruned.removed,
    removedPixels: pruned.removedPixels,
    holes: holes.holes,
    holeRatio: +holes.ratio.toFixed(4),
    ringLeak: audit.ringLeak == null ? null : +audit.ringLeak.toFixed(4),
    borderFg: audit.borderFg == null ? null : +audit.borderFg.toFixed(4),
    rectEdgeFg: audit.rectEdgeFg == null ? null : +audit.rectEdgeFg.toFixed(4),
    boundaryEdgeRatio: audit.boundaryEdgeRatio == null ? null : +audit.boundaryEdgeRatio.toFixed(3),
    backgroundClusters: bgModel.k,
    foregroundClusters: fgModel.k,
    barrierCut: +barrierCut.toFixed(2),
    refineRounds: refineApplied,
    workHeight,
    photoWidth,
    photoHeight,
    elapsedMs: ms,
    // Phase 29 诊断字段（默认策略下为 null，不改变原 stats 形状语义）
    policy,
    priorCut: isP29 ? +priorCut.toFixed(3) : null,
    boxCoverage: boxFg == null ? null : +boxFg.toFixed(4),
    thinRescue: rescue
      ? { added: rescue.added, candidates: rescue.candidates, keptComponents: rescue.keptComponents, capped: rescue.capped, reverted: rescue.reverted }
      : null,
    colorGate: isP29 && p29Stage && cfg.p29.colorGate > 0
      ? { enabled: true, scale: cfg.p29.colorGate, ref: colorGateRef == null ? null : +colorGateRef.toFixed(3) }
      : { enabled: false },
    reestimateGate: reestimateGateStats.enabled ? reestimateGateStats : null,
    evidence: p29Stage
      ? {
        dominantDev: p29Stage.devDominant,
        maxClusterDev: p29Stage.dominantDevScale,
        strongEvidence: p29Stage.strongEvidence,
        shadingFloor: p29Stage.shadingFloor,
        widen: p29Stage.widen,
      }
      : null,
  };

  const methodId = isP29 ? AUTO_FOREGROUND_METHOD_P29 : AUTO_FOREGROUND_METHOD;
  return {
    mask: labels,
    rgba,
    w,
    h,
    photoWidth,
    photoHeight,
    maskPath: isP29 ? AUTO_FOREGROUND_MASK_PATH_P29 : AUTO_FOREGROUND_MASK_PATH,
    policy,
    degraded,
    undecidable: !boundaryOk || degenerate,
    crop: { suspect: cropSides.length > 0 || (audit.rectEdgeFg != null && audit.rectEdgeFg > AF_GATES.cropRectEdgeFg), sides: cropSides },
    reasons,
    stats,
    confidence,
    report: {
      schema: AUTO_FOREGROUND_SCHEMA,
      method: methodId,
      policy,
      policyVersion: isP29 ? AF_POLICY_VERSION : null,
      refineVersion: isP29 ? AF_REFINE_VERSION : null,
      modelVersion: AF_MODEL_VERSION,
      regionVersion: AF_REGION_VERSION,
      subject: rectInfo.code,
      subjectReason: rectInfo.reason,
      degraded,
      undecidable: !boundaryOk || degenerate,
      crop: { suspect: cropSides.length > 0 || (audit.rectEdgeFg != null && audit.rectEdgeFg > AF_GATES.cropRectEdgeFg), sides: cropSides },
      confidence,
      reasons,
      gates: AF_GATES,
      policyParams: isP29 ? { ...cfg.p29 } : null,
      stats,
      edgeScale: AF_EDGE_SCALE,
    },
  };
}

/**
 * 自动主体搜索（显式可选）：先造候选框，再逐个跑同一套分割，最后按**不依赖真值**的可靠性规则选一个。
 *
 * 它只解决两件事：**框把模型切掉**、**没有框/框为空**；第三种情形“模型真的出画”**不处理**——
 * 候选框只会变大不会为避边而缩小，出画照旧报 `foreground-touches-border` 与 `crop.suspect`。
 *
 * 兼容性：返回对象与 `extractAutoForeground()` 同形，额外带 `subjectSelection`；`maskPath`/`method`
 * 仍是所选策略的标识（不新增 method），调用方可通过 `subjectSelection.chosen` 追溯实际使用的框。
 *
 * @param {Buffer|Uint8Array} photoBuf
 * @param {object} [opts] 与 `extractAutoForeground()` 相同；另支持
 *   `includeTiming: false`（只影响 `subjectSelection` 里的耗时字段，便于逐字节复现）
 *   `subjectSearch: { colorGate?, ringLeakTol?, borderEdgeTol?, unionPad?, permissiveHeight?,
 *                     minFragmentShare?, maxFloodRatio?, maxCandidates? }`
 *   `subject`: 仅当 `proposeSubject()` 返回 null 且 `useManifestSubjectOnNull` 为 true 时才作为 base 候选。
 */
export async function extractAutoForegroundAutoSubject(photoBuf, opts = {}) {
  const cfg = { ...AUTO_FOREGROUND_SUBJECT_SEARCH_DEFAULTS, ...(opts.subjectSearch || {}) };
  const policy = resolvePolicy(opts.policy);
  const t0 = Date.now();
  const notes = [];
  let proposed = null;
  try {
    const { proposeSubject } = await import('../convert/subject.js');
    proposed = await proposeSubject(photoBuf);
  } catch (e) {
    notes.push({ code: 'propose-failed', msg: `proposeSubject() 失败：${e.message}` });
  }
  const baseFallback = opts.useManifestSubjectOnNull ? (opts.subject ?? null) : null;
  const baseBox = proposed ?? baseFallback;
  let permissive = { box: null, fragments: 0, kept: 0, maskPath: null };
  try {
    permissive = await permissiveUnionBox(photoBuf, {
      height: cfg.permissiveHeight, minFragmentShare: cfg.minFragmentShare,
    });
  } catch (e) {
    notes.push({ code: 'permissive-failed', msg: `permissive 并集框失败：${e.message}` });
  }
  const candidates = buildSubjectCandidates({
    proposedSubject: baseBox, permissiveBox: permissive.box, unionPad: cfg.unionPad,
  }).slice(0, Math.max(1, cfg.maxCandidates));
  const includeTiming = opts.includeTiming !== false;
  const scored = [];
  for (const cand of candidates) {
    // 非 base 候选（permissive 位置先验）才启用颜色闸门：它只在“环带干净”的框上安全
    const p29 = cand.source === 'base'
      ? { ...(opts.p29 || {}) }
      : { ...(opts.p29 || {}), colorGate: cfg.colorGate };
    const res = await extractAutoForeground(photoBuf, {
      ...opts, subject: cand.box, policy, p29,
    });
    // 报告“实际生效”的闸门，而不是“想要设的值”：v1 不应用颜色闸门时这里必须是 0。
    const gateInfo = res.stats.colorGate && res.stats.colorGate.enabled
      ? { gate: res.stats.colorGate.scale, gateRef: res.stats.colorGate.ref }
      : { gate: 0, gateRef: null };
    scored.push({
      source: cand.source,
      box: cand.box,
      note: cand.note,
      ...gateInfo,
      metrics: {
        ringLeak: res.stats.ringLeak,
        boxCoverage: res.stats.boxCoverage,
        fgRatio: res.stats.foregroundRatio,
        degraded: res.degraded,
        reasons: res.reasons.map((r) => r.code),
        cropSides: res.crop.sides,
        confidence: res.confidence,
        work: `${res.w}x${res.h}`,
        ...(includeTiming ? { elapsedMs: res.stats.elapsedMs } : {}),
      },
      res,
    });
  }
  const picked = selectSubjectCandidate(scored, {
    ringLeakTol: cfg.ringLeakTol,
    maxFloodRatio: cfg.maxFloodRatio,
    borderEdgeTol: cfg.borderEdgeTol,
  });
  const chosen = picked.chosen || scored[0];
  const out = {
    ...chosen.res,
    subjectSelection: {
      strategy: AUTO_FOREGROUND_SUBJECT_AUTO,
      proposeNull: proposed == null,
      baseFromManifestFallback: proposed == null && baseFallback != null,
      permissive: { box: permissive.box, fragments: permissive.fragments, kept: permissive.kept },
      candidates: scored.map((c) => ({
        source: c.source, box: c.box, gate: c.gate, gateRef: c.gateRef, metrics: c.metrics,
      })),
      chosen: { source: chosen.source, box: chosen.box, gate: chosen.gate, gateRef: chosen.gateRef },
      reason: picked.reason,
      rejected: picked.rejected,
      notes,
      ...(includeTiming ? { elapsedMs: Date.now() - t0 } : {}),
    },
  };
  // 让 stats/report 也能直接看到（新增字段，不改既有含义）
  out.stats = { ...out.stats, subjectSelection: out.subjectSelection };
  out.report = { ...out.report, subjectSelection: out.subjectSelection };
  return out;
}

const photoKind = (p) => (typeof p.kind === 'string' && p.kind ? p.kind : 'exterior');
const SKIP_KINDS = new Set(['interior', 'module']);   // 局部拆解图语义不同，默认跳过（与 mask-gen 一致）

/**
 * 为照片清单批量生成 auto-foreground 掩膜（**不修改传入清单**，返回新清单）。
 *
 * 与 `generateExternalMasks`（mask-gen.js）保持同一套外部掩膜契约：
 * `photos[].foregroundMask = { file, sha256, photoSha256, reviewed:false, source, method }`，
 * 落盘后立刻回读自检。区别只在于分割算法与诊断字段（多带一份 `report`）。
 *
 * @param {object} photosSet 照片清单
 * @param {{dir: string, outDir: string, photoIds?: string[]|null, height?: number, maxPixels?: number,
 *          writeOverlay?: boolean, force?: boolean, kinds?: string[]|null, onPhoto?: Function}} opts
 * @returns {Promise<{generated: object[], failed: object[], warnings: object[], updatedPhotosSet: object, reports: object[]}>}
 */
export async function generateAutoForegroundMasks(photosSet, opts = {}) {
  const {
    dir, outDir, photoIds = null, height = AUTO_FOREGROUND_DEFAULTS.height,
    maxPixels = AUTO_FOREGROUND_DEFAULTS.maxPixels, writeOverlay = true, force = false,
    kinds = null, onPhoto = null, policy = AUTO_FOREGROUND_POLICY_V1,
    autoSubject = false, subjectSearch = null, p29 = null,
  } = opts;
  const resolvedPolicy = resolvePolicy(policy);
  if (!dir || typeof dir !== 'string') throw new Error('generateAutoForegroundMasks：必须给 dir（照片目录）');
  if (!outDir || typeof outDir !== 'string') throw new Error('generateAutoForegroundMasks：必须给 outDir（掩膜输出目录）');
  if (!photosSet || !Array.isArray(photosSet.photos)) {
    throw new Error('generateAutoForegroundMasks：photosSet 必须有 photos 数组');
  }
  fs.mkdirSync(outDir, { recursive: true });
  const wanted = photoIds ? new Set(photoIds) : null;
  const kindFilter = kinds ? new Set(kinds) : null;
  const photos = photosSet.photos.map((p) => (p && typeof p === 'object' ? { ...p } : p));
  const generated = [];
  const failed = [];
  const warnings = [];
  const reports = [];

  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (!p || typeof p.id !== 'string') continue;
    if (wanted && !wanted.has(p.id)) continue;
    if (!wanted && !kindFilter && SKIP_KINDS.has(photoKind(p))) {
      warnings.push({ code: 'af-skipped', photo: p.id, msg: `${p.id}（kind=${photoKind(p)}）是局部拆解图，默认跳过；需要时用 photoIds 显式指定` });
      continue;
    }
    if (kindFilter && !kindFilter.has(photoKind(p))) continue;
    const file = typeof p.file === 'string' ? p.file : null;
    if (!file) {
      failed.push({ id: p.id, error: 'af-missing-file', msg: `${p.id} 缺少 photos[].file` });
      warnings.push({ code: 'af-missing-file', photo: p.id, msg: `${p.id} 缺少 photos[].file，跳过` });
      continue;
    }
    const absPhoto = path.isAbsolute(file) ? file : path.join(dir, file);
    let photoBuf;
    try {
      photoBuf = fs.readFileSync(absPhoto);
    } catch {
      failed.push({ id: p.id, error: 'af-missing-file', msg: `${p.id} 的照片读不到：${path.basename(absPhoto)}` });
      warnings.push({ code: 'af-missing-file', photo: p.id, msg: `${p.id} 的照片读不到：${path.basename(absPhoto)}` });
      continue;
    }
    const photoSha = sha256(photoBuf);
    const maskFile = afMaskFileName(p.id);
    const overlayFile = afOverlayFileName(p.id);
    const maskAbs = path.join(outDir, maskFile);
    const boundPhotoSha = p.foregroundMask && typeof p.foregroundMask.photoSha256 === 'string'
      ? p.foregroundMask.photoSha256.trim().toLowerCase() : null;
    if (fs.existsSync(maskAbs) && boundPhotoSha && boundPhotoSha !== photoSha && force !== true) {
      const msg = `${p.id} 的掩膜已存在且绑定的是另一张照片（${boundPhotoSha.slice(0, 12)}… ≠ ${photoSha.slice(0, 12)}…）：拒绝覆盖，需 force`;
      failed.push({ id: p.id, error: 'af-photo-changed', msg });
      warnings.push({ code: 'af-photo-changed', photo: p.id, msg });
      continue;
    }

    let res;
    try {
      res = autoSubject
        ? await extractAutoForegroundAutoSubject(photoBuf, {
          height, maxPixels, subject: p.subject ?? null, policy: resolvedPolicy, subjectSearch,
          ...(p29 ? { p29 } : {}),
        })
        : await extractAutoForeground(photoBuf, {
          height, maxPixels, subject: p.subject ?? null, policy: resolvedPolicy,
          ...(p29 ? { p29 } : {}),
        });
    } catch (e) {
      failed.push({ id: p.id, error: 'af-extract-failed', msg: `${p.id} 分割失败：${e.message}` });
      warnings.push({ code: 'af-extract-failed', photo: p.id, msg: `${p.id} 分割失败：${e.message}` });
      continue;
    }

    let maskPng;
    let overlayPng = null;
    try {
      maskPng = await encodeMaskPng(res.mask, res.w, res.h);
      if (writeOverlay) overlayPng = await encodeOverlayPng(res.rgba, res.mask, res.w, res.h);
    } catch (e) {
      failed.push({ id: p.id, error: 'af-encode-failed', msg: `${p.id} 掩膜编码失败：${e.message}` });
      warnings.push({ code: 'af-encode-failed', photo: p.id, msg: `${p.id} 掩膜编码失败：${e.message}` });
      continue;
    }
    fs.writeFileSync(maskAbs, maskPng);
    if (overlayPng) fs.writeFileSync(path.join(outDir, overlayFile), overlayPng);

    const onDisk = fs.readFileSync(maskAbs);
    const maskSha = sha256(onDisk);
    const patch = {
      file: maskFile,
      sha256: maskSha,
      photoSha256: photoSha,
      reviewed: false,                 // 绝不自动签字：必须人工核对后才能置 true
      source: AUTO_FOREGROUND_SOURCE,
      method: res.maskPath,            // v1 → …/lab-gmm-icm；p29 → …/lab-gmm-icm+p29
      ...(autoSubject ? { subjectStrategy: AUTO_FOREGROUND_SUBJECT_AUTO } : {}),
    };

    let selfCheck;
    try {
      const back = await loadExternalPhotoMask(photoBuf, patch, outDir, { height: res.h });
      let pixelDiff = 0;
      if (back.w === res.w && back.h === res.h) {
        for (let k = 0; k < res.w * res.h; k++) if (back.mask[k] !== (res.mask[k] ? 1 : 0)) pixelDiff++;
      } else {
        pixelDiff = -1;
      }
      const ok = pixelDiff === 0 && back.maskPath === 'external-mask-png';
      selfCheck = { ok, maskPath: back.maskPath, width: back.w, height: back.h, pixelDiff, degraded: back.degraded };
      if (!ok) throw new Error(`往返自检不一致（${back.w}x${back.h} vs ${res.w}x${res.h}，差异 ${pixelDiff}）`);
    } catch (e) {
      fs.rmSync(maskAbs, { force: true });
      if (overlayPng) fs.rmSync(path.join(outDir, overlayFile), { force: true });
      const code = e && typeof e.code === 'string' && EXTERNAL_MASK_ERROR_CODES.includes(e.code) ? e.code : 'af-self-check-failed';
      failed.push({ id: p.id, error: code, msg: `${p.id} 往返自检失败：${e.message}` });
      warnings.push({ code: 'af-self-check-failed', photo: p.id, msg: `${p.id} 往返自检失败（${code}）：${e.message}` });
      continue;
    }

    photos[i] = { ...photos[i], foregroundMask: patch };
    if (autoSubject && res.subjectSelection) {
      // 新清单里记录“实际采用的框”，并保留搜索过程供复核（源清单只读，这里是新清单对象）
      const chosenBox = res.subjectSelection.chosen ? res.subjectSelection.chosen.box : null;
      photos[i] = {
        ...photos[i],
        subject: chosenBox ?? photos[i].subject ?? null,
        subjectAuto: {
          strategy: res.subjectSelection.strategy,
          source: res.subjectSelection.chosen ? res.subjectSelection.chosen.source : null,
          box: chosenBox,
          gate: res.subjectSelection.chosen ? res.subjectSelection.chosen.gate : 0,
          reason: res.subjectSelection.reason,
        },
      };
    }
    const rec = {
      id: p.id,
      file,
      maskFile,
      overlayFile: overlayPng ? overlayFile : null,
      maskAbs,
      width: res.w,
      height: res.h,
      sha256: maskSha,
      photoSha256: photoSha,
      degraded: res.degraded,
      undecidable: res.undecidable,
      crop: res.crop,
      confidence: res.confidence,
      reasons: res.reasons.map((r) => r.code),
      policy: res.policy,
      ...(autoSubject && res.subjectSelection ? { subjectSelection: res.subjectSelection } : {}),
      stats: res.stats,
      selfCheck,
    };
    generated.push(rec);
    reports.push({ id: p.id, ...res.report });
    if (typeof onPhoto === 'function') onPhoto(rec);
  }

  return { generated, failed, warnings, updatedPhotosSet: { ...photosSet, photos }, reports, policy: resolvedPolicy };
}

export default { extractAutoForeground, extractAutoForegroundAutoSubject, generateAutoForegroundMasks };
