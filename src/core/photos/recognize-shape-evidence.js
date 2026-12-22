/**
 * Phase 50A 内部：候选件号的精细三角面多视角轮廓证据（recognizePartShapes 专用）。
 *
 * 复用既有实现，不重写几何/评分：
 *   · correction-evidence.prepareContexts：固定基准相机 + registration.owners 逐像素复现 +
 *     按 SHA-256 与单位球面视向（≤20°）归并独立视角组；
 *   · fine-part-geometry.createFineGeometryProvider + fine-part-raster.rasterizeFineView /
 *     warpFineRaster / countFineOffCanvas / fineMaskBoundary：真实官方/派生 DAT 三角面。
 *
 * 判据：基线整机（同一批零件，被改实例换成候选件号、其余位姿沿用基线）在固定基准相机下投影，
 * 与照片二值前景 mask 逐像素比较。只有可唯一归属到候选实例、且不是边界不确定带的轮廓变化计票；
 * 独立组内取最差/最佳代表，重复方向绝不加票；裁剪只用于否决支持。
 *
 * 失败关闭：任何基线精细几何缺失/生成失败都整体不可用；单个候选缺 DAT/生成失败/注意预算超出
 * 只跳过该候选并计数（不能当作被排除，上层不得据此声称唯一）。
 * 不读颜色、不用件号顺序贴标签、不输出路径、不修改输入。
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
  validateModel,
} from '../repair/correction-evidence.js';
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

export const SHAPE_EVIDENCE_BUDGET = Object.freeze({
  maxParts: FINE_GEOMETRY_LIMITS.maxParts,
  maxTrianglesPerPart: FINE_GEOMETRY_LIMITS.maxTrianglesPerPart,
  maxTrianglesPerModel: FINE_GEOMETRY_LIMITS.maxTrianglesPerModel,
  maxCachedLocalParts: FINE_GEOMETRY_LIMITS.maxCachedLocalParts,
  minUsableViews: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** 与 select-review-targets 同口径：小于此像素数的误差连通块视为孤立噪点。 */
  minComponentPixels: 6,
  /** 可疑实例门槛：归属于该实例的精细基线误差像素数 / 可见比例 / 可见像素下限 / 独立组下限。 */
  suspectMinErrorPixels: 6,
  suspectMinErrorRatio: 0.02,
  suspectMinVisiblePixels: CORRECTION_EVIDENCE_THRESHOLDS.minCandidateVisiblePixels,
  minIndependentViews: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round6 = (v) => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? 0 : r; };

function inFrameError(mask, photoMask) {
  let err = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] !== photoMask[i]) err += 1;
  return err;
}

/**
 * 准备固定视角证据（基线精细光栅、照片边界、误差基线）。
 * @returns {{ok:boolean, reason?:string, errors?:Array, usableViews:Array, independentGroups:number, stats:object}}
 */
