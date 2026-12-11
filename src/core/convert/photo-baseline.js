/**
 * @fileoverview 纯照片模式的诊断入口（CLI / MCP / 会话共用）+ 绝对尺度锚点解析。
 *
 * 从 `photo-convert.js` 抽出：facade 有 550 行预算（test/m4-optimizations.test.mjs F22-1），
 * 而「基准建设 + aspectXY 自洽 + 绝对尺寸贯通」这块逻辑与诊断主流程可分离，
 * 抽成子模块既不改变行为，也不需要放宽预算。
 *
 * 依赖方向：本模块 → photo-convert.js（diagnoseConversion）、scaffold-plan.js（基准构建）、
 * photos/calibration-mat-detect.js（标定垫检测）、convert/layer-profile.js（凸点周期/掩膜工具）。
 * photo-convert 不反向依赖本模块，因此没有循环导入。
 *
 * ── 绝对尺度锚点（2026-12-05 新增）──────────────────────────────────────────
 * 纯照片模式（不传 `--dims`）的绝对尺度此前**只挂在基准格数上**：`solveDimensions` 在
 * `base='yPlates'` 分支里用「基准高度 × 照片宽高比」反推 X/Z，于是 `--base-width 8`（默认值）
 * 决定了整机的绝对尺寸。实测（见 test/scaffold-absolute-scale.test.mjs）：
 *   · mecha 真值 12×6×29 → 纯照片解出 8×4×20（三轴各偏小 ~31%，体积比 0.31）；
 *   · lantern 真值 10×10×36 → 纯照片解出 8×8×34（X/Z 偏小 20%）。
 * 两者在带 `--expected-dims` 时都会打出 `scale-mismatch`，而**没有任何机制能发现**——
 * 因为没有锚点时 `evaluateScaleBundle` 直接 `available:false`。
 *
 * 本模块因此在诊断之后追加一步**尺度锚点解析**（`resolvePhotoScaleAnchor`）：
 *   1. `calibration-mat` —— 照片里能检出 BrickKit 标定垫（`detectCalibrationMat` 给出
 *      真实 px/stud），把主体轮廓的像素尺寸换算成真实格数；
 *   2. `stud-pitch` —— 正交图里能稳定估出凸点周期（`estimateStudPitch`），且多视角不冲突；
 *   3. `baseline-proportional` —— 以上都没有：**不伪造绝对尺寸**，只保留基准比例，
 *      并把「未验证绝对尺度」显式写进回包。
 *
 * 只有 1)/2) 这类**物理锚点**才会改写基准并重跑（`repass.reason === 'physical-scale-anchor'`）；
 * 3) 永远不改任何尺寸。`scaleAnchor` 字段是这三个取值之一，测试与回包都据此判断诚实性。
 */

import fs from 'node:fs';
import path from 'node:path';

import { diagnoseConversion } from '../photo-convert.js';
import { buildBaselineModel, baselinePlates } from './scaffold-plan.js';
import { computeModelSpan, estimateStudPitch, filterMainForegroundMask } from './layer-profile.js';
import { classifyAspectPose, elevationFor } from './photo-aspects.js';
import { evaluateScaleGate } from './scale-gate.js';
import { extractPhotoMaskCached, rotatePrepared } from '../diff.js';
import { detectCalibrationMat, extractMatForegroundMask } from '../photos/calibration-mat-detect.js';

/** 合法的尺度锚点取值（`scaleAnchor` 只能是其中之一；下游据此判断是否验证过绝对尺度）。 */
export const SCALE_ANCHORS = Object.freeze(['calibration-mat', 'stud-pitch', 'baseline-proportional']);

/** 物理锚点与当前反解值的最大允许偏差：超过才重建基准重跑（避免一次无谓的额外诊断）。 */
const ANCHOR_REPASS_TOLERANCE = 0.05;

/** 物理锚点的可信范围：格数必须落在真实零件能拼出来的区间（与 estimateStudPitch 同口径）。 */
const ANCHOR_MIN_STUDS = 2;
const ANCHOR_MAX_STUDS = 96;
const ANCHOR_MIN_PLATES = 2;
const ANCHOR_MAX_PLATES = 400;

/** 标定垫在画面里允许的旋转：非 90° 整数倍时轮廓 bbox 不再等于模型外廓，直接放弃该视角。 */
const MAT_ANGLE_TOLERANCE_DEG = 10;

/** 参与多视角互证的顶/底正交照片上限（防止一次锚点解析扫太多张拖慢诊断）。 */
const MAX_ORTHO_VIEWS = 4;

/** 凸点周期锚点要求的最低置信度（与 solveDimensions 的 auto 门槛一致）。 */
const STUD_PITCH_MIN_CONFIDENCE = 0.30;

