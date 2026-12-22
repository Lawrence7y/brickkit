/**
 * @fileoverview Phase 43C：以「领先且未决候选对」为目标的主动补拍规划（纯同步、只读）。
 *
 * 合同（由 43A 在 --disambiguate 下调用）：
 *   planDisambiguationRetakes(model, catalog, {
 *     partIds, hypotheses, ranking, disambiguation, contexts, maxRetakes, photoSet, selection
 *   })
 *
 * 与 41C `planPartRetakes` 的区别：
 *   · 用真实官方 DAT 三角面（fine-part-geometry / fine-part-raster）而非方盒 AABB；
 *   · 只优先区分排名中实际并列领先的对（可含基线），绝不退化成「都和基线不同就算可分」；
 *   · 已知整机实拍视向（含重复 SHA 条目）与已登记 context 视向都排除，机位彼此球面 >20°；
 *   · maxRetakes 是 view+detail 的统一硬上限；无证据/全锁/已唯一/零预算不虚构建议；
 *   · 预测永不冒充机位实测或身份，identityAccepted 恒 false、applied 恒 0。
 */

import {
  BASELINE_VARIANT_ID,
  DISAMBIGUATION_INPUT_LIMITS,
  allTargetsLocked,
  clipText,
  createIssueSink,
  isLockedPart,
  norm360,
  normalizeDisambiguationInputs,
  pairKey,
  resolveTargetIds,
  selectRankedHypotheses,
} from './disambiguation-view-input.js';
import {
  DISAMBIGUATION_VIEW_GRID,
  FINE_VIEW_LIMITS,
  dedupeDirections,
  prepareFineVariants,
  scoreFineDirections,
  scoreVisibilityDirections,
} from './disambiguation-view-geometry.js';
import { detailFeatures, makeDetailSuggestion } from './disambiguation-view-detail.js';

export const PLAN_DISAMBIGUATION_RETAKES_VERSION = '1.0';
export const PLAN_DISAMBIGUATION_RETAKES_FORMAT = 'brickkit-plan-disambiguation-retakes/1';

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const LIMIT_OUTPUT = 5;

function emptyResult(sink, decision, budget, summaryReason, extra = {}) {
  return {
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    summary: {
      decision: decision ?? 'insufficient',
      planned: false,
      totalSuggestions: 0,
      viewSuggestions: 0,
      detailSuggestions: 0,
      coveredInstances: [],
      reason: summaryReason,
      ...extra.summary,
    },
    budget,
    suggestions: [],
    identityAccepted: false,
    applied: 0,
    ...extra.root,
  };
}

function createBudget(input, fineStats, selectionStats) {
  const sel = selectionStats ?? {
    total: input.hypotheses.length, prepared: 0, truncated: input.hypotheses.length,
    focusTotal: 0, focusRetained: [], focusDropped: [], rankedMatched: 0, rankedUnknown: input.unknownRankIds.length,
  };
  return {
    maxRetakes: input.maxRetakes,
    hypotheses: {
      total: input.totalHypotheses,
      normalized: input.hypotheses.length,
      evaluated: sel.prepared,
      capped: input.totalHypotheses > DISAMBIGUATION_INPUT_LIMITS.hypotheses,
      truncated: Math.max(0, input.totalHypotheses - sel.prepared),
      baselineIncluded: true,
      focusTotal: sel.focusTotal,
      focusRetained: sel.focusRetained.slice(),
      focusDropped: sel.focusDropped.slice(),
      rankedMatched: sel.rankedMatched,
      rankedUnknown: sel.rankedUnknown,
      geometrySkipped: fineStats && fineStats.stats && Array.isArray(fineStats.stats.skippedVariants)
        ? fineStats.stats.skippedVariants.length : 0,
    },
    partIds: { total: input.partIds.length, used: resolveTargetIds(input).length },
    ambiguities: { total: input.ambiguities.length, used: 0 },
    directions: {
      total: DISAMBIGUATION_VIEW_GRID.length,
      scored: 0,
      selected: 0,
      knownExcluded: 0,
      gridNearExcluded: 0,
      selectedNearExcluded: 0,
      clipped: 0,
      variantClipped: 0,
      budgetTruncated: 0,
    },
    precision: fineStats && fineStats.available === true ? 'fine' : 'low',
    fineGeometry: fineStats && fineStats.available !== undefined ? {
      available: fineStats.available,
      reason: fineStats.reason ?? null,
      reasons: Array.isArray(fineStats.reasons) ? fineStats.reasons.slice() : [],
      stats: fineStats.stats ? { ...fineStats.stats } : null,
    } : null,
  };
}

