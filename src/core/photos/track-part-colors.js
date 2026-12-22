/**
 * Phase 50B: cross-view, per-instance photo-colour tracking for *existing*
 * draft parts. Diagnostic only: never writes back, never confirms identity,
 * never uses the baseline draft colour as a recognition answer.
 *
 * Inputs are the raw fresh contexts from `loadFreshCorrectionContext`:
 * `{ frame, registration }[]`. The `registration.owners` map is reproduced
 * bit-for-bit from the fixed baseline camera by `prepareContexts`; only those
 * verified frontmost/unique owner pixels are used to follow one concrete
 * instance across independent photos.
 *
 * Decisions:
 *   review-candidate - >=2 independent view groups agree on a catalogue colour
 *                      that differs from the draft colour; candidate is that
 *                      integer LDraw colour (0 is legal).
 *   keep             - reliable evidence agrees with the draft colour, or the
 *                      part is protected/locked; candidate is always null.
 *   ambiguous        - conflicting colour votes, near-colour/exposure alias,
 *                      or other unresolvable evidence; candidate is null.
 *   insufficient     - missing/degraded images, occlusion, too few interior
 *                      pixels, single view, budget truncation; candidate null.
 *
 * Returns deterministic JSON only. No paths, images, buffers, raw contexts,
 * timestamps, truth, or identity confirmation.
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  isPlainObject,
  prepareContexts,
  resolveCatalogPartsMap,
} from '../repair/correction-evidence.js';
import {
  TRACK_COLOR_LIMITS,
  buildColorPalette,
  collectTargetSamples,
  summarizeSamples,
  evaluateViewColor,
  makeViewRow,
  snapshotProtectionReasons,
  uniqueReasons,
} from './track-color-evidence.js';

export const TRACK_PART_COLORS_FORMAT = 'brickkit-track-part-colors/1';
export const TRACK_PART_COLORS_VERSION = '1.0';

/** Fixed diagnostic budgets. `maxParts` is the caller's positive `options.maxTrials`. */
export const TRACK_PART_COLORS_LIMITS = Object.freeze({
  ...TRACK_COLOR_LIMITS,
  defaultMaxTrials: 24,
  maxDiagnosticsPerPart: 24,
});

export const TRACK_PART_COLORS_LIMITATIONS = Object.freeze([
  '只读取已登记且字节校验通过的 frame.rgba：缺图、降级帧、配准不确定或 alpha 不足的视角直接弃权，不用全图/背景像素代替。',
  '像素归属只使用 prepareContexts 已验证的 registration.owners（基准相机投影逐像素复现）；仅唯一 frontmost owner、照片与模型前景掩膜内部、经侵蚀远离轮廓/邻件/并列边界的像素参与取色。',
  '按实际 RGB/Lab 与 catalog.colors 色差（CIEDE2000，kL=1.5）判定；草稿模型里的基线色只用于对比，绝不作为识别结果输出。',
  '至少需要两个 SHA 与单位球面方向独立的可信视角给出同一色号；重复照片与近方向只算一票；任一有效视角给出不同色号即冲突弃权。',
  '遮挡占比过高、内部像素不足、裁切、高光/阴影/混合/低饱和/单色占位、近色不可区分或曝光别名时不给肯定候选，按 ambiguous/insufficient 弃权。',
  '锁定/受保护零件（显式 lock、confirmed 或模块/机构/子组件成员）一律保持原色，不产生 review-candidate。',
  '每个草稿实例固定一行，超出 options.maxTrials 的实例标记 budget-truncated 并弃权；truncated 如实置位。',
  'applied 恒为 0、identityAccepted 恒为 false；不输出原始帧、图像缓冲、文件路径、真值或任何写入建议。',
]);

const LIMITS = TRACK_PART_COLORS_LIMITS;
const round3 = (v) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
};

