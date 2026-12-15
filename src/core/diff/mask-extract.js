/**
 * @fileoverview 照片与渲染帧解码、Lab 转换、前景掩膜提取（flood-fill/多基准/主体框）。
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { loadExternalPhotoMask } from '../external-photo-mask.js';
import { rgbaToLab, CLIP_EDGE_RATIO } from './metrics.js';
export { rgbaToLab, CLIP_EDGE_RATIO };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const MASK_HEIGHT = 512;   // 对账统一工作高度（等比缩放）

/** 掩膜实现版本。**任何改变掩膜内容的行为都必须在这里 +1** —— 报告据此区分
 *  「同一模型同输入、但实现版本不同」的两份结果（第六轮顶视 0.914/0.477 就是这么产生的：
 *  同一模型同一清单，中间版本的掩膜实现不同）。 */
export const MASK_IMPL_VERSION = 'mask-impl/7.0.0';
const TOL_FROM = 18, TOL_TO = 48, TOL_STEP = 2; // Lab 色差容差：从 18 起、最宽放宽到 48
const BORDER_OK = 0.97;    // 边界像素被吸收为背景的比例达到该值才算“背景基准成立”
const BG_MAX = 0.92;       // 背景占比上限：超过说明前景（模型）被背景吞掉了
const BORDER_FLOOR = 0.85; // 边界吸收低于该值 → flood-fill 基准不可信，退回椭圆窗保底
// ---- 多基准背景救援（实拍桌面纹理/键盘/杂物占据四边时的第二条路径）----
const MULTI_REF_K = 8;          // 外带像素聚类后保留的背景基准个数（桌面、桌布、机身、反光…）
const MULTI_REF_BAND = 12;      // 外带宽度（512px 工作高度下的像素数），避开画面中央主体
const MULTI_TOLS = [18, 24, 30, 36, 42];  // 多基准容差扫描（从紧到松，先满足先采纳）
const MULTI_BORDER_OK = 0.97;   // 多基准边界吸收门槛（与单基准同口径：四边几乎全被吸收）
const MULTI_MIN_MAIN = 0.55;    // 救回掩膜的最大前景分量至少占前景面积 55%，否则算失败（满地噪点）
// ---- 主体框通道（photos[].subject 归一化框）----
const SUBJECT_TOLS = [14, 18, 22, 26, 30, 36];  // 主体框内洪泛容差（比整幅图更紧：框内大部分是模型）
const SUBJECT_MIN_MAJOR = 0.90; // “大块”（≥ 前景 5% 的分量）合计占前景面积下限：碎屑多说明分割失败
const SUBJECT_MIN_FILL = 0.15;  // 前景在主体框内占比下限：过低说明容差过松把模型整块剥掉了
export const SUBJECT_MIN_MAIN = 0.55;   // 与 MULTI_MIN_MAIN 同值同义：主连通块下限（warn-only 诊断口径）
export const SUBJECT_MAX_FRAGS = 4;     // 主判据之外的碎片计数判据
export const SUBJECT_WEAK_MAIN = 0.80;  // 主连通块偏弱上限（[0.55, 0.80) 且 count < 4 为 weak）
// joint 全局 yaw：各照片粗扫偏移的加权平均离散度 ≤ 该值才采纳（超过说明照片之间本就不一致）
export const YAW_COHERENT_MAX = 12;  // 各照片粗扫偏移的加权平均离散度上限（度）；超过说明照片之间本就不一致
let sharpPromise = null;
export async function loadSharp() {
  if (!sharpPromise) sharpPromise = import('sharp').then((m) => m.default).catch((e) => { throw new Error(`照片对账需要 sharp：npm i sharp（${e.message}）`); });
  return sharpPromise;
}

export function range(from, to, step) {   // [from..to] 含端点的等差数组（角度扫描共用）
  const out = [];
  for (let v = from; v <= to + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

export async function decodeRGBA(buf, height) {
  const sharp = await loadSharp();
  const meta = await sharp(buf).metadata();
  const w = Math.max(1, Math.round((meta.width / meta.height) * height));
  const { data, info } = await sharp(buf).resize(w, height, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height };
}

/** 从四条边 flood-fill 背景：与背景基准色（四条边像素的逐通道中位数）Lab 色差 ≤ tol 即并入背景。
 *  基准取中位数对个别贴边的前景鲁棒；对基准而非对邻居比较，避免渐变背景逐像素漂移渗透。返回 Uint8Array（1 = 背景）。 */
export function floodFillBackground(lab, w, h, tol) {
  const n = w * h, bg = new Uint8Array(n), queue = new Int32Array(n), t2 = tol * tol;
  const ls = [], as = [], bs = [];
  const collect = (i) => { ls.push(lab[i * 3]); as.push(lab[i * 3 + 1]); bs.push(lab[i * 3 + 2]); };
  for (let x = 0; x < w; x++) { collect(x); collect((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { collect(y * w); collect(y * w + w - 1); }
  const med = (arr) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };
  const refL = med(ls), refA = med(as), refB = med(bs);
  let qh = 0, qt = 0;
  const join = (i) => {
    if (bg[i]) return;
    const dl = lab[i * 3] - refL, da = lab[i * 3 + 1] - refA, db = lab[i * 3 + 2] - refB;
    if (dl * dl + da * da + db * db <= t2) { bg[i] = 1; queue[qt++] = i; }
  };
  for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }
  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) join(i - 1);
    if (x < w - 1) join(i + 1);
    if (i >= w) join(i - w);
    if (i + w < n) join(i + w);
  }
  return bg;
}

export function borderBackgroundRatio(bg, w, h) {   // 边界吸收比例：四条边上被判为背景的像素占比
  let hit = 0, total = 2 * w + 2 * (h - 2);
  for (let x = 0; x < w; x++) { hit += bg[x]; hit += bg[(h - 1) * w + x]; }
  for (let y = 1; y < h - 1; y++) { hit += bg[y * w]; hit += bg[y * w + w - 1]; }
  return hit / total;
}

function ellipseMask(w, h) {   // 中心椭圆窗（半轴 42%）：flood-fill 失效时的保底掩膜
  const m = new Uint8Array(w * h), cx = (w - 1) / 2, cy = (h - 1) / 2, rx = 0.42 * w, ry = 0.42 * h;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dx = (x - cx) / rx, dy = (y - cy) / ry;
    if (dx * dx + dy * dy <= 1) m[y * w + x] = 1;
  }
  return m;
}

/** 实拍照片前景掩膜。按可信度从高到低取第一条成立的路径：
 *  ⓪ 带主体框（photos[].subject，归一化 [x,y,w,h]）时走 subject 通道：背景基准只从主体框**外**的
 *     环带聚类，洪泛只从主体框边界出发且不越出框。实拍桌面常有键盘/杂物，靠图像四边建模
 *     永远会被"贴着边的异物"污染；主体框把「模型在哪」显式交给清单，这是真实拍摄的标准做法。
 *  ① 单基准 flood-fill：四边像素逐通道中位数作背景基准，容差 18→48 逐级放宽。
 *     采纳判据：边界吸收比例 ≥ BORDER_OK（背景基准成立）且背景占比 ≤ BG_MAX（未吞掉模型）。
 *  ② 多基准 flood-fill（杂背景救援）：单基准的中位数落在某个"平均色"上时谁都不像谁，
 *     把外带像素按 Lab 量化桶聚类成 K 个基准再洪泛。判据同 ①，另要求前景连通性成立。
 *  ③ 单基准的边缘结果（degraded:true，降权但掩膜仍是真实轮廓）或中心椭圆窗保底
 *     （maskPath:'ellipse-fallback'，模型满幅/密集高频噪声时）。
 *  maskPath 记录实际走通的路径；degraded=true 表示该掩膜在总分与 yaw 投票中降权。 */
