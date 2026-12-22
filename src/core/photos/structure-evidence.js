/**
 * @fileoverview Phase 45 B: 多视角结构证据定位（`locateStructure`）与增删后完整模型
 * 的固定机位候选几何复核（`rankStructure`）。
 *
 * 两个入口都是同步纯几何函数：不写盘、不联网、不读照片颜色、不看实例名/照片名/件号答案、
 * 不改写输入、不确认身份（`identityAccepted:false`）也不自动应用（`applied:0`）。
 *
 * ── 复用（不重写、不改语义）────────────────────────────────────────────────────
 *  · `correction-evidence.prepareContexts`：直接吃 `loadFreshCorrectionContext` 的
 *    `{ frame, registration }[]`，重建不可变基准相机、逐像素复现 `registration.owners`、
 *    按 SHA-256 与单位球面视向（≤20°）归并独立视角组（重复帧不加票）。
 *  · `fine-part-geometry` + `fine-part-raster`：优先用真实官方 DAT 三角面（含 anchor /
 *    派生 pose / rot/up 世界变换）在固定基准相机下光栅化，只比二值前景轮廓。
 *  · `verify-selection-geometry`：先检查**基线精细轮廓**是否已充分解释全部照片。若已解释
 *    （例如方盒近似带来的台阶/凸点假残余），直接不产生任何结构证据，避免方盒近似误报。
 *  · `correction-evidence.summarizeComparison`：按独立视角组计票（重复 SHA / 同向只一票，
 *    回退票永不丢弃），阈值沿用 Phase 36/44 的保守口径，不降低门槛。
 *  · `connectors/matching.partConnectors/snapPart`：父件真实凸点索引与物理扣合落位；
 *    探针只是“简单砖/板几何探针”，不依赖任何答案标签。
 *  · `assembly/mounts.recompute`：增删后完整模型的装配重放一致性校验（与 A 的回放同口径），
 *    绝不重新拟合相机、不重算取景框。
 *
 * ── locateStructure 做什么 ────────────────────────────────────────────────────
 * 输入基线模型 + 已登记上下文，输出结构化线索 `hints`：
 *  · `anchors: [{ parentId, stud, support }]`：按独立组支持数排序的候选父件凸点。
 *    `stud` 是 `snapPart(parent, parentDef, studIndex, ...)` 使用的真实 `partConnectors`
 *    凸点数组下标。来源有两类（都不看答案）：
 *      ① 照片多出、基线未解释的前景（`photo-foreground-extra`）邻域内的父件凸点：用简单
 *         砖/板几何探针经真实 `snapPart` 落在该凸点上，按与 `rankStructure` 相同的固定机位
 *         口径投影比较；某个探针在 ≥1 个独立组里显著改善且**无任何组回退/裁切**，才计入支持。
 *      ② 有模型多出前景证据的强嫌疑件的真实 `snap` 重拼锚点（`on` 父件 + 非 `under` 的
 *         凸点下标，存在且合法），支持数取该嫌疑件的独立组支持数。
 *  · `removeIds: string[]`：模型多出前景（`model-foreground-extra`）唯一归属到唯一可见实例、
 *    在 ≥2 个独立组达到面积/占比门槛的“多余/错误件”嫌疑，按支持组数/像素/ID 稳定排序。
 *  · `groups: string[][]`：相邻待重拼的 1–2 件 id 组合：强嫌疑件各自单件组，加上彼此相邻
 *    （真实连接器接触或世界实体盒贴合）的强嫌疑件二元组，按支持度排序。
 *  · 无证据时三个数组均为空。预算/上限截断如实置 `stats.truncated=true` 并记 `warnings`。
 *
 * ── rankStructure 做什么 ──────────────────────────────────────────────────────
 * 输入基线模型 + 同一批已登记上下文 + 已严格物理校验的候选：
 *   `hypotheses: [{ id, kind?:'add'|'remove'|'rebuild', removeIds:string[], addParts:完整零件对象[] }]`
 * 回放：基线克隆删除 `removeIds` → 按序 append `addParts`（与 A 一致；不改基线草稿），
 * 校验结构与输入（id 唯一、件号存在且可几何化、位姿值域、`recompute` 重放一致）后，
 * 在**同一固定基准相机/取景框**下逐视角比较“增删后完整模型”与照片二值前景。
 * 支持原子多件（一次可移除/新增任意个实例），严禁重拟合相机。
 *
 * 唯一 `review-candidate` 的门槛沿用 44E 口径（不降低）：
 *   · 至少 `minIndependentSupportViews=2` 个独立支持组且无回退、无裁切、无不可用行；
 *   · 对**每一个**其它候选：胜者覆盖对方全部支持组；至少在 `minDiscriminativeGroups=2`
 *     个独立组的逐组 delta（基线误差减候选误差）领先 `>= minGroupDeltaMargin=8` 像素；
 *     总净改善领先 `>= minTotalDeltaMargin=16` 像素；
 *   · 对方同组也支持时必须由 ≥8px 优势支撑；唯一例外是 44E 同口径的逐像素全等中性组：
 *     本次调用内私有同进程跟踪器（`createMaskEquivTracker`）对双方真实精细投影的逐视角
 *     `Uint8Array` warped 掩膜逐字节比较、给出相同正整数 `classId`，且同组同图、双方 support、
 *     未裁切/退化、无回退、逐视角 delta/误差完全相等时，才不计区分票也不否决；摘要只作
 *     预筛/保守否决，方盒引擎、无证明、超内存、JSON 数据一律不豁免（fail-closed）；
 *   · 近似并列（同支持、净改善差 < 8）或任何不可区分（同轮廓/同证据）都弃权。
 * 裁切、回退、同形、未决、重复方向、单视角、缺证据、预算截断一律保守：
 * 无精细几何（缺 DAT / 不支持姿态 / 预算超界）时只返回方盒参考排名并强制 `insufficient`；
 * `options.truncated===true` 时不产生唯一建议（`ambiguous`）。
 *
 * ── 已知限制（诚实声明）───────────────────────────────────────────────────────
 *  见 `STRUCTURE_EVIDENCE_LIMITATIONS`。核心边界：纯二值轮廓（内部浮雕/同轮廓异接口不可见）、
 *  固定正交相机（不重拟合、不建模透视）、探针只是简单砖/板（不识别真实件号/形状）、
 *  缺精细 DAT 时只能给方盒参考排名且绝不唯一推荐、锚点可能覆盖缺件区域下的多个合法凸点。
 */

import { PLATE, partBoxes } from '../core.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  VALID_ROTS,
  VALID_UPS,
  createIssueSink,
  isFiniteNum,
  isPlainObject,
  prepareContexts,
  resolveCatalogPartsMap,
  summarizeComparison,
  validateModel,
} from '../repair/correction-evidence.js';
import { partConnectors, snapPart } from '../connectors/matching.js';
import { projectVisibleOwnersWithFrame } from '../repair/visibility.js';
import {
  createFineGeometryProvider,
  unsupportedPoseReasons,
  FINE_GEOMETRY_LIMITS,
} from './fine-part-geometry.js';
import {
  rasterizeFineView,
  warpFineRaster,
  countFineOffCanvas,
  fineMaskBoundary,
} from './fine-part-raster.js';
import { verifySelectionGeometry } from './verify-selection-geometry.js';
import { recompute } from '../assembly/mounts.js';
import { directNeighbors } from '../convert/trial-substitutions.js';
import { clone, byString } from '../repair/group-geometry.js';
import { createMaskEquivTracker } from './fine-projection-equivalence.js';

export const STRUCTURE_EVIDENCE_FORMAT = 'brickkit-structure-evidence/1';
export const STRUCTURE_EVIDENCE_VERSION = '1.0';

/** 全部为离散几何/预算口径；不可经 options 放宽（阈值固定）。 */
export const STRUCTURE_EVIDENCE_THRESHOLDS = Object.freeze({
  ...CORRECTION_EVIDENCE_THRESHOLDS,
  ...FINE_GEOMETRY_LIMITS,
  /** 误差连通块小于此像素数视为孤立噪点（与 Phase 42A 同口径）。 */
  minComponentPixels: 6,
  /** 单视角归因到某实例的误差像素下限（与 Phase 42A 同口径）。 */
  minPartErrorPixels: 8,
  /** 归因误差像素占该实例唯一可见像素的比例下限（与 Phase 42A 同口径）。 */
  minPartErrorRatio: 0.02,
  /** 实例在视角内必须达到的唯一可见像素下限（反遮挡，与 Phase 36 同口径）。 */
  minVisiblePixels: CORRECTION_EVIDENCE_THRESHOLDS.minCandidateVisiblePixels,
  /** 缺件锚点粗筛：允许凸点投影到最近照片多出前景像素的 Chebyshev 半径（按该视角 1 格像素跨度×该系数，下限 6px）。 */
  anchorRadiusStuds: 1.5,
  anchorMinRadiusPx: 6,
  /** 缺件锚点粗筛候选上限（按命中组数/视角数排序截断，超出即 truncated）。 */
  maxAnchorCandidates: 32,
  /** 每个锚点最多尝试的简单砖/板探针变体数（含必要旋转）。 */
  maxProbeDesigns: 8,
  /** 探针试算总预算（锚点×探针变体）；超出即测试截断并 truncated。 */
  maxAnchorProbeTrials: 128,
  /** 输出锚点上限（按支持组数/净改善/ID 排序截断）。 */
  maxAnchors: 12,
  /** 输出多余件嫌疑上限。 */
  maxRemoveIds: 12,
  /** 输出相邻重拼组合上限。 */
  maxGroups: 24,
  /** 组合构造时参与两两相邻判断的强嫌疑件上限。 */
  maxSuspectsForGroups: 12,
  /** rankStructure 输入候选上限（超出失败关闭）。 */
  maxHypotheses: 256,
  /** 单个候选允许的 removeIds + addParts 总改动数上限（超出失败关闭）。 */
  maxChangesPerHypothesis: 16,
  /** 44E 消歧门槛（不降低）。 */
  minIndependentGroups: 2,
  minSupportGroups: 2,
  minDiscriminativeGroups: 2,
  minGroupDeltaMargin: 8,
  minTotalDeltaMargin: 16,
  minUniqueNetPixelsMargin: 8,
  maxReasons: 24,
});

export const STRUCTURE_EVIDENCE_LIMITATIONS = Object.freeze([
  '固定正交相机与固定取景框：只消费已登记视角的基准相机与 Phase 35 配准变换，不重新拟合/重配准，不建模透视畸变。',
  '纯二值前景轮廓：只比较轮廓掩膜与归属，不读照片颜色、不按件号/实例名/照片名/场景贴标签；内部浮雕、同轮廓异接口、表面纹饰不可见。',
  '优先真实精细轮廓：基线精细轮廓已充分解释照片时不产生结构证据（方盒近似假残余被否决）；缺精细 DAT、姿态不支持或预算超界时退回方盒参考并禁止唯一推荐（insufficient）。',
  '缺件锚点由简单砖/板几何探针在父件真实凸点（真实 snapPart 索引）上投影验证，仅定位“可在该凸点接出可解释前景的部件”，不识别真实件号/形状，也可能覆盖缺件区域下多个合法凸点。',
  '多余/错误件只在模型多出前景唯一归属到唯一可见实例且达到面积/占比门槛、并获至少两个独立支持组时才进入 removeIds；并列深度、弱可见、孤立噪点不回退到某件。',
  '相邻重拼组合仅由强嫌疑件单件及彼此真实接触/实体盒贴合的强嫌疑件二元组构成，不枚举远端或推测性组合。',
  'rankStructure 唯一 review-candidate 要求至少两个独立区分组（逐组领先 >=8px、总领先 >=16px，且覆盖对方支持组）；中性组豁免仅在本次同进程私有跟踪器对真实精细投影 warped 掩膜逐视角逐字节全等（相同正整数 classId）、同组同图、双方 support、无裁切/退化/回退且 delta/误差相等时成立，方盒引擎/无证明/超内存/摘要不相等均不豁免；裁切、回退、同形/同证据、近似并列、单视角、重复方向、缺证据、预算截断均保守弃权。',
  '不求解位姿、不检查锁/字段守卫、不确认身份、不写回（identityAccepted 恒 false、applied 恒 0）；候选仍需经过 A 的真实物理校验。',
]);

const MAX_REASONS = STRUCTURE_EVIDENCE_THRESHOLDS.maxReasons;

/* ───────────────────────── Small pure utilities ───────────────────────── */

const round2 = (v) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
};
const round6 = (v) => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};

function uniquePush(list, value, limit = MAX_REASONS) {
  if (typeof value === 'string' && value && !list.includes(value) && list.length < limit) list.push(value);
}

/**
 * 二值掩膜稳定摘要（两个独立 32 位滚动哈希，不存原缓冲）。
 * 仅用于同轮廓/基线与中性组等价的**保守预筛**：摘要不等即可判不同；摘要相等**绝不**等于
 * 逐像素全等（可能碰撞），必须再由同进程私有 `createMaskEquivTracker` 的逐字节 classId 证明。
 */