function makeRow(part, protectionReasons) {
  const pid = typeof part?.id === 'string' && part.id ? part.id : null;
  const baselineColor = Number.isInteger(part?.color) ? part.color : null;
  const reasons = [];
  if (!pid) reasons.push('invalid-part-id');
  if (protectionReasons && protectionReasons.length) reasons.push('protected-part');
  return {
    partId: pid,
    partNo: part?.part == null ? null : String(part.part),
    decision: 'insufficient',
    candidate: null,
    supportGroups: 0,
    reasons,
    baselineColor,
    views: [],
    sampleCount: 0,
    independentGroups: 0,
    maxDeltaE: null,
    minRunnerUpGap: null,
    lowChromaViews: 0,
    exposureAliasViews: 0,
    protectionReasons: protectionReasons || [],
  };
}

function finalizeRow(row, decision, reasons, votes) {
  row.decision = decision;
  row.reasons = uniqueReasons([...row.reasons, ...reasons]);
  row.candidate = decision === 'review-candidate' ? row.candidate : null;
  if (votes && votes.length) {
    const agreeing = votes.filter((v) => v.value.color === row.candidate);
    if (agreeing.length) {
      row.maxDeltaE = Math.max(...agreeing.map((v) => v.value.deltaE));
      row.minRunnerUpGap = Math.min(...agreeing.map((v) => v.value.gap));
      row.lowChromaViews = agreeing.filter((v) => v.value.lowChroma).length;
      row.exposureAliasViews = agreeing.filter((v) => v.value.exposureAlias).length;
    }
  }
  if (row.views.length > LIMITS.maxDiagnosticsPerPart) {
    row.views = row.views.slice(0, LIMITS.maxDiagnosticsPerPart);
  }
  return row;
}

/**
 * Synchronous, deterministic colour tracking. See TRACK_PART_COLORS_LIMITATIONS.
 * @returns {object} JSON-only report.
 */