export async function extractPhotoMask(photoBuf, {
  height = MASK_HEIGHT,
  subject = null,
  foregroundMask = null,
  dir = null,
  whiteRescue = false,
  symmetricRescue = false,
  minWhiteL,
  maxWhiteChroma,
  trace = null,
  elevation = null,
} = {}) {
  if (foregroundMask != null) return loadExternalPhotoMask(photoBuf, foregroundMask, dir, { height });
  const { data: rgba, w, h } = await decodeRGBA(photoBuf, height);
  const lab = rgbaToLab(rgba, w * h);
  const n = w * h;
  const withTrace = (res) => {
    // 掩膜摘要：让报告能直接回答「这份分数是哪份掩膜、哪版实现、哪些选项」算出来的。
    // 没有它，只能从分数倒推原因（第六轮就是这样被误导的）。
    let fg = 0;
    for (let i = 0; i < res.mask.length; i++) if (res.mask[i]) fg++;
    let sha1 = null;
    try {
      sha1 = createHash('sha1').update(Buffer.from(res.mask)).digest('hex');
    } catch { /* 受限环境无 node:crypto，摘要留空即可，不影响打分 */ }
    res.maskDigest = {
      implVersion: MASK_IMPL_VERSION,
      height,
      workSize: [res.w, res.h],
      maskSha1: sha1,
      fgCount: fg,
      fgRatio: +(fg / (res.w * res.h)).toFixed(4),
      maskPath: res.maskPath ?? null,
      degraded: !!res.degraded,
      options: { whiteRescue: !!whiteRescue, symmetricRescue: !!symmetricRescue, elevation, subject: !!subject, foregroundMask: foregroundMask != null },
      rescueStats: res.rescueStats ?? null,
    };
    if (!trace) return res;
    if (trace.iterations) res.maskTrace = {
      iterations: trace.iterations, acceptedTol: trace.acceptedTol, rect: trace.rect, srcSize: trace.srcSize,
      rescue: trace.rescue ?? null, rescuePoints: trace.rescuePoints ?? null,
    };
    else res.maskTrace = { iterations: [], acceptedTol: null, srcSize: [w, h], note: '未走主体框分支' };
    return res;
  };
  const asMask = (bg) => { const mask = new Uint8Array(n); for (let i = 0; i < n; i++) mask[i] = bg[i] ? 0 : 1; return mask; };
  const applyWhiteRescue = (baseRes, rect = null) => {
    if (!whiteRescue || !baseRes) return baseRes;
    const rescued = rescueWhiteBgMask(rgba, lab, w, h, baseRes.mask, {
      rect,
      maskPath: baseRes.maskPath,
      baseComps: baseRes.fgComponents,
      baseFrag: baseRes.fragmentation,
      symmetricRescue,
      minWhiteL,
      maxWhiteChroma,
    });
    if (!rescued.accepted) return baseRes;
    return {
      ...baseRes,
      mask: rescued.mask,
      bgRatio: rescued.bgRatio,
      maskPath: rescued.maskPath,
      fgComponents: rescued.components,
      fragmentation: rescued.fragmentation,
      maskMainRatio: rescued.components.main,
      maskConfidence: baseRes.maskConfidenceSource === 'major-sum' ? rescued.components.major : baseRes.maskConfidence,
      degraded: rescued.fragmentation.main < SUBJECT_MIN_MAIN,
      // 救援成功后原路径的降级原因失效：不降级就不留旧理由（避免报告里“已救援”却仍写着椭圆保底）
      degradeReason: rescued.fragmentation.main < SUBJECT_MIN_MAIN
        ? { code: 'white-bg-rescue-marginal', mainRatio: rescued.fragmentation.main, minMain: SUBJECT_MIN_MAIN }
        : undefined,
      rescueStats: rescued.rescueStats,
    };
  };
  let subjectIgnored = null;   // 清单给了 subject 却用不上时，如实记账（旧实现静默退回四边通道）
  if (subject) {
    const m = subjectMask(lab, w, h, subject, trace, elevation);
    if (m) {
      return withTrace(applyWhiteRescue({
        mask: asMask(m.bg), rgba, w, h, tol: m.tol, bgRatio: m.bgRatio, maskConfidence: m.border,
        degraded: !m.accepted, maskPath: m.accepted ? 'subject-flood' : 'subject-flood-marginal',
        subject: m.rect, bgRefs: m.refs, fgComponents: m.components,
        fragmentation: m.fragmentation,
        maskConfidenceSource: m.maskConfidenceSource,
        maskMainRatio: m.maskMainRatio,
        // 降级原因（纯诊断）：主体框通道为什么只是边缘结果，报告与 mask-evidence 都要能解释
        ...(m.accepted ? {} : {
          degradeReason: {
            code: 'subject-marginal', mainRatio: m.maskMainRatio ?? m.components?.main ?? null,
            major: m.components?.major ?? null, minMain: SUBJECT_MIN_MAIN, minMajor: SUBJECT_MIN_MAJOR, minFill: SUBJECT_MIN_FILL,
            fill: m.fill ?? null, tol: m.tol, rect: [m.rect.x0, m.rect.y0, m.rect.x1, m.rect.y1],
          },
        }),
      }, m.rect));
    }
    subjectIgnored = subjectIgnoredReason(subject, w, h);
  }
  const { accepted, best } = sweepTolerances(lab, w, h);
  const use = accepted ?? best;
  if (accepted) {
    const comps = foregroundComponents(accepted.bg, w, h);
    return applyWhiteRescue({
      mask: asMask(accepted.bg), rgba, w, h, tol: accepted.tol, bgRatio: accepted.bgRatio,
      maskConfidence: accepted.border, degraded: false, maskPath: 'single-bg-flood',
      fgComponents: comps,
      fragmentation: classifyFragmentation(comps),
      maskConfidenceSource: 'border-ratio',
      maskMainRatio: comps.main,
    });
  }
  const multi = sweepMultiRef(lab, w, h);
  if (multi) {
    return applyWhiteRescue({
      mask: asMask(multi.bg), rgba, w, h, tol: multi.tol, bgRatio: multi.bgRatio, maskConfidence: multi.border,
      degraded: false, maskPath: 'multi-bg-flood', bgRefs: multi.refs, fgComponents: multi.components,
      fragmentation: classifyFragmentation(multi.components),
      maskConfidenceSource: 'border-ratio',
      maskMainRatio: multi.components.main,
    });
  }
  const hopeless = best.border < BORDER_FLOOR || best.bgRatio > BG_MAX;
  // 四边通道的降级证据：边界吸收率、背景占比与各自门槛（“为什么退化成椭圆”必须有数可查）
  const borderEvidence = {
    border: best.border, bgRatio: best.bgRatio, tol: use.tol,
    borderOk: BORDER_OK, borderFloor: BORDER_FLOOR, bgMax: BG_MAX,
    ...(subjectIgnored ? { subjectIgnored } : {}),
  };
  if (hopeless) {
    if (whiteRescue && best.border >= BORDER_FLOOR) {
      const baseMask = asMask(use.bg);
      const baseComps = foregroundComponents(baseMask, w, h, { fgIsOne: true });
      const baseFrag = classifyFragmentation(baseComps);
      const rescued = rescueWhiteBgMask(rgba, lab, w, h, baseMask, {
        maskPath: 'single-bg-flood-marginal',
        baseComps,
        baseFrag,
        symmetricRescue,
        minWhiteL,
        maxWhiteChroma,
      });
      if (rescued.accepted) {
        return {
          mask: rescued.mask, rgba, w, h, tol: use.tol, bgRatio: rescued.bgRatio,
          maskConfidence: use.border, degraded: rescued.fragmentation.main < SUBJECT_MIN_MAIN,
          maskPath: rescued.maskPath, fgComponents: rescued.components,
          fragmentation: rescued.fragmentation,
          maskConfidenceSource: 'border-ratio',
          maskMainRatio: rescued.components.main,
          rescueStats: rescued.rescueStats,
        };
      }
    }
    const em = ellipseMask(w, h);
    const comps = foregroundComponents(em, w, h, { fgIsOne: true });
    return {
      mask: em, rgba, w, h, tol: use.tol, bgRatio: use.bgRatio, maskConfidence: use.border,
      degraded: true, maskPath: 'ellipse-fallback', fgComponents: comps,
      fragmentation: classifyFragmentation(comps),
      maskConfidenceSource: 'border-ratio',
      maskMainRatio: comps.main,
      degradeReason: { code: 'ellipse-fallback', ...borderEvidence },
    };
  }
  // 单基准的"边缘结果"：边界吸收没到 BORDER_OK，掩膜边界处混着没剥干净的背景。
  // 不能当定论，只能作为降级候选（degraded:true，总分与 yaw 投票降权）。
  const marginalComps = foregroundComponents(use.bg, w, h);
  return applyWhiteRescue({
    mask: asMask(use.bg), rgba, w, h, tol: use.tol, bgRatio: use.bgRatio, maskConfidence: use.border,
    degraded: true, maskPath: 'single-bg-flood-marginal', fgComponents: marginalComps,
    fragmentation: classifyFragmentation(marginalComps),
    maskConfidenceSource: 'border-ratio',
    maskMainRatio: marginalComps.main,
    degradeReason: { code: 'border-marginal', ...borderEvidence },
  });
}

/** 清单的 `subject` 主体框用不上时给出原因（用于报告，不改变任何掩膜行为）。
 *  两种历史上静默发生的情形：框非法/太小、框等于整幅（框外没有环带可采背景基准）。 */
function subjectIgnoredReason(subject, w, h) {
  const [rx, ry, rw, rh] = Array.isArray(subject) ? subject : [];
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) {
    return { code: 'invalid-rect', reason: `subject 主体框不是合法的归一化 [x,y,w,h]（收到 ${JSON.stringify(subject)}）` };
  }
  const x0 = Math.max(0, Math.round(rx * w)), y0 = Math.max(0, Math.round(ry * h));
  const x1 = Math.min(w - 1, Math.round((rx + rw) * w)), y1 = Math.min(h - 1, Math.round((ry + rh) * h));
  if (x1 - x0 < 8 || y1 - y0 < 8) {
    return { code: 'rect-too-small', reason: `subject 主体框换算到工作分辨率只有 ${Math.max(0, x1 - x0)}×${Math.max(0, y1 - y0)} px（下限 8×8）` };
  }
  if (x0 === 0 && y0 === 0 && x1 === w - 1 && y1 === h - 1) {
    return { code: 'full-frame', reason: 'subject 主体框等于整幅（[0,0,1,1]），框外没有环带可采背景基准；等于没给主体框' };
  }
  return {
    code: 'no-background-ring',
    reason: 'subject 主体框通道不成立：框外环带取不到背景基准（框贴满画面/环带全是前景），或框内没有足够的非背景像素',
  };
}

/** 定义“背景基准”的聚类：给定像素下标集合，按 Lab 量化桶聚合，取前 K 个高频桶的中心。
 *  tol 之外的桶里会混进贴着采样区的前景（比如桌面上的零件），所以只认样本数 ≥ minCount 的桶。 */
function clusterBackgroundRefs(lab, indices, { K = MULTI_REF_K, minCount = 16 } = {}) {
  const buckets = new Map();
  for (const i of indices) {
    const key = ((lab[i * 3] / 10) | 0) * 10000 + (((lab[i * 3 + 1] + 128) / 10) | 0) * 100 + (((lab[i * 3 + 2] + 128) / 10) | 0);
    const b = buckets.get(key) || { n: 0, L: 0, a: 0, b: 0 };
    b.n++; b.L += lab[i * 3]; b.a += lab[i * 3 + 1]; b.b += lab[i * 3 + 2];
    buckets.set(key, b);
  }
  return [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, K)
    .filter((b) => b.n >= minCount)
    .map((b) => [b.L / b.n, b.a / b.n, b.b / b.n]);
}

/** 到最近背景基准的 Lab 色差 */
function nearestRefDistance(lab, i, refs) {
  let best = Infinity;
  for (const r of refs) {
    const dl = lab[i * 3] - r[0], da = lab[i * 3 + 1] - r[1], db = lab[i * 3 + 2] - r[2];
    const d = dl * dl + da * da + db * db;
    if (d < best) best = d;
  }
  return Math.sqrt(best);
}

/** 主体框通道：清单给出 photos[].subject = [x, y, w, h]（归一化，左上角原点）。
 *  背景基准只取自主体框外的环带（宽度 = 框短边的 12%）——那是"模型旁边的桌面"，
 *  比整幅图四边更接近真实背景。洪泛从框的四边出发、不越出框，所以画面里离模型很远的
 *  杂物不会被当成前景；框内没连到框边的"背景色"区域属于模型内部（浅色件凹陷），保留为前景。
 *
 *  容差选择不看"框边被吸收的比例"——主体框本来就会切过模型（翼尖、足底常顶到框边），
 *  框边一定有前景像素。改用两项语义判据，从紧到松取第一档成立的：
 *    a) 大块占主导：面积 ≥ 前景 5% 的分量合计占前景面积 ≥ SUBJECT_MIN_MAJOR。
 *       模型在投影里本来就可能分成几块（翼经侧凸点挂在机身外），但**不应碎成一地噪点**：
 *       过紧的容差会把同一颗零件劈成几十块，过松的容差会把模型啃成碎屑。
 *    b) 未塌缩：前景在框内占比 ≥ SUBJECT_MIN_FILL（容差过松时模型整块被当背景剥掉）。
 *  都不成立时退回其中连通性最好的一档并标 degraded:true（掩膜仍是真实轮廓，只是不完整）。 */