function maskSignature(arr) {
  let h1 = 2166136261 >>> 0;
  let h2 = 5381 >>> 0;
  for (let i = 0; i < arr.length; i += 1) {
    h1 ^= arr[i];
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (Math.imul(h2, 33) + arr[i] + 1) >>> 0;
  }
  return `${h1.toString(16)}:${h2.toString(16)}`;
}

function countMaskError(maskA, maskB) {
  let err = 0;
  for (let i = 0; i < maskA.length; i++) if (maskA[i] !== maskB[i]) err += 1;
  return err;
}

/** 8 邻接连通块；小于 `minSize` 的块只计噪点不返回。 */
function maskComponents(mask, w, h, minSize) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const components = [];
  let smallComponents = 0;
  let smallPixels = 0;
  for (let start = 0; start < n; start += 1) {
    if (mask[start] !== 1 || seen[start] === 1) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    const pixels = [];
    while (sp > 0) {
      const p = stack[--sp];
      pixels.push(p);
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const q = ny * w + nx;
          if (mask[q] === 1 && seen[q] === 0) {
            seen[q] = 1;
            stack[sp++] = q;
          }
        }
      }
    }
    if (pixels.length >= minSize) components.push(pixels);
    else {
      smallComponents += 1;
      smallPixels += pixels.length;
    }
  }
  return { components, smallComponents, smallPixels };
}

/** 8 邻接多源 BFS：到最近前景像素的 Chebyshev 距离（超过 maxDist 的不再扩展）。 */
function distanceToMask(mask, w, h, maxDist) {
  const n = w * h;
  const dist = new Int16Array(n).fill(-1);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i += 1) {
    if (mask[i] === 1) {
      dist[i] = 0;
      queue[tail++] = i;
    }
  }
  while (head < tail) {
    const p = queue[head++];
    const d = dist[p];
    if (d >= maxDist) continue;
    const x = p % w;
    const y = (p - x) / w;
    for (let dy = -1; dy <= 1; dy += 1) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx += 1) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const q = ny * w + nx;
        if (dist[q] !== -1) continue;
        dist[q] = d + 1;
        queue[tail++] = q;
      }
    }
  }
  return dist;
}

/** 单视角下 1 格（stud）在照片像素空间的大致跨度（取 x/z 两个轴向最大值，含配准缩放）。 */
function viewPxPerStud(view) {
  const frame = view.ctx.baselineFrame.frame;
  if (!frame || typeof frame.project !== 'function' || !Array.isArray(frame.center)) return 0;
  const c = frame.center;
  const p0 = frame.project(c[0], c[1], c[2]);
  const px = frame.project(c[0] + 1, c[1], c[2]);
  const pz = frame.project(c[0], c[1], c[2] + 1);
  const dx = Math.hypot(px[0] - p0[0], px[1] - p0[1]);
  const dz = Math.hypot(pz[0] - p0[0], pz[1] - p0[1]);
  const scale = Math.abs(view.warpStep.scale) > 0 ? Math.abs(view.warpStep.scale) : 1;
  return Math.max(dx, dz) * scale;
}

/** 把基准光栅连续像素坐标正向映到照片像素坐标（与 fine-part-raster 的逆查表同源）。 */
function rasterToPhotoPixel(warpStep, rx, ry) {
  const { cx, cy, cosR, sinR, scale, dx, dy } = warpStep;
  const dmx = rx - cx;
  const dmy = ry - cy;
  const px = (cx - sinR * dmy + cosR * dmx) * scale + dx;
  const py = (cy + cosR * dmy + sinR * dmx) * scale + dy;
  return [px, py];
}

function emptyHints() {
  return { anchors: [], removeIds: [], groups: [] };
}

function addIssueCode(list, value, limit = MAX_REASONS) {
  uniquePush(list, value, limit);
}

/* ───────────────────────── Engine: fixed-camera baseline views ───────────────────────── */

/** 方盒退回引擎：直接复用 prepareContexts 已复现的基准盒掩膜与归属。 */
function buildBoxEngine(model, catalog, catalogMap, usable) {
  const views = usable.map((ctx) => ({
    ok: true,
    ctx,
    independenceGroup: Number.isInteger(ctx.independenceGroup) ? ctx.independenceGroup : null,
    w: ctx.w,
    h: ctx.h,
    photoMask: ctx.photoMask,
    photoFgPixels: ctx.photoFgPixels,
    warpStep: ctx.warpStep,
    mask: ctx.baseMask,
    owners: ctx.baseOwners,
    ids: ctx.baseIds,
    baseErrIn: ctx.baseErrIn,
    baseOff: { offPhoto: ctx.baseOffCanvasPhoto || 0 },
    photoBoundary: ctx.photoBoundaryMask,
    baseBoundary: ctx.baseBoundaryMask,
  }));
  return { kind: 'box', catalog, catalogMap, views };
}

/**
 * 选择证据引擎：优先真实精细轮廓；仅当精细不可用，或方盒基线明显更贴合照片（例如合成照片
 * 来自方盒投影）时，才退回方盒基准并记入 reason。不重新拟合相机。
 */
function buildEngineForEvidence(model, catalog, catalogMap, usable, th) {
  const boxEngine = buildBoxEngine(model, catalog, catalogMap, usable);
  let boxErr = 0;
  for (const ctx of usable) boxErr += (ctx.baseErrIn || 0) + (ctx.baseOffCanvasPhoto || 0);
  const fineEngine = buildFineEngine(model, catalog, catalogMap, usable, th);
  if (!fineEngine.available) {
    return { engine: boxEngine, engineKind: 'box', fineAvailable: false, boxErr, fineErr: null, reason: fineEngine.reason || 'fine-unavailable' };
  }
  const allOk = fineEngine.views.every((v) => v && v.ok === true);
  let fineErr = null;
  if (allOk) {
    fineErr = 0;
    for (const v of fineEngine.views) fineErr += (v.baseErrIn || 0) + ((v.baseOff && v.baseOff.offPhoto) || 0);
  }
  if (allOk && fineErr <= boxErr) {
    return { engine: fineEngine, engineKind: 'fine', fineAvailable: true, boxErr, fineErr, reason: null };
  }
  return {
    engine: boxEngine,
    engineKind: 'box',
    fineAvailable: true,
    boxErr,
    fineErr,
    reason: allOk ? 'box-fits-photos-better' : 'fine-incomplete',
  };
}

/**
 * 精细轮廓引擎：用真实 DAT 三角面在固定基准相机下光栅化基线整机。
 * 任何一件缺 DAT / 姿态不支持 / 预算超界 → `available:false`，由调用方决定保守退回。
 */
function buildFineEngine(model, catalog, catalogMap, usable, th) {
  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) return { available: false, reason: 'unsupported-pose' };

  let provider;
  try {
    provider = createFineGeometryProvider(catalog, { limits: th });
  } catch {
    return { available: false, reason: 'fine-provider-failed' };
  }

  const items = [];
  const itemById = new Map();
  let triangles = 0;
  for (const p of model.parts) {
    const def = catalogMap.get(String(p.part ?? ''));
    if (!def || def.occupies === false) continue;
    let wt;
    try {
      wt = provider.worldTrianglesFor(p);
    } catch {
      return { available: false, reason: 'fine-geometry-error' };
    }
    if (!wt || !wt.triangles) return { available: false, reason: `fine-geometry-${(wt && wt.reason) || 'unavailable'}` };
    const item = { id: p.id, triangles: wt.triangles };
    items.push(item);
    itemById.set(p.id, item);
    triangles += wt.triangles.length / 9;
    if (triangles > th.maxTrianglesPerModel) return { available: false, reason: 'triangles-budget-exceeded' };
  }
  if (!items.length) return { available: false, reason: 'empty-fine-model' };

  const views = [];
  for (const ctx of usable) {
    let raster;
    try {
      raster = rasterizeFineView(items, ctx.baselineFrame, { allowExpand: true });
    } catch {
      return { available: false, reason: 'fine-raster-failed' };
    }
    if (!raster || raster.degenerate === true || raster.rasterBoundsExceeded === true) {
      views.push({
        ok: false,
        ctx,
        failed: raster && raster.rasterBoundsExceeded === true ? 'fine-raster-clipped' : 'fine-raster-degenerate',
      });
      continue;
    }
    const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
    if (warped.inFrameFg === 0) {
      views.push({ ok: false, ctx, failed: 'empty-fine-projection' });
      continue;
    }
    views.push({
      ok: true,
      ctx,
      independenceGroup: Number.isInteger(ctx.independenceGroup) ? ctx.independenceGroup : null,
      w: ctx.w,
      h: ctx.h,
      photoMask: ctx.photoMask,
      photoFgPixels: ctx.photoFgPixels,
      warpStep: ctx.warpStep,
      mask: warped.mask,
      owners: warped.owners,
      ids: raster.ids.slice(),
      baseErrIn: countMaskError(warped.mask, ctx.photoMask),
      baseOff: countFineOffCanvas(raster, ctx.warpStep, ctx.w, ctx.h),
      photoBoundary: fineMaskBoundary(ctx.photoMask, ctx.w, ctx.h),
      baseBoundary: fineMaskBoundary(warped.mask, ctx.w, ctx.h),
    });
  }
  return { available: true, kind: 'fine', catalog, catalogMap, provider, items, itemById, views };
}

function makeUnusableRow(ctx, independenceGroup, reasons) {
  const pose = isPlainObject(ctx?.pose)
    ? { az: ctx.pose.az, el: ctx.pose.el, roll: ctx.pose.roll }
    : { az: 0, el: 0, roll: 0 };
  const list = Array.isArray(reasons) && reasons.length ? reasons.slice(0, 4) : ['unusable-view'];
  return {
    photoId: typeof ctx?.photoId === 'string' ? ctx.photoId : null,
    sha256: typeof ctx?.sha256 === 'string' ? ctx.sha256 : null,
    kind: typeof ctx?.kind === 'string' ? ctx.kind : null,
    independenceGroup: Number.isInteger(independenceGroup) ? independenceGroup : null,
    pose,
    beforeError: 0,
    afterError: 0,
    gainedPixels: 0,
    lostPixels: 0,
    netPixels: 0,
    changedPixels: 0,
    uncertaintyPixels: 0,
    baseUniquePixels: 0,
    baseTiePixels: 0,
    candUniquePixels: 0,
    candUniqueFgPixels: 0,
    candTiePixels: 0,
    clippedPixels: 0,
    targetOffCanvasPixels: 0,
    clipped: false,
    degenerate: false,
    unattributed: false,
    verdict: 'unusable',
    reasons: list,
  };
}

/**
 * 在固定基准视角上评价一个完整候选模型（增删后整机）或探针候选：
 * 只比较二值轮廓（候选整机 vs 基线整机 vs 照片），不做实例归属奖励。
 * 与 fine-part-evidence.scoreFineView 同口径（阈值/裁切/边界不确定性/得分率）。
 */
