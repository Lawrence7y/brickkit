/**
 * Phase 43C 辅助：固定基准投影下的真实精细几何可分性评分（纯同步、只读、有硬预算）。
 *
 * 与 41C 的全局平均轮廓差不同：这里只统计「领先且未决候选对」之间，目标实例
 * 唯一可见前景的差异；旁观件归属、owner 互换、-2 并列、越界裁切、太少像素一律不计。
 * 几何来自 fine-part-geometry（真实官方 DAT 三角面），投影来自 fine-part-raster，
 * 取景框来自 visibility.createBaselineProjectionFrame（整机固定基准，候选间共用）。
 *
 * 预算：零件数 / 三角面 / 候选数 / 方向数全部硬上限；超预算直接弃权，不逐视角×全件无限遍历。
 * 本文件不写盘、不联网、不输出路径/像素缓冲、不确认身份。
 */

import { createBaselineProjectionFrame, projectVisibleOwnersWithFrame } from '../repair/visibility.js';
import { createFineGeometryProvider, unsupportedPoseReasons, FINE_GEOMETRY_LIMITS } from './fine-part-geometry.js';
import { rasterizeFineView } from './fine-part-raster.js';
import {
  BASELINE_VARIANT_ID, DISAMBIGUATION_INPUT_LIMITS, isNearDirection, pairKey, viewDirection,
} from './disambiguation-view-input.js';

export const DISAMBIGUATION_VIEW_GEOMETRY_VERSION = '1.0';

/** 评分预算（不可由调用方放大）。 */
export const FINE_VIEW_LIMITS = Object.freeze({
  w: 64,
  h: 64,
  pad: 0.2,
  maxParts: 128,
  maxTrianglesPerModel: 80_000,
  maxVariants: 8,
  maxDirections: 40,
  maxPairsPerView: 6,
  minVisiblePixels: 6,
  minPairDiffPixels: 8,
  minTargetDiffPixels: 3,
  tieRatioMax: 0.35,
  scoreFocusWeight: 2,
});

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 构建每个候选变体的世界三角面（按实例缓存，避免方向×候选×零件重复变换）。
 * @returns {{available:boolean, reason:string|null, variants:object[], reasons:string[], stats:object}}
 */