function subjectMask(lab, w, h, subject, trace = null, elevation = null) {
  const [rx, ry, rw, rh] = subject;
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw <= 0 || rh <= 0) return null;
  const rect = {
    x0: Math.max(0, Math.round(rx * w)), y0: Math.max(0, Math.round(ry * h)),
    x1: Math.min(w - 1, Math.round((rx + rw) * w)), y1: Math.min(h - 1, Math.round((ry + rh) * h)),
  };
  if (rect.x1 - rect.x0 < 8 || rect.y1 - rect.y0 < 8) return null;
  const n = w * h, inRect = (x, y) => x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
  const ring = Math.max(4, Math.min(MULTI_REF_BAND * 2, Math.round(Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) * 0.12)));
  const ringIdx = [];
  for (let y = Math.max(0, rect.y0 - ring); y <= Math.min(h - 1, rect.y1 + ring); y++)
    for (let x = Math.max(0, rect.x0 - ring); x <= Math.min(w - 1, rect.x1 + ring); x++)
      if (!inRect(x, y)) ringIdx.push(y * w + x);
  // 背景基准：环带像素的多簇中心，外加一簇"环带整体中位数"作为兜底。
  // 桌面常是深浅不一的同族灰（俯视尤其明显：桌布 6..11 的明度梯度），量化成多个簇后
  // 每簇都只覆盖一部分背景，反而是把整片环带平均出来的那个中位数最接近"真实底色"。
  const refs = clusterBackgroundRefs(lab, ringIdx, { K: 16, minCount: 6 });
  if (ringIdx.length) {
    const ls = [], as = [], bs = [];
    for (const i of ringIdx) { ls.push(lab[i * 3]); as.push(lab[i * 3 + 1]); bs.push(lab[i * 3 + 2]); }
    const medOf = (a) => { a.sort((p, q) => p - q); return a[a.length >> 1]; };
    refs.push([medOf(ls), medOf(as), medOf(bs)]);
  }
  if (!refs.length) return null;
  const rectArea = (rect.x1 - rect.x0 + 1) * (rect.y1 - rect.y0 + 1);
  // 追踪点（工作分辨率坐标）：只记录这些点的逐阶段取值，避免整幅快照占用内存
  const tracePts = trace && Array.isArray(trace.points)
    ? trace.points.map((p) => ({ ...p, i: Math.round(p.y) * w + Math.round(p.x) }))
    : null;
  const traceIter = [];

  let best = null;
  for (const tol of SUBJECT_TOLS) {
    const isShadowedBg = (idx) => {
      const L = lab[idx * 3], a = lab[idx * 3 + 1], b = lab[idx * 3 + 2];
      if (L < 22) return false;
      for (const r of refs) {
        const dL = r[0] - L;
        if (dL >= -6 && dL <= 45 && Math.hypot(a - r[1], b - r[2]) <= Math.min(18, tol * 0.85)) return true;
        // 暖色纸袋/桌面黄标在阴影或直射下的色偏。
        // **第六轮收窄**：原条件 b <= max(66, r_b+42) 会把米色/白件（实测 a≈3、b≈12、L≈70）
        // 整类当成阴影吞掉 —— 那是真实零件，不是桌面。改为要求真正近中性（|b| ≤ 8）。
        // 仅对**平视**收窄：俯/仰视的暖色像素是桌面/纸面的真实色偏，收窄会让它们变前景而虚增外框
        // （实测 bottom_88 宽深比由 0.872 掉到 0.53，连带把 Z 从 15 抬到 19）。
        // BRICKKIT_LEGACY_MASK=1 可复现收窄前的行为，用于第六轮的旧/新对照。
        const legacyWarm = typeof process !== 'undefined' && process.env && process.env.BRICKKIT_LEGACY_MASK === '1';
        const narrowWarm = !legacyWarm && (elevation == null || Math.abs(Number(elevation)) < 60);
        if (dL >= -8 && dL <= 48 && Math.abs(a - r[1]) <= 11 && a <= 11 && a >= -7
          && (narrowWarm ? (b >= -8 && b <= 8) : (b >= -2 && b <= Math.max(66, r[2] + 42)))) return true;
      }
      return false;
    };
    const bg = new Uint8Array(n), queue = new Int32Array(n);
    let qh = 0, qt = 0;
    const join = (x, y) => {
      if (!inRect(x, y)) return;
      const i = y * w + x;
      if (bg[i] || (nearestRefDistance(lab, i, refs) > tol && !isShadowedBg(i))) return;
      bg[i] = 1; queue[qt++] = i;
    };
    for (let x = rect.x0; x <= rect.x1; x++) { join(x, rect.y0); join(x, rect.y1); }
    for (let y = rect.y0 + 1; y < rect.y1; y++) { join(rect.x0, y); join(rect.x1, y); }
    while (qh < qt) {
      const i = queue[qh++], x = i % w, y = (i / w) | 0;
      join(x - 1, y); join(x + 1, y); join(x, y - 1); join(x, y + 1);
    }
    const rectArea2 = rectArea;
    const snapFg = tracePts ? tracePts.map((p) => (inRect(p.x, p.y) ? (bg[p.i] ? 0 : 1) : -1)) : null;
    // 从框边起洪泛"框外的空"（非前景），留下的是「模型 + 框内的洞」；洞属于模型
    const fg = new Uint8Array(n);
    for (let y = rect.y0; y <= rect.y1; y++) for (let x = rect.x0; x <= rect.x1; x++) if (!bg[y * w + x]) fg[y * w + x] = 1;
    const outside = new Uint8Array(n), q2 = new Int32Array(n);
    let a = 0, b = 0;
    const mark = (i) => { if (outside[i] || fg[i]) return; outside[i] = 1; q2[b++] = i; };
    for (let x = rect.x0; x <= rect.x1; x++) { mark(rect.y0 * w + x); mark(rect.y1 * w + x); }
    for (let y = rect.y0 + 1; y < rect.y1; y++) { mark(y * w + rect.x0); mark(y * w + rect.x1); }
    while (a < b) {
      const i = q2[a++], x = i % w, y = (i / w) | 0;
      if (x > rect.x0) mark(i - 1);
      if (x < rect.x1) mark(i + 1);
      if (y > rect.y0) mark(i - w);
      if (y < rect.y1) mark(i + w);
    }
    const filled = new Uint8Array(n);
    let fgCount = 0;
    for (let y = rect.y0; y <= rect.y1; y++) for (let x = rect.x0; x <= rect.x1; x++) {
      const i = y * w + x;
      if (!outside[i]) { filled[i] = 1; fgCount++; }
    }
    const snapPreHole = tracePts ? tracePts.map((p) => (inRect(p.x, p.y) ? filled[p.i] : -1)) : null;
    // 镂空/笼状结构透景孔洞剥离：若模型内部存在被零件包围但颜色与外部背景基准高度一致的镂空窗/柱间空隙
    // （如灯笼四柱与中心芯柱之间的透景长条空隙），不能一律当成实心砖块填满，否则笼状模型会被误判为实心方柱。
    // 判据：内部未与框边连通（!bg[s]）但自身到背景基准色差 ≤ tol * 0.85 的连通块，若面积 ∈ [0.5% rectArea, 35% rectArea]，剥离为背景(0)。
    const holeVis = new Uint8Array(n), holeQ = new Int32Array(n);
    // 记录「被孔洞剥离判掉」的像素：这是**镂空/笼状结构的既有结论**（见下），
    // 第六轮的暗件救援必须尊重它，否则会把真实透景孔重新填死（灯笼用例的回归就是这样断的）。
    const holePeeled = new Uint8Array(n);
    const minHole = Math.max(12, Math.round(rectArea * 0.004)), maxHole = Math.round(rectArea * 0.35);
    const holeTol = tol * 0.85;
    const isHoleCand = (idx) => {
      if (!filled[idx] || bg[idx]) return false;
      if (nearestRefDistance(lab, idx, refs) <= holeTol || isShadowedBg(idx)) return true;
      // 笼状结构内部深阴影透景缝隙（如柱阵与芯柱之间的背光桌面缝隙：明度 L∈[11,30]、低彩度 c<=18 且非深蓝零件 b>=-2）
      const L = lab[idx * 3], a = lab[idx * 3 + 1], b = lab[idx * 3 + 2];
      return L >= 11 && L <= 30 && Math.hypot(a, b) <= 18 && b >= -2;
    };
    // 抽成可重跑的函数：救援之后要再用同一套判据清一遍，防止把透景孔回填成实心。
    const peelHoles = (secondPass = false) => {
      let peeled = 0;
      holeVis.fill(0);
      // 第二轮剥离只用于清掉「救援带回来的真透景孔」，因此不得吃掉暖浅件
      // （米色/白件距背景簇常常 ≤ holeTol，第一轮靠洪泛前就已经判丢了；救援救回来又被剥掉等于白救）。
      const isHoleCand2 = (idx) => {
        if (!isHoleCand(idx)) return false;
        if (secondPass) {
          const a = lab[idx * 3 + 1], b = lab[idx * 3 + 2];
          if (Math.hypot(a, b) >= 10 && b >= 2) return false;   // 暖浅件不是透景孔
        }
        return true;
      };
      for (let y = rect.y0 + 1; y < rect.y1; y++) {
        for (let x = rect.x0 + 1; x < rect.x1; x++) {
          const s = y * w + x;
          if (!isHoleCand2(s) || holeVis[s]) continue;
          let ha = 0, hb2 = 0;
          holeQ[hb2++] = s; holeVis[s] = 1;
          while (ha < hb2) {
            const cur = holeQ[ha++], cx = cur % w, cy = (cur / w) | 0;
            const step = (nx, ny) => {
              if (!inRect(nx, ny)) return;
              const ni = ny * w + nx;
              if (isHoleCand2(ni) && !holeVis[ni]) { holeVis[ni] = 1; holeQ[hb2++] = ni; }
            };
            step(cx - 1, cy); step(cx + 1, cy); step(cx, cy - 1); step(cx, cy + 1);
          }
          if (hb2 >= minHole && hb2 <= maxHole) {
            for (let k = 0; k < hb2; k++) { if (filled[holeQ[k]]) { filled[holeQ[k]] = 0; fgCount--; peeled++; holePeeled[holeQ[k]] = 1; } }
          }
        }
      }
      return peeled;
    };
    peelHoles();
    // 形态学修剪：剥离背景图案交界处残留的 1~3px 细丝触须及孤立碎块，保持主体零件边缘完好
    const snapPostHole = tracePts ? tracePts.map((p) => (inRect(p.x, p.y) ? filled[p.i] : -1)) : null;
    const R = 2;
    const eroded = new Uint8Array(n);
    for (let y = rect.y0 + R; y <= rect.y1 - R; y++) {
      for (let x = rect.x0 + R; x <= rect.x1 - R; x++) {
        const i = y * w + x;
        if (!filled[i]) continue;
        let ok = true;
        for (let dy = -R; dy <= R && ok; dy++) {
          for (let dx = -R; dx <= R; dx++) {
            if (!filled[(y + dy) * w + (x + dx)]) { ok = false; break; }
          }
        }
        if (ok) eroded[i] = 1;
      }
    }
    // 仅保留腐蚀后面积 >= 最大连通块 8% 的主干核心，过滤孤立背景碎斑
    const cVis = new Uint8Array(n), cQ = new Int32Array(n), coreComps = [];
    for (let y = rect.y0 + R; y <= rect.y1 - R; y++) {
      for (let x = rect.x0 + R; x <= rect.x1 - R; x++) {
        const s = y * w + x;
        if (!eroded[s] || cVis[s]) continue;
        let ca = 0, cb = 0;
        cQ[cb++] = s; cVis[s] = 1;
        while (ca < cb) {
          const cur = cQ[ca++], cx = cur % w, cy = (cur / w) | 0;
          if (cx > rect.x0 && eroded[cur - 1] && !cVis[cur - 1]) { cVis[cur - 1] = 1; cQ[cb++] = cur - 1; }
          if (cx < rect.x1 && eroded[cur + 1] && !cVis[cur + 1]) { cVis[cur + 1] = 1; cQ[cb++] = cur + 1; }
          if (cy > rect.y0 && eroded[cur - w] && !cVis[cur - w]) { cVis[cur - w] = 1; cQ[cb++] = cur - w; }
          if (cy < rect.y1 && eroded[cur + w] && !cVis[cur + w]) { cVis[cur + w] = 1; cQ[cb++] = cur + w; }
        }
        coreComps.push(cQ.slice(0, cb));
      }
    }
    if (coreComps.length) {
      const maxCore = Math.max(...coreComps.map((c) => c.length));
      const validCore = new Uint8Array(n);
      for (const c of coreComps) {
        if (c.length >= maxCore * 0.08) {
          for (let k = 0; k < c.length; k++) validCore[c[k]] = 1;
        }
      }
      const reopened = new Uint8Array(n);
      let newFgCount = 0;
      for (let y = rect.y0; y <= rect.y1; y++) {
        for (let x = rect.x0; x <= rect.x1; x++) {
          const i = y * w + x;
          if (!filled[i]) continue;
          let nearCore = false;
          for (let dy = -R; dy <= R && !nearCore; dy++) {
            const ny = y + dy;
            if (ny < rect.y0 || ny > rect.y1) continue;
            for (let dx = -R; dx <= R; dx++) {
              const nx = x + dx;
              if (nx >= rect.x0 && nx <= rect.x1 && validCore[ny * w + nx]) { nearCore = true; break; }
            }
          }
          if (nearCore) { reopened[i] = 1; newFgCount++; }
        }
      }
      if (newFgCount > 0) {
        filled.set(reopened);
        fgCount = newFgCount;
      }
    }
    // ---- 冷色投影剥离（第六轮，必须在救援之前）----
    // 白纸上被冷色光照出的**高亮冷投影**（实测 Lab ≈ 68.7 / +10.3 / −21.4）既不是中性灰、
    // 饱和又高（chroma≈24 > tol），基洪泛不会吸收它，于是被当成前景误纳。
    // 它与真零件的区别是「冷且亮」：暗蓝件冷但 L≈8；天蓝件冷但通常被其它彩件包围、且不在投影带。
    // 判据：L ≥ 52（高亮）且 b ≤ −8（明显偏冷）且 |a| ≤ 14（不偏红/绿）且位于本列前景下沿以下。
    // 放在救援之前：救援的颜色护栏（暗件 L≤32 / 暖浅件 b≥2）本来就不会把冷投影救回来。
    // **只对平视启用**：俯/仰视里「冷且亮」的像素就是浅蓝/天蓝零件本身（它们常位于本列下方，
    // 被上面的件压着），在那些视角上按这条剥离会把真实零件当投影删掉（top_88 实测由此从 0.91 掉到 0.48）。
    if ((elevation == null || Math.abs(Number(elevation)) < 60)
      && !(typeof process !== 'undefined' && process.env && process.env.BRICKKIT_LEGACY_MASK === '1')) {
      const isCoolCast = (i) => {
        const L = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
        return L >= 52 && b <= -8 && Math.abs(a) <= 14;
      };
      // 每列的「实体下沿」：只看**非**冷投影颜色的前景。若用全部前景取 max，
      // 阴影带自身连成一片会把下沿顶到阴影底部，判据永远够不着。
      const colSolidMax = new Int32Array(w).fill(-1);
      for (let y = rect.y0; y <= rect.y1; y++) {
        for (let x = rect.x0; x <= rect.x1; x++) {
          const i = y * w + x;
          if (filled[i] && !isCoolCast(i)) colSolidMax[x] = y;
        }
      }
      let dropped = 0;
      for (let y = rect.y0; y <= rect.y1; y++) {
        for (let x = rect.x0; x <= rect.x1; x++) {
          const i = y * w + x;
          if (!filled[i] || !isCoolCast(i)) continue;
          if (colSolidMax[x] < 0 || y < colSolidMax[x] - 2) continue;   // 只清「实体下沿以下」的投影
          filled[i] = 0; fgCount--; dropped++;
        }
      }
      if (tracePts) trace.coolShadowDropped = dropped;
    }
    // ---- 暗件 / 暖浅件救援（第六轮）：用**空间分水岭**把「与背景同色的零件」判回前景 ----
    // 失效机制（round6 trace 实测）：背景基准簇含极暗簇（L≈14），主体框上边落在离焦暗背景带里，
    // 洪泛从框上边起步；暗件与暗簇的 Lab 距离仅 3.6–12.5 ≤ tol=14，黑色机身 / 深蓝尾件 / 机头黑斜面
    // 在第一档容差就被整块吞成背景。米色件与白件同理（距背景簇 7–17，L 与纸面同族）。
    // 颜色上无解 —— 必须靠空间关系切分：
    //   以「高置信前景」（filled 且距所有 refs > tol，即彩度/对比明显的那部分零件）为源做距离变换 dConf，
    //   以「主体框四边」为源做距离变换 dBorder；某背景色像素若 dConf < dBorder − margin 且在 maxReach 内，
    //   说明它**离零件比离画面边更近**，即它处在模型的轮廓内部/凹陷处，而不是模型外部的背景。
    //   离焦暗背景位于框顶边附近（dBorder 很小）⇒ 不会被判回前景。
    //   再按颜色分两类，避免把明亮透景孔洞填死：
    //     · 暗件：ownL < 邻近 conf 的 L − 6
    //     · 暖浅件：chroma = |(a,b)| ≥ 10（纸面/阴影 chroma ≈ 1，暖白零件实测 b≈12）
    let rePeelCount = 0;
    {
      const maxReach = Math.max(24, Math.min(72, Math.round(Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) * 0.34)));
      // 紧急关闭开关（生产可用）：BRICKKIT_NO_DARK_RESCUE=1 时退回第六轮之前的行为。
      // 只对**平视**照片启用：失效机制（主体框上沿落在离焦暗背景带、暗件与暗簇同色）是平视特有的；
      // 俯/仰视（|el| ≥ 60）背景是白纸、不存在这条漏检路径，贸然救援反而会动到镂空/笼状模型的空腔。
      // 救援的**触发前提**：背景基准簇里存在「极暗簇」。
      // 这直接对应诊断出的失效路径 —— 只有在背景本身很暗时，暗零件才会与背景同色、
      // 才会在第一档容差就被整块吞掉（right_90 实测暗簇 L≈14.3/14.5，暗件 L≈6–12）。
      // 白纸背景（俯/仰视、灯笼 GT 等）没有这种暗簇，救援不触发，镂空空腔不会被填死。
      const hasVeryDarkRef = refs.some((r) => r[0] < 25);
      const isLevelView = elevation == null ? true : Math.abs(Number(elevation)) < 60;
      const legacyMask = typeof process !== 'undefined' && process.env && process.env.BRICKKIT_LEGACY_MASK === '1';
      const rescueEnabled = !legacyMask && isLevelView && hasVeryDarkRef
        && !(typeof process !== 'undefined' && process.env && process.env.BRICKKIT_NO_DARK_RESCUE === '1');
      const conf = new Uint8Array(n);
      let confCount = 0;
      for (let y = rect.y0; y <= rect.y1; y++) {
        for (let x = rect.x0; x <= rect.x1; x++) {
          const i = y * w + x;
          if (filled[i] && nearestRefDistance(lab, i, refs) > tol) { conf[i] = 1; confCount++; }
        }
      }
      const resc = new Uint8Array(n);
      let rescCount = 0, rescDark = 0, rescWarm = 0;
      let dConf = null, dBorder = null, srcL = null;   // 供 trace 使用（块外可见）
      if (confCount > 0 && rescueEnabled) {
        const INF = 1e9;
        dConf = new Float32Array(n).fill(INF);
        dBorder = new Float32Array(n).fill(INF);
        srcL = new Float32Array(n).fill(NaN);   // 最近 conf 源的 L（随 BFS 传播的标签）
        const q = new Int32Array(n);
        const bfs = (d, withLabel) => {
          let qh = 0, qt = 0;
          for (let y = rect.y0; y <= rect.y1; y++) {
            for (let x = rect.x0; x <= rect.x1; x++) {
              const i = y * w + x;
              if (d[i] === 0) q[qt++] = i;
            }
          }
          while (qh < qt) {
            const i = q[qh++], x = i % w, y = (i / w) | 0, nd = d[i] + 1;
            const push = (nx, ny) => {
              if (nx < rect.x0 || nx > rect.x1 || ny < rect.y0 || ny > rect.y1) return;
              const ni = ny * w + nx;
              if (d[ni] > nd) {
                d[ni] = nd;
                if (withLabel && Number.isNaN(srcL[ni])) srcL[ni] = srcL[i];
                q[qt++] = ni;
              }
            };
            push(x - 1, y); push(x + 1, y); push(x, y - 1); push(x, y + 1);
          }
        };
        for (let y = rect.y0; y <= rect.y1; y++) for (let x = rect.x0; x <= rect.x1; x++) {
          const i = y * w + x;
          if (conf[i]) { dConf[i] = 0; srcL[i] = lab[i * 3]; }
          // 背景源只取**主体框上沿**：主体框是按模型紧贴给出的，下沿/左右沿通常顶到模型本体，
          // 只有上沿经常落在「离焦背景带」里 —— 暗背景正是从上沿流进来的。把下沿也算边界源，
          // 会让贴着框底的机身下身永远输给 dBorder，暗件救不回来。
          if (y === rect.y0) dBorder[i] = 0;
        }
        bfs(dConf, true); bfs(dBorder, false);
        const margin = 2;
        // 每列「最高 conf」的 y：救援不得显著高于它。
        // 局部边界约束：暗零件可能略高于彩色件（顶部黑板压黄砖），但不可能高出很多；
        // 而机头这类很矮的造型上方直接就是离焦暗背景，没有这条限制时救援会一路向上钻。
        const confTopY = new Int32Array(w).fill(-1);
        for (let y = rect.y0; y <= rect.y1; y++) {
          for (let x = rect.x0; x <= rect.x1; x++) {
            if (conf[y * w + x] && confTopY[x] < 0) confTopY[x] = y;
          }
        }
        // 工作分辨率像素（≈30 原图 px）：足够容纳「顶部黑板略高于黄砖」这类真实堆叠差，
        // 又不足以让救援从机头一路向上钻进离焦暗背景带（实测那样会过伸 200 px 以上）。
        const MAX_UP_REACH = 12;
        // 「上沿可达背景」：从主体框上沿出发、只走当前背景(!filled)像素能到达的集合。
        // 真实透景孔是**透过来的背景**，与外部背景在颜色域上连通 ⇒ 会落进这个集合；
        // 而模型内部的暗零件被上方的彩色件（conf）隔断 ⇒ 不可达。用它把两类分开。
        const topReach = new Uint8Array(n);
        {
          const q3 = new Int32Array(n);
          let qa = 0, qb = 0;
          for (let x = rect.x0; x <= rect.x1; x++) {
            const i = rect.y0 * w + x;
            if (!filled[i] && !topReach[i]) { topReach[i] = 1; q3[qb++] = i; }
          }
          while (qa < qb) {
            const i = q3[qa++], x = i % w, y = (i / w) | 0;
            const push = (nx, ny) => {
              if (nx < rect.x0 || nx > rect.x1 || ny < rect.y0 || ny > rect.y1) return;
              const ni = ny * w + nx;
              if (!filled[ni] && !topReach[ni]) { topReach[ni] = 1; q3[qb++] = ni; }
            };
            push(x - 1, y); push(x + 1, y); push(x, y - 1); push(x, y + 1);
          }
        }
        for (let y = rect.y0; y <= rect.y1; y++) {
          for (let x = rect.x0; x <= rect.x1; x++) {
            const i = y * w + x;
            if (filled[i]) continue;
            const ownL0 = lab[i * 3], a0 = lab[i * 3 + 1], b0 = lab[i * 3 + 2];
            // 暖浅件（米色/白件）与暗背景在颜色上并不同族，风险低，因此不受分水岭约束
            // ——它们被判丢的原因是「距背景簇 ≤ tol」这条容差判据，与「离画面边更近」无关。
            const warmLight = Math.hypot(a0, b0) >= 10 && b0 >= 2;
            // 孔洞剥离的既定结论对「中性/冷」像素优先（真透景孔就是这类）；
            // 暖浅件不走这条路：它被判进孔洞是颜色容差的副作用，不是镂空证据。
            if (holePeeled[i] && !warmLight) continue;
            if (!warmLight && !(dConf[i] + margin < dBorder[i])) continue;   // 离画面边更近 ⇒ 是外部背景
            // 注意：这里**不**限制「不得高于本列最高 conf」。
            // 实测该限制会与真实情况直接冲突——机头黑斜面本身就是所在列最高的物体
            // （其上方没有彩色件，只有一个更暗的背景），加了限制就把它整块判丢。
            // 二者在局部几何上不可区分；按「先判掩膜 / 暗件召回优先」的验收顺序选择不加限制，
            // 代价是机头上沿会向暗背景过伸（第六轮报告 §4 如实记录该代价与其所在的不可靠标注区）。
            const ownL = lab[i * 3], a = lab[i * 3 + 1], b = lab[i * 3 + 2];
            const chroma = Math.hypot(a, b);
            // 暗零件：绝对亮度足够低即可（实测黑色机身 L=6.1、深蓝尾件 8.2、机头黑斜面 11.7）。
            // 不再用「最近 conf 的 L」当参照 —— 深蓝尾件紧邻的 conf 本身就是暗件（L≈10），
            // 相对判据在那里恒不成立。明亮透景孔洞 L≈70–85 天然落在此阈值之外，不会被误填。
            const isDarkPart = ownL <= 32;
            // 暖浅件：纸面/阴影 chroma≈1 但冷色投影实测 b≈−21；暖白零件 b≈+12。
            // 因此要求 chroma ≥ 10 **且 b ≥ 2**，才能把米色/白件与冷色桌面阴影分开。
            const isWarmLightPart = chroma >= 10 && b >= 2;
            if (!isDarkPart && !isWarmLightPart) continue;     // 中性亮区（纸面/阴影/明亮孔洞）不救
            resc[i] = 1; rescCount++;
            if (isDarkPart) rescDark++; else rescWarm++;
          }
        }
      }
      if (rescCount > 0) {
        for (let k = 0; k < n; k++) if (resc[k]) { filled[k] = 1; fgCount++; }
        // 救援之后**再跑一次孔洞剥离**：真透景孔被救回后会重新变成「被前景包围的背景色区域」，
        // 正是既有孔洞判据的靶子（灯笼等镂空/笼状模型靠这一步保住空腔，不被暗件救援填成实心）。
        rePeelCount = peelHoles(true);
      }
      if (tracePts) trace.rescue = { maxReach, confidentCount: confCount, rescuedCount: rescCount, rescuedDark: rescDark, rescuedWarm: rescWarm };      if (tracePts && dConf) {
        trace.rescuePoints = tracePts.map((p) => ({
          label: p.label, inRect: inRect(p.x, p.y),
          dConf: inRect(p.x, p.y) ? +dConf[p.i].toFixed(1) : null,
          dBorder: inRect(p.x, p.y) ? +dBorder[p.i].toFixed(1) : null,
          srcL: inRect(p.x, p.y) ? (Number.isNaN(srcL[p.i]) ? null : +srcL[p.i].toFixed(1)) : null,
          ownL: inRect(p.x, p.y) ? +lab[p.i * 3].toFixed(1) : null,
          filledBeforeRescue: inRect(p.x, p.y) ? (resc[p.i] ? 'rescued' : 'bg') : 'out',
        }));
      }
    }
    if (tracePts) trace.rePeeled = rePeelCount;
    const fill = fgCount / rectArea;
    const comps = foregroundComponents(filled, w, h, { fgIsOne: true });
    const cand = { filled, tol, fill, bgRatio: 1 - fgCount / n, comps, fgCount };
    if (tracePts) {
      traceIter.push({
        tol,
        refCount: refs.length,
        refs: refs.map((r) => r.map((v) => +v.toFixed(1))),
        fill: +fill.toFixed(4),
        major: +comps.major.toFixed(4),
        points: tracePts.map((p, k) => ({
          label: p.label, x: p.x, y: p.y,
          inRect: inRect(p.x, p.y),
          distToBgRef: +nearestRefDistance(lab, p.i, refs).toFixed(2),
          shadowedBg: isShadowedBg(p.i),
          lab: [lab[p.i * 3], lab[p.i * 3 + 1], lab[p.i * 3 + 2]].map((v) => +v.toFixed(1)),
          fgAfterFlood: snapFg[k],
          fgPreHole: snapPreHole[k],
          fgPostHole: snapPostHole[k],
          fgFinal: inRect(p.x, p.y) ? filled[p.i] : -1,
        })),
      });
    }
    // 判据是"大块占主导"，不是"整块连成一片"：乐高模型在俯视/正视投影里本来就常被断开
    // （翼板经侧凸点挂在机身外、圆件之间有缝隙），要求单一连通块 90% 会把这些正常结构当成噪点。
    // 改用 domiMajor：面积 ≥ 前景 5% 的那些"大块"合计占前景的比例。
    if (!best || comps.major > best.comps.major + 1e-9 || (Math.abs(comps.major - best.comps.major) <= 1e-9 && fill > best.fill)) best = cand;
    if (comps.major >= SUBJECT_MIN_MAJOR && fill >= SUBJECT_MIN_FILL) {
      if (trace) { trace.iterations = traceIter; trace.acceptedTol = tol; trace.rect = rect; trace.srcSize = [w, h]; }
      return { bg: filled.map((v) => (v ? 0 : 1)), tol, bgRatio: cand.bgRatio, border: comps.major,
        accepted: true, refs: refs.length, rect, components: comps, fill,
        fragmentation: classifyFragmentation(comps), maskConfidenceSource: 'major-sum', maskMainRatio: comps.main };
    }
  }
  if (!best || !best.fgCount) return null;
  if (trace) { trace.iterations = traceIter; trace.acceptedTol = null; trace.rect = rect; trace.srcSize = [w, h]; }
  return { bg: best.filled.map((v) => (v ? 0 : 1)), tol: best.tol, bgRatio: best.bgRatio,
    border: best.comps.major, accepted: false, refs: refs.length, rect, components: best.comps, fill: best.fill,
    fragmentation: classifyFragmentation(best.comps), maskConfidenceSource: 'major-sum', maskMainRatio: best.comps.main };
}