function evaluateCandidateOnView(engine, baseView, candidate, th) {
  const ctx = baseView.ctx;
  let raster;
  try {
    if (candidate.kind === 'fine') {
      raster = rasterizeFineView(candidate.items, ctx.baselineFrame, { allowExpand: true });
    } else {
      raster = projectVisibleOwnersWithFrame(candidate.model, engine.catalog, ctx.baselineFrame, { allowExpand: true });
    }
  } catch {
    return { row: makeUnusableRow(ctx, null, ['candidate-projection-failed']), maskHash: null, mask: null };
  }
  if (!raster || raster.degenerate === true) {
    return { row: makeUnusableRow(ctx, null, ['degenerate-candidate-projection']), maskHash: null, mask: null };
  }
  const candWarped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
  const n = ctx.w * ctx.h;
  if (candWarped.mask.length !== n) {
    return { row: makeUnusableRow(ctx, null, ['degenerate-candidate-projection']), maskHash: null, mask: null };
  }
  const candOff = countFineOffCanvas(raster, ctx.warpStep, ctx.w, ctx.h);
  const baseOffPhoto = baseView.baseOff && Number.isFinite(baseView.baseOff.offPhoto) ? baseView.baseOff.offPhoto : 0;
  const extraOffCanvas = Math.max(0, candOff.offPhoto - baseOffPhoto);
  const totalCandFg = candWarped.inFrameFg + candOff.offPhoto;
  const candClippedRatio = totalCandFg > 0 ? candOff.offPhoto / totalCandFg : 0;
  const clipped = raster.rasterBoundsExceeded === true
    || extraOffCanvas > 0
    || (candClippedRatio > th.maxClippedRatio && candOff.offPhoto > baseOffPhoto);

  const { photoMask, mask: baseMask, owners: baseOwners } = baseView;
  const { mask: candMask, owners: candOwners } = candWarped;
  const photoBoundary = baseView.photoBoundary;
  const baseBoundary = baseView.baseBoundary;

  let candErrIn = 0;
  let gained = 0;
  let lost = 0;
  let uncertainGained = 0;
  let uncertainLost = 0;
  let baseTieCount = 0;
  let candTieCount = 0;
  for (let i = 0; i < n; i += 1) {
    const pm = photoMask[i];
    const bm = baseMask[i];
    const cm = candMask[i];
    if (baseOwners[i] === -2) baseTieCount += 1;
    if (candOwners[i] === -2) candTieCount += 1;
    const eBefore = bm !== pm ? 1 : 0;
    const eAfter = cm !== pm ? 1 : 0;
    candErrIn += eAfter;
    if (bm !== cm) {
      const uncertain = photoBoundary[i] === 1 && baseBoundary[i] === 1;
      if (eBefore === 1 && eAfter === 0) {
        gained += 1;
        if (uncertain) uncertainGained += 1;
      } else if (eBefore === 0 && eAfter === 1) {
        lost += 1;
        if (uncertain) uncertainLost += 1;
      }
    }
  }

  const beforeError = baseView.baseErrIn;
  const afterError = candErrIn + extraOffCanvas;
  const changedPixels = gained + lost + extraOffCanvas;
  const netPixels = gained - lost - extraOffCanvas;
  const uncertaintyPixels = uncertainGained + uncertainLost;
  const photoFgPixels = baseView.photoFgPixels;
  const supportFloor = Math.max(th.minSupportNetPixels, Math.ceil(photoFgPixels * th.minSupportFgRatio));
  const regressFloor = Math.max(th.minRegressNetPixels, Math.ceil(photoFgPixels * th.minRegressFgRatio));
  const supportUnc = Math.ceil(uncertaintyPixels * th.supportBoundaryUncertaintyFactor);
  const regressUnc = Math.floor(uncertaintyPixels * th.regressBoundaryUncertaintyFactor);

  const reasons = [];
  let verdict = 'neutral';
  if (clipped) {
    uniquePush(reasons, 'candidate-clipped-off-canvas');
    if (raster.rasterBoundsExceeded) uniquePush(reasons, 'raster-bounds-exceeded');
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUnc) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else {
      verdict = 'unusable';
    }
  } else if (changedPixels === 0) {
    uniquePush(reasons, (baseTieCount > 0 || candTieCount > 0) ? 'tied-only-evidence' : 'identical-projection');
    verdict = 'neutral';
  } else if (netPixels < 0) {
    const loss = -netPixels;
    if (loss >= regressFloor && loss > regressUnc) {
      uniquePush(reasons, 'silhouette-error-increased');
      verdict = 'regression';
    } else {
      uniquePush(reasons, loss < regressFloor ? 'below-noise-threshold' : 'within-boundary-uncertainty');
      verdict = 'neutral';
    }
  } else if (netPixels > 0) {
    const gainRatio = changedPixels > 0 ? gained / changedPixels : 0;
    if (netPixels < supportFloor) {
      uniquePush(reasons, 'below-noise-threshold');
      verdict = 'neutral';
    } else if (netPixels <= supportUnc) {
      uniquePush(reasons, 'within-boundary-uncertainty');
      verdict = 'neutral';
    } else if (gainRatio < th.minSupportGainRatio) {
      uniquePush(reasons, 'mixed-gain-and-loss');
      verdict = 'neutral';
    } else {
      uniquePush(reasons, 'silhouette-error-reduced');
      verdict = 'support';
    }
  } else {
    uniquePush(reasons, 'zero-net-change');
    verdict = 'neutral';
  }

  const row = {
    photoId: ctx.photoId,
    sha256: ctx.sha256,
    kind: ctx.kind,
    independenceGroup: baseView.independenceGroup,
    pose: { ...ctx.pose },
    beforeError,
    afterError,
    gainedPixels: gained,
    lostPixels: lost,
    netPixels,
    changedPixels,
    uncertaintyPixels,
    baseUniquePixels: 0,
    baseTiePixels: baseTieCount,
    candUniquePixels: 0,
    candUniqueFgPixels: 0,
    candTiePixels: candTieCount,
    clippedPixels: extraOffCanvas,
    targetOffCanvasPixels: 0,
    clipped,
    degenerate: false,
    unattributed: false,
    verdict,
    reasons,
  };
  // `mask` 是 warpFineRaster 每次调用新建的 Uint8Array（不会被后续代码改写/复用），
  // 只在 rankStructure 的私有等价跟踪器需要时经 `collectMasks` 传出，绝不写进 JSON。
  return { row, maskHash: maskSignature(candWarped.mask), mask: candWarped.mask };
}

function evaluateCandidateOnEngine(engine, candidate, th, collectMasks = false) {
  const rows = [];
  const maskHashes = [];
  const masks = collectMasks ? [] : null;
  for (const view of engine.views) {
    if (!view || view.ok !== true) {
      rows.push(makeUnusableRow(view && view.ctx, null, [view && view.failed ? view.failed : 'fine-view-unusable']));
      maskHashes.push(null);
      if (masks) masks.push(null);
      continue;
    }
    const res = evaluateCandidateOnView(engine, view, candidate, th);
    rows.push(res.row);
    maskHashes.push(res.maskHash);
    if (masks) masks.push(res.mask);
  }
  return { rows, maskHashes, masks };
}

/* ───────────────────────── Residual analysis (locateStructure) ───────────────────────── */

function analyzeResidualView(view, th) {
  const { w, h, photoMask, mask: baseMask, owners: baseOwners, ids } = view;
  const n = w * h;
  const visible = new Int32Array(ids.length);
  let baseTiePixels = 0;
  for (let p = 0; p < n; p += 1) {
    const o = baseOwners[p];
    if (o >= 0 && o < ids.length) visible[o] += 1;
    else if (o === -2) baseTiePixels += 1;
  }
  const surplusMask = new Uint8Array(n);
  const missingMask = new Uint8Array(n);
  for (let p = 0; p < n; p += 1) {
    const bm = baseMask[p] === 1;
    const pm = photoMask[p] === 1;
    if (bm && !pm) surplusMask[p] = 1;
    else if (!bm && pm) missingMask[p] = 1;
  }
  const missing = maskComponents(missingMask, w, h, th.minComponentPixels);
  const surplus = maskComponents(surplusMask, w, h, th.minComponentPixels);
  const filteredMissing = new Uint8Array(n);
  let missingPixels = 0;
  for (const pixels of missing.components) {
    missingPixels += pixels.length;
    for (const p of pixels) filteredMissing[p] = 1;
  }
  let surplusPixels = 0;
  let tiedSurplusPixels = 0;
  const surplusByOwner = new Map();
  for (const pixels of surplus.components) {
    surplusPixels += pixels.length;
    for (const p of pixels) {
      const o = baseOwners[p];
      if (o >= 0 && o < ids.length) surplusByOwner.set(o, (surplusByOwner.get(o) || 0) + 1);
      else if (o === -2) tiedSurplusPixels += 1;
    }
  }
  const surplusByPart = new Map();
  for (const [o, px] of surplusByOwner) {
    if (px < th.minPartErrorPixels) continue;
    if (visible[o] < th.minVisiblePixels) continue;
    if (px / visible[o] < th.minPartErrorRatio) continue;
    surplusByPart.set(ids[o], px);
  }
  return {
    missingMask: filteredMissing,
    missingComponents: missing.components.length,
    missingPixels,
    missingNoiseComponents: missing.smallComponents,
    missingNoisePixels: missing.smallPixels,
    surplusComponents: surplus.components.length,
    surplusPixels,
    tiedSurplusPixels,
    surplusNoiseComponents: surplus.smallComponents,
    surplusNoisePixels: surplus.smallPixels,
    baseTiePixels,
    surplusByPart,
    group: view.independenceGroup,
  };
}

function analyzeEngineViews(engine, th) {
  const analyses = [];
  for (const view of engine.views) {
    if (!view || view.ok !== true) {
      analyses.push(null);
      continue;
    }
    analyses.push(analyzeResidualView(view, th));
  }
  return analyses;
}

/** 汇总各视角的模型多出前景归因：每个 part 在各独立组取最大像素数，不跨视角相加。 */
function collectSurplusSuspects(engine, analyses, th) {
  const map = new Map();
  for (let i = 0; i < engine.views.length; i += 1) {
    const view = engine.views[i];
    const ana = analyses[i];
    if (!view || view.ok !== true || !ana) continue;
    const gid = view.independenceGroup;
    if (!Number.isInteger(gid)) continue;
    for (const [partId, px] of ana.surplusByPart) {
      let row = map.get(partId);
      if (!row) {
        row = { partId, groupPixels: new Map() };
        map.set(partId, row);
      }
      row.groupPixels.set(gid, Math.max(row.groupPixels.get(gid) || 0, px));
    }
  }
  const list = [];
  for (const row of map.values()) {
    let pixels = 0;
    for (const px of row.groupPixels.values()) pixels += px;
    list.push({ partId: row.partId, support: row.groupPixels.size, pixels });
  }
  list.sort((a, b) => (b.support - a.support) || (b.pixels - a.pixels) || byString(a.partId, b.partId));
  return list;
}

/* ───────────────────────── Anchor probing (locateStructure) ───────────────────────── */

/**
 * 粗筛：把照片多出前景按半径膨胀，投影每个父件凸点的世界位置到照片像素，
 * 只保留邻域内命中的凸点。只作筛选，不代表最终支持。
 */
function collectAnchorCandidates(engine, analyses, model, catalogMap, th) {
  const active = [];
  for (let i = 0; i < engine.views.length; i += 1) {
    const view = engine.views[i];
    const ana = analyses[i];
    if (!view || view.ok !== true || !ana) continue;
    if (ana.missingPixels === 0) continue;
    const pxPerStud = viewPxPerStud(view);
    const radius = Math.max(th.anchorMinRadiusPx, Math.ceil(pxPerStud * th.anchorRadiusStuds));
    const distMap = distanceToMask(ana.missingMask, view.w, view.h, radius);
    active.push({ view, distMap, radius });
  }
  if (!active.length) return [];

  const found = new Map();
  for (const parent of model.parts) {
    if (!isPlainObject(parent) || typeof parent.id !== 'string') continue;
    const def = catalogMap.get(String(parent.part ?? ''));
    if (!def || def.occupies === false) continue;
    let conn;
    try {
      conn = partConnectors(parent, def);
    } catch {
      continue;
    }
    const studs = Array.isArray(conn.studs) ? conn.studs : [];
    for (let si = 0; si < studs.length; si += 1) {
      const stud = studs[si];
      if (!stud || !Array.isArray(stud.pos) || stud.pos.length !== 3) continue;
      let hits = 0;
      let minDist = Infinity;
      const groups = new Set();
      for (const { view, distMap, radius } of active) {
        const frame = view.ctx.baselineFrame.frame;
        if (!frame || typeof frame.project !== 'function') continue;
        const projected = frame.project(stud.pos[0], stud.pos[1] * PLATE, stud.pos[2]);
        if (!Array.isArray(projected)) continue;
        const [px, py] = rasterToPhotoPixel(view.warpStep, projected[0], projected[1]);
        const ix = Math.floor(px);
        const iy = Math.floor(py);
        if (ix < 0 || iy < 0 || ix >= view.w || iy >= view.h) continue;
        const d = distMap[iy * view.w + ix];
        if (d < 0 || d > radius) continue;
        hits += 1;
        if (d < minDist) minDist = d;
        if (Number.isInteger(view.independenceGroup)) groups.add(view.independenceGroup);
      }
      if (hits > 0) {
        const key = `${parent.id}\u0000${si}`;
        found.set(key, { parentId: parent.id, stud: si, hits, minDist, groups: groups.size });
      }
    }
  }
  const list = [...found.values()];
  list.sort((a, b) => (b.groups - a.groups) || (b.hits - a.hits) || (a.minDist - b.minDist)
    || byString(a.parentId, b.parentId) || (a.stud - b.stud));
  return list;
}

/** 简单砖/板几何探针变体（不含任何答案件号；只从目录里已存在的通用小砖/板挑选）。 */
function buildProbeVariants(catalogMap, th) {
  const preferred = [
    ['3024', 0], ['3005', 0], ['3023', 0], ['3023', 90],
    ['3022', 0], ['3004', 0], ['3004', 90], ['3003', 0],
  ];
  const variants = [];
  for (const [part, rot] of preferred) {
    const def = catalogMap.get(part);
    if (!isPlainObject(def) || def.occupies === false) continue;
    if (def.kind !== 'brick' && def.kind !== 'plate') continue;
    if (!Array.isArray(def.size) || def.size.length < 2) continue;
    if (rot !== 0 && def.size[0] === def.size[1]) continue;
    variants.push({ part, rot });
    if (variants.length >= th.maxProbeDesigns) break;
  }
  if (variants.length === 0) {
    // 兜底：从目录中有界扫描最小族（按件号稳定排序，避免目录顺序依赖）。
    const keys = [...catalogMap.keys()].sort(byString);
    for (const pn of keys) {
      const def = catalogMap.get(pn);
      if (!isPlainObject(def) || def.occupies === false) continue;
      if (def.kind !== 'brick' && def.kind !== 'plate') continue;
      if (!Array.isArray(def.size) || def.size.length < 2) continue;
      if (def.size[0] > 2 || def.size[1] > 2) continue;
      if (def.tile === true || def.noTopStuds === true || def.snot) continue;
      variants.push({ part: pn, rot: 0 });
      if (variants.length >= th.maxProbeDesigns) break;
    }
  }
  return variants;
}