export function prepareShapeViews(model, catalog, contexts) {
  const th = {
    ...CORRECTION_EVIDENCE_THRESHOLDS,
    ...SHAPE_EVIDENCE_BUDGET,
  };
  const sink = createIssueSink();
  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) return { ok: false, reason: 'catalog-invalid', errors: [{ code: 'catalog-invalid', msg: 'catalog 缺少可用的 parts 表' }], usableViews: [], independentGroups: 0, stats: {} };
  const modelInfo = validateModel(model, catalogMap, sink);
  if (!modelInfo.valid || sink.errors.length) {
    return { ok: false, reason: 'model-invalid', errors: sink.errors.slice(), usableViews: [], independentGroups: 0, stats: {} };
  }
  if (model.parts.length > th.maxParts) {
    return { ok: false, reason: 'parts-budget-exceeded', errors: [{ code: 'parts-budget-exceeded', msg: `模型零件数 ${model.parts.length} 超出上限 ${th.maxParts}` }], usableViews: [], independentGroups: 0, stats: {} };
  }
  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) {
    return { ok: false, reason: 'unsupported-pose', errors: [{ code: 'unsupported-pose', msg: `模型含无法正确变换三角面的姿态: ${poseReasons.join(', ')}` }], usableViews: [], independentGroups: 0, stats: {} };
  }
  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  if (sink.errors.length) {
    return { ok: false, reason: 'contexts-invalid', errors: sink.errors.slice(), usableViews: [], independentGroups: 0, stats: {} };
  }
  const usableContexts = ctxResult.prepared.filter((c) => c.usable);

  const provider = createFineGeometryProvider(catalog, { limits: th });
  const baselineItems = [];
  let baselineTriangles = 0;
  for (const p of model.parts) {
    const def = catalogMap.get(String(p.part ?? ''));
    if (!def || def.occupies === false) continue;
    const w = provider.worldTrianglesFor(p);
    if (!w.triangles) {
      return { ok: false, reason: 'baseline-dat-missing', errors: [{ code: 'baseline-dat-missing', msg: `基线实例 ${p.id} 的三角面不可用（${w.reason}）` }], usableViews: [], independentGroups: 0, stats: {} };
    }
    baselineItems.push({ id: p.id, triangles: w.triangles });
    baselineTriangles += w.triangles.length / 9;
    if (baselineTriangles > th.maxTrianglesPerModel) {
      return { ok: false, reason: 'triangles-budget-exceeded', errors: [{ code: 'triangles-budget-exceeded', msg: `基线三角面总数超出上限 ${th.maxTrianglesPerModel}` }], usableViews: [], independentGroups: 0, stats: {} };
    }
  }

  const views = usableContexts.map((ctx) => {
    const raster = rasterizeFineView(baselineItems, ctx.baselineFrame, { allowExpand: true });
    const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
    const baseOff = countFineOffCanvas(raster, ctx.warpStep, ctx.w, ctx.h);
    return {
      ctx,
      baseRaster: raster,
      baseWarped: warped,
      baseOff,
      baseErrIn: inFrameError(warped.mask, ctx.photoMask),
      photoBoundary: fineMaskBoundary(ctx.photoMask, ctx.w, ctx.h),
      baseBoundary: fineMaskBoundary(warped.mask, ctx.w, ctx.h),
    };
  });

  return {
    ok: true,
    catalogMap,
    provider,
    th,
    baseItems: baselineItems,
    views,
    independentGroups: ctxResult.independentViewGroups ?? 0,
    stats: {
      contexts: Array.isArray(contexts) ? contexts.length : 0,
      usableViews: views.length,
      independentGroups: ctxResult.independentViewGroups ?? 0,
    },
  };
}

/**
 * 精细基线误差归因（类似 select-review-targets.analyzeView，但基线为真实 DAT 三角面）：
 *   · photo-extra（照片前景多出、基线缺失）：按 8 邻域邻接的基线唯一归属像素归因；
 *     邻接多实例时归给边界接触像素最多的那个邻接实例；接触数并列、邻接并列(-2) 或无邻接 -> 未归属；
 *   · model-extra（基线前景多出、照片缺失）：直接看该像素 base owner；并列 -2 丢弃；
 *   · 小于 minComponentPixels 的误差连通块视为孤立噪点，不计入。
 * 返回每个可疑实例的归因统计（归属像素数、可见像素数、独立组数、误差方向）。
 * 只用于「谁可疑」筛选，不做判定；判定仍由 evaluateCandidateShape 完成。
 */