/** 前景连通分量统计：{ count, main, major }。
 *  main  = 最大分量占前景面积比；major = 所有"大块"（≥ 前景 5%）合计占前景面积比。
 *  fgIsOne=true 时 first 参数是前景图（1=前景），否则是背景图（1=背景），默认后者。 */
export function foregroundComponents(map, w, h, { fgIsOne = false } = {}) {
  const n = w * h;
  const isFg = (i) => (fgIsOne ? map[i] : !map[i]);
  const minSize = Math.max(8, Math.round(n * 0.0005));
  const seen = new Uint8Array(n), queue = new Int32Array(n);
  let total = 0;
  for (let i = 0; i < n; i++) if (isFg(i)) total++;
  if (!total) return { count: 0, main: 0, major: 0 };
  const sizes = [];
  for (let s = 0; s < n; s++) {
    if (!isFg(s) || seen[s]) continue;
    let qh = 0, qt = 0, size = 0;
    queue[qt++] = s; seen[s] = 1;
    while (qh < qt) {
      const c = queue[qh++]; size++;
      const x = c % w;
      if (x > 0 && isFg(c - 1) && !seen[c - 1]) { seen[c - 1] = 1; queue[qt++] = c - 1; }
      if (x < w - 1 && isFg(c + 1) && !seen[c + 1]) { seen[c + 1] = 1; queue[qt++] = c + 1; }
      if (c >= w && isFg(c - w) && !seen[c - w]) { seen[c - w] = 1; queue[qt++] = c - w; }
      if (c + w < n && isFg(c + w) && !seen[c + w]) { seen[c + w] = 1; queue[qt++] = c + w; }
    }
    if (size >= minSize) sizes.push(size);
  }
  const main = sizes.length ? Math.max(...sizes) : 0;
  const big = sizes.filter((s) => s >= total * 0.05).reduce((a, b) => a + b, 0);
  return { count: sizes.length, main: main / total, major: big / total };
}