export function prepareFineVariants(model, catalog, hypotheses, sink) {
  const reasons = new Set();
  const skipped = [];
  const stats = { parts: model.parts.length, baselineTriangles: 0, variants: 0, geometryReasons: [], skippedVariants: [] };
  const unsupported = unsupportedPoseReasons(model);
  for (const r of unsupported) reasons.add(r);

  // 硬预算先行：模型过大时连逐件世界变换都不启动，避免「视角×所有件」的隐式遍历。
  if (model.parts.length > FINE_VIEW_LIMITS.maxParts || model.parts.length > FINE_GEOMETRY_LIMITS.maxParts) {
    reasons.add('fine-model-parts-budget');
    stats.geometryReasons = [...reasons].sort(byString);
    return { available: false, reason: stats.geometryReasons[0], variants: [], reasons: stats.geometryReasons, stats };
  }

  const provider = createFineGeometryProvider(catalog);
  const baseWorld = new Map();
  let overflow = false;
  for (const part of model.parts) {
    const result = provider.worldTrianglesFor(part);
    if (!result.triangles) {
      reasons.add(result.reason || 'geometry-error');
      baseWorld.set(part.id, null);
    } else {
      baseWorld.set(part.id, result.triangles);
      stats.baselineTriangles += result.triangles.length / 9;
      if (stats.baselineTriangles > FINE_VIEW_LIMITS.maxTrianglesPerModel) {
        overflow = true;
        break;
      }
    }
  }
  if (overflow) reasons.add('fine-model-triangles-budget');

  if (reasons.size) {
    stats.geometryReasons = [...reasons].sort(byString);
    // 零件几何缺失/预算截断：不再逐候选展开世界三角面，直接弃权给上层降级。
    return { available: false, reason: stats.geometryReasons[0], variants: [], reasons: stats.geometryReasons, stats };
  }

  const variantDefs = [{ id: BASELINE_VARIANT_ID, world: baseWorld }];
  for (const h of hypotheses) {
    if (variantDefs.length >= FINE_VIEW_LIMITS.maxVariants) {
      sink.warn('variant-budget', `候选模型数超过预算 ${FINE_VIEW_LIMITS.maxVariants}（含基线），其余候选未参与精细几何比较`);
      break;
    }
    const world = new Map(baseWorld);
    let invalid = false;
    let skipReason = null;
    for (const change of h.changes) {
      if (!baseWorld.has(change.partId)) {
        sink.warn('variant-part-unknown', '候选新增实例不在基线模型中，未参与精细几何比较', { partId: change.partId });
        invalid = true;
        skipReason = skipReason || 'variant-part-unknown';
        continue;
      }
      const after = { ...change.after, id: change.partId };
      const result = provider.worldTrianglesFor(after);
      if (!result.triangles) {
        reasons.add(result.reason || 'geometry-error');
        skipReason = skipReason || result.reason || 'geometry-error';
        invalid = true;
      } else world.set(change.partId, result.triangles);
    }
    if (invalid) {
      // 非领先干扰项的 DAT 缺失/非法变更只跳过该变体，不掩盖已保留的领先候选。
      skipped.push({ id: h.id, reason: skipReason || 'variant-invalid' });
      sink.warn('variant-geometry-skipped', `候选 ${h.id} 的精细几何不可用（${skipReason || 'variant-invalid'}），仅跳过该变体，其他候选继续参与`);
      continue;
    }
    variantDefs.push({ id: h.id, world });
  }
  stats.variants = variantDefs.length;
  stats.skippedVariants = skipped;
  stats.geometryReasons = [...reasons].sort(byString);
  return {
    available: true,
    reason: null,
    variants: variantDefs.map((v) => ({
      id: v.id,
      items: model.parts
        .filter((p) => v.world.get(p.id) && v.world.get(p.id).length > 0)
        .map((p) => ({ id: p.id, triangles: v.world.get(p.id) })),
    })),
    reasons: stats.geometryReasons,
    stats,
  };
}

function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 已知视向（contexts + photoSet + 未消歧区域方向）排除；方向去重按单位球面 20°。 */
export function dedupeDirections(rawDirections, knownDirections, stats) {
  const kept = [];
  let knownExcluded = 0;
  let nearExcluded = 0;
  for (const raw of rawDirections) {
    if (!raw || !finiteNonNegative(raw.az) || !finiteNonNegative(raw.el)) continue;
    const direction = raw.direction || viewDirection(raw.az, raw.el);
    if (knownDirections.some((k) => isNearDirection(direction, k))) {
      knownExcluded += 1;
      continue;
    }
    if (kept.some((k) => isNearDirection(direction, k.direction))) {
      nearExcluded += 1;
      continue;
    }
    kept.push({ az: raw.az, el: raw.el, direction });
  }
  if (stats) {
    stats.knownExcluded = knownExcluded;
    stats.gridNearExcluded = nearExcluded;
  }
  return kept;
}

function targetIndices(rasters, targetIds) {
  const ids = rasters[0].ids;
  return targetIds.map((id) => {
    const index = ids.indexOf(id);
    if (index < 0) return { id, index: -1, ok: false, visible: [], tieRatios: [] };
    const front = rasters.map((r) => r.front[index] ?? 0);
    const tie = rasters.map((r) => r.tiePixels[index] ?? 0);
    const tieRatios = front.map((f, i) => (f + tie[i] > 0 ? tie[i] / (f + tie[i]) : 0));
    const ok = Math.max(...front) >= FINE_VIEW_LIMITS.minVisiblePixels
      && tieRatios.every((ratio) => ratio <= FINE_VIEW_LIMITS.tieRatioMax);
    return { id, index, ok, visible: front, tieRatios };
  });
}