function makeProbeId(modelInfo) {
  if (!modelInfo.partsById.has('__structure_probe__')) return '__structure_probe__';
  for (let i = 0; i < 1024; i += 1) {
    const id = `__structure_probe_${i}__`;
    if (!modelInfo.partsById.has(id)) return id;
  }
  return '__structure_probe_x__';
}

/** 用真实 `snapPart` 把简单探针落到父件真实凸点索引上；失败返回 null。 */
function buildProbePart(anchor, design, modelInfo, catalogMap, probeId) {
  const parent = modelInfo.partsById.get(anchor.parentId);
  if (!parent) return null;
  const parentDef = catalogMap.get(String(parent.part ?? ''));
  const childDef = catalogMap.get(design.part);
  if (!parentDef || !childDef) return null;
  let snapped;
  try {
    snapped = snapPart(
      parent,
      parentDef,
      anchor.stud,
      { id: probeId, part: design.part, color: 1, at: [0, 0, 0], rot: design.rot },
      childDef,
      0,
    );
  } catch {
    return null;
  }
  try {
    const boxes = partBoxes(snapped, childDef);
    if (!Array.isArray(boxes) || !boxes.length) return null;
  } catch {
    return null;
  }
  return snapped;
}

/**
 * 对粗筛锚点用探针逐组验证：探针候选在固定基准视角整机比较，任一独立组回退/裁切即否决该探针。
 * 锚点支持 = 各探针变体中最大的独立支持组数（且无回退/裁切）。
 */
/**
 * 探针几何粗筛：把探针单独（不含余下整机）投影并与照片多出前景重叠计数。
 * 若完全不与任何照片多出前景重叠，则不可能产生 gained 像素（缺件只会来自这些像素），可安全跳过整机试算。
 */
function probeOverlapTotal(engine, probePart, probeId, analyses) {
  let wt = null;
  if (engine.kind === 'fine') {
    try {
      wt = engine.provider.worldTrianglesFor(probePart);
    } catch {
      wt = null;
    }
    if (!wt || !wt.triangles) return 0;
  }
  let overlap = 0;
  for (let vi = 0; vi < engine.views.length; vi += 1) {
    const view = engine.views[vi];
    const ana = analyses[vi];
    if (!view || view.ok !== true || !ana || ana.missingPixels === 0) continue;
    let raster;
    try {
      raster = engine.kind === 'fine'
        ? rasterizeFineView([{ id: probeId, triangles: wt.triangles }], view.ctx.baselineFrame, { allowExpand: true })
        : projectVisibleOwnersWithFrame({ parts: [probePart] }, engine.catalog, view.ctx.baselineFrame, { allowExpand: true });
    } catch {
      continue;
    }
    if (!raster || raster.degenerate === true) continue;
    const warped = warpFineRaster(raster, view.ctx.warpStep, view.ctx.w, view.ctx.h);
    const mm = ana.missingMask;
    const pm = warped.mask;
    for (let i = 0; i < mm.length; i += 1) if (mm[i] === 1 && pm[i] === 1) overlap += 1;
  }
  return overlap;
}

function probeAnchors(engine, candidates, model, modelInfo, catalog, catalogMap, analyses, th, sink) {
  const info = {
    candidates: candidates.length,
    considered: 0,
    trials: 0,
    omittedCandidates: 0,
    truncated: false,
  };
  const anchors = [];
  if (!candidates.length || !engine || !engine.views || !engine.views.length) return { anchors, info };

  const probeId = makeProbeId(modelInfo);
  const designs = buildProbeVariants(catalogMap, th);
  if (!designs.length) return { anchors, info };
  const totalGroups = new Set(
    engine.views.filter((v) => v && v.ok === true && Number.isInteger(v.independenceGroup))
      .map((v) => v.independenceGroup),
  ).size;
  const maxCandidates = Math.min(candidates.length, th.maxAnchorCandidates);
  if (candidates.length > maxCandidates) {
    info.omittedCandidates = candidates.length - maxCandidates;
    info.truncated = true;
  }

  for (let ci = 0; ci < maxCandidates; ci += 1) {
    if (info.trials >= th.maxAnchorProbeTrials) {
      info.omittedCandidates += maxCandidates - ci;
      info.truncated = true;
      break;
    }
    const anchor = candidates[ci];
    info.considered += 1;
    let best = null;
    let anyUsableProbe = false;
    for (const design of designs) {
      if (info.trials >= th.maxAnchorProbeTrials) {
        info.truncated = true;
        break;
      }
      const probePart = buildProbePart(anchor, design, modelInfo, catalogMap, probeId);
      if (!probePart) continue;
      anyUsableProbe = true;
      if (probeOverlapTotal(engine, probePart, probeId, analyses) <= 0) continue;
      info.trials += 1;

      let candidate;
      if (engine.kind === 'fine') {
        let wt;
        try {
          wt = engine.provider.worldTrianglesFor(probePart);
        } catch {
          wt = null;
        }
        if (!wt || !wt.triangles) continue;
        candidate = { kind: 'fine', items: [...engine.items, { id: probeId, triangles: wt.triangles }] };
      } else {
        candidate = { kind: 'box', model: { ...model, parts: [...model.parts, probePart] } };
      }
      const { rows } = evaluateCandidateOnEngine(engine, candidate, th);
      const comp = summarizeComparison(`probe:${anchor.parentId}:${anchor.stud}`, {}, rows, th, false);
      // 回退/裁切/不可用冲突一票否决该探针设计。
      if (comp.regressViews > 0 || comp.clippedViews > 0) continue;
      if (comp.supportViews > 0 && (!best || comp.supportViews > best.support
        || (comp.supportViews === best.support && comp.netPixels > best.netPixels))) {
        best = { support: comp.supportViews, netPixels: comp.netPixels };
      }
      if (best && best.support >= totalGroups && totalGroups > 0) break;
    }
    if (anyUsableProbe && best && best.support > 0) {
      anchors.push({
        parentId: anchor.parentId,
        stud: anchor.stud,
        support: best.support,
        netPixels: round2(best.netPixels),
      });
    }
  }
  return { anchors, info };
}

/**
 * 强嫌疑件的真实重拼锚点：`snap.on` 父件 + 非 `under` 的合法凸点下标。
 * 只从真实 `partConnectors(parent).studs` 校验索引存在，不发明凸点。
 */
function collectReassemblyAnchors(suspects, modelInfo, catalogMap) {
  const out = [];
  for (const s of suspects) {
    const part = modelInfo.partsById.get(s.partId);
    if (!part || !isPlainObject(part.snap)) continue;
    const snap = part.snap;
    if (typeof snap.on !== 'string' || !snap.on || snap.on === s.partId) continue;
    if (snap.under === true) continue;
    const parent = modelInfo.partsById.get(snap.on);
    if (!parent) continue;
    const pDef = catalogMap.get(String(parent.part ?? ''));
    if (!pDef || pDef.occupies === false) continue;
    let conn;
    try {
      conn = partConnectors(parent, pDef);
    } catch {
      continue;
    }
    const studs = Array.isArray(conn.studs) ? conn.studs : [];
    const studIdx = snap.stud === undefined ? 0 : snap.stud;
    if (!Number.isInteger(studIdx) || studIdx < 0 || studIdx >= studs.length) continue;
    out.push({ parentId: snap.on, stud: studIdx, support: s.support, netPixels: 0 });
  }
  return out;
}

/* ───────────────────────── Adjacent rebuild groups ───────────────────────── */

function boxesTouch(boxesA, boxesB, eps = 1e-6) {
  if (!Array.isArray(boxesA) || !Array.isArray(boxesB)) return false;
  for (const a of boxesA) {
    for (const b of boxesB) {
      if (a.x0 <= b.x1 + eps && b.x0 <= a.x1 + eps
        && a.y0 <= b.y1 + eps && b.y0 <= a.y1 + eps
        && a.z0 <= b.z1 + eps && b.z0 <= a.z1 + eps) return true;
    }
  }
  return false;
}

/**
 * 相邻待重拼组合：强嫌疑件各自单件组；彼此相邻（真实连接器接触或世界实体盒贴合）
 * 的强嫌疑件二元组。按支持度/像素/ID 稳定排序并去重。
 */
function buildGroups(suspects, model, modelInfo, catalog, catalogMap, th) {
  const info = { candidates: 0, omitted: 0, truncated: false };
  if (!Array.isArray(suspects) || !suspects.length) return { groups: [], info };
  const capped = suspects.slice(0, th.maxSuspectsForGroups);
  const boxesById = new Map();
  for (const s of capped) {
    const part = modelInfo.partsById.get(s.partId);
    const def = part ? catalogMap.get(String(part.part ?? '')) : null;
    if (!part || !def) {
      boxesById.set(s.partId, null);
      continue;
    }
    try {
      boxesById.set(s.partId, partBoxes(part, def));
    } catch {
      boxesById.set(s.partId, null);
    }
  }
  const neighborIdsBySuspect = new Map();
  const neighborsCatalog = isPlainObject(catalog) && isPlainObject(catalog.parts)
    ? catalog
    : { parts: Object.fromEntries(catalogMap) };
  for (const s of capped) {
    try {
      const res = directNeighbors(model, neighborsCatalog, s.partId);
      neighborIdsBySuspect.set(s.partId, new Set(Array.isArray(res.ids) ? res.ids : []));
    } catch {
      neighborIdsBySuspect.set(s.partId, new Set());
    }
  }
  const areAdjacent = (a, b) => {
    if (neighborIdsBySuspect.get(a)?.has(b) || neighborIdsBySuspect.get(b)?.has(a)) return true;
    return boxesTouch(boxesById.get(a), boxesById.get(b));
  };

  const raw = [];
  for (const s of capped) raw.push({ ids: [s.partId], support: s.support, pixels: s.pixels });
  for (let i = 0; i < capped.length; i += 1) {
    for (let j = i + 1; j < capped.length; j += 1) {
      if (!areAdjacent(capped[i].partId, capped[j].partId)) continue;
      const ids = [capped[i].partId, capped[j].partId].sort(byString);
      raw.push({
        ids,
        support: capped[i].support + capped[j].support,
        pixels: capped[i].pixels + capped[j].pixels,
      });
    }
  }
  raw.sort((a, b) => (b.support - a.support) || (b.pixels - a.pixels)
    || (a.ids.length - b.ids.length)
    || byString(a.ids.join('\u0000'), b.ids.join('\u0000')));
  const seen = new Set();
  const groups = [];
  for (const row of raw) {
    const key = row.ids.join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push(row.ids);
  }
  info.candidates = groups.length;
  const cap = th.maxGroups;
  if (groups.length > cap) {
    info.omitted = groups.length - cap;
    info.truncated = true;
    groups.length = cap;
  }
  if (suspects.length > capped.length) {
    // 进入两两组合的强嫌疑件被截断：只影响“额外相邻组合”，单件组仍全部覆盖。
    info.truncated = true;
  }
  return { groups, info };
}

/* ───────────────────────── locateStructure ───────────────────────── */

function locateStats(extra = {}) {
  return {
    contexts: 0,
    usableViews: 0,
    unusableViews: 0,
    independentViewGroups: 0,
    duplicateShaViews: 0,
    truncated: false,
    engine: 'none',
    fineGeometryAvailable: false,
    fineBaseline: { explainsAllSilhouettes: false, reasonCodes: [] },
    residual: {
      missingComponents: 0,
      missingPixels: 0,
      surplusComponents: 0,
      surplusPixels: 0,
      tiedSurplusPixels: 0,
      noisePixels: 0,
    },
    suspects: 0,
    anchors: 0,
    groups: 0,
    omitted: { anchorCandidates: 0, probeTrials: 0, anchors: 0, removeIds: 0, groups: 0 },
    ...extra,
  };
}

function locateFailure(sink, th, statsExtra = {}) {
  return {
    format: STRUCTURE_EVIDENCE_FORMAT,
    version: STRUCTURE_EVIDENCE_VERSION,
    ok: false,
    errors: sink.errors,
    warnings: sink.warnings,
    hints: emptyHints(),
    reasons: ['invalid-input'],
    truncated: statsExtra.truncated === true,
    stats: locateStats({ truncated: statsExtra.truncated === true, ...statsExtra }),
    applied: 0,
    identityAccepted: false,
    limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
  };
}