/** 多基准背景建模：只取图像外带（band 像素宽）的像素聚类成 K 个背景基准。
 *  外带避开画面中央的主体，所以“桌面 + 桌布 + 键盘”会各得一个基准，
 *  而不是被中位数混成一个不存在的颜色。逐像素取最近基准的色差 ≤ tol 即算“可作背景”，
 *  再从四条边 4 邻域洪泛——只有真正与边界连通的可背景区才被剥掉，主体内部的浅色零件保留。
 *  返回 { bg, tol, bgRatio, border, refs, components } 或 null（无一档容差成立）。 */
function sweepMultiRef(lab, w, h, { K = MULTI_REF_K, band = MULTI_REF_BAND } = {}) {
  const n = w * h;
  const buckets = new Map();
  const add = (i) => {
    const key = ((lab[i * 3] / 10) | 0) * 10000 + (((lab[i * 3 + 1] + 128) / 10) | 0) * 100 + (((lab[i * 3 + 2] + 128) / 10) | 0);
    const b = buckets.get(key) || { n: 0, L: 0, a: 0, b: 0 };
    b.n++; b.L += lab[i * 3]; b.a += lab[i * 3 + 1]; b.b += lab[i * 3 + 2];
    buckets.set(key, b);
  };
  const bw = Math.max(2, Math.min(band, Math.floor(w / 4))), bh = Math.max(2, Math.min(band, Math.floor(h / 4)));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (x < bw || x >= w - bw || y < bh || y >= h - bh) add(y * w + x);
  }
  const refs = [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, K)
    .filter((b) => b.n >= 16)   // 太小的桶是噪声/反光点，当基准会误吞零件
    .map((b) => [b.L / b.n, b.a / b.n, b.b / b.n]);
  if (refs.length < 2) return null;   // 单一背景色：那是 ① 的活，不该走这条

  for (const tol of MULTI_TOLS) {
    const t2 = tol * tol, near = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      let hit = false;
      for (const r of refs) {
        const dl = lab[i * 3] - r[0], da = lab[i * 3 + 1] - r[1], db = lab[i * 3 + 2] - r[2];
        if (dl * dl + da * da + db * db <= t2) { hit = true; break; }
      }
      if (hit) near[i] = 1;
    }
    const bg = new Uint8Array(n), queue = new Int32Array(n);
    let qh = 0, qt = 0;
    const join = (i) => { if (bg[i] || !near[i]) return; bg[i] = 1; queue[qt++] = i; };
    for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
    for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }
    while (qh < qt) {
      const i = queue[qh++], x = i % w;
      if (x > 0) join(i - 1);
      if (x < w - 1) join(i + 1);
      if (i >= w) join(i - w);
      if (i + w < n) join(i + w);
    }
    let count = 0;
    for (let i = 0; i < n; i++) count += bg[i];
    const bgRatio = count / n, border = borderBackgroundRatio(bg, w, h);
    if (border < MULTI_BORDER_OK || bgRatio > BG_MAX) continue;
    // 前景连通性：救回来的掩膜必须是“一整块主体 + 少量碎点”，不是满地噪点
    const components = foregroundComponents(bg, w, h);
    if (components.main < MULTI_MIN_MAIN) continue;
    return { bg, tol, bgRatio, border, refs: refs.length, components };
  }
  return null;
}