export function trackPartColors(model, catalog, contexts, options = {}) {
  const sink = createIssueSink();
  const errors = sink.errors;
  const warnings = sink.warnings;
  let truncated = false;

  const stats = {
    contexts: 0,
    usableViews: 0,
    independentGroups: 0,
    partsReceived: 0,
    partsEvaluated: 0,
    partsSkippedByBudget: 0,
    viewsEvaluated: 0,
    samplesCollected: 0,
    reviewCandidates: 0,
    kept: 0,
    ambiguous: 0,
    insufficient: 0,
    paletteSize: 0,
    maxTrials: LIMITS.defaultMaxTrials,
    limits: { ...LIMITS },
  };

  const finish = () => ({
    ok: errors.length === 0,
    errors: errors.slice(0, LIMITS.maxReasonCodes),
    warnings: warnings.slice(0, LIMITS.maxReasonCodes),
    truncated,
    rows: [],
    identityAccepted: false,
    applied: 0,
    stats,
    format: TRACK_PART_COLORS_FORMAT,
    version: TRACK_PART_COLORS_VERSION,
    limitations: [...TRACK_PART_COLORS_LIMITATIONS],
  });

  // Options: only a positive integer maxTrials is understood; unknown keys are
  // ignored so a caller may forward a wider options object.
  if (options === undefined || options === null) options = {};
  if (!isPlainObject(options)) {
    sink.error('invalid-options', 'options 必须是对象');
    return finish();
  }
  let maxTrials = LIMITS.defaultMaxTrials;
  if (options.maxTrials !== undefined) {
    if (!Number.isInteger(options.maxTrials) || options.maxTrials <= 0) {
      sink.error('invalid-max-trials', 'options.maxTrials 必须是正整数');
      return finish();
    }
    maxTrials = options.maxTrials;
  }
  stats.maxTrials = maxTrials;

  if (!isPlainObject(model)) {
    sink.error('invalid-model', 'model 必须是含 parts 数组的对象');
    return finish();
  }
  if (!Array.isArray(model.parts)) {
    sink.error('invalid-model', 'model.parts 必须是数组');
    return finish();
  }
  stats.partsReceived = model.parts.length;
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts) || !Object.keys(catalog.parts).length) {
    sink.error('invalid-catalog', 'catalog 必须是含 parts 表的对象');
    return finish();
  }
  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog-parts', 'catalog.parts 表非法');
    return finish();
  }
  if (!Array.isArray(contexts)) {
    sink.error('invalid-contexts', 'contexts 必须是 { frame, registration } 数组');
    return finish();
  }
  stats.contexts = contexts.length;

  const palette = buildColorPalette(catalog.colors);
  stats.paletteSize = palette.length;
  if (palette.length < 2) sink.warn('palette-unavailable', 'catalog.colors 不足以区分颜色');

  const protection = snapshotProtectionReasons(model);
  const report = finish();

  // Empty draft: valid input, no evidence, no rows.
  if (model.parts.length === 0) return report;

  const prep = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  if (errors.length) return finish();

  const views = prep.prepared.filter((c) => c.usable === true).map((c) => {
    const raw = contexts[c.index];
    const rgba = raw?.frame?.rgba;
    const rgbaValid = rgba instanceof Uint8Array && rgba.length >= c.w * c.h * 4;
    if (!rgbaValid) sink.warn('rgba-missing', '已登记视角缺少合法 RGBA，不参与颜色证据', { photoId: c.photoId });
    return { ...c, rgba, rgbaValid };
  });
  stats.usableViews = views.filter((v) => v.rgbaValid).length;
  stats.independentGroups = new Set(views.filter((v) => v.rgbaValid).map((v) => v.independenceGroup)).size;
  if (prep.duplicateShaViews > 0) {
    sink.warn('duplicate-photo-sha', `检测到 ${prep.duplicateShaViews} 个重复 SHA 视角，只计一票`);
  }
  if (!views.some((v) => v.rgbaValid)) sink.warn('no-rgba-views', '没有可用的原始照片 RGBA，无法取色');

  const rows = [];
  const seenIds = new Set();
  const useParts = model.parts.slice(0, maxTrials);
  if (model.parts.length > useParts.length) {
    truncated = true;
    stats.partsSkippedByBudget += model.parts.length - useParts.length;
    sink.warn('parts-budget-truncated', `草稿实例数超过上限 ${maxTrials}，超出部分不取色`);
  }

  for (const part of useParts) {
    const protectReasons = typeof part?.id === 'string' ? (protection.get(part.id) || []) : [];
    const row = makeRow(part, protectReasons);
    if (!row.partId || seenIds.has(row.partId)) {
      finalizeRow(row, 'insufficient', ['invalid-part-id'], null);
      rows.push(row);
      continue;
    }
    seenIds.add(row.partId);
    stats.partsEvaluated++;

    if (protectReasons.length) {
      finalizeRow(row, 'keep', ['protected-part'], null);
      rows.push(row);
      continue;
    }

    const votes = [];
    const viewReasonsAll = [];
    let totalSamples = 0;
    let allRgbs = [];
    let nearColor = false;
    let exposureAlias = false;

    for (const ctx of views) {
      if (!ctx.rgbaValid) {
        row.views.push(makeViewRow(ctx, 0, null, null, ['rgba-missing'], 1));
        continue;
      }
      const targetIndex = ctx.baseIds.indexOf(row.partId);
      if (targetIndex < 0) {
        row.views.push(makeViewRow(ctx, 0, null, null, ['part-not-in-projection'], 1));
        continue;
      }
      const sampled = collectTargetSamples(ctx, targetIndex);
      const rgbs = [];
      for (let p = 0; p < sampled.valid.length; p++) {
        if (sampled.valid[p]) rgbs.push([ctx.rgba[p * 4], ctx.rgba[p * 4 + 1], ctx.rgba[p * 4 + 2]]);
      }
      const viewReasons = [];
      if (sampled.occlusionRatio > LIMITS.maxOcclusionRatio) viewReasons.push('occlusion-dominant');
      if (rgbs.length < LIMITS.minSamplesPerView) viewReasons.push('insufficient-interior-samples');
      const stat = summarizeSamples(rgbs);
      const evaluated = viewReasons.length === 0 ? evaluateViewColor(stat, palette, viewReasons) : null;
      const allReasons = uniqueReasons(viewReasons);
      row.views.push(makeViewRow(ctx, rgbs.length, evaluated, stat, allReasons, sampled.occlusionRatio));
      viewReasonsAll.push(...allReasons);
      if (allReasons.includes('near-color-ambiguous')) nearColor = true;
      if (allReasons.includes('exposure-alias-ambiguous')) exposureAlias = true;
      if (evaluated) {
        votes.push({ ctx, value: evaluated });
        totalSamples += rgbs.length;
        for (const rgb of rgbs) allRgbs.push(rgb);
      }
      if (row.views.length >= LIMITS.maxViewsPerPart) break;
    }

    stats.viewsEvaluated += row.views.length;
    stats.samplesCollected += totalSamples;
    row.sampleCount = totalSamples;

    if (exposureAlias) nearColor = true;
    if (nearColor) {
      finalizeRow(row, 'ambiguous', ['near-color-ambiguous'], votes);
      rows.push(row);
      continue;
    }
    if (votes.length === 0) {
      const reasons = [...viewReasonsAll];
      if (!reasons.length) reasons.push('no-reliable-view');
      finalizeRow(row, 'insufficient', reasons, null);
      rows.push(row);
      continue;
    }
    if (totalSamples < LIMITS.minTotalSamples) {
      finalizeRow(row, 'insufficient', ['insufficient-total-samples'], votes);
      rows.push(row);
      continue;
    }
    if (allRgbs.length) {
      const means = [0, 1, 2].map((c) => allRgbs.reduce((s, v) => s + v[c], 0) / allRgbs.length);
      const std = [0, 1, 2].map((c) => {
        let acc = 0;
        for (const rgb of allRgbs) acc += (rgb[c] - means[c]) ** 2;
        return Math.sqrt(acc / allRgbs.length);
      });
      if (std.every((v) => v < LIMITS.nearZeroChannelStd)) {
        finalizeRow(row, 'insufficient', ['single-color-placeholder'], votes);
        rows.push(row);
        continue;
      }
    }

    const distinctColors = [...new Set(votes.map((v) => v.value.color))];
    if (distinctColors.length > 1) {
      finalizeRow(row, 'ambiguous', ['view-conflict'], votes);
      rows.push(row);
      continue;
    }

    const byGroup = new Map();
    for (const vote of votes) {
      const g = vote.ctx.independenceGroup;
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(vote.value);
    }
    const groups = [...byGroup.keys()].sort((a, b) => a - b);
    row.independentGroups = groups.length;
    row.supportGroups = groups.length;
    if (groups.length < LIMITS.minIndependentViews) {
      finalizeRow(row, 'insufficient', ['insufficient-independent-views'], votes);
      rows.push(row);
      continue;
    }

    const color = distinctColors[0];
    if (row.baselineColor !== null && row.baselineColor === color) {
      finalizeRow(row, 'keep', ['baseline-color-consistent'], votes);
      rows.push(row);
      continue;
    }
    row.candidate = color;
    finalizeRow(row, 'review-candidate', ['photo-color-differs-from-baseline'], votes);
    rows.push(row);
  }

  for (let i = useParts.length; i < model.parts.length; i++) {
    const part = model.parts[i];
    const protectReasons = typeof part?.id === 'string' ? (protection.get(part.id) || []) : [];
    const row = makeRow(part, protectReasons);
    finalizeRow(row, 'insufficient', ['budget-truncated'], null);
    rows.push(row);
  }

  report.rows = rows;
  report.truncated = truncated;
  report.errors = errors.slice(0, LIMITS.maxReasonCodes);
  report.warnings = warnings.slice(0, LIMITS.maxReasonCodes);
  stats.reviewCandidates = rows.filter((r) => r.decision === 'review-candidate').length;
  stats.kept = rows.filter((r) => r.decision === 'keep').length;
  stats.ambiguous = rows.filter((r) => r.decision === 'ambiguous').length;
  stats.insufficient = rows.filter((r) => r.decision === 'insufficient').length;
  report.ok = errors.length === 0;
  return report;
}

export default trackPartColors;