/**
 * 对一组固定机位逐视角评分。只在目标实例间比较：
 *   · 旁观件（非目标）不参与；
 *   · owner 互换、旁观件归属、组内归属变化都不算差；
 *   · -2 并列像素跳过；
 *   · 单个变体越界/退化只跳过该变体，不掩盖其他变体的可分对；
 *   · 目标全不可见或并列过多时不产生可分对。
 */
export function scoreFineDirections(model, catalog, variants, targetIds, directions, focusPairs) {
  const rows = [];
  const stats = {
    attempted: 0, scored: 0, clipped: 0, rasterErrors: 0,
    variantClipped: 0, variantRasterErrors: 0, focusPairs: focusPairs.size,
  };
  const focus = focusPairs instanceof Set ? focusPairs : new Set(focusPairs);

  for (const dir of directions) {
    stats.attempted += 1;
    let frame;
    try {
      frame = createBaselineProjectionFrame(model, catalog, {
        az: dir.az, el: dir.el, w: FINE_VIEW_LIMITS.w, h: FINE_VIEW_LIMITS.h, pad: FINE_VIEW_LIMITS.pad,
      });
    } catch {
      stats.rasterErrors += 1;
      continue;
    }
    const valid = [];
    for (const variant of variants) {
      try {
        const raster = rasterizeFineView(variant.items, frame);
        if (raster.rasterBoundsExceeded || raster.degenerate) {
          stats.variantClipped += 1;
          continue; // 单个不可见/越界变体不掩盖其他变体的可分对
        }
        valid.push({ id: variant.id, raster });
      } catch {
        stats.variantRasterErrors += 1;
      }
    }
    if (valid.length < 2) continue;
    const rasters = valid.map((entry) => entry.raster);

    const targets = targetIndices(rasters, targetIds);
    const usable = targets.filter((t) => t.ok && t.index >= 0);
    const visibleTargets = targets.filter((t) => t.visible.every((v) => v >= FINE_VIEW_LIMITS.minVisiblePixels)).map((t) => t.id);
    const occludedTargets = targets.filter((t) => t.visible.every((v) => v < FINE_VIEW_LIMITS.minVisiblePixels)).map((t) => t.id);
    const pairs = [];
    for (let i = 0; i < valid.length; i++) {
      for (let j = i + 1; j < valid.length; j++) {
        const a = valid[i].raster;
        const b = valid[j].raster;
        const contributions = [];
        let diff = 0;
        for (const target of usable) {
          let targetDiff = 0;
          for (let p = 0; p < a.owners.length; p++) {
            const oa = a.owners[p];
            const ob = b.owners[p];
            if (oa === -2 || ob === -2) continue;
            // 真实外轮廓：只有「唯一可见目标」对「真空背景」才算差。
            // owner 互换、旁观件遮挡、组内归属变化都不是外轮廓变化。
            if (oa === target.index && ob === -1) targetDiff += 1;
            else if (ob === target.index && oa === -1) targetDiff += 1;
          }
          if (targetDiff > 0) contributions.push({ id: target.id, pixels: targetDiff });
          diff += targetDiff;
        }
        if (diff >= FINE_VIEW_LIMITS.minPairDiffPixels) {
          pairs.push({
            a: valid[i].id,
            b: valid[j].id,
            key: pairKey(valid[i].id, valid[j].id),
            pixels: diff,
            partIds: contributions
              .filter((c) => c.pixels >= FINE_VIEW_LIMITS.minTargetDiffPixels)
              .sort((x, y) => byString(x.id, y.id))
              .map((c) => c.id),
            focus: focus.has(pairKey(valid[i].id, valid[j].id)),
          });
        }
      }
    }
    if (!pairs.length && !occludedTargets.length) continue;

    pairs.sort((x, y) => {
      if (x.focus !== y.focus) return x.focus ? -1 : 1;
      if (x.pixels !== y.pixels) return y.pixels - x.pixels;
      return byString(x.key, y.key);
    });
    const focusPixels = pairs.filter((p) => p.focus).reduce((sum, p) => sum + p.pixels, 0);
    const otherPixels = pairs.filter((p) => !p.focus).reduce((sum, p) => sum + p.pixels, 0);
    rows.push({
      az: dir.az,
      el: dir.el,
      direction: dir.direction || viewDirection(dir.az, dir.el),
      pairs: pairs.slice(0, FINE_VIEW_LIMITS.maxPairsPerView),
      pairCount: pairs.length,
      focusPairs: pairs.filter((p) => p.focus).length,
      score: focusPixels * FINE_VIEW_LIMITS.scoreFocusWeight + otherPixels,
      visibleTargets,
      occludedTargets,
      precision: 'fine',
    });
    stats.scored += 1;
  }
  stats.clipped = stats.variantClipped;
  return { rows, stats };
}