/** 容差扫描共用逻辑（extractPhotoMask 与 manual 兜底都走它）：tol 从 TOL_FROM 放宽到 TOL_TO，
 *  返回 accepted（首个满足 BORDER_OK 且未吞模型的容差结果）与 best（边界吸收最高的结果）。 */
export function sweepTolerances(lab, w, h) {
  const n = w * h;
  let accepted = null, best = null;
  for (let tol = TOL_FROM; tol <= TOL_TO; tol += TOL_STEP) {
    const bg = floodFillBackground(lab, w, h, tol);
    let count = 0;
    for (let i = 0; i < n; i++) count += bg[i];
    const bgRatio = count / n;
    const border = borderBackgroundRatio(bg, w, h);
    if (!best || border > best.border) best = { bg, tol, bgRatio, border };
    if (border >= BORDER_OK) {
      if (bgRatio <= BG_MAX) accepted = { bg, tol, bgRatio, border };
      break;   // bgRatio 随容差单调不降：边界已饱和时继续放宽只会吞更多
    }
  }
  return { accepted, best };
}

/** 渲染图前景掩膜：alpha > 8 即前景；alpha 不可用（全透明/全不透明）时退回 flood-fill 并标 degraded。 */
export async function extractRenderMask(renderBuf, { height = MASK_HEIGHT } = {}) {
  const { data: rgba, w, h } = await decodeRGBA(renderBuf, height);
  const n = w * h, mask = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (rgba[i * 4 + 3] > 8) { mask[i] = 1; count++; }
  if (count === 0 || count === n) {
    const m = await extractPhotoMask(renderBuf, { height });
    return { mask: m.mask, rgba, w, h, maskConfidence: m.maskConfidence, degraded: true };
  }
  return { mask, rgba, w, h, maskConfidence: 1, degraded: false };
}

// ------------------------------------------------------------------ 可单测的纯函数

/** 掩膜碎片化诊断（warn-only，不改变既有 degraded / accepted 口径）。
 *  T1: main < 0.55 → fragmented ('main-below-floor')
 *  T2: count >= 4 && main < 0.80 → fragmented ('too-many-fragments')
 *  0.55 <= main < 0.80 && count < 4 → weak；其余 → ok */
export function classifyFragmentation(comps, {
  minMain = SUBJECT_MIN_MAIN,
  maxFrags = SUBJECT_MAX_FRAGS,
  weakMain = SUBJECT_WEAK_MAIN,
} = {}) {
  const main = Number(comps?.main ?? 0);
  const major = Number(comps?.major ?? 0);
  const count = Number(comps?.count ?? 0);
  const triggers = [];
  if (main < minMain) triggers.push('main-below-floor');
  if (count >= maxFrags && main < weakMain) triggers.push('too-many-fragments');
  const verdict = triggers.length > 0 ? 'fragmented' : (main < weakMain && count < maxFrags ? 'weak' : 'ok');
  return { main, major, count, verdict, triggers };
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[s.length >> 1];
}

function dilateBoxRect(src, w, h, r, rect) {
  const n = w * h;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);
  for (let y = rect.y0; y <= rect.y1; y++) {
    const row = y * w;
    for (let x = rect.x0; x <= rect.x1; x++) {
      const xa = Math.max(rect.x0, x - r), xb = Math.min(rect.x1, x + r);
      let v = 0;
      for (let kx = xa; kx <= xb; kx++) if (src[row + kx]) { v = 1; break; }
      tmp[row + x] = v;
    }
  }
  for (let y = rect.y0; y <= rect.y1; y++) {
    const ya = Math.max(rect.y0, y - r), yb = Math.min(rect.y1, y + r);
    const row = y * w;
    for (let x = rect.x0; x <= rect.x1; x++) {
      let v = 0;
      for (let ky = ya; ky <= yb; ky++) if (tmp[ky * w + x]) { v = 1; break; }
      out[row + x] = v;
    }
  }
  return out;
}

function erodeBoxRect(src, w, h, r, rect) {
  const n = w * h;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);
  for (let y = rect.y0; y <= rect.y1; y++) {
    const row = y * w;
    for (let x = rect.x0; x <= rect.x1; x++) {
      const xa = Math.max(rect.x0, x - r), xb = Math.min(rect.x1, x + r);
      let v = 1;
      for (let kx = xa; kx <= xb; kx++) if (!src[row + kx]) { v = 0; break; }
      tmp[row + x] = v;
    }
  }
  for (let y = rect.y0; y <= rect.y1; y++) {
    const ya = Math.max(rect.y0, y - r), yb = Math.min(rect.y1, y + r);
    const row = y * w;
    for (let x = rect.x0; x <= rect.x1; x++) {
      let v = 1;
      for (let ky = ya; ky <= yb; ky++) if (!tmp[ky * w + x]) { v = 0; break; }
      out[row + x] = v;
    }
  }
  return out;
}

/** 白底梯度闭合 + 可选正交水平对称救援（opt-in，带严格防吞背景闸门）。
 *  触发前提：1) 非 ellipse-fallback；2) baseMask 已碎片化（verdict === 'fragmented'）；
 *           3) 边界/环带背景中位明度 L >= 65 且彩度 borderChroma <= 16（室内暖光/自然光白纸面）。
 *  采纳前提：newComps.main > baseComps.main + 0.08 且 newBgRatio ∈ [0.05, 0.95]。 */