export function attributeFineBaselineError(prep) {
  const th = prep.th;
  const perPart = new Map();
  let noisePixels = 0;
  let ambiguousPixels = 0;
  let tiedPixels = 0;
  for (const view of prep.views) {
    const { ctx, baseWarped } = view;
    const { w, h, photoMask, photoFgPixels } = ctx;
    const n = w * h;
    const baseMask = baseWarped.mask;
    const baseOwners = baseWarped.owners;
    const ids = Array.isArray(ctx.baseIds) ? ctx.baseIds : [];
    const group = Number.isInteger(ctx.independenceGroup) ? ctx.independenceGroup : null;

    // 8 邻域连通块：分别处理 photo-extra 与 model-extra 的误差，小连通块计噪点。
    const spread = (errMask) => {
      const seen = new Uint8Array(n);
      const stack = new Int32Array(n);
      const out = [];
      let small = 0;
      let smallPx = 0;
      for (let s = 0; s < n; s += 1) {
        if (errMask[s] !== 1 || seen[s] === 1) continue;
        let sp = 0;
        stack[sp++] = s;
        seen[s] = 1;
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
              if (errMask[q] === 1 && seen[q] === 0) { seen[q] = 1; stack[sp++] = q; }
            }
          }
        }
        if (pixels.length >= th.minComponentPixels) out.push(pixels);
        else { small += 1; smallPx += pixels.length; }
      }
      return { components: out, small, smallPx };
    };

    const photoExtra = new Uint8Array(n);
    const modelExtra = new Uint8Array(n);
    for (let p = 0; p < n; p += 1) {
      const bm = baseMask[p];
      const pm = photoMask[p];
      if (bm === 0 && pm === 1) photoExtra[p] = 1;
      else if (bm === 1 && pm === 0) modelExtra[p] = 1;
    }
    const pe = spread(photoExtra);
    noisePixels += pe.smallPx;
    const me = spread(modelExtra);
    noisePixels += me.smallPx;

    // model-extra：直接按 base owner 归因（唯一归属）；并列丢弃。
    const direct = new Map();
    for (const pixels of me.components) {
      for (const p of pixels) {
        const o = baseOwners[p];
        if (o === -2) { tiedPixels += 1; continue; }
        if (o >= 0 && o < ids.length) direct.set(o, (direct.get(o) || 0) + 1);
        else ambiguousPixels += 1;
      }
    }
    // photo-extra：按邻接的基线唯一归属像素归因。
    // 邻接多实例时，只归给边界接触最多的那个邻接实例（共享边缘通常属于真正变化的一方）；
    // 邻接次数并列或邻接并列(-2)/无 = 未归属。
    const missing = new Map();
    for (const pixels of pe.components) {
      const ownerHits = new Map();
      let tie = 0;
      for (const p of pixels) {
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
            if (baseMask[q] !== 1) continue;
            const o = baseOwners[q];
            if (o === -2) tie += 1;
            else if (o >= 0 && o < ids.length) ownerHits.set(o, (ownerHits.get(o) || 0) + 1);
          }
        }
      }
      if (tie > 0 || ownerHits.size === 0) { ambiguousPixels += pixels.length; continue; }
      let bestIdx = -1;
      let bestHits = -1;
      let bestTie = false;
      for (const [idx, hits] of ownerHits) {
        if (hits > bestHits) { bestHits = hits; bestIdx = idx; bestTie = false; }
        else if (hits === bestHits) bestTie = true;
      }
      if (bestTie) { ambiguousPixels += pixels.length; continue; }
      missing.set(bestIdx, (missing.get(bestIdx) || 0) + pixels.length);
    }

    const accumulate = (idx, pixels) => {
      if (!Number.isInteger(idx) || idx < 0 || idx >= ids.length || pixels <= 0) return;
      const partId = ids[idx];
      if (typeof partId !== 'string' || !partId) return;
      let row = perPart.get(partId);
      if (!row) { row = { partId, pixels: 0, visible: 0, groups: new Set(), photoExtraPixels: 0, modelExtraPixels: 0 }; perPart.set(partId, row); }
      row.pixels += pixels;
      if (group !== null) row.groups.add(group);
    };
    for (const [idx, pixels] of direct) { accumulate(idx, pixels); const row = perPart.get(ids[idx]); if (row) row.modelExtraPixels += pixels; }
    for (const [idx, pixels] of missing) { accumulate(idx, pixels); const row = perPart.get(ids[idx]); if (row) row.photoExtraPixels += pixels; }
    // 可见像素按实例计数（基线精细唯一归属）。
    const visCount = new Int32Array(ids.length);
    for (let p = 0; p < n; p += 1) {
      const o = baseOwners[p];
      if (o >= 0 && o < ids.length) visCount[o] += 1;
    }
    for (let idx = 0; idx < ids.length; idx += 1) {
      const partId = ids[idx];
      if (typeof partId !== 'string' || !partId) continue;
      if (!perPart.has(partId)) perPart.set(partId, { partId, pixels: 0, visible: 0, groups: new Set() });
      // visible 每视图取最大值（同一实例不同视图取最大可见像素，避免重复视图重复累加）。
      const row = perPart.get(partId);
      row.visible = Math.max(row.visible, visCount[idx]);
    }
    void photoFgPixels;
  }
  const suspects = [];
  for (const row of perPart.values()) {
    const ratio = row.visible > 0 ? row.pixels / row.visible : 0;
    if (row.pixels >= th.suspectMinErrorPixels
      && row.visible >= th.suspectMinVisiblePixels
      && ratio >= th.suspectMinErrorRatio
      && row.groups.size >= th.minIndependentViews) {
      const direction = row.photoExtraPixels >= row.modelExtraPixels ? 'photo-extra' : 'model-extra';
      suspects.push({ partId: row.partId, pixels: row.pixels, visible: row.visible, ratio, groups: row.groups.size, direction });
    }
  }
  suspects.sort((a, b) => (b.pixels - a.pixels) || (b.groups - a.groups) || (a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0));
  return { suspects, noisePixels, ambiguousPixels, tiedPixels };
}