function knownDirectionsOf(input) {
  const known = [];
  for (const c of input.contexts) known.push(c.direction);
  for (const p of input.photoDirections) known.push(p.direction);
  for (const amb of input.ambiguities) for (const d of amb.directions) known.push(d.direction);
  return known;
}

/** 机位建议：附紧凑可解释的领先对与预期差异，文字明确是预测、不是实测/身份。 */
function makeViewSuggestion(row, order) {
  const pairs = row.pairs.slice(0, 4).map((p) => ({
    candidates: [p.a, p.b],
    pixels: p.pixels,
    focus: p.focus,
  }));
  const lead = pairs
    .map((p) => `${p.candidates[0]}↔${p.candidates[1]} 约 ${p.pixels} 像素`)
    .join('；');
  const focusCount = pairs.filter((p) => p.focus).length;
  const label = focusCount > 0 ? '领先候选对' : '候选对（非领先对，不足以证明领先候选可分）';
  const partIds = [...new Set(row.pairs.flatMap((p) => p.partIds))].sort(byString);
  const reason = clipText(
    `固定基准精细三角面投影预测：${label} ${lead || '存在真实外轮廓差'}；实例 ${partIds.join('、') || '疑点区域'} 在 az=${row.az}°/el=${row.el}° 镜头的唯一可见前景对真空背景差达标，建议补拍独立整模视角供人工复核。仅为几何预测，不代表实测机位或已可分辨，不确认身份、不修改模型或锁。`,
  );
  return {
    kind: 'view',
    partIds,
    azimuth: row.az,
    elevation: row.el,
    reason,
    order,
    pairs,
    focusPairs: focusCount,
    score: row.score,
    precision: row.precision,
    distinction: 'predicted-fine-geometry',
  };
}

/** 无物理假设时的可见性核验建议：方向是「需要去验证」，不是「已经能区分」。 */
function makeVerificationSuggestion(row, order) {
  const reason = clipText(
    `未消歧区域涉及实例 ${row.visibleTargets.join('、')}：固定基准几何显示从 az=${row.az}°/el=${row.el}° 有望形成唯一可见前景（当前这些角度未登记且未实拍），建议补拍该新机位专门核验遮挡与可见度。此处只给需验证方向，不构成候选已可区分的结论，不代表实测机位或身份，不修改模型或锁${row.precision === 'low' ? '；精细 DAT 不可用，按低精度盒投影回退' : ''}。`,
  );
  return {
    kind: 'view',
    partIds: row.visibleTargets.slice(),
    azimuth: row.az,
    elevation: row.el,
    reason,
    order,
    pairs: [],
    focusPairs: 0,
    score: row.score,
    precision: row.precision,
    distinction: 'visibility-verification-only',
    claimsDistinction: false,
  };
}

/** 领先候选实际改动的实例；用于「领先对不可分」时给针对性 detail。 */
function focusChangedPartIds(input, focusVariantIds, targets) {
  const wanted = new Set(focusVariantIds.filter((id) => id !== BASELINE_VARIANT_ID));
  const ids = new Set();
  for (const h of input.hypotheses) {
    if (!wanted.has(h.id)) continue;
    for (const change of h.changes) if (targets.includes(change.partId)) ids.add(change.partId);
  }
  const out = [...ids].sort(byString);
  return out.length ? out : targets.slice();
}

/**
 * 贪心选机位：优先新增领先可分对，其次新增候选对/疑点，再按分数与角度稳定排序。
 */
function greedySelect(rows, budget, covered, pickScore) {
  const pool = rows.slice();
  const selected = [];
  while (pool.length && selected.length < budget) {
    let pick = -1;
    let best = null;
    for (let i = 0; i < pool.length; i++) {
      const row = pool[i];
      const metric = pickScore(row, covered, selected);
      const better = best === null
        || metric.newFocus > best.metric.newFocus
        || (metric.newFocus === best.metric.newFocus && metric.newAny > best.metric.newAny)
        || (metric.newFocus === best.metric.newFocus && metric.newAny === best.metric.newAny && row.score > best.row.score)
        || (metric.newFocus === best.metric.newFocus && metric.newAny === best.metric.newAny && row.score === best.row.score
          && (row.az < best.row.az || (row.az === best.row.az && row.el < best.row.el)));
      if (better) { best = { row, metric }; pick = i; }
    }
    if (pick < 0) break;
    const row = pool.splice(pick, 1)[0];
    selected.push(row);
    const metric = pickScore(row, covered, selected.slice(0, -1));
    for (const p of row.pairs || []) covered.pairs.add(p.key);
    for (const id of (row.pairs || []).flatMap((p) => p.partIds || [])) covered.parts.add(id);
    covered.focusPairs += metric.newFocus;
  }
  return { selected, remaining: pool };
}