/**
 * 无物理假设时只做遮挡/可见度核验，不声称任何候选已可区分。
 * 精细几何可用的部位用三角面；不可用部位退回 visibility 的盒投影，并显式标记 low。
 */
export function scoreVisibilityDirections(model, catalog, targetIds, directions, fineVariants) {
  const rows = [];
  const stats = { attempted: 0, fine: 0, lowPrecision: 0 };
  for (const dir of directions) {
    stats.attempted += 1;
    let frame;
    try {
      frame = createBaselineProjectionFrame(model, catalog, {
        az: dir.az, el: dir.el, w: FINE_VIEW_LIMITS.w, h: FINE_VIEW_LIMITS.h, pad: FINE_VIEW_LIMITS.pad,
      });
    } catch {
      continue;
    }
    const visible = new Set();
    const tie = new Set();
    let precision = 'fine';
    if (fineVariants && fineVariants.available && fineVariants.variants.length) {
      const usableRasters = [];
      for (const variant of fineVariants.variants) {
        try {
          const raster = rasterizeFineView(variant.items, frame);
          if (raster.rasterBoundsExceeded || raster.degenerate) continue;
          usableRasters.push(raster);
        } catch { /* 单个变体不可用不掩盖其余变体 */ }
      }
      if (!usableRasters.length) continue;
      const indices = targetIndices(usableRasters, targetIds);
      for (const t of indices) {
        if (t.index < 0) continue;
        if (t.visible.every((v) => v >= FINE_VIEW_LIMITS.minVisiblePixels)) visible.add(t.id);
        if (t.tieRatios.some((r) => r > FINE_VIEW_LIMITS.tieRatioMax)) tie.add(t.id);
      }
      stats.fine += 1;
    } else {
      precision = 'low';
      for (const id of targetIds) {
        let projection;
        try {
          projection = projectVisibleOwnersWithFrame(model, catalog, frame, { targetPartIds: [id] });
        } catch { continue; }
        const index = projection.ids.indexOf(id);
        if (index < 0) continue;
        const front = projection.front[index] ?? 0;
        const tiePixels = projection.tiePixels[index] ?? 0;
        if (front >= FINE_VIEW_LIMITS.minVisiblePixels) visible.add(id);
        if (tiePixels / Math.max(1, front + tiePixels) > FINE_VIEW_LIMITS.tieRatioMax) tie.add(id);
      }
      stats.lowPrecision += 1;
    }
    const useful = [...visible].filter((id) => !tie.has(id));
    if (!useful.length) continue;
    rows.push({
      az: dir.az,
      el: dir.el,
      direction: dir.direction || viewDirection(dir.az, dir.el),
      visibleTargets: useful.sort(byString),
      tieTargets: [...tie].sort(byString),
      score: useful.length * 100,
      precision,
    });
  }
  return { rows, stats };
}

/**
 * 固定候选网格：5 个俯仰 × 8 个方位，避开 ±90° 极点（不生成 90/-90）。
 * 球面去重在所有调用点统一执行（含 0°/360° 绕回）。
 */
export const DISAMBIGUATION_VIEW_GRID = Object.freeze(
  [0, 35, -35, 75, -75].flatMap((el) => [0, 45, 90, 135, 180, 225, 270, 315]
    .map((az) => Object.freeze({ az, el, direction: viewDirection(az, el) }))),
);