export function rescueWhiteBgMask(rgba, lab, w, h, baseMask, opts = {}) {
  const n = w * h;
  const labArr = lab || rgbaToLab(rgba, n);
  const baseComps = opts.baseComps ?? foregroundComponents(baseMask, w, h, { fgIsOne: true });
  const baseFrag = opts.baseFrag ?? classifyFragmentation(baseComps);
  const minWhiteL = opts.minWhiteL ?? opts.borderLMin ?? 65;
  const maxWhiteChroma = opts.maxWhiteChroma ?? 16;
  let baseFgCount = 0;
  for (let i = 0; i < n; i++) if (baseMask[i]) baseFgCount++;

  const reject = (reason, extra = {}) => ({
    accepted: false,
    mask: baseMask,
    maskPath: null,
    bgRatio: 1 - baseFgCount / n,
    components: baseComps,
    fragmentation: baseFrag,
    rescueStats: {
      reason,
      baseMain: baseComps.main,
      baseCount: baseComps.count,
      baseFgCount,
      ...extra,
    },
  });

  if (opts.maskPath === 'ellipse-fallback') return reject('ellipse-fallback');
  // 「底掩膜已不碎片化」曾是一条**硬门**：只要上半段流程（洪泛/暗件救援/阴影收窄…）把底掩膜
  // 整合成一块，白底救援就会被直接拒掉，最终评分退回到「白件仍粘在白纸上」的掩膜。
  // 第六轮顶视 IoU 0.914→0.477 就是这条耦合制造的：底掩膜被判 clean ⇒ 白底救援被拒 ⇒ 掉分。
  // 现在把它降级为**快速路径**：底掩膜已很整齐（main ≥ 0.98）时本来也拿不到 8% 的主块增益，
  // 后面的 `newComps.main > baseComps.main + 0.08` 会自然拒掉；只有还有明显增益空间时才放行。
  if (baseFrag.verdict !== 'fragmented' && baseComps.main >= 0.98) return reject('not-fragmented');

  let workRect = { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };
  let hasSubRect = false;
  if (opts.rect && Number.isFinite(opts.rect.x0)) {
    workRect = {
      x0: Math.max(0, opts.rect.x0 | 0),
      y0: Math.max(0, opts.rect.y0 | 0),
      x1: Math.min(w - 1, opts.rect.x1 | 0),
      y1: Math.min(h - 1, opts.rect.y1 | 0),
    };
    hasSubRect = true;
  } else if (Array.isArray(opts.subject) && opts.subject.length === 4) {
    const [rx, ry, rw, rh] = opts.subject;
    if ([rx, ry, rw, rh].every(Number.isFinite) && rw > 0 && rh > 0) {
      workRect = {
        x0: Math.max(0, Math.round(rx * w)),
        y0: Math.max(0, Math.round(ry * h)),
        x1: Math.min(w - 1, Math.round((rx + rw) * w)),
        y1: Math.min(h - 1, Math.round((ry + rh) * h)),
      };
      hasSubRect = true;
    }
  }
  if (workRect.x1 - workRect.x0 < 8 || workRect.y1 - workRect.y0 < 8) return reject('invalid-rect');

  const sampleIdx = [];
  if (hasSubRect) {
    const inWork = (x, y) => x >= workRect.x0 && x <= workRect.x1 && y >= workRect.y0 && y <= workRect.y1;
    const ring = Math.max(4, Math.min(MULTI_REF_BAND * 2, Math.round(Math.min(workRect.x1 - workRect.x0, workRect.y1 - workRect.y0) * 0.12)));
    for (let y = Math.max(0, workRect.y0 - ring); y <= Math.min(h - 1, workRect.y1 + ring); y++) {
      for (let x = Math.max(0, workRect.x0 - ring); x <= Math.min(w - 1, workRect.x1 + ring); x++) {
        if (!inWork(x, y)) sampleIdx.push(y * w + x);
      }
    }
  }
  if (!sampleIdx.length) {
    for (let x = 0; x < w; x++) { sampleIdx.push(x); sampleIdx.push((h - 1) * w + x); }
    for (let y = 1; y < h - 1; y++) { sampleIdx.push(y * w); sampleIdx.push(y * w + w - 1); }
  }

  const borderL = [], borderA = [], borderB = [];
  for (const idx of sampleIdx) {
    borderL.push(labArr[idx * 3]);
    borderA.push(labArr[idx * 3 + 1]);
    borderB.push(labArr[idx * 3 + 2]);
  }
  const borderMedianL = medianOf(borderL);
  const borderMedianA = medianOf(borderA);
  const borderMedianB = medianOf(borderB);
  const borderChroma = Math.hypot(borderMedianA, borderMedianB);
  if (borderMedianL < minWhiteL || borderChroma > maxWhiteChroma) {
    return reject('not-white-bg', { borderMedianL, borderChroma });
  }

  // 1) 多尺度 Lab Sobel 梯度幅度（radius-1 3×3 Sobel + radius-2 三行均值平滑步进，兼顾 1px 细线与柔和阴影边）
  const grad = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
    for (let x = 1; x < w - 1; x++) {
      const i = r1 + x;
      let gxL = 0, gyL = 0, gxa = 0, gya = 0, gxb = 0, gyb = 0;
      const i00 = (r0 + x - 1) * 3, i01 = (r0 + x) * 3, i02 = (r0 + x + 1) * 3;
      const i10 = (r1 + x - 1) * 3, i12 = (r1 + x + 1) * 3;
      const i20 = (r2 + x - 1) * 3, i21 = (r2 + x) * 3, i22 = (r2 + x + 1) * 3;
      gxL = (labArr[i02] + 2 * labArr[i12] + labArr[i22]) - (labArr[i00] + 2 * labArr[i10] + labArr[i20]);
      gyL = (labArr[i20] + 2 * labArr[i21] + labArr[i22]) - (labArr[i00] + 2 * labArr[i01] + labArr[i02]);
      gxa = (labArr[i02 + 1] + 2 * labArr[i12 + 1] + labArr[i22 + 1]) - (labArr[i00 + 1] + 2 * labArr[i10 + 1] + labArr[i20 + 1]);
      gya = (labArr[i20 + 1] + 2 * labArr[i21 + 1] + labArr[i22 + 1]) - (labArr[i00 + 1] + 2 * labArr[i01 + 1] + labArr[i02 + 1]);
      gxb = (labArr[i02 + 2] + 2 * labArr[i12 + 2] + labArr[i22 + 2]) - (labArr[i00 + 2] + 2 * labArr[i10 + 2] + labArr[i20 + 2]);
      gyb = (labArr[i20 + 2] + 2 * labArr[i21 + 2] + labArr[i22 + 2]) - (labArr[i00 + 2] + 2 * labArr[i01 + 2] + labArr[i02 + 2]);
      let mag = Math.hypot(gxL, gyL, 0.7 * gxa, 0.7 * gya, 0.7 * gxb, 0.7 * gyb) / 4;
      if (x >= 2 && x < w - 2 && y >= 2 && y < h - 2) {
        const d2xL = (labArr[(r0 + x + 2) * 3] + labArr[(r1 + x + 2) * 3] + labArr[(r2 + x + 2) * 3]
          - labArr[(r0 + x - 2) * 3] - labArr[(r1 + x - 2) * 3] - labArr[(r2 + x - 2) * 3]) / 3;
        const d2yL = (labArr[((y + 2) * w + x - 1) * 3] + labArr[((y + 2) * w + x) * 3] + labArr[((y + 2) * w + x + 1) * 3]
          - labArr[((y - 2) * w + x - 1) * 3] - labArr[((y - 2) * w + x) * 3] - labArr[((y - 2) * w + x + 1) * 3]) / 3;
        const d2xa = (labArr[(r0 + x + 2) * 3 + 1] + labArr[(r1 + x + 2) * 3 + 1] + labArr[(r2 + x + 2) * 3 + 1]
          - labArr[(r0 + x - 2) * 3 + 1] - labArr[(r1 + x - 2) * 3 + 1] - labArr[(r2 + x - 2) * 3 + 1]) / 3;
        const d2ya = (labArr[((y + 2) * w + x - 1) * 3 + 1] + labArr[((y + 2) * w + x) * 3 + 1] + labArr[((y + 2) * w + x + 1) * 3 + 1]
          - labArr[((y - 2) * w + x - 1) * 3 + 1] - labArr[((y - 2) * w + x) * 3 + 1] - labArr[((y - 2) * w + x + 1) * 3 + 1]) / 3;
        const d2xb = (labArr[(r0 + x + 2) * 3 + 2] + labArr[(r1 + x + 2) * 3 + 2] + labArr[(r2 + x + 2) * 3 + 2]
          - labArr[(r0 + x - 2) * 3 + 2] - labArr[(r1 + x - 2) * 3 + 2] - labArr[(r2 + x - 2) * 3 + 2]) / 3;
        const d2yb = (labArr[((y + 2) * w + x - 1) * 3 + 2] + labArr[((y + 2) * w + x) * 3 + 2] + labArr[((y + 2) * w + x + 1) * 3 + 2]
          - labArr[((y - 2) * w + x - 1) * 3 + 2] - labArr[((y - 2) * w + x) * 3 + 2] - labArr[((y - 2) * w + x + 1) * 3 + 2]) / 3;
        const mag2 = Math.hypot(d2xL, d2yL, 0.7 * d2xa, 0.7 * d2ya, 0.7 * d2xb, 0.7 * d2yb);
        if (mag2 > mag) mag = mag2;
      }
      grad[i] = mag;
    }
  }

  const borderGrads = [];
  if (hasSubRect) {
    for (const idx of sampleIdx) {
      const gx = idx % w, gy = (idx / w) | 0;
      if (gx >= 1 && gx < w - 1 && gy >= 1 && gy < h - 1) borderGrads.push(grad[idx]);
    }
  }
  if (!borderGrads.length) {
    for (let x = 2; x < w - 2; x++) { borderGrads.push(grad[2 * w + x]); borderGrads.push(grad[(h - 3) * w + x]); }
    for (let y = 3; y < h - 3; y++) { borderGrads.push(grad[y * w + 2]); borderGrads.push(grad[y * w + w - 3]); }
  }
  borderGrads.sort((a, b) => a - b);
  const borderGradP95 = borderGrads.length ? borderGrads[Math.min(borderGrads.length - 1, Math.floor(borderGrads.length * 0.95))] : 0;
  const edgeThresh = Math.min(14, Math.max(3.5, borderGradP95 * 2.0 + 1.5));

  // 2) 合成边界障碍 + 形态学闭运算封口 + 由外向内洪泛封闭内部浅色零件
  const barrier = new Uint8Array(n);
  let edgePixels = 0;
  for (let y = workRect.y0; y <= workRect.y1; y++) {
    const isRimY = y === workRect.y0 || y === workRect.y1;
    for (let x = workRect.x0; x <= workRect.x1; x++) {
      const i = y * w + x;
      const isRim = isRimY || x === workRect.x0 || x === workRect.x1;
      if (baseMask[i]) {
        barrier[i] = 1;
      } else if (!isRim && grad[i] >= edgeThresh) {
        barrier[i] = 1;
        edgePixels++;
      }
    }
  }

  const closeR = Math.max(2, Math.round(h / 128));
  const dilated = dilateBoxRect(barrier, w, h, closeR, workRect);
  const closed = erodeBoxRect(dilated, w, h, closeR, workRect);
  // 保持 workRect 最外 1px 边框与 baseMask 一致，防止闭运算贴边封死外部洪泛入口
  for (let x = workRect.x0; x <= workRect.x1; x++) {
    const iTop = workRect.y0 * w + x, iBot = workRect.y1 * w + x;
    if (!baseMask[iTop]) closed[iTop] = 0;
    if (!baseMask[iBot]) closed[iBot] = 0;
  }
  for (let y = workRect.y0 + 1; y < workRect.y1; y++) {
    const iL = y * w + workRect.x0, iR = y * w + workRect.x1;
    if (!baseMask[iL]) closed[iL] = 0;
    if (!baseMask[iR]) closed[iR] = 0;
  }

  const outside = new Uint8Array(n);
  const q = new Int32Array(n);
  let qh = 0, qt = 0;
  const markOutside = (i) => { if (!outside[i] && !closed[i]) { outside[i] = 1; q[qt++] = i; } };
  for (let x = workRect.x0; x <= workRect.x1; x++) {
    markOutside(workRect.y0 * w + x);
    markOutside(workRect.y1 * w + x);
  }
  for (let y = workRect.y0 + 1; y < workRect.y1; y++) {
    markOutside(y * w + workRect.x0);
    markOutside(y * w + workRect.x1);
  }
  while (qh < qt) {
    const cur = q[qh++], cx = cur % w, cy = (cur / w) | 0;
    if (cx > workRect.x0) markOutside(cur - 1);
    if (cx < workRect.x1) markOutside(cur + 1);
    if (cy > workRect.y0) markOutside(cur - w);
    if (cy < workRect.y1) markOutside(cur + w);
  }

  const closedMask = new Uint8Array(n);
  for (let y = workRect.y0; y <= workRect.y1; y++) {
    for (let x = workRect.x0; x <= workRect.x1; x++) {
      const i = y * w + x;
      if (!outside[i] || baseMask[i]) closedMask[i] = 1;
    }
  }

  // 清除完全与 baseMask 无关的极小孤立噪斑
  const minSpeckle = Math.max(16, Math.round(n * 0.001));
  const spSeen = new Uint8Array(n), spQ = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (!closedMask[s] || spSeen[s]) continue;
    let a = 0, b = 0, hasBase = false;
    spQ[b++] = s; spSeen[s] = 1;
    while (a < b) {
      const cur = spQ[a++];
      if (baseMask[cur]) hasBase = true;
      const cx = cur % w;
      if (cx > 0 && closedMask[cur - 1] && !spSeen[cur - 1]) { spSeen[cur - 1] = 1; spQ[b++] = cur - 1; }
      if (cx < w - 1 && closedMask[cur + 1] && !spSeen[cur + 1]) { spSeen[cur + 1] = 1; spQ[b++] = cur + 1; }
      if (cur >= w && closedMask[cur - w] && !spSeen[cur - w]) { spSeen[cur - w] = 1; spQ[b++] = cur - w; }
      if (cur + w < n && closedMask[cur + w] && !spSeen[cur + w]) { spSeen[cur + w] = 1; spQ[b++] = cur + w; }
    }
    if (!hasBase && b < minSpeckle) {
      for (let k = 0; k < b; k++) closedMask[spQ[k]] = 0;
    }
  }

  // 3) 可选正交水平对称救援（仅在局部梯度或明度支持真实边缘时采纳，绝不盲涂空背景）
  let symmetricApplied = false;
  let symmetryCenterX = null;
  let symmetricAddedPixels = 0;
  if (opts.symmetricRescue === true) {
    const refMask = baseFgCount >= 16 ? baseMask : closedMask;
    let sumX = 0, refCount = 0;
    for (let y = workRect.y0; y <= workRect.y1; y++) {
      for (let x = workRect.x0; x <= workRect.x1; x++) {
        if (refMask[y * w + x]) { sumX += x; refCount++; }
      }
    }
    if (refCount >= 16) {
      const cx0 = sumX / refCount;
      let bestCx = cx0, bestSym = -1;
      for (let dx = -16; dx <= 16; dx++) {
        const candCx = Math.round(cx0) + dx;
        let inter = 0, uni = 0;
        for (let y = workRect.y0; y <= workRect.y1; y++) {
          const row = y * w;
          for (let x = workRect.x0; x <= workRect.x1; x++) {
            const a = refMask[row + x];
            const mx = Math.round(2 * candCx - x);
            const b = (mx >= workRect.x0 && mx <= workRect.x1) ? refMask[row + mx] : 0;
            if (a || b) { uni++; if (a && b) inter++; }
          }
        }
        const sym = uni > 0 ? inter / uni : 0;
        if (sym > bestSym) { bestSym = sym; bestCx = candCx; }
      }
      symmetryCenterX = bestCx;
      if (bestSym >= 0.35) {
        const mirCand = new Uint8Array(n);
        for (let y = workRect.y0; y <= workRect.y1; y++) {
          const row = y * w;
          for (let x = workRect.x0; x <= workRect.x1; x++) {
            const i = row + x;
            if (closedMask[i]) continue;
            const mx = Math.round(2 * bestCx - x);
            if (mx >= workRect.x0 && mx <= workRect.x1 && closedMask[row + mx]) mirCand[i] = 1;
          }
        }
        const weakEdgeThresh = Math.max(2.0, edgeThresh * 0.55);
        const minCompSize = Math.max(8, Math.round(n * 0.0005));
        const mSeen = new Uint8Array(n), mQ = new Int32Array(n);
        const hasEdgeSupport = (idx) => {
          const px = idx % w, py = (idx / w) | 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = py + dy;
            if (ny < 0 || ny >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = px + dx;
              if (nx < 0 || nx >= w) continue;
              const ni = ny * w + nx;
              if (grad[ni] >= weakEdgeThresh) return true;
              const dL = Math.abs(labArr[ni * 3] - borderMedianL);
              if (dL >= 3.0) return true;
              const da = labArr[ni * 3 + 1] - borderMedianA;
              const db = labArr[ni * 3 + 2] - borderMedianB;
              if (dL * dL + da * da + db * db >= 16.0) return true;
            }
          }
          return false;
        };
        for (let s = 0; s < n; s++) {
          if (!mirCand[s] || mSeen[s]) continue;
          let a = 0, b = 0;
          mQ[b++] = s; mSeen[s] = 1;
          while (a < b) {
            const cur = mQ[a++], cx = cur % w, cy = (cur / w) | 0;
            if (cx > workRect.x0 && mirCand[cur - 1] && !mSeen[cur - 1]) { mSeen[cur - 1] = 1; mQ[b++] = cur - 1; }
            if (cx < workRect.x1 && mirCand[cur + 1] && !mSeen[cur + 1]) { mSeen[cur + 1] = 1; mQ[b++] = cur + 1; }
            if (cy > workRect.y0 && mirCand[cur - w] && !mSeen[cur - w]) { mSeen[cur - w] = 1; mQ[b++] = cur - w; }
            if (cy < workRect.y1 && mirCand[cur + w] && !mSeen[cur + w]) { mSeen[cur + w] = 1; mQ[b++] = cur + w; }
          }
          if (b < minCompSize) continue;
          let boundary = 0, supported = 0;
          for (let k = 0; k < b; k++) {
            const cur = mQ[k], cx = cur % w, cy = (cur / w) | 0;
            const touchesBg =
              (cx > 0 && !mirCand[cur - 1] && !closedMask[cur - 1])
              || (cx < w - 1 && !mirCand[cur + 1] && !closedMask[cur + 1])
              || (cy > 0 && !mirCand[cur - w] && !closedMask[cur - w])
              || (cy < h - 1 && !mirCand[cur + w] && !closedMask[cur + w]);
            if (touchesBg) {
              boundary++;
              if (hasEdgeSupport(cur)) supported++;
            }
          }
          if (boundary > 0 && supported / boundary >= 0.25) {
            for (let k = 0; k < b; k++) closedMask[mQ[k]] = 1;
            symmetricApplied = true;
            symmetricAddedPixels += b;
          }
        }
      }
    }
  }

  // 4) 采纳闸门：主块明显提升且未吞没背景
  let newFgCount = 0;
  for (let i = 0; i < n; i++) if (closedMask[i]) newFgCount++;
  const newBgRatio = 1 - newFgCount / n;
  const newComps = foregroundComponents(closedMask, w, h, { fgIsOne: true });
  const growth = baseFgCount > 0 ? newFgCount / baseFgCount : Infinity;
  const stats = {
    reason: 'ok',
    borderMedianL,
    borderChroma,
    borderGradP95,
    edgeThresh,
    closeR,
    edgePixels,
    baseMain: baseComps.main,
    newMain: newComps.main,
    baseCount: baseComps.count,
    newCount: newComps.count,
    baseFgCount,
    newFgCount,
    growth,
    symmetricApplied,
    symmetryCenterX,
    symmetricAddedPixels,
  };

  if (newBgRatio < 0.05 || newBgRatio > 0.95) {
    return reject('bg-ratio-out-of-range', { ...stats, newBgRatio });
  }
  if (!(newComps.main > baseComps.main + 0.08)) {
    return reject('insufficient-main-gain', { ...stats, newBgRatio });
  }
  if (!hasSubRect) {
    let baseBorderBg = 0, newBorderBg = 0;
    const totalBorder = 2 * w + 2 * (h - 2);
    for (let x = 0; x < w; x++) {
      if (!baseMask[x]) baseBorderBg++;
      if (!baseMask[(h - 1) * w + x]) baseBorderBg++;
      if (!closedMask[x]) newBorderBg++;
      if (!closedMask[(h - 1) * w + x]) newBorderBg++;
    }
    for (let y = 1; y < h - 1; y++) {
      if (!baseMask[y * w]) baseBorderBg++;
      if (!baseMask[y * w + w - 1]) baseBorderBg++;
      if (!closedMask[y * w]) newBorderBg++;
      if (!closedMask[y * w + w - 1]) newBorderBg++;
    }
    if (baseBorderBg / totalBorder >= 0.90 && newBorderBg / totalBorder < 0.50) {
      return reject('border-overflow', { ...stats, newBgRatio });
    }
  }

  return {
    accepted: true,
    mask: closedMask,
    maskPath: 'white-bg-rescue',
    bgRatio: newBgRatio,
    components: newComps,
    fragmentation: classifyFragmentation(newComps),
    rescueStats: stats,
  };
}