/**
 * 主入口：为消歧阶段规划少量定向补拍，绝不修改输入或确认身份。
 */
export function planDisambiguationRetakes(model, catalog, options = {}) {
  const sink = createIssueSink();
  const input = normalizeDisambiguationInputs(model, catalog, options, sink);
  if (!input) {
    return emptyResult(sink, 'insufficient', {
      maxRetakes: 3,
      hypotheses: { total: 0, evaluated: 0, capped: false },
      partIds: { total: 0, used: 0 },
      ambiguities: { total: 0, used: 0 },
      directions: { total: 0, scored: 0, selected: 0, knownExcluded: 0, gridNearExcluded: 0, selectedNearExcluded: 0, clipped: 0, variantClipped: 0, budgetTruncated: 0 },
      precision: 'low',
      fineGeometry: null,
    }, 'invalid-input');
  }

  const decision = input.disambiguation.decision;
  const targets = resolveTargetIds(input);
  const fineStats0 = { available: false, reason: 'not-prepared', variants: [], reasons: [], stats: {} };
  const budget = createBudget(input, fineStats0);
  const summaryBase = {
    decision,
    maxRetakes: input.maxRetakes,
    focusPairs: [...input.focusPairs].sort(byString),
    focusCandidateIds: input.focusTopIds.slice(),
  };

  if (sink.errors.length) {
    return emptyResult(sink, decision, budget, 'invalid-input', { summary: summaryBase });
  }
  if (input.maxRetakes === 0) {
    sink.warn('zero-retake-budget', 'maxRetakes=0，按预算不生成任何补拍建议');
    return emptyResult(sink, decision, budget, 'zero-budget', {
      summary: { ...summaryBase, uncoveredInstances: targets.slice(), truncatedByBudget: targets.length > 0 },
    });
  }
  if (input.focusUnique) {
    sink.warn('no-retake-needed', '消歧诊断显示候选已唯一明确，不强制增加机位');
    return emptyResult(sink, decision, budget, 'already-unique', { summary: summaryBase });
  }
  if (!input.hypotheses.length && !input.ambiguities.length) {
    sink.warn('no-evidence', '没有物理候选也没有未消歧区域，不生成补拍建议（不代表模型已通过验证）');
    return emptyResult(sink, decision, budget, 'no-evidence', { summary: summaryBase });
  }
  if (allTargetsLocked(input)) {
    sink.warn('all-targets-locked', '疑点实例全部锁定/冻结，不生成补拍建议');
    return emptyResult(sink, decision, budget, 'all-locked', { summary: summaryBase });
  }
  if (!targets.length) {
    sink.warn('no-targets', '没有可规划的可解锁目标实例，不生成补拍建议');
    return emptyResult(sink, decision, budget, 'no-targets', { summary: summaryBase });
  }

  const selection = input.hypotheses.length
    ? selectRankedHypotheses(
      input.hypotheses, input.disambiguation.ranked, input.focusPairs, input.hypothesisIds,
      DISAMBIGUATION_INPUT_LIMITS.geometryHypotheses, sink,
    )
    : { selected: [], stats: null };
  const preparedHypotheses = selection.selected;
  const fine = prepareFineVariants(model, catalog, preparedHypotheses, sink);
  Object.assign(budget, createBudget(input, fine, selection.stats));
  budget.precision = fine.available ? 'fine' : 'low';
  if (!fine.available) {
    sink.warn('fine-geometry-unavailable', `真实 DAT 精细几何不可用（${fine.reason}），不产生几何可分机位，仅保留低精度可见性核验与局部指引`);
  }

  const known = knownDirectionsOf(input);
  const directions = dedupeDirections(DISAMBIGUATION_VIEW_GRID, known, budget.directions);
  const suggestions = [];
  const covered = { pairs: new Set(), parts: new Set(), focusPairs: 0 };
  const focusPairs = input.focusPairs;
  const hasH = preparedHypotheses.length > 0 || input.hypotheses.length > 0;
  const targetSet = new Set(targets);
  const focusPairCount = focusPairs.size;
  const skippedIds = new Set((fine.stats.skippedVariants || []).map((v) => v.id));
  const focusSkippedIds = input.focusVariantIds.filter((id) => id !== BASELINE_VARIANT_ID && skippedIds.has(id));
  if (focusSkippedIds.length) {
    sink.warn('focus-variant-geometry-skipped', `领先候选 ${focusSkippedIds.join('、')} 的精细几何不可用，不能据此声称领先对可分；保留针对性局部指引`);
  }

  let scored = null;
  let selectedDirections = [];
  let focusViewSelected = false;
  const focusLabels = [...focusPairs].sort(byString);
  if (hasH && fine.available) {
    scored = scoreFineDirections(model, catalog, fine.variants, targets, directions, focusPairs);
    budget.directions.scored = scored.stats.scored;
    budget.directions.clipped = scored.stats.clipped;
    budget.directions.variantClipped = scored.stats.variantClipped;
    budget.directions.focusPairs = scored.stats.focusPairs;
    // 存在真正领先对时，绝不让只区分基线/旁支的非领先比较冒充可分。
    const usable = scored.rows.filter((row) => row.pairs.length > 0
      && (focusPairCount === 0 || row.pairs.some((p) => p.focus)));
    if (focusPairCount > 0 && !usable.length) {
      const label = focusSkippedIds.length ? '（部分领先候选几何不可用）' : '';
      sink.warn('focus-pair-indistinguishable', `领先候选对在可行机位中未形成真实外轮廓差${label}，不采用仅区分基线或非领先候选的旁支视角`);
    }
    const chosen = greedySelect(usable, Math.min(input.maxRetakes, LIMIT_OUTPUT - suggestions.length), covered,
      (row, state) => ({
        newFocus: row.pairs.filter((p) => p.focus && !state.pairs.has(p.key)).length,
        newAny: row.pairs.filter((p) => !state.pairs.has(p.key)).length,
      }));
    for (const row of chosen.selected) {
      suggestions.push(makeViewSuggestion(row, suggestions.length + 1));
      selectedDirections.push(row.direction);
      if (row.pairs.some((p) => p.focus)) focusViewSelected = true;
    }
    budget.directions.selected += chosen.selected.length;
    budget.directions.selectedNearExcluded = chosen.remaining.filter((row) => row.direction
      && chosen.selected.some((s) => {
        const dot = row.direction[0] * s.direction[0] + row.direction[1] * s.direction[1] + row.direction[2] * s.direction[2];
        return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI <= DISAMBIGUATION_INPUT_LIMITS.sameDirectionDeg + DISAMBIGUATION_INPUT_LIMITS.sameDirectionEpsDeg;
      })).length;
    if (chosen.remaining.length > 0 && suggestions.length >= input.maxRetakes) {
      budget.directions.budgetTruncated = chosen.remaining.length;
    }
    if (budget.directions.variantClipped > 0) {
      sink.warn('fine-raster-clipped', `${budget.directions.variantClipped} 个变体-机位组合因精细投影越界/退化被跳过，未掩盖其它变体的可分对`);
    }
  }

  // 未消歧区域：没有物理候选时，只给需验证的新方向（可见度/遮挡），不声称已可区分。
  const ambiguityTargets = [];
  for (const amb of input.ambiguities) {
    for (const id of amb.partIds) {
      if (!targetSet.has(id) && !ambiguityTargets.includes(id)) ambiguityTargets.push(id);
    }
  }
  const verificationTargets = hasH ? ambiguityTargets.filter((id) => targets.includes(id)) : targets;
  if (verificationTargets.length && suggestions.length < input.maxRetakes) {
    const verificationDirections = directions.filter((d) => !selectedDirections.some((s) => {
      const dot = d.direction[0] * s[0] + d.direction[1] * s[1] + d.direction[2] * s[2];
      return Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI
        <= DISAMBIGUATION_INPUT_LIMITS.sameDirectionDeg + DISAMBIGUATION_INPUT_LIMITS.sameDirectionEpsDeg;
    }));
    const vis = scoreVisibilityDirections(model, catalog, verificationTargets, verificationDirections, fine);
    budget.directions.visibilityScored = vis.stats.fine + vis.stats.lowPrecision;
    const byAmbiguity = new Map();
    const chosen = greedySelect(vis.rows, Math.min(input.maxRetakes - suggestions.length, LIMIT_OUTPUT - suggestions.length), covered,
      (row, state) => {
        const fresh = row.visibleTargets.filter((id) => !state.parts.has(id));
        return { newFocus: fresh.length, newAny: row.visibleTargets.length };
      });
    for (const row of chosen.selected) {
      for (const id of row.visibleTargets) {
        if (!byAmbiguity.has(id)) byAmbiguity.set(id, true);
        covered.parts.add(id);
      }
      suggestions.push(makeVerificationSuggestion(row, suggestions.length + 1));
    }
    budget.directions.selected += chosen.selected.length;
  }

  // 局部指引：仅对仍未覆盖且确有疑点的实例生成；角度严格 null。
  const uncovered = targets.filter((id) => !covered.parts.has(id));
  const occluded = new Set();
  const indistinct = new Set();
  const visibleAnywhere = new Set();
  const distinguishableAnywhere = new Set();
  if (scored) {
    for (const row of scored.rows) {
      for (const id of row.visibleTargets) visibleAnywhere.add(id);
      for (const id of row.occludedTargets) occluded.add(id);
      for (const pair of row.pairs) for (const id of pair.partIds) distinguishableAnywhere.add(id);
    }
    // 某方向被遮挡不代表「始终遮挡」：只要任一可行机位唯一可见，就不列入 occludedInstances。
    for (const id of [...occluded]) if (visibleAnywhere.has(id)) occluded.delete(id);
    for (const id of targets) {
      if (visibleAnywhere.has(id) && !distinguishableAnywhere.has(id)) indistinct.add(id);
    }
  }
  const focusUnresolved = focusPairCount > 0 && !focusViewSelected
    ? new Set(focusChangedPartIds(input, input.focusVariantIds, targets))
    : new Set();
  for (const id of uncovered) {
    if (suggestions.length >= input.maxRetakes || suggestions.length >= LIMIT_OUTPUT) break;
    const isOccluded = occluded.has(id);
    let situation = '在可行新机位中未发现可判定的候选真实外轮廓差';
    if (isLockedPart(input.byId.get(id))) situation = '该实例已锁定或冻结';
    else if (focusUnresolved.has(id)) {
      const occlusionNote = occluded.has(id) ? '且该实例未形成唯一可见前景（遮挡/并列）' : '';
      situation = focusSkippedIds.length
        ? `领先候选 ${focusLabels.join('、')} 的精细几何不可用，不能据基线旁支判为可分${occlusionNote}`
        : `领先候选 ${focusLabels.join('、')} 在可行机位中${occlusionNote}未形成真实外轮廓差，不能用仅区分基线的视角冒充可分`;
    } else if (!fine.available) situation = `真实 DAT 精细几何不可用（${fine.reason}），只能做低精度回退`;
    else if (visibleAnywhere.has(id)) situation = '该实例虽在部分机位可见，但候选间真实外轮廓差低于判定门槛';
    else if (isOccluded) situation = '该实例在可行机位中未形成唯一可见前景（遮挡或并列），并非已可区分';
    const features = detailFeatures(id, model, input.hypotheses, catalog);
    const detail = makeDetailSuggestion(id, situation, features);
    if (focusUnresolved.has(id)) detail.focusCandidates = focusLabels.slice();
    suggestions.push(detail);
  }

  const coveredInstances = [...new Set(suggestions.flatMap((s) => s.partIds))].sort(byString);
  const finalUncovered = targets.filter((id) => !coveredInstances.includes(id));
  const viewCount = suggestions.filter((s) => s.kind === 'view').length;
  const detailCount = suggestions.length - viewCount;
  if (finalUncovered.length) {
    sink.warn('uncovered-instances', `预算或几何约束导致实例 ${finalUncovered.join('、')} 未被任何建议覆盖，已保留在摘要中`);
  }
  if (suggestions.length >= input.maxRetakes && uncovered.length > 0) {
    budget.directions.budgetTruncated = Math.max(1, budget.directions.budgetTruncated);
  }
  budget.directions.selected = viewCount;
  budget.ambiguities.used = input.ambiguities.filter((amb) => amb.partIds.some((id) => coveredInstances.includes(id))).length;

  return {
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    summary: {
      ...summaryBase,
      planned: true,
      viewSuggestions: viewCount,
      detailSuggestions: detailCount,
      totalSuggestions: suggestions.length,
      coveredInstances: coveredInstances.slice(),
      uncoveredInstances: finalUncovered,
      visibleButIndistinctInstances: [...indistinct].sort(byString).filter((id) => targets.includes(id)),
      occludedInstances: [...occluded].sort(byString).filter((id) => targets.includes(id)),
      truncatedByBudget: finalUncovered.length > 0,
      distinction: hasH && fine.available ? 'predicted-fine-geometry' : 'visibility-only',
      precision: fine.available ? 'fine' : 'low',
      identityAccepted: false,
      applied: 0,
    },
    budget,
    suggestions,
    identityAccepted: false,
    applied: 0,
  };
}

export default planDisambiguationRetakes;