/**
 * 多视角结构线索定位（只读、同步、确定性、资源有界）。
 *
 * @param {object} model 基线模型（只读）
 * @param {object} catalog 目录 `{ parts }` 或件号表（只读）
 * @param {Array<{frame:object, registration:object}>} contexts 已登记上下文
 * @param {{truncated?:boolean}} [options]
 * @returns {{format:string, version:string, ok:boolean,
 *   errors:Array<{code:string,msg:string}>, warnings:Array<{code:string,msg:string}>,
 *   hints:{anchors:Array<{parentId:string,stud:number,support:number}>, removeIds:string[], groups:string[][]},
 *   reasons:string[], truncated:boolean, stats:object, applied:0, identityAccepted:false, limitations:string[]}}
 */
export function locateStructure(model, catalog, contexts, options = {}) {
  const sink = createIssueSink();
  const th = STRUCTURE_EVIDENCE_THRESHOLDS;

  if (options !== undefined && options !== null && !isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
  }
  const opts = isPlainObject(options) ? options : {};
  if (opts.truncated !== undefined && typeof opts.truncated !== 'boolean') {
    sink.error('invalid-options', 'options.truncated 必须是布尔值');
  }
  const inputTruncated = opts.truncated === true;

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
    return locateFailure(sink, th, { truncated: inputTruncated });
  }
  const modelInfo = validateModel(model, catalogMap, sink);
  if (sink.errors.length > 0 || !modelInfo.valid) {
    return locateFailure(sink, th, { truncated: inputTruncated });
  }

  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  if (sink.errors.length > 0) {
    return locateFailure(sink, th, { truncated: inputTruncated });
  }
  const prepared = ctxResult.prepared;
  const usable = prepared.filter((c) => c.usable === true);
  const unusable = prepared.filter((c) => c.usable !== true);
  const independentGroups = ctxResult.independentViewGroups ?? 0;

  const baseStats = {
    contexts: prepared.length,
    usableViews: usable.length,
    unusableViews: unusable.length,
    independentViewGroups: independentGroups,
    duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
    truncated: inputTruncated,
  };

  if (usable.length === 0) {
    sink.warn('no-usable-views', '没有可用于结构证据定位的已配准视角');
    return {
      format: STRUCTURE_EVIDENCE_FORMAT,
      version: STRUCTURE_EVIDENCE_VERSION,
      ok: true,
      errors: sink.errors,
      warnings: sink.warnings,
      hints: emptyHints(),
      reasons: ['no-usable-views'],
      truncated: inputTruncated,
      stats: locateStats({ ...baseStats, engine: 'none' }),
      applied: 0,
      identityAccepted: false,
      limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
    };
  }
  if (independentGroups < th.minIndependentGroups) {
    sink.warn('insufficient-independent-views', `独立有效视角仅 ${independentGroups} 个，不足 ${th.minIndependentGroups} 个：锚点/嫌疑最多为单组证据，不产生强嫌疑或多组支持`);
  }

  // ① 真实精细轮廓：先看基线是否已充分解释全部照片（方盒近似假残余不得误报）。
  let verify = null;
  try {
    verify = verifySelectionGeometry(model, catalog, usable);
  } catch {
    verify = null;
  }
  const fineBaseline = {
    explainsAllSilhouettes: !!(verify && verify.available === true && verify.explainsAllSilhouettes === true),
    reasonCodes: Array.isArray(verify?.reasonCodes) ? verify.reasonCodes.slice(0, 12) : ['fine-check-unavailable'],
  };

  if (fineBaseline.explainsAllSilhouettes) {
    sink.warn('fine-baseline-explains-all', '真实精细轮廓已充分解释全部照片：方盒近似残余不作为结构证据');
    return {
      format: STRUCTURE_EVIDENCE_FORMAT,
      version: STRUCTURE_EVIDENCE_VERSION,
      ok: true,
      errors: sink.errors,
      warnings: sink.warnings,
      hints: emptyHints(),
      reasons: ['fine-baseline-explains-all'],
      truncated: inputTruncated,
      stats: locateStats({ ...baseStats, engine: 'fine', fineGeometryAvailable: true, fineBaseline }),
      applied: 0,
      identityAccepted: false,
      limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
    };
  }

  // ② 选引擎：优先真实精细三角面；精细不可用（缺 DAT / 不支持姿态 / 预算）或方盒基线更贴合照片时退回方盒参考。
  const boxErrTotal = usable.reduce((sum, c) => sum + (c.baseErrIn || 0) + (c.baseOffCanvasPhoto || 0), 0);
  const chosen = buildEngineForEvidence(model, catalog, catalogMap, usable, th);
  const engine = chosen.engine;
  const engineKind = chosen.engineKind;
  if (!chosen.fineAvailable) {
    sink.warn('fine-geometry-unavailable', `真实精细轮廓不可用（${chosen.reason || 'unavailable'}）：退回方盒参考，缺证据不产生唯一推荐`);
  } else if (engineKind === 'box') {
    sink.warn('box-engine-selected', `精细轮廓已可用（误差 ${chosen.fineErr}）但方盒基线更贴合照片（误差 ${chosen.boxErr}，${chosen.reason}）：按方盒基准对照`);
  }

  const analyses = analyzeEngineViews(engine, th);
  const residual = {
    missingComponents: 0,
    missingPixels: 0,
    surplusComponents: 0,
    surplusPixels: 0,
    tiedSurplusPixels: 0,
    noisePixels: 0,
  };
  for (const ana of analyses) {
    if (!ana) continue;
    residual.missingComponents += ana.missingComponents;
    residual.missingPixels += ana.missingPixels;
    residual.surplusComponents += ana.surplusComponents;
    residual.surplusPixels += ana.surplusPixels;
    residual.tiedSurplusPixels += ana.tiedSurplusPixels;
    residual.noisePixels += ana.missingNoisePixels + ana.surplusNoisePixels;
  }

  const reasons = [];
  let truncated = inputTruncated;
  const omitted = { anchorCandidates: 0, probeTrials: 0, anchors: 0, removeIds: 0, groups: 0 };

  // ③ 模型多出前景 → 多余/错误件嫌疑（至少两个独立支持组才进入 removeIds）。
  const allSuspects = collectSurplusSuspects(engine, analyses, th);
  const strongSuspects = allSuspects.filter((s) => s.support >= th.minIndependentGroups);
  let removeIds = strongSuspects.slice(0, th.maxRemoveIds).map((s) => s.partId);
  if (strongSuspects.length > removeIds.length) {
    omitted.removeIds = strongSuspects.length - removeIds.length;
    truncated = true;
    sink.warn('remove-ids-truncated', `多余/错误件嫌疑 ${strongSuspects.length} 个，超过上限 ${th.maxRemoveIds}，仅保留前 ${removeIds.length} 个`);
  }

  // ④ 照片多出前景 → 缺件候选锚点（探针验证） + 强嫌疑件的重拼锚点。
  const anchorCandidates = collectAnchorCandidates(engine, analyses, model, catalogMap, th);
  const probed = probeAnchors(engine, anchorCandidates, model, modelInfo, catalog, catalogMap, analyses, th, sink);
  omitted.anchorCandidates = probed.info.omittedCandidates;
  omitted.probeTrials = probed.info.truncated && probed.info.trials >= th.maxAnchorProbeTrials ? 1 : 0;
  if (probed.info.truncated) {
    truncated = true;
    sink.warn('anchor-search-truncated', `锚点粗筛/探针预算触发截断（候选 ${probed.info.candidates}，已考虑 ${probed.info.considered}，试算 ${probed.info.trials}）：仅保留已验证锚点`);
  }
  const reassembly = collectReassemblyAnchors(strongSuspects, modelInfo, catalogMap);

  const anchorMap = new Map();
  for (const a of [...probed.anchors, ...reassembly]) {
    const key = `${a.parentId}\u0000${a.stud}`;
    const prev = anchorMap.get(key);
    if (!prev) anchorMap.set(key, { ...a });
    else {
      prev.support = Math.max(prev.support, a.support);
      prev.netPixels = Math.max(prev.netPixels || 0, a.netPixels || 0);
    }
  }
  const allAnchors = [...anchorMap.values()].sort((a, b) => (b.support - a.support)
    || ((b.netPixels || 0) - (a.netPixels || 0))
    || byString(a.parentId, b.parentId) || (a.stud - b.stud));
  let anchorsOut = allAnchors.slice(0, th.maxAnchors);
  if (allAnchors.length > anchorsOut.length) {
    omitted.anchors = allAnchors.length - anchorsOut.length;
    truncated = true;
    sink.warn('anchors-truncated', `锚点 ${allAnchors.length} 个，超过上限 ${th.maxAnchors}，仅保留支持数最高的前 ${anchorsOut.length} 个`);
  }
  anchorsOut = anchorsOut.map((a) => ({ parentId: a.parentId, stud: a.stud, support: a.support }));

  // ⑤ 相邻待重拼组：仅在强嫌疑件存在时构造。
  const grouping = buildGroups(strongSuspects, model, modelInfo, catalog, catalogMap, th);
  if (grouping.info.truncated) {
    truncated = true;
    omitted.groups = grouping.info.omitted;
    sink.warn('groups-truncated', '相邻重拼组合候选超过上限或嫌疑件覆盖被截断：仅保留排序靠前的组合');
  }

  if (engineKind === 'box' && !chosen.fineAvailable) addIssueCode(reasons, 'fine-geometry-unavailable');
  if (engineKind === 'box' && chosen.fineAvailable) addIssueCode(reasons, 'box-engine-selected');
  if (boxErrTotal === 0) addIssueCode(reasons, 'box-baseline-explains-all');
  if (independentGroups < th.minIndependentGroups) addIssueCode(reasons, 'insufficient-independent-views');
  if (inputTruncated) addIssueCode(reasons, 'input-truncated');
  if (truncated && !inputTruncated) addIssueCode(reasons, 'evidence-truncated');
  if (anchorsOut.length || removeIds.length || grouping.groups.length) addIssueCode(reasons, 'structure-evidence-found');
  else addIssueCode(reasons, 'no-structure-evidence');

  return {
    format: STRUCTURE_EVIDENCE_FORMAT,
    version: STRUCTURE_EVIDENCE_VERSION,
    ok: true,
    errors: sink.errors,
    warnings: sink.warnings,
    hints: { anchors: anchorsOut, removeIds, groups: grouping.groups },
    reasons,
    truncated,
    stats: locateStats({
      ...baseStats,
      truncated,
      engine: engineKind,
      fineGeometryAvailable: chosen.fineAvailable,
      fineBaseline,
      residual,
      suspects: strongSuspects.length,
      anchors: anchorsOut.length,
      groups: grouping.groups.length,
      anchorCandidates: anchorCandidates.length,
      probeTrials: probed.info.trials,
      omitted,
    }),
    applied: 0,
    identityAccepted: false,
    limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
  };
}

/* ───────────────────────── Hypothesis validation (rankStructure) ───────────────────────── */