export { inFrameError };

/**
 * 单个候选件号在全部可用视角上的轮廓证据（独立组去重）。
 * @param {object} prep prepareShapeViews 的结果
 * @param {object} target 基线实例对象（只读）
 * @param {string} partNo 候选件号
 * @param {object} [injected] 仅测试用：{ providerOverride } 不是公共接口
 * @returns {{ok:boolean, reason:string|null, supportGroups:number, regressGroups:number,
 *   neutralGroups:number, noisyGroups:number, netPixels:number, gainedPixels:number,
 *   lostPixels:number, changedPixels:number}}
 */
export function evaluateCandidateShape(prep, target, partNo) {
  if (!prep || prep.ok !== true || !isObj(target) || typeof partNo !== 'string' || !partNo) {
    return { ok: false, reason: 'invalid-input', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  const th = prep.th;
  const def = prep.catalogMap.get(partNo);
  if (!def || def.occupies === false) {
    return { ok: false, reason: 'candidate-not-occupying-or-unknown', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  const candPart = { ...target, part: partNo };
  const w = prep.provider.worldTrianglesFor(candPart);
  if (!w.triangles) {
    return { ok: false, reason: `candidate-dat-unavailable:${w.reason || 'unknown'}`, supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  if (w.triangles.length / 9 > th.maxTrianglesPerPart) {
    return { ok: false, reason: 'candidate-triangles-budget-exceeded', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  // 基线 items 在 prepare 阶段已确认存在，这里重建一次替换目标实例（其他实例三角面沿用同一 provider 缓存）。
  // targetIdx = target 在 model.parts 过滤后 items 中的下标；直接以目标 id 定位。
  const targetId = target.id;
  // 重新生成候选整机 items：与 prepare 同序（model.parts 过滤 occupies===false）。
  // provider 仅暴露 worldTrianglesFor；这里通过 prep.baseItems 传递索引映射。
  const baseItems = prep.baseItems;
  if (!Array.isArray(baseItems)) {
    return { ok: false, reason: 'internal-missing-base-items', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  let targetIdx = -1;
  const items = [];
  for (let i = 0; i < baseItems.length; i += 1) {
    const it = baseItems[i];
    if (it.id === targetId) {
      targetIdx = i;
      items.push({ id: it.id, triangles: w.triangles });
    } else {
      items.push({ id: it.id, triangles: it.triangles });
    }
  }
  if (targetIdx < 0) {
    return { ok: false, reason: 'target-not-projected', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
  }
  const targetIdxSet = new Set([targetIdx]);

  // 按独立组聚合：每个组取最差代表（回退优先、否则支持优先），重复方向不加票。
  const groups = new Map();
  let viewIndexCounter = 0;
  for (const view of prep.views) {
    const { ctx } = view;
    const { w: width, h: height, photoMask, photoFgPixels } = ctx;
    const g = ctx.independenceGroup;
    if (g === null || g === undefined) continue;
    let candRaster;
    try {
      candRaster = rasterizeFineView(items, ctx.baselineFrame, { allowExpand: true });
    } catch {
      return { ok: false, reason: 'candidate-projection-failed', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
    }
    if (candRaster.degenerate) {
      return { ok: false, reason: 'candidate-degenerate-projection', supportGroups: 0, regressGroups: 0, neutralGroups: 0, noisyGroups: 0, netPixels: 0, gainedPixels: 0, lostPixels: 0, changedPixels: 0 };
    }
    const candWarped = warpFineRaster(candRaster, ctx.warpStep, width, height);
    const candOff = countFineOffCanvas(candRaster, ctx.warpStep, width, height, targetIdxSet);
    const extraOffCanvas = Math.max(0, candOff.offPhoto - view.baseOff.offPhoto);
    const totalCandFg = candWarped.inFrameFg + candOff.offPhoto;
    const candClippedRatio = totalCandFg > 0 ? candOff.offPhoto / totalCandFg : 0;
    const clipped = candRaster.rasterBoundsExceeded === true
      || extraOffCanvas > 0
      || (candClippedRatio > th.maxClippedRatio && candOff.offPhoto > view.baseOff.offPhoto);

    const bmArr = view.baseWarped.mask;
    const boArr = view.baseWarped.owners;
    const cmArr = candWarped.mask;
    const coArr = candWarped.owners;
    let gained = 0;
    let lost = 0;
    let unattributed = 0;
    let uncertainChanged = 0;
    let candUniqueFg = 0;
    for (let i = 0; i < width * height; i += 1) {
      const pm = photoMask[i];
      const bm = bmArr[i];
      const cm = cmArr[i];
      const bo = boArr[i];
      const co = coArr[i];
      if (bo === -2 || co === -2) { unattributed += 1; continue; }
      const coTarget = co >= 0 && targetIdxSet.has(co);
      const boTarget = bo >= 0 && targetIdxSet.has(bo);
      if (coTarget && pm === 1) candUniqueFg += 1;
      if (bm === cm) continue;
      const eBefore = bm !== pm ? 1 : 0;
      const eAfter = cm !== pm ? 1 : 0;
      const uncertain = view.photoBoundary[i] === 1 && view.baseBoundary[i] === 1;
      if (eBefore === 1 && eAfter === 0) {
        const attributable = (bm === 0 && cm === 1 && coTarget) || (bm === 1 && cm === 0 && boTarget);
        if (attributable) {
          gained += 1;
          if (uncertain) uncertainChanged += 1;
        } else if (!uncertain) {
          // 变化到唯一归属的其它实例或未归属：不计为支持，只算未归属噪声（保守）。
          unattributed += 1;
        }
      } else if (eBefore === 0 && eAfter === 1) {
        lost += 1;
        if (uncertain) uncertainChanged += 1;
      } else if (!uncertain) {
        unattributed += 1;
      }
    }
    const netPixels = gained - lost - extraOffCanvas;
    const supportFloor = Math.max(th.minSupportNetPixels, Math.ceil(photoFgPixels * th.minSupportFgRatio));
    const regressFloor = Math.max(th.minRegressNetPixels, Math.ceil(photoFgPixels * th.minRegressFgRatio));
    let verdict = 'neutral';
    if (clipped) {
      const loss = -netPixels;
      if (loss >= regressFloor) verdict = 'regress';
    } else if (gained === 0 && lost === 0) {
      verdict = 'neutral';
    } else if (netPixels < 0) {
      if (-netPixels >= regressFloor) verdict = 'regress';
    } else if (netPixels > 0) {
      const changed = gained + lost;
      if (candUniqueFg < th.minCandidateVisiblePixels) verdict = 'regress';
      else if (netPixels >= supportFloor && netPixels > uncertainChanged
        && changed > 0 && gained / changed >= th.minSupportGainRatio) verdict = 'support';
    }
    const entry = { verdict, netPixels, gained, lost, viewIndex: viewIndexCounter++ };
    const prev = groups.get(g);
    if (!prev) groups.set(g, entry);
    else {
      // 组内取最差代表：回退 > 中性 > 支持（防止同方向重复帧只保留有利证据）。
      // 并列时按固定视角顺序保留先出现的代表，确定性、与输入顺序无关（prep.views 已按上下文序）。
      const rank = { regress: 3, neutral: 2, support: 1 };
      if (rank[entry.verdict] > rank[prev.verdict]) groups.set(g, entry);
    }
  }
  void viewIndexCounter;

  let supportGroups = 0;
  let regressGroups = 0;
  let neutralGroups = 0;
  let netPixels = 0;
  let gainedPixels = 0;
  let lostPixels = 0;
  for (const e of groups.values()) {
    if (e.verdict === 'support') supportGroups += 1;
    else if (e.verdict === 'regress') regressGroups += 1;
    else neutralGroups += 1;
    netPixels += e.netPixels;
    gainedPixels += e.gained;
    lostPixels += e.lost;
  }
  return {
    ok: true,
    reason: null,
    supportGroups,
    regressGroups,
    neutralGroups,
    noisyGroups: 0,
    netPixels: round6(netPixels),
    gainedPixels: round6(gainedPixels),
    lostPixels: round6(lostPixels),
    changedPixels: round6(gainedPixels + lostPixels),
  };
}