/**
 * stud-pitch 互证用的掩膜高度。
 *
 * 从 320 提到 640 是 Phase 12 包 B 的实测结论（`main@84863012` 前为 320）：
 * 320px 下 10–16 格宽的模型单颗凸点只有 10–20px，`filterMainForegroundMask` 之后的
 * 圆形高光/阴影环被降采样抹平，逐线自相关拿不到稳定的基频；
 * 640px 让单颗凸点落回 20–45px，逐线自相关的支持率从 <1% 提升到 60%+。
 * 代价实测（lantern / cottage / mecha / 60239 四份夹具，各 1~2 张顶/底视）：
 * 一次锚点解析从 ~20ms 涨到 ~120ms，仍在诊断总耗时的 10% 以内。
 */
const STUD_PITCH_MASK_HEIGHT = 640;

function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function medianOf(list) {
  const a = [...list].filter((v) => Number.isFinite(v)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

function plausibleStuds(v) {
  return positive(v) != null && v >= ANCHOR_MIN_STUDS - 0.5 && v <= ANCHOR_MAX_STUDS + 0.5;
}

function plausiblePlates(v) {
  return positive(v) != null && v >= ANCHOR_MIN_PLATES - 0.5 && v <= ANCHOR_MAX_PLATES + 0.5;
}

function angDistDeg(a, b) {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/** 掩膜 bbox（像素）。空掩膜返回 null。 */
function maskBBoxOf(mask, w, h) {
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { minX, maxX, minY, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function isWithin(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readPhotoBuffer(photo, photoDir) {
  if (!photo || typeof photo.file !== 'string' || !photo.file.trim()) return null;
  const safeDir = typeof photoDir === 'string' && photoDir.trim() ? path.resolve(photoDir) : null;
  let fullPath;
  try {
    if (path.isAbsolute(photo.file)) {
      fullPath = path.resolve(photo.file);
      if (safeDir && !isWithin(safeDir, fullPath)) return null;
    } else {
      if (!safeDir) return null;
      fullPath = path.resolve(safeDir, photo.file);
      if (!isWithin(safeDir, fullPath)) return null;
    }
    if (!fs.existsSync(fullPath)) return null;
    return fs.readFileSync(fullPath);
  } catch {
    return null;
  }
}

function isUsablePhoto(p) {
  if (!p) return false;
  if (p.kind && !['exterior', 'top', 'manual', 'bottom'].includes(p.kind)) return false;
  if (p.state && p.state !== 'closed') return false;
  return true;
}

/**
 * orthoAxisMap：顶/底正交照片的「图像轴 → 模型平面轴」映射。
 *
 * 标定垫给出的是**像素/格**，要把轮廓 bbox 换成模型尺寸，必须知道图像水平轴对应模型的哪条轴。
 * 判据只取机位（与 `classifyAspectPose` 同一口径）：方位角接近 0/180 → 水平轴是 X；
 * 接近 90/270 → 水平轴是 Z；45°/135° 对角机位**无法判定**，返回 null（宁可放弃锚点也不猜）。
 * 相机滚转 90°/270° 会把水平轴翻到另一条模型轴，这里一并交换。
 *
 * @param {{azimuth?:number, roll?:number}} photo
 * @returns {{horizontal:'xStuds'|'zStuds', vertical:'xStuds'|'zStuds'}|null}
 */
export function orthoAxisMap(photo) {
  const az = ((Number(photo?.azimuth ?? 0) % 360) + 360) % 360;
  const roll = (((Math.round(Number(photo?.roll ?? 0) / 90) * 90) % 360) + 360) % 360;
  const toX = angDistDeg(az, 0) <= 30 || angDistDeg(az, 180) <= 30;
  const toZ = angDistDeg(az, 90) <= 30 || angDistDeg(az, 270) <= 30;
  if (!toX && !toZ) return null;
  let horizontal = toX ? 'xStuds' : 'zStuds';
  if (roll === 90 || roll === 270) horizontal = horizontal === 'xStuds' ? 'zStuds' : 'xStuds';
  return { horizontal, vertical: horizontal === 'xStuds' ? 'zStuds' : 'xStuds' };
}

/**
 * detectCalibrationMatAnchor：扫描顶/底正交照片，找 BrickKit 标定垫并把主体轮廓换算成真实格数。
 *
 * 为什么只认顶/底正交：标定垫是**平面**，单应性矩阵只把「垫面上的毫米」映射到像素。
 * 平视（elevation≈0）照片里垫子是一条线，模型轮廓也不在垫面上，拿 px/stud 去量它的
 * bbox 得到的是无物理意义的数字——所以这类照片一律不参与锚定。
 *
 * 逐视角判据（全部满足才采信）：
 *   · `detectCalibrationMat` 成功（≥2 个标靶 + 重投影误差达标）且 `pxPerStud > 0`；
 *   · 垫子在画面里是 90° 整数倍朝向（否则轮廓 bbox ≠ 模型外廓）；
 *   · `extractMatForegroundMask` 拿到未降级的垫内前景掩膜；
 *   · 换算出的两条轴都落在可信格数区间。
 * 多视角命中时**按轴取中位数**（与输入顺序无关，单张离群照片不会带偏锚点）。
 *
 * @returns {Promise<{anchor:'calibration-mat', xStuds:number, zStuds:number, views:number,
 *   photos:Array<object>, axes:string[]}|null>} 没有可用标定垫时返回 null
 */
export async function detectCalibrationMatAnchor({
  photoSet = null,
  photoDir = '',
  theme = 'neutral-gray',
  workHeight = 800,
  maskHeight = 512,
} = {}) {
  const photos = (photoSet?.photos || []).filter(isUsablePhoto);
  const ortho = photos.filter((p) => {
    const pose = classifyAspectPose({ azimuth: p.azimuth ?? 0, elevation: elevationFor(p), kind: p.kind });
    return pose === 'top' || pose === 'bottom';
  }).slice(0, MAX_ORTHO_VIEWS);

  const hits = [];
  for (const p of ortho) {
    const axisMap = orthoAxisMap(p);
    if (!axisMap) continue;
    const buf = readPhotoBuffer(p, photoDir);
    if (!buf) continue;
    let mat = null;
    try {
      mat = await detectCalibrationMat(buf, { theme, workHeight });
    } catch {
      continue;                       // sharp 缺失等环境问题：不得让锚点解析把诊断带崩
    }
    const pxPerStud = positive(mat?.scale?.pxPerStud);
    if (!mat?.detected || pxPerStud == null || !mat?.imageSize?.w || !mat?.imageSize?.h) continue;
    // 垫面必须与画面轴对齐：matAngleDeg 是垫面 X 轴在图像里的角度。
    const offAxis = Math.abs((((Number(mat.matAngleDeg) % 90) + 90) % 90));
    if (Number.isFinite(offAxis) && Math.min(offAxis, 90 - offAxis) > MAT_ANGLE_TOLERANCE_DEG) continue;

    let fg = null;
    try {
      fg = await extractMatForegroundMask(buf, { height: maskHeight, theme, matDetection: mat });
    } catch {
      continue;
    }
    if (!fg?.ok || fg.degraded || !fg.mask || !fg.w || !fg.h) continue;
    const bb = maskBBoxOf(fg.mask, fg.w, fg.h);
    if (!bb) continue;

    // 掩膜是等比缩放后的工作尺寸：先换回原始像素，再除以标定垫给出的 px/stud。
    const sx = mat.imageSize.w / fg.w;
    const sy = mat.imageSize.h / fg.h;
    const horizontalStuds = (bb.w * sx) / pxPerStud;
    const verticalStuds = (bb.h * sy) / pxPerStud;
    if (!plausibleStuds(horizontalStuds) || !plausibleStuds(verticalStuds)) continue;

    hits.push({
      photoId: String(p.id ?? p.file ?? ''),
      file: p.file,
      poseClass: classifyAspectPose({ azimuth: p.azimuth ?? 0, elevation: elevationFor(p), kind: p.kind }),
      axisMap,
      horizontalStuds: +horizontalStuds.toFixed(3),
      verticalStuds: +verticalStuds.toFixed(3),
      pxPerStud: mat.scale.pxPerStud,
      fiducialsFound: mat.fiducialsFound,
      reprojectionError: mat.reprojectionError,
      matOrientation: mat.matOrientation ?? null,
    });
  }
  if (!hits.length) return null;

  const xs = [];
  const zs = [];
  for (const hit of hits) {
    const target = hit.axisMap.horizontal === 'xStuds' ? xs : zs;
    const other = hit.axisMap.horizontal === 'xStuds' ? zs : xs;
    target.push(hit.horizontalStuds);
    other.push(hit.verticalStuds);
  }
  const xStuds = medianOf(xs);
  const zStuds = medianOf(zs);
  if (!plausibleStuds(xStuds) || !plausibleStuds(zStuds)) return null;
  return {
    anchor: 'calibration-mat',
    xStuds: +xStuds.toFixed(3),
    zStuds: +zStuds.toFixed(3),
    views: hits.length,
    axes: ['xStuds', 'zStuds'],
    photos: hits.map(({ axisMap, ...rest }) => rest),
  };
}

/**
 * corroborateStudPitch：用其余顶/底正交照片交叉验证凸点周期锚点。
 *
 * 单视角的凸点周期可能是「砖缝」「半周期」或纯噪声（`estimateStudPitch` 自己也承认谐波风险）。
 * 因此只有两种情况采信：
 *   · 至少两个视角给出的 X/Z 格数两两相差 ≤ 25%（多视角互证）；
 *   · 只有一个视角估出周期，但置信度 ≥ 门槛（与 solveDimensions 的 auto 口径一致）。
 * 出现互相矛盾的第二个视角时**放弃锚点**并写明原因——宁可退回基准比例，也不把坏尺度钉成"物理真值"。
 *
 * `primary`（`dimensionSolver.studPitchEstimate`）始终算作一个视角：反解器自己已经用过它，
 * 互证是为了**排除**坏锚点，而不是把它换成另一套掩膜重算一遍（那样两份掩膜口径不同，
 * 反而会把一个可靠锚点判成"无互证"）。
 *
 * @param {object} o
 * @param {object|null} [o.primary]  反解器已采纳的凸点周期估计（`studPitchEstimate`）
 * @returns {Promise<{ok:boolean, views:number, estimates:Array<object>, reason?:string}>}
 */
export async function corroborateStudPitch({
  photoSet = null,
  photoDir = '',
  primary = null,
} = {}) {
  const estimates = [];
  if (primary?.ok && primary.reliable !== false
    && Number.isFinite(primary.xStuds) && Number.isFinite(primary.zStuds)) {
    estimates.push({
      photoId: '(solver-ortho-view)',
      file: null,
      xStuds: primary.xStuds,
      zStuds: primary.zStuds,
      confidence: primary.confidence ?? null,
      pitchPx: primary.pitchPx ?? null,
      source: primary.source ?? 'dimensionSolver',
    });
  }
  const photos = (photoSet?.photos || []).filter(isUsablePhoto);
  const ortho = photos.filter((p) => {
    const pose = classifyAspectPose({ azimuth: p.azimuth ?? 0, elevation: elevationFor(p), kind: p.kind });
    return pose === 'top' || pose === 'bottom';
  }).slice(0, MAX_ORTHO_VIEWS);

  for (const p of ortho) {
    const buf = readPhotoBuffer(p, photoDir);
    if (!buf) continue;
    let maskInfo = null;
    try {
      // 与 diagnoseConversion 同一份掩膜口径（同一缓存、同一 roll/主体过滤），
      // 否则互证用的周期与反解用的周期会来自两套掩膜而互相打架。
      // 采样高度取 640 而非 320：320px 下凸点高光/阴影环被降采样抹平，逐线自相关支持率趋近 0
      // （详见 STUD_PITCH_MASK_HEIGHT 的注释）。缓存键按高度分开，因此不会污染 320 的诊断掩膜。
      maskInfo = await extractPhotoMaskCached(buf, {
        subject: p.subject,
        foregroundMask: p.foregroundMask ?? null,
        dir: photoDir,
        height: STUD_PITCH_MASK_HEIGHT,
        elevation: elevationFor(p),
        whiteRescue: Boolean(p.whiteRescue),
        symmetricRescue: Boolean(p.symmetricRescue),
      });
      const rot90 = p.roll ? Math.round(Number(p.roll) / 90) * 90 : 0;
      if (rot90) maskInfo = rotatePrepared(maskInfo, rot90);
      const cleaned = filterMainForegroundMask(maskInfo.mask, maskInfo.w, maskInfo.h);
      if (cleaned !== maskInfo.mask) maskInfo = { ...maskInfo, mask: cleaned };
    } catch {
      continue;
    }
    let est = null;
    try {
      // 只有 `reliable: true` 的估计才算一个"可信视角"：
      // 逐线聚合 + 2D 折叠双轴/极性门禁全过，才承认这是凸点阵列而不是砖缝/条纹。
      // 不满足的视角仍记录进 `estimates`（带 `reliable: false` 与原因），
      // 但既不能把 views 吹大，也不能拿来当锚点。
      est = estimateStudPitch(maskInfo);
    } catch {
      continue;
    }
    if (!est?.ok) continue;
    const reliable = est.reliable !== false;
    // 反解器用的就是这些正交照片里的某一张：若本视角与已有视角**逐位相同**
    // （同一张图、同一条缓存掩膜），它是同一个视角而不是"第二个视角"，不能拿去把 views 吹大。
    const dup = estimates.some((e) => e.xStuds === est.xStuds && e.zStuds === est.zStuds
      && Math.abs(Number(e.pitchPx) - Number(est.pitchPx)) < 1e-6);
    if (dup) continue;
    estimates.push({
      photoId: String(p.id ?? p.file ?? ''),
      file: p.file,
      xStuds: est.xStuds,
      zStuds: est.zStuds,
      confidence: est.confidence,
      reliable,
      pitchPx: est.pitchPx,
      pitchPath: est.pitchPath ?? null,
      source: est.source,
      ...(reliable ? {} : { reliabilityReason: est.reliabilityReason ?? est.reason ?? 'unreliable' }),
    });
  }

  if (!estimates.length) {
    return { ok: false, views: 0, estimates: [], reason: 'no-pitch' };
  }
  // 只有 `reliable: true` 的视角才是物理证据。不可靠视角原样保留在 `estimates` 里
  // （带 `reliabilityReason`，便于如实报告"为什么这个视角不算数"），但不参与计票。
  const reliable = estimates.filter((e) => e.reliable !== false);
  if (!reliable.length) {
    return { ok: false, views: 0, estimates, reason: 'no-reliable-view' };
  }
  if (reliable.length === 1) {
    const only = reliable[0];
    if (!(Number(only.confidence) >= STUD_PITCH_MIN_CONFIDENCE)) {
      return { ok: false, views: 1, estimates, reason: 'low-confidence-pitch' };
    }
    return { ok: true, views: 1, estimates: reliable, rejected: estimates.length - reliable.length };
  }
  // 多视角：两两比较，取中位数为代表；任一对互相矛盾即整体放弃。
  for (let i = 0; i < reliable.length; i++) {
    for (let j = i + 1; j < reliable.length; j++) {
      const a = reliable[i];
      const b = reliable[j];
      const relX = Math.abs(a.xStuds / b.xStuds - 1);
      const relZ = Math.abs(a.zStuds / b.zStuds - 1);
      if (relX > 0.25 || relZ > 0.25) {
        return { ok: false, views: reliable.length, estimates, reason: 'stud-pitch-view-conflict' };
      }
    }
  }
  return { ok: true, views: reliable.length, estimates: reliable, rejected: estimates.length - reliable.length };
}

/**
 * resolvePhotoScaleAnchor：决定纯照片模式的尺度锚点（不伪造绝对尺寸）。
 *
 * 返回 `{ anchor, dims, axes, reason, detail }`：
 *   · `anchor === 'calibration-mat' | 'stud-pitch'` 时 `dims` 是物理锚定的真实格数；
 *   · `anchor === 'baseline-proportional'` 时 `dims` 为 `null`——**没有物理锚点就不给绝对尺寸**，
 *     尺度仍由基准比例决定，回包必须如实标注「未验证绝对尺度」。
 *
 * Y 轴（片）只能由照片宽高比从 X/Z 推导：`yPlates = X / targetXY × 2.5`（或 `Z / targetZY × 2.5`）。
 * 没有任何正/侧视照片时拿不到宽高比，此时只锚定 X/Z（`dims.yPlates` 为 null、`partial: true`），
 * 绝不拿基准高度冒充物理高度。
 *
 * @param {object} o
 * @param {object} o.diag           已完成的诊断（读 dimensionSolver 的凸点周期与比例）
 * @param {object} [o.photoSet]
 * @param {string} [o.photoDir]
 * @returns {Promise<{anchor:string, dims:object|null, axes:string[], partial:boolean, reason:string, detail:object}>}
 */
export async function resolvePhotoScaleAnchor({ diag = null, photoSet = null, photoDir = '' } = {}) {
  const targets = diag?.dimensionSolver?.targets || {};
  const aspectTarget = diag?.dimensionSolver?.aspectRatios?.target || {};
  const detail = { candidates: {} };

  const withHeight = (xStuds, zStuds) => {
    const xy = positive(aspectTarget.xy);
    const zy = positive(aspectTarget.zy);
    let yPlates = null;
    if (xy != null) yPlates = (xStuds / xy) * 2.5;
    else if (zy != null) yPlates = (zStuds / zy) * 2.5;
    if (yPlates == null || !plausiblePlates(yPlates)) {
      return { dims: { xStuds, zStuds, yPlates: null }, axes: ['xStuds', 'zStuds'], partial: true };
    }
    return {
      dims: { xStuds, zStuds, yPlates: +yPlates.toFixed(2) },
      axes: ['xStuds', 'zStuds', 'yPlates'],
      partial: false,
    };
  };

  // ① 标定垫：唯一能给出「像素 → 真实格数」的物理锚点。
  const matAnchor = await detectCalibrationMatAnchor({ photoSet, photoDir });
  detail.candidates.calibrationMat = matAnchor;
  if (matAnchor) {
    const { dims, axes, partial } = withHeight(matAnchor.xStuds, matAnchor.zStuds);
    return {
      anchor: 'calibration-mat',
      dims,
      axes,
      partial,
      reason: partial ? 'mat-detected-without-aspect-ratio' : 'mat-detected',
      detail: { ...detail, views: matAnchor.views, photos: matAnchor.photos },
    };
  }

  // ② 凸点周期：反解器自己用过（targets.base === 'xz'）才可能是真锚点，再做多视角互证。
  const pitch = diag?.dimensionSolver?.studPitchEstimate || null;
  detail.candidates.studPitch = pitch;
  if (pitch?.ok && targets.base === 'xz' && plausibleStuds(pitch.xStuds) && plausibleStuds(pitch.zStuds)) {
    const corroboration = await corroborateStudPitch({ photoSet, photoDir, primary: pitch });
    detail.candidates.studPitchCorroboration = corroboration;
    if (corroboration.ok) {
      // 多视角互证通过时取中位数（与标定垫同一口径：与输入顺序无关）。
      const xs = corroboration.estimates.map((e) => e.xStuds);
      const zs = corroboration.estimates.map((e) => e.zStuds);
      const xStuds = medianOf(xs) ?? pitch.xStuds;
      const zStuds = medianOf(zs) ?? pitch.zStuds;
      const { dims, axes, partial } = withHeight(+xStuds.toFixed(3), +zStuds.toFixed(3));
      return {
        anchor: 'stud-pitch',
        dims,
        axes,
        partial,
        reason: partial ? 'stud-pitch-without-aspect-ratio' : 'stud-pitch-corroborated',
        detail: { ...detail, views: corroboration.views, photos: corroboration.estimates },
      };
    }
    return {
      anchor: 'baseline-proportional',
      dims: null,
      axes: [],
      partial: false,
      reason: `stud-pitch-rejected:${corroboration.reason}`,
      detail,
    };
  }

  // ③ 没有物理锚点：诚实退回基准比例，不给绝对尺寸。
  return {
    anchor: 'baseline-proportional',
    dims: null,
    axes: [],
    partial: false,
    reason: pitch?.reason ? `no-physical-anchor:${pitch.reason}` : 'no-physical-anchor',
    detail,
  };
}

function builtDimsOf(diag, catalog) {
  const parts = diag?.visualHull?.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  try {
    const span = computeModelSpan({ parts }, catalog);
    if (!Number.isFinite(span.xStuds) || !Number.isFinite(span.zStuds) || !Number.isFinite(span.yPlates)) return null;
    return { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
  } catch {
    return null;
  }
}

/**
 * buildAutoScaleGate：纯照片模式的量纲自检（CLI 的 `scaleGate` 只认 `--dims`/`--expected-dims`，
 * 无锚点时恒 `available:false`，无法回答「这次自动复原的尺寸自洽吗」）。
 *
 * 两条独立的 check：
 *   · `built-vs-solved` —— 产物 bbox vs 反解尺寸（**自洽性**，任何模式下都必须成立）；
 *   · `built-vs-anchor` —— 产物 bbox vs 物理锚点（仅当存在 `calibration-mat` / `stud-pitch` 锚点）。
 * `absoluteScaleVerified` 只有在真的有物理锚点时才为 true；`baseline-proportional` 下恒为 false，
 * 避免「没有锚点」被读成「绝对尺度已验证」。
 */
export function buildAutoScaleGate({ diag = null, catalog = null, scaleAnchor = null } = {}) {
  const built = builtDimsOf(diag, catalog);
  const solved = diag?.solvedDimensions
    ? { xStuds: diag.solvedDimensions.xStuds, zStuds: diag.solvedDimensions.zStuds, yPlates: diag.solvedDimensions.yPlates }
    : null;
  const selfCheck = evaluateScaleGate({ reconstructed: built, expected: solved, label: 'built-vs-solved' });
  const physicalAnchor = scaleAnchor?.anchor === 'calibration-mat' || scaleAnchor?.anchor === 'stud-pitch';
  const anchorDims = physicalAnchor ? (scaleAnchor?.dims || null) : null;
  const physical = anchorDims
    ? evaluateScaleGate({
      reconstructed: built,
      expected: { xStuds: anchorDims.xStuds, zStuds: anchorDims.zStuds, yPlates: anchorDims.yPlates ?? solved?.yPlates },
      label: 'built-vs-anchor',
      axes: scaleAnchor.axes && scaleAnchor.axes.length ? scaleAnchor.axes : null,
    })
    : null;
  const reasons = [];
  if (selfCheck.skipped) reasons.push(`built-vs-solved：量纲验收未执行（${selfCheck.skipped}）`);
  else if (!selfCheck.ok) for (const r of selfCheck.reasons) reasons.push(`built-vs-solved：${r}`);
  if (physical) {
    if (physical.skipped) reasons.push(`built-vs-anchor：量纲验收未执行（${physical.skipped}）`);
    else if (!physical.ok) for (const r of physical.reasons) reasons.push(`built-vs-anchor：${r}`);
  }
  return {
    ok: reasons.length === 0,
    // 「有东西可比」= 量到了产物尺寸；没有产物时不能冒充通过。
    available: built != null,
    anchor: physicalAnchor ? scaleAnchor.anchor : 'baseline-proportional',
    absoluteScaleVerified: Boolean(physicalAnchor && physical && !physical.skipped),
    built,
    solved,
    ...(anchorDims ? { anchorDims } : {}),
    checks: [selfCheck, ...(physical ? [physical] : [])],
    reasons,
    ...(physical ? {} : { note: '没有物理尺度锚点（标定垫/凸点周期）：仅校验产物与反解尺寸自洽，未验证绝对尺度（不等于通过）' }),
  };
}

/**
 * diagnosePhotoOnly：纯照片模式的统一入口（基准建设 + 绝对尺寸贯通 + 尺度锚点）。
 *
 * 为什么必须共用：CLI 与 MCP 曾经各自拼基准参数，MCP 硬编码 `{w:8,d:8,plates:15}`，
 * 于是同一组照片在两个入口能得到不同尺度。这里把四件事收敛到一处：
 *   1. 基准按 `aspectXY` 自洽（plates = round(w/aspectXY×2.5)），不再凭经验写死 15；
 *   2. 若反解实际走 `yPlates`（绝对尺度就靠基准高度），先跑一遍拿到实测 targetXY，
 *      再用它重建基准重跑 —— 否则基准比例会把整机尺度带偏（实测灯笼 3.9×4.84×15 vs 实物 10×10×36）；
 *   3. `dims`（用户声明的绝对尺寸）直通 `diagnoseConversion`，让 Visual Hull 雕刻就用它；
 *   4. 没有 `dims` 时解析**物理尺度锚点**（标定垫 / 凸点周期），命中就按锚点重建基准重跑一次；
 *      没有锚点则如实标注 `baseline-proportional`，绝不伪造绝对尺寸。
 *
 * `diagnose` 里的选项（含 Phase 15 包 B 的 `lowContrastRescue`）由本函数**逐字转发**给
 * `diagnoseConversion`，两次重跑（aspect 自洽 / 物理锚点）用的是同一份 `diagnose`，因此
 * 增强开关不会在重跑时悄悄丢失——这一点在 `lowContrastRescue` 上尤其重要：丢了就等于
 * 「第一次救了、第二次没救」，产物尺寸与掩膜来源对不上。
 *
 * 返回 `baseline` 字段记录实际用了什么（含是否 repass 及其原因），`scaleAnchor` / `autoScaleGate`
 * 记录尺度锚点与量纲自检，便于回包与断言。
 */
export async function diagnosePhotoOnly({
  catalog,
  photoSet,
  photoDir,
  baseWidth = 8,
  baseDepth = null,
  baseHeight = null,
  aspectXY = null,
  dims = null,
  diagnose = {},
  deriveAspect = true,
  allowPhysicalAnchor = true,
  lowContrastRescue = false,
} = {}) {
  let w = Math.max(2, Math.round(Number(baseWidth ?? 8)));
  let d = Math.max(2, Math.round(Number(baseDepth ?? w)));
  const explicitAspect = Number.isFinite(Number(aspectXY)) && Number(aspectXY) > 0 ? Number(aspectXY) : null;
  let aspectUsed = explicitAspect;
  const build = (aspect) => buildBaselineModel(catalog, {
    w,
    d,
    ...(baseHeight != null ? { plates: baseHeight } : {}),
    ...(aspect != null ? { aspectXY: aspect } : {}),
  });
  // 低对比度掩膜增强只走 `true` 这一条：显式顶层参数优先于 `diagnose` 内同名键，
  // 保证「CLI 传了 --low-contrast-mask、调用方忘了同步 diagnose」时不会默默降级成关闭。
  const diagnoseBase = lowContrastRescue === true
    ? { ...diagnose, lowContrastRescue: true }
    : diagnose;
  const run = (extraDiagnose = null) => diagnoseConversion(build(aspectUsed), catalog, photoSet, photoDir, {
    ...diagnoseBase,
    ...(extraDiagnose || {}),
    noRender: true,
    ...(dims ? { dims } : {}),
  });

  let diag = await run();
  let repass = null;
  if (deriveAspect && !dims && aspectUsed == null && baseHeight == null) {
    const solver = diag.dimensionSolver;
    const photoAspectXY = solver?.aspectRatios?.target?.xy;
    const firstPlates = baselinePlates({ w, aspectXY: null, plates: null });
    const firstImpliedAspect = w / (firstPlates / 2.5);
    if (solver?.targets?.base === 'yPlates' && Number.isFinite(photoAspectXY) && photoAspectXY > 0
      && Math.abs(firstImpliedAspect / photoAspectXY - 1) > 0.05) {
      aspectUsed = +Number(photoAspectXY).toFixed(4);
      diag = await run();
      repass = {
        reason: 'baseline-aspect-vs-photo-targetXY',
        firstPlates,
        firstImpliedAspect: +firstImpliedAspect.toFixed(4),
        photoAspectXY: aspectUsed,
        secondPlates: baselinePlates({ w, aspectXY: aspectUsed, plates: null }),
      };
    }
  }

  // ── 物理尺度锚点（标定垫 / 凸点周期）────────────────────────────────────────
  // 只有在用户**没有**声明绝对尺寸（`dims`）且没有显式钉基准高度时才解析：
  // 用户声明优先，锚点不得覆盖它。
  let scaleAnchor = { anchor: 'baseline-proportional', dims: null, axes: [], partial: false, reason: 'skipped:user-declared-dims', detail: {} };
  let anchorRepass = null;
  if (allowPhysicalAnchor && !dims && baseHeight == null) {
    scaleAnchor = await resolvePhotoScaleAnchor({ diag, photoSet, photoDir });
    const anchorDims = scaleAnchor?.dims;
    if (anchorDims && !scaleAnchor.partial) {
      const solved = diag.solvedDimensions || {};
      const deviates = ['xStuds', 'zStuds', 'yPlates'].some((k) => {
        const a = positive(anchorDims[k]);
        const s = positive(solved[k]);
        if (a == null || s == null) return false;
        return Math.abs(a / s - 1) > ANCHOR_REPASS_TOLERANCE;
      });
      if (deviates) {
        // 按物理锚点重建基准：w/d 直接取锚定格数，高度仍由照片宽高比自洽
        // （基准只是“比例尺”，让 solveDimensions 落到锚点上，而不是把锚点当声明值塞进 dims）。
        //
        // 重跑时必须把 `baseWidth`/`baseDepth` **显式**交给 solveDimensions（走它的 `hasExplicit` 分支）：
        //   · 否则 `dimsBase:'auto'` 会重新从正交图掩膜估凸点周期——而标定垫自己的 8mm 凸点网格
        //     就在照片里，掩膜一旦把垫子并进前景，周期会被锁到垫子的网格上（实测把一个
        //     12×8 的模型解成 35×25）。物理锚点已经在手，不应再让反解器去猜第二次。
        //   · 显式分支同时保证 X/Z 逐位等于锚点，Y 仍由照片宽高比推导。
        const before = { w, d, aspectXY: aspectUsed };
        const prevDiag = diag;
        w = Math.max(2, Math.round(anchorDims.xStuds));
        d = Math.max(2, Math.round(anchorDims.zStuds));
        if (aspectUsed == null) {
          const photoAspectXY = positive(diag.dimensionSolver?.aspectRatios?.target?.xy);
          if (photoAspectXY != null) aspectUsed = +photoAspectXY.toFixed(4);
        }
        const anchored = await run({
          dimsBase: 'xz',
          baseWidth: w,
          baseDepth: d,
        });
        // 重跑没落到锚点上（照片宽高比与锚点不自洽、或雕刻/反解被其它因素带偏）就**回滚**：
        // 宁可保留原来那套自洽的基准比例，也不能把一个偏离物理锚点的结果当成“已锚定”。
        const landed = ['xStuds', 'zStuds', 'yPlates'].every((k) => {
          const a = positive(anchorDims[k]);
          const s = positive(anchored?.solvedDimensions?.[k]);
          if (a == null || s == null) return false;
          return Math.abs(a / s - 1) <= ANCHOR_REPASS_TOLERANCE;
        });
        if (landed) {
          diag = anchored;
          anchorRepass = {
            reason: 'physical-scale-anchor',
            anchor: scaleAnchor.anchor,
            anchorDims,
            before,
            after: { w, d, aspectXY: aspectUsed },
          };
        } else {
          w = before.w;
          d = before.d;
          aspectUsed = before.aspectXY;
          diag = prevDiag;
          anchorRepass = {
            reason: 'physical-scale-anchor-rejected',
            anchor: scaleAnchor.anchor,
            anchorDims,
            before,
            after: { w, d, aspectXY: aspectUsed },
            rejectedSolved: anchored?.solvedDimensions
              ? { xStuds: anchored.solvedDimensions.xStuds, zStuds: anchored.solvedDimensions.zStuds, yPlates: anchored.solvedDimensions.yPlates }
              : null,
          };
        }
      }
    }
  }

  // 基准模型自身是完美对称的，不能拿它的对称诊断当实拍结论。
  diag.symmetryDiagnosis = null;
  const baseline = {
    w,
    d,
    plates: baselinePlates({ w, aspectXY: aspectUsed, plates: baseHeight }),
    ...(aspectUsed != null ? { aspectXY: +Number(aspectUsed).toFixed(4) } : {}),
    ...(repass ? { repass } : {}),
    ...(anchorRepass ? { anchorRepass } : {}),
  };
  diag.baseline = baseline;
  diag.scaleAnchor = scaleAnchor;
  const autoScaleGate = buildAutoScaleGate({ diag, catalog, scaleAnchor });
  diag.autoScaleGate = autoScaleGate;
  return { diag, baseline, repass, scaleAnchor, autoScaleGate };
}