function partGeometrySignature(part, def) {
  if (!isPlainObject(part) || !def) return null;
  let boxes;
  try {
    boxes = partBoxes(part, def);
  } catch {
    return null;
  }
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const rows = boxes.map((b) => [
    round6(b.x0), round6(b.x1), round6(b.y0), round6(b.y1), round6(b.z0), round6(b.z1),
  ]);
  rows.sort((a, b) => {
    for (let i = 0; i < 6; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  });
  return `${part.rot ?? 0}|${part.up ?? '+y'}|${rows.map((r) => r.join(',')).join(';')}`;
}

function resolveRecomputeCatalog(catalog, catalogMap) {
  if (isPlainObject(catalog) && isPlainObject(catalog.parts)) return catalog;
  const parts = {};
  for (const [k, v] of catalogMap) parts[k] = v;
  return { ...(isPlainObject(catalog) ? catalog : {}), parts };
}

function buildBaselineRecompute(model, recomputeCatalog, catalogMap) {
  try {
    const recomp = recompute(clone(model), recomputeCatalog);
    if (!recomp || !Array.isArray(recomp.parts)) return { ok: false, reason: 'recompute-invalid' };
    // 基线自身必须 recompute 稳定（逐件实体盒/位姿一致），否则跳过候选重放一致性校验。
    const byId = new Map(recomp.parts.filter((p) => isPlainObject(p) && typeof p.id === 'string').map((p) => [p.id, p]));
    for (const bp of model.parts) {
      const rp = byId.get(bp.id);
      if (!rp) return { ok: false, reason: 'baseline-recompute-missing-part' };
      const def = catalogMap.get(String(bp.part ?? ''));
      if (!def || def.occupies === false) continue;
      if (partGeometrySignature(bp, def) !== partGeometrySignature(rp, def)) {
        return { ok: false, reason: 'baseline-recompute-drift' };
      }
    }
    return { ok: true, recomp };
  } catch (err) {
    return { ok: false, reason: err?.code || 'recompute-failed' };
  }
}

function snapShapeValid(snap) {
  if (snap === undefined || snap === null) return true;
  if (!isPlainObject(snap)) return false;
  const allowed = new Set(['on', 'stud', 'receptor', 'under', 'along', 'rot', 'up']);
  for (const key of Object.keys(snap)) if (!allowed.has(key)) return false;
  if (snap.stud !== undefined && (!Number.isInteger(snap.stud) || snap.stud < 0)) return false;
  if (snap.receptor !== undefined && (!Number.isInteger(snap.receptor) || snap.receptor < 0)) return false;
  if (snap.under !== undefined && typeof snap.under !== 'boolean') return false;
  if (snap.along !== undefined && !isFiniteNum(snap.along)) return false;
  if (snap.rot !== undefined && !VALID_ROTS.has(snap.rot)) return false;
  if (snap.up !== undefined && !VALID_UPS.has(snap.up)) return false;
  return true;
}

function validateAddedPartFields(ap, idx, hId, catalogMap, sink) {
  const bad = (code, msg) => {
    sink.error(code, `假设 ${hId} 的 addParts[${idx}] ${msg}`);
    return false;
  };
  if (!isPlainObject(ap)) return bad('hypothesis-invalid-add-part', '必须是完整零件对象');
  if (typeof ap.id !== 'string' || !ap.id.trim()) return bad('hypothesis-invalid-add-part', '缺少非空字符串 id');
  if (ap.id !== ap.id.trim()) return bad('hypothesis-invalid-add-part', 'id 不得含首尾空白');
  if (typeof ap.part !== 'string' || !ap.part.trim()) return bad('hypothesis-invalid-part', '缺少合法件号 part');
  const def = catalogMap.get(ap.part);
  if (!def) return bad('hypothesis-unknown-part', `的件号 ${ap.part} 不在目录中`);
  if (def.occupies === false) return bad('hypothesis-invalid-geometry', `的件号 ${ap.part} 不占实体空间`);
  if (!Array.isArray(ap.at) || ap.at.length !== 3 || !ap.at.every(isFiniteNum)) {
    return bad('hypothesis-invalid-pose', '的 at 必须是 3 个有限数字');
  }
  const rot = ap.rot ?? 0;
  if (!VALID_ROTS.has(rot)) return bad('hypothesis-invalid-pose', '的 rot 非法（要求 0/90/180/270）');
  const up = ap.up ?? '+y';
  if (!VALID_UPS.has(up)) return bad('hypothesis-invalid-pose', '的 up 非法');
  if (ap.snot !== undefined && ap.snot !== null && (!isFiniteNum(ap.snot) || ap.snot < 0)) {
    return bad('hypothesis-invalid-pose', '的 snot 非法');
  }
  if (ap.color !== undefined && ap.color !== null
    && typeof ap.color !== 'string' && typeof ap.color !== 'number') {
    return bad('hypothesis-invalid-color', '的 color 类型非法');
  }
  if (!snapShapeValid(ap.snap)) return bad('hypothesis-invalid-snap', '的 snap 字段非法');
  let boxes;
  try {
    boxes = partBoxes(ap, def);
  } catch (err) {
    return bad('hypothesis-invalid-geometry', `无法生成实体盒: ${err?.message ?? 'schema error'}`);
  }
  if (!Array.isArray(boxes) || !boxes.length) return bad('hypothesis-invalid-geometry', '生成了空实体盒');
  return true;
}

/**
 * 校验一个结构假设并回放候选模型（基线克隆 → 删除 → 按序 append → recompute 一致性校验）。
 * 任何结构问题都写入 sink.errors 并返回 null（整次调用失败关闭）。
 */
function validateStructureHypothesis(h, hIdx, model, modelInfo, catalogMap, th, sink, seenIds, catalogs) {
  if (!isPlainObject(h)) {
    sink.error('malformed-hypothesis', `hypotheses[${hIdx}] 必须是对象`);
    return null;
  }
  const rawId = typeof h.id === 'string' ? h.id.trim() : '';
  if (!rawId) {
    sink.error('hypothesis-invalid-id', `hypotheses[${hIdx}] 缺少非空字符串 id`);
    return null;
  }
  if (h.id !== rawId) {
    sink.error('hypothesis-invalid-id', `假设 id ${JSON.stringify(h.id)} 含首尾空白`);
    return null;
  }
  if (seenIds.has(rawId)) {
    sink.error('hypothesis-duplicate-id', `存在重复的假设 id: ${rawId}`);
    return null;
  }
  seenIds.add(rawId);

  if (h.kind !== undefined && !['add', 'remove', 'rebuild'].includes(h.kind)) {
    sink.error('hypothesis-invalid-kind', `假设 ${rawId} 的 kind 必须是 add/remove/rebuild`);
    return null;
  }

  const rawRemove = h.removeIds === undefined ? [] : h.removeIds;
  if (!Array.isArray(rawRemove)) {
    sink.error('hypothesis-invalid-remove-ids', `假设 ${rawId} 的 removeIds 必须是字符串数组`);
    return null;
  }
  const removeIds = [];
  const removeSet = new Set();
  for (const v of rawRemove) {
    if (typeof v !== 'string' || !v.trim() || v !== v.trim()) {
      sink.error('hypothesis-invalid-remove-ids', `假设 ${rawId} 的 removeIds 含非法实例 id`);
      return null;
    }
    if (removeSet.has(v)) {
      sink.error('hypothesis-duplicate-remove-id', `假设 ${rawId} 的 removeIds 重复: ${v}`);
      return null;
    }
    if (!modelInfo.partsById.has(v)) {
      sink.error('hypothesis-unknown-remove-id', `假设 ${rawId} 试图移除不存在的实例 ${v}`);
      return null;
    }
    removeSet.add(v);
    removeIds.push(v);
  }

  const rawAdd = h.addParts === undefined ? [] : h.addParts;
  if (!Array.isArray(rawAdd)) {
    sink.error('hypothesis-invalid-add-parts', `假设 ${rawId} 的 addParts 必须是数组`);
    return null;
  }
  if (removeIds.length === 0 && rawAdd.length === 0) {
    sink.error('hypothesis-no-op', `假设 ${rawId} 没有任何 removeIds 或 addParts 改动`);
    return null;
  }
  if (removeIds.length + rawAdd.length > th.maxChangesPerHypothesis) {
    sink.error('hypothesis-too-many-changes', `假设 ${rawId} 的改动用例数 ${removeIds.length + rawAdd.length} 超出上限 ${th.maxChangesPerHypothesis}`);
    return null;
  }

  const keptIds = new Set(modelInfo.partsById.keys());
  for (const rid of removeIds) keptIds.delete(rid);
  const addIds = new Set();
  for (let ai = 0; ai < rawAdd.length; ai += 1) {
    const ap = rawAdd[ai];
    if (!validateAddedPartFields(ap, ai, rawId, catalogMap, sink)) return null;
    if (keptIds.has(ap.id) || addIds.has(ap.id)) {
      sink.error('hypothesis-duplicate-part-id', `假设 ${rawId} 的 addParts[${ai}] 与已有/重复实例 id 冲突: ${ap.id}`);
      return null;
    }
    addIds.add(ap.id);
  }

  const keptParts = [];
  for (const p of model.parts) if (!removeSet.has(p.id)) keptParts.push(p);
  const candidateParts = [...keptParts, ...rawAdd];
  let candidateModel = { ...model, parts: candidateParts };

  // 候选整机结构校验（复用生产 validateModel；错误转入本次失败关闭）。
  const localSink = createIssueSink();
  const candInfo = validateModel(candidateModel, catalogMap, localSink);
  if (!candInfo.valid || localSink.errors.length > 0) {
    const first = localSink.errors[0] || { code: 'invalid-candidate-model', msg: '候选模型结构非法' };
    sink.error('hypothesis-invalid-candidate', `假设 ${rawId} 回放后的候选模型结构非法（${first.code}: ${first.msg}）`);
    return null;
  }

  // 新增实例的 snap 引用必须指向候选模型里的其它实例；索引值域已由 snapShapeValid 检查。
  const candidateIds = new Set(candidateParts.map((p) => p.id));
  for (const ap of rawAdd) {
    if (isPlainObject(ap.snap) && ap.snap.on !== undefined && ap.snap.on !== null) {
      if (typeof ap.snap.on !== 'string' || !candidateIds.has(ap.snap.on) || ap.snap.on === ap.id) {
        sink.error('hypothesis-invalid-snap', `假设 ${rawId} 的 addParts 实例 ${ap.id} 的 snap.on 必须引用候选模型中的其它实例`);
        return null;
      }
    }
  }

  // 回放：与 A 同口径 —— 基线克隆删除 removeIds → 按序 append addParts → 生产 recompute。
  // recompute 成功时以重放结果作为“增删后完整模型”（新件/被替换件的最终位姿由真实扣合重算）；
  // 非改动基线实例必须保持几何不变（防重放漂移）。基线自身 recompute 不稳定时跳过重放并保守用给定对象。
  if (catalogs.baselineRecompute.ok) {
    let recomp;
    try {
      recomp = recompute(clone(candidateModel), catalogs.recomputeCatalog);
    } catch (err) {
      sink.error('hypothesis-recompute-failed', `假设 ${rawId} 装配重放失败: ${err?.code || err?.message || 'error'}`);
      return null;
    }
    const recSink = createIssueSink();
    const recInfo = validateModel(recomp, catalogMap, recSink);
    if (!recInfo.valid || recSink.errors.length > 0) {
      const first = recSink.errors[0] || { code: 'invalid-replayed-model', msg: '重放模型结构非法' };
      sink.error('hypothesis-invalid-candidate', `假设 ${rawId} 装配重放后的候选模型结构非法（${first.code}: ${first.msg}）`);
      return null;
    }
    const recompById = new Map((recomp.parts || [])
      .filter((p) => isPlainObject(p) && typeof p.id === 'string').map((p) => [p.id, p]));
    for (const bp of keptParts) {
      const rp = recompById.get(bp.id);
      if (!rp) {
        sink.error('hypothesis-recompute-failed', `假设 ${rawId} 装配重放后缺少非改动实例 ${bp.id}`);
        return null;
      }
      const def = catalogMap.get(String(bp.part ?? ''));
      if (!def || def.occupies === false) continue;
      if (partGeometrySignature(bp, def) !== partGeometrySignature(rp, def)) {
        sink.error('hypothesis-recompute-drift', `假设 ${rawId} 的非改动实例 ${bp.id} 经真实装配重放后位姿/几何漂移`);
        return null;
      }
    }
    candidateModel = recomp;
  }

  return {
    id: rawId,
    kind: typeof h.kind === 'string' ? h.kind : null,
    removeIds,
    removeSet,
    addParts: rawAdd,
    addIds,
    candidateModel,
    candidateIds,
  };
}

/* ───────────────────────── rankStructure helpers ───────────────────────── */

function scoreOfComp(comp) {
  const NET_CAP = 5_000_000;
  const netCapped = Math.max(-NET_CAP, Math.min(NET_CAP, comp.netPixels));
  let score;
  if (comp.verdict === 'improved') {
    score = 1e9 + comp.supportViews * 1e7 + netCapped;
  } else if (comp.verdict === 'regressed' || comp.regressViews > 0) {
    score = -1e9 - comp.regressViews * 1e7 + Math.min(0, netCapped);
  } else {
    score = comp.supportViews * 1e7 - comp.regressViews * 1e7 + netCapped;
  }
  return Number.isFinite(round2(score)) ? round2(score) : 0;
}

/** 从 summarizeComparison 的 clean views 重建逐独立组支持/回退与组内平均 delta。 */
function analyzeCompGroups(comp) {
  const groups = new Map();
  for (const v of comp.views || []) {
    const gid = v.independenceGroup;
    if (!Number.isInteger(gid)) continue;
    let g = groups.get(gid);
    if (!g) {
      g = [];
      groups.set(gid, g);
    }
    g.push(v);
  }
  const supportGroups = new Set();
  const regressGroups = new Set();
  const groupDeltas = new Map();
  const viewsByGroup = new Map();
  let clippedAny = false;
  let unusableAny = false;
  for (const [gid, vals] of groups) {
    viewsByGroup.set(gid, vals);
    let anyRegress = false;
    let anySupport = false;
    for (const v of vals) {
      if (v.verdict === 'regression') anyRegress = true;
      if (v.verdict === 'support') anySupport = true;
      if (v.clipped === true) clippedAny = true;
      if (v.verdict === 'unusable') unusableAny = true;
    }
    if (anyRegress) regressGroups.add(gid);
    else if (anySupport) supportGroups.add(gid);

    let delta;
    if (anyRegress) {
      const regs = vals.filter((v) => v.verdict === 'regression');
      let worst = regs[0];
      for (const v of regs) if (v.netPixels < worst.netPixels) worst = v;
      delta = worst.beforeError - worst.afterError;
    } else {
      let pool = vals.filter((v) => v.verdict !== 'unusable');
      if (!pool.length) pool = vals;
      let b = 0;
      let a = 0;
      for (const v of pool) {
        b += v.beforeError;
        a += v.afterError;
      }
      delta = b / pool.length - a / pool.length;
    }
    groupDeltas.set(gid, round2(delta));
  }
  return { groups, supportGroups, regressGroups, groupDeltas, viewsByGroup, clippedAny, unusableAny };
}

function compactView(v) {
  return {
    photoId: v.photoId,
    independenceGroup: v.independenceGroup,
    verdict: v.verdict,
    beforeError: v.beforeError,
    afterError: v.afterError,
    netPixels: v.netPixels,
    gainedPixels: v.gainedPixels,
    lostPixels: v.lostPixels,
    changedPixels: v.changedPixels,
    uncertaintyPixels: v.uncertaintyPixels,
    clipped: v.clipped === true,
    reasons: Array.isArray(v.reasons) ? v.reasons.slice(0, 6) : [],
  };
}

function rankStats(extra = {}) {
  return {
    contexts: 0,
    usableViews: 0,
    unusableViews: 0,
    independentViewGroups: 0,
    duplicateShaViews: 0,
    truncated: false,
    engine: 'none',
    fineGeometryAvailable: false,
    hypotheses: 0,
    hypothesesEvaluated: 0,
    hypothesesSkipped: 0,
    improved: 0,
    regressed: 0,
    inconclusive: 0,
    ...extra,
  };
}

function rankFailure(sink, th, inputTruncated, rawCount = 0, extra = {}) {
  return {
    format: STRUCTURE_EVIDENCE_FORMAT,
    version: STRUCTURE_EVIDENCE_VERSION,
    ok: false,
    errors: sink.errors,
    warnings: sink.warnings,
    decision: 'insufficient',
    bestId: null,
    ranked: [],
    reasons: ['invalid-input'],
    truncated: inputTruncated,
    stats: rankStats({ truncated: inputTruncated, hypotheses: rawCount, ...extra }),
    applied: 0,
    identityAccepted: false,
    limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
  };
}


/**
 * 对已严格物理校验的结构候选（增删后完整模型）做固定机位多视角几何复核与排序。
 *
 * @param {object} model 基线模型（只读）
 * @param {object} catalog 目录（只读）
 * @param {Array<{frame:object, registration:object}>} contexts 已登记上下文（只读）
 * @param {Array<{id:string, kind?:string, removeIds?:string[], addParts?:object[]}>} hypotheses
 * @param {{truncated?:boolean}} [options]
 * @returns {{format:string, version:string, ok:boolean,
 *   errors:Array<{code:string,msg:string}>, warnings:Array<{code:string,msg:string}>,
 *   decision:'review-candidate'|'ambiguous'|'insufficient'|'keep', bestId:string|null,
 *   ranked:Array<object>, reasons:string[], truncated:boolean, stats:object,
 *   applied:0, identityAccepted:false, limitations:string[]}}
 */
export function rankStructure(model, catalog, contexts, hypotheses, options = {}) {
  const sink = createIssueSink();
  const th = STRUCTURE_EVIDENCE_THRESHOLDS;

  if (options !== undefined && options !== null && !isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
  }
  const opts = isPlainObject(options) ? options : {};
  if (opts.truncated !== undefined && typeof opts.truncated !== 'boolean') {
    sink.error('invalid-options', 'options.truncated 必须是布尔值');
  }
  const inputTruncated = opts.truncated === true;

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
    return rankFailure(sink, th, inputTruncated, Array.isArray(hypotheses) ? hypotheses.length : 0);
  }
  const modelInfo = validateModel(model, catalogMap, sink);

  const rawHypotheses = Array.isArray(hypotheses) ? hypotheses : null;
  if (!rawHypotheses) sink.error('invalid-hypotheses', 'hypotheses 必须是数组');
  else if (rawHypotheses.length > th.maxHypotheses) {
    sink.error('hypothesis-budget-exceeded', `hypotheses 数量 ${rawHypotheses.length} 超出上限 ${th.maxHypotheses}`);
  }
  if (sink.errors.length > 0 || !modelInfo.valid) {
    return rankFailure(sink, th, inputTruncated, rawHypotheses ? rawHypotheses.length : 0);
  }

  const recomputeCatalog = resolveRecomputeCatalog(catalog, catalogMap);
  const catalogs = {
    recomputeCatalog,
    baselineRecompute: buildBaselineRecompute(model, recomputeCatalog, catalogMap),
  };
  if (!catalogs.baselineRecompute.ok) {
    sink.warn('baseline-recompute-unavailable', `基线 recompute 校验不可用（${catalogs.baselineRecompute.reason}）：跳过候选位姿重放一致性校验`);
  }

  const seenIds = new Set();
  const parsed = [];
  for (let i = 0; i < rawHypotheses.length; i += 1) {
    const p = validateStructureHypothesis(
      rawHypotheses[i], i, model, modelInfo, catalogMap, th, sink, seenIds, catalogs,
    );
    if (p) parsed.push(p);
  }
  if (sink.errors.length > 0) {
    return rankFailure(sink, th, inputTruncated, rawHypotheses.length);
  }

  // 固定基准相机上下文（Phase 35 配准 provenance 与独立视角组全部复用既有实现）。
  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  if (sink.errors.length > 0) {
    return rankFailure(sink, th, inputTruncated, rawHypotheses.length);
  }
  const prepared = ctxResult.prepared;
  const usable = prepared.filter((c) => c.usable === true);
  const unusable = prepared.filter((c) => c.usable !== true);
  const independentGroups = ctxResult.independentViewGroups ?? 0;
  const baseStats = {
    contexts: prepared.length,
    usableViews: usable.length,
    unusableViews: unusable.length,
    independentViewGroups: independentGroups,
    duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
  };

  if (usable.length === 0) {
    sink.warn('no-usable-views', '没有可用于结构候选复核的已配准视角');
  } else if (independentGroups < th.minIndependentGroups) {
    sink.warn('insufficient-independent-views', `独立有效视角仅 ${independentGroups} 个，不足 ${th.minIndependentGroups} 个，无法建立多视角结构结论`);
  }

  if (parsed.length === 0) {
    return {
      format: STRUCTURE_EVIDENCE_FORMAT,
      version: STRUCTURE_EVIDENCE_VERSION,
      ok: true,
      errors: sink.errors,
      warnings: sink.warnings,
      decision: 'insufficient',
      bestId: null,
      ranked: [],
      reasons: ['no-hypotheses'],
      truncated: inputTruncated,
      stats: rankStats({ ...baseStats, truncated: inputTruncated, engine: 'none', fineGeometryAvailable: false }),
      applied: 0,
      identityAccepted: false,
      limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
    };
  }

  // 引擎：优先真实精细轮廓；精细不可用（或方盒基线更贴合照片）时退回方盒参考。
  let chosen;
  if (usable.length) {
    chosen = buildEngineForEvidence(model, catalog, catalogMap, usable, th);
  } else {
    chosen = {
      engine: buildBoxEngine(model, catalog, catalogMap, usable),
      engineKind: 'box',
      fineAvailable: false,
      boxErr: 0,
      fineErr: null,
      reason: 'no-usable-views',
    };
  }
  const engine = chosen.engine;
  const engineKind = chosen.engineKind;
  const fineAvailable = chosen.fineAvailable === true;
  if (!fineAvailable) {
    sink.warn('fine-geometry-unavailable', `真实精细轮廓不可用（${chosen.reason || 'unavailable'}）：只输出方盒参考排名，决策强制保守`);
  } else if (engineKind === 'box') {
    sink.warn('box-engine-selected', `精细轮廓已可用（误差 ${chosen.fineErr}）但方盒基线更贴合照片（误差 ${chosen.boxErr}，${chosen.reason}）：按方盒基准对照`);
  }

  // 中性组逐像素等价证明：每次 rankStructure 调用创建私有同进程跟踪器，按视角存储真实候选
  // warped mask 的 Uint8Array 等价类（44E `createMaskEquivTracker` 口径）。仅方盒引擎和无精细
  // 投影时无跟踪器 → 不可能获得 classId → 中性组一律不豁免。locateStructure 探针不建跟踪器。
  const maskEquivTracker = engineKind === 'fine' ? createMaskEquivTracker(engine.views.length) : null;

  // 逐候选评估。
  const makeSkippedEvaluation = (h, failReason) => {
    const comp = {
      trialId: h.id,
      hypothesisId: h.id,
      verdict: 'inconclusive',
      supportViews: 0,
      regressViews: 0,
      rawSupportViews: 0,
      rawRegressViews: 0,
      independentViews: 0,
      usableViews: 0,
      unusableViews: prepared.length,
      clippedViews: 0,
      beforeError: 0,
      afterError: 0,
      netPixels: 0,
      changedPixels: 0,
      uncertaintyPixels: 0,
      identityAccepted: false,
      reasons: ['candidate-geometry-unavailable', failReason],
      views: [],
    };
    return {
      id: h.id,
      hypothesis: h,
      skipped: true,
      skipReason: failReason,
      comp,
      groupsInfo: analyzeCompGroups(comp),
      maskHashes: [],
      photoHashById: new Map(),
      fineProof: false,
      proofByPhotoId: new Map(),
      geometrySignature: `skipped:${h.id}:${failReason}`,
      evidenceSignature: `skipped:${h.id}:${failReason}`,
    };
  };
  const evaluations = [];
  let candidateSkipped = 0;
  let budgetTruncated = false;
  const skipped = [];
  for (const h of parsed) {
    let candidate;
    if (engineKind === 'fine') {
      const items = [];
      let triangles = 0;
      let failReason = null;
      for (const p of h.candidateModel.parts) {
        const def = catalogMap.get(String(p.part ?? ''));
        if (!def || def.occupies === false) continue;
        let tris = null;
        if (!h.addIds.has(p.id) && engine.itemById.has(p.id)) {
          tris = engine.itemById.get(p.id).triangles;
        } else {
          let wt;
          try {
            wt = engine.provider.worldTrianglesFor(p);
          } catch {
            wt = null;
          }
          if (!wt || !wt.triangles) {
            failReason = `candidate-fine-geometry-${(wt && wt.reason) || 'unavailable'}`;
            break;
          }
          tris = wt.triangles;
        }
        items.push({ id: p.id, triangles: tris });
        triangles += tris.length / 9;
        if (triangles > th.maxTrianglesPerModel) {
          failReason = 'candidate-triangles-budget-exceeded';
          break;
        }
      }
      if (!failReason && !items.length) failReason = 'empty-candidate-model';
      if (failReason) {
        candidateSkipped += 1;
        skipped.push({ id: h.id, reason: failReason });
        sink.warn('candidate-geometry-unavailable', `假设 ${h.id} 的精细几何不可用（${failReason}），已跳过该候选`, { trialId: h.id });
        if (failReason === 'candidate-triangles-budget-exceeded') budgetTruncated = true;
        // 跳过候选仍留一条零票占位行，保证 ranked 覆盖全部输入候选（C 协议要求非截断全覆盖）。
        evaluations.push(makeSkippedEvaluation(h, failReason));
        continue;
      }
      candidate = { kind: 'fine', items };
    } else {
      candidate = { kind: 'box', model: h.candidateModel };
    }

    const { rows, maskHashes, masks } = evaluateCandidateOnEngine(engine, candidate, th, engineKind === 'fine');
    for (const ctx of unusable) {
      rows.push(makeUnusableRow(ctx, null, ctx.unusableReasons && ctx.unusableReasons.length ? ctx.unusableReasons : ['unusable-view']));
    }
    const comp = summarizeComparison(h.id, { hypothesisId: h.id }, rows, th, false);
    const groupsInfo = analyzeCompGroups(comp);
    const photoHashById = new Map();
    for (let vi = 0; vi < engine.views.length; vi += 1) {
      const view = engine.views[vi];
      if (view && view.ctx && typeof view.ctx.photoId === 'string' && maskHashes[vi] != null) {
        photoHashById.set(view.ctx.photoId, maskHashes[vi]);
      }
    }
    // 在掩膜释放前按视角记录等价类：仅真实精细投影、合法独立组、support、未裁切/退化且
    // 跟踪器返回正整数的视角才可参与中性组豁免；超内存/无效掩膜返回 -1，保守不可豁免。
    // 该掩膜由 warpFineRaster 每次新建且此后不再被修改/复用，跟踪器按字节比较存储的引用稳定。
    const proofByPhotoId = new Map();
    if (maskEquivTracker) {
      for (let vi = 0; vi < engine.views.length; vi += 1) {
        const view = engine.views[vi];
        const row = rows[vi];
        if (!view || view.ok !== true || !row) continue;
        if (typeof row.photoId !== 'string' || !Number.isInteger(row.independenceGroup)) continue;
        if (row.verdict !== 'support' || row.clipped === true || row.degenerate === true) continue;
        const mask = masks ? masks[vi] : null;
        if (!(mask instanceof Uint8Array)) continue;
        const classId = maskEquivTracker.record(vi, mask);
        if (!Number.isInteger(classId) || classId < 1) continue;
        proofByPhotoId.set(row.photoId, Object.freeze({
          photoId: row.photoId,
          group: row.independenceGroup,
          classId,
        }));
      }
    }
    evaluations.push({
      id: h.id,
      hypothesis: h,
      comp,
      groupsInfo,
      maskHashes,
      photoHashById,
      fineProof: engineKind === 'fine',
      proofByPhotoId,
      geometrySignature: JSON.stringify(maskHashes),
      evidenceSignature: JSON.stringify([
        comp.verdict,
        comp.supportViews,
        comp.regressViews,
        comp.netPixels,
        comp.views.map((v) => [
          v.photoId, v.independenceGroup, v.verdict, v.netPixels,
          v.gainedPixels, v.lostPixels, v.changedPixels,
        ]),
      ]),
    });
  }

  // 与基线同形（候选轮廓与基线轮廓一致）与候选之间不可区分标注。
  const baselineMaskHashKey = JSON.stringify(engine.views.map((v) => {
    if (!v || v.ok !== true) return null;
    return maskSignature(v.mask);
  }));
  const peers = evaluations.map(() => new Set());
  const indistinguishableReasons = evaluations.map(() => []);
  for (let i = 0; i < evaluations.length; i += 1) {
    for (let j = i + 1; j < evaluations.length; j += 1) {
      const a = evaluations[i];
      const b = evaluations[j];
      const sameGeometry = a.geometrySignature === b.geometrySignature;
      const sameEvidence = a.evidenceSignature === b.evidenceSignature;
      if (!sameGeometry && !sameEvidence) continue;
      const reason = sameGeometry ? 'indistinguishable-geometry' : 'indistinguishable-evidence';
      peers[i].add(b.id);
      peers[j].add(a.id);
      uniquePush(indistinguishableReasons[i], reason);
      uniquePush(indistinguishableReasons[j], reason);
    }
  }

  const improvedEvals = evaluations.filter((e) => e.comp.verdict === 'improved');
  const nearTieIds = new Set();
  for (let i = 0; i < improvedEvals.length; i += 1) {
    for (let j = i + 1; j < improvedEvals.length; j += 1) {
      const a = improvedEvals[i];
      const b = improvedEvals[j];
      if (a.comp.supportViews !== b.comp.supportViews) continue;
      if (Math.abs(a.comp.netPixels - b.comp.netPixels) < th.minUniqueNetPixelsMargin) {
        nearTieIds.add(a.id);
        nearTieIds.add(b.id);
      }
    }
  }

  const availableEngineViews = engine.views.filter((v) => v && v.ok === true).length;
  const isBaselineIndistinguishable = (e) => availableEngineViews > 0
    && e.comp.clippedViews === 0
    && e.geometrySignature === baselineMaskHashKey;

  const skill = (e) => {
    const reasons = [];
    for (const r of e.comp.reasons) uniquePush(reasons, r);
    for (const r of [...indistinguishableReasons[evaluations.indexOf(e)]].sort(byString)) uniquePush(reasons, r);
    if (isBaselineIndistinguishable(e)) {
      uniquePush(reasons, 'indistinguishable-from-baseline');
    }
    if (nearTieIds.has(e.id)) uniquePush(reasons, 'near-tie');
    if (inputTruncated && e.comp.verdict === 'improved') uniquePush(reasons, 'truncated-pruning');
    return reasons;
  };

  const rankedRows = evaluations.map((e) => {
    const idx = evaluations.indexOf(e);
    const peerList = [...peers[idx]].sort(byString);
    return {
      id: e.id,
      kind: e.hypothesis.kind,
      score: scoreOfComp(e.comp),
      support: e.comp.supportViews,
      regress: e.comp.regressViews,
      netPixels: e.comp.netPixels,
      verdict: e.comp.verdict,
      changedPixels: e.comp.changedPixels,
      beforeError: e.comp.beforeError,
      afterError: e.comp.afterError,
      supportGroups: [...e.groupsInfo.supportGroups].sort((a, b) => a - b),
      regressGroups: [...e.groupsInfo.regressGroups].sort((a, b) => a - b),
      reasons: skill(e),
      ...(isBaselineIndistinguishable(e) ? { indistinguishableFromBaseline: true } : {}),
      ...(peerList.length ? { indistinguishableWith: peerList } : {}),
      ...(e.skipped ? { skipped: true, skipReason: e.skipReason } : {}),
      views: e.comp.views.map(compactView),
    };
  });
  rankedRows.sort((a, b) => (b.score - a.score) || byString(a.id, b.id));

  const improvedCount = improvedEvals.length;
  const regressedCount = evaluations.filter((e) => e.comp.verdict === 'regressed').length;
  const inconclusiveCount = evaluations.length - improvedCount - regressedCount;
  const baseOut = {
    ...baseStats,
    engine: engineKind,
    fineGeometryAvailable: fineAvailable,
    hypotheses: rawHypotheses.length,
    hypothesesEvaluated: evaluations.length - candidateSkipped,
    hypothesesSkipped: candidateSkipped,
    improved: improvedCount,
    regressed: regressedCount,
    inconclusive: inconclusiveCount - candidateSkipped,
    skipped,
    truncated: inputTruncated || budgetTruncated,
  };
  const buildResult = (decision, bestId, reasons, truncatedFlag) => ({
    format: STRUCTURE_EVIDENCE_FORMAT,
    version: STRUCTURE_EVIDENCE_VERSION,
    ok: true,
    errors: sink.errors,
    warnings: sink.warnings,
    decision,
    bestId,
    ranked: rankedRows,
    reasons,
    truncated: truncatedFlag,
    stats: rankStats({ ...baseOut, truncated: truncatedFlag }),
    applied: 0,
    identityAccepted: false,
    limitations: [...STRUCTURE_EVIDENCE_LIMITATIONS],
  });

  if (usable.length === 0) {
    return buildResult('insufficient', null, ['no-usable-views'], inputTruncated || budgetTruncated);
  }
  if (independentGroups < th.minIndependentGroups) {
    return buildResult('insufficient', null, ['insufficient-independent-views'], inputTruncated || budgetTruncated);
  }
  if (!fineAvailable) {
    // 缺真实精细轮廓证据：只给方盒参考，绝不声称唯一。
    const reasons = ['fine-geometry-unavailable'];
    if (improvedCount > 0) addIssueCode(reasons, 'box-only-reference');
    return buildResult('insufficient', null, reasons, inputTruncated || budgetTruncated);
  }
  if (candidateSkipped > 0) {
    const reasons = ['candidate-geometry-unavailable'];
    if (improvedCount > 0) addIssueCode(reasons, 'incomplete-candidate-set');
    return buildResult(evaluations.length - candidateSkipped === 0 ? 'insufficient' : 'ambiguous', null, reasons, inputTruncated || budgetTruncated);
  }

  if (improvedCount === 0) {
    if (regressedCount === evaluations.length && evaluations.length > 0) {
      return buildResult('keep', null, ['all-hypotheses-regressed'], inputTruncated || budgetTruncated);
    }
    const reasonSet = new Set();
    for (const e of evaluations) for (const r of e.comp.reasons) reasonSet.add(r);
    const hasPeer = evaluations.some((e, idx) => peers[idx].size > 0);
    const hasPartialSupport = evaluations.some((e) => e.comp.supportViews > 0);
    if (hasPeer) {
      reasonSet.add('indistinguishable-candidates');
      return buildResult('ambiguous', null, [...reasonSet].sort(byString), inputTruncated || budgetTruncated);
    }
    if (hasPartialSupport) reasonSet.add('partial-support');
    if (regressedCount > 0 && regressedCount < evaluations.length) reasonSet.add('mixed-regression-and-inconclusive');
    if (reasonSet.size === 0) reasonSet.add('no-improved-hypothesis');
    return buildResult('insufficient', null, [...reasonSet].sort(byString), inputTruncated || budgetTruncated);
  }

  if (inputTruncated || budgetTruncated) {
    return buildResult('ambiguous', null, ['truncated-pruning'], true);
  }

  const disqualified = (info, comp) => comp.verdict !== 'improved'
    || comp.regressViews > 0
    || comp.clippedViews > 0
    || info.supportGroups.size < th.minSupportGroups;

  // 44E 同口径的“逐像素全等中性组”（fail-closed）：仅当本次真实精细投影（engineKind==='fine'）
  // 在双方该组每个视角都由私有同进程跟踪器给出**相同正整数 classId**（真实 warped Uint8Array
  // 逐字节全等，掩膜引用由本次调用独占且未被复用污染）、同组同图、该组逐视角 verdict=support、
  // 未裁切、无回退、逐视角 delta/误差完全相等时才不否决也不计区分票（该组不可能是回退组）。
  // 摘要只作预筛/保守否决；方盒引擎、被跳过候选、无证明、超内存、JSON 伪造字段一律不豁免。
  const neutralEquivalentGroup = (a, b, gid) => {
    if (engineKind !== 'fine' || !fineAvailable || !maskEquivTracker) return false;
    if (a.fineProof !== true || b.fineProof !== true) return false;
    const aViews = a.groupsInfo.viewsByGroup.get(gid) || [];
    const bViews = b.groupsInfo.viewsByGroup.get(gid) || [];
    if (aViews.length === 0 || aViews.length !== bViews.length) return false;
    const bByPhotoId = new Map();
    for (const vb of bViews) {
      if (!vb || typeof vb.photoId !== 'string' || bByPhotoId.has(vb.photoId)) return false;
      bByPhotoId.set(vb.photoId, vb);
    }
    for (const va of aViews) {
      if (!va || typeof va.photoId !== 'string') return false;
      const vb = bByPhotoId.get(va.photoId);
      if (!vb) return false;
      if (va.independenceGroup !== gid || vb.independenceGroup !== gid) return false;
      if (va.verdict !== 'support' || vb.verdict !== 'support') return false;
      if (va.clipped === true || vb.clipped === true) return false;
      if (!isFiniteNum(va.netPixels) || !isFiniteNum(vb.netPixels) || va.netPixels !== vb.netPixels) return false;
      if (va.beforeError !== vb.beforeError || va.afterError !== vb.afterError) return false;
      // 摘要只作预筛：不等直接不豁免（相等不能单独作为证明）。
      const ha = a.photoHashById.get(va.photoId);
      const hb = b.photoHashById.get(vb.photoId);
      if (!ha || ha !== hb) return false;
      const pa = a.proofByPhotoId.get(va.photoId);
      const pb = b.proofByPhotoId.get(vb.photoId);
      if (!pa || !pb) return false;
      if (pa.photoId !== va.photoId || pb.photoId !== vb.photoId) return false;
      if (pa.group !== gid || pb.group !== gid) return false;
      if (!Number.isInteger(pa.classId) || pa.classId < 1) return false;
      if (pa.classId !== pb.classId) return false;
    }
    return true;
  };

  const dominates = (a, b) => {
    if (a.id === b.id) return false;
    if (disqualified(a.groupsInfo, a.comp)) return false;
    for (const gid of b.groupsInfo.supportGroups) {
      if (!a.groupsInfo.supportGroups.has(gid)) return false;
    }
    let discriminative = 0;
    for (const gid of a.groupsInfo.supportGroups) {
      const aD = a.groupsInfo.groupDeltas.get(gid);
      const bD = b.groupsInfo.groupDeltas.get(gid);
      if (!isFiniteNum(aD) || !isFiniteNum(bD)) continue;
      const bViews = b.groupsInfo.viewsByGroup.get(gid) || [];
      if (bViews.some((v) => v.verdict === 'unusable')) continue;
      const margin = aD - bD;
      if (margin >= th.minGroupDeltaMargin) discriminative += 1;
      if (b.groupsInfo.supportGroups.has(gid) && margin < th.minGroupDeltaMargin) {
        if (!(margin === 0 && neutralEquivalentGroup(a, b, gid))) return false;
      }
    }
    if (discriminative < th.minDiscriminativeGroups) return false;
    if (a.comp.netPixels - b.comp.netPixels < th.minTotalDeltaMargin) return false;
    return true;
  };

  const dominators = improvedEvals.filter((a) => evaluations.every((b) => a === b || dominates(a, b)));
  let winner = dominators.length === 1 ? dominators[0] : null;
  if (winner) {
    const winnerIdx = evaluations.indexOf(winner);
    if (peers[winnerIdx].size > 0 || nearTieIds.has(winner.id)) winner = null;
  }

  if (winner) {
    return buildResult('review-candidate', winner.id, ['unique-review-candidate'], inputTruncated || budgetTruncated);
  }

  const ambiguousReasons = [];
  if (indistinguishableReasons.some((list) => list.length > 0)) addIssueCode(ambiguousReasons, 'indistinguishable-candidates');
  if (nearTieIds.size > 0) addIssueCode(ambiguousReasons, 'near-tie');
  addIssueCode(ambiguousReasons, 'no-unique-winner');
  return buildResult('ambiguous', null, ambiguousReasons, inputTruncated || budgetTruncated);
}

export default { locateStructure, rankStructure };
