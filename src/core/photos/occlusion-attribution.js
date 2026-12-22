/**
 * @fileoverview Phase 43 B — conservative disambiguation of multi-instance contour
 * attribution under partial occlusion / slopes.
 *
 * This module never reads photo colour, never mutates its inputs, never confirms
 * identity and never lowers the Phase 42 attribution thresholds.  It only turns
 * *already computed* ambiguous missing-foreground regions into:
 *
 *   · bounded, traceable reshoot clues (`ambiguities`); and
 *   · at most one additional *conservative* suspect per converged part, and only
 *     when an INDEPENDENT, clean photo-foreground unique-boundary corroboration
 *     exists.
 *
 * Core idea
 * ---------
 * A missing-foreground component whose boundary touches several visible
 * instances cannot be attributed uniquely in one view ("candidate occluders").
 * `analyzeView` only reports the *known* visible neighbours for such a component;
 * a tied owner (-2) or a weakly visible neighbour means the remaining boundary is
 * UNKNOWN.  Such a region has a partial candidate set and must NEVER be used as
 * positive convergence evidence — it still yields a reshoot clue.
 *
 * Only "clean" regions (no tie, no weak neighbour, at least two visible
 * attributable candidates) feed cross-view candidate-set intersection.  A part
 * may be promoted only when:
 *   1. clean regions in >= minConvergenceViews independent groups intersect to
 *      exactly that part;
 *   2. the part is not protected; and
 *   3. there is >= 1 threshold-reaching `photo-foreground-extra` unique-boundary
 *      group NOT used in the convergence groups (independent corroboration).
 *
 * The full ambiguous pixel count is never donated to each candidate: ambiguous
 * pixels stay in the clue, and the suspect score uses only independently
 * collected unique-boundary pixels.
 *
 * Cross-view safety
 * -----------------
 *   · Independence groups come from `prepareContexts` (SHA-256 + unit-sphere ≤20°,
 *     roll / pole / wrap handled there).  One clue records at most one direction
 *     per independence group.
 *   · Within one independence group the *union* of clean candidate sets is used;
 *     across groups the sets are intersected.  A singleton that is not the part
 *     itself never converges.  A locked / weak / tied candidate still counts as a
 *     possible occluder, and polluted regions are excluded, so exclusion by lock
 *     or by partial knowledge never makes a region unique.
 *   · If every candidate is protected, no actionable clue is emitted.
 *   · Hard thresholds cannot be relaxed through the optional `th` override.
 */

import { CORRECTION_EVIDENCE_THRESHOLDS } from '../repair/correction-evidence.js';

export const OCCLUSION_ATTRIBUTION_FORMAT = 'brickkit-occlusion-attribution/1';

export const OCCLUSION_ATTRIBUTION_THRESHOLDS = Object.freeze({
  /** Independent groups needed for clean candidate-set convergence (mirrors minIndependentViews). */
  minConvergenceViews: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** Minimum independent unique-boundary corroboration groups (not used by convergence). */
  minUniqueSupportViews: 1,
  /** Ambiguous components smaller than this are ignored (mirrors minComponentPixels). */
  minRegionPixels: 6,
  /** Bounded clue output. */
  maxAmbiguities: 16,
  maxDirections: 24,
  maxPartIds: 12,
  maxReasons: 12,
  /** Reported pixel totals are capped so a clue never inflates into an error attribution. */
  maxReportedPixels: 1_000_000,
});

export const OCCLUSION_ATTRIBUTION_LIMITATIONS = Object.freeze([
  '候选邻接只是补拍线索，绝不确认身份；歧义区像素不记给任何单一实例。',
  '含并列归属（-2）或弱可见邻居的区域只有部分已知邻居，只作补拍线索，不参与交集唯一判定。',
  '独立方向来自 prepareContexts（SHA + 球面 ≤20° + roll/极点），同一方向组只取一个已登记朝向。',
  '方向组内取干净候选并集、方向组间取交集；锁定候选仍算可能遮挡者，排除锁不会把多邻接区变成唯一。',
  '只有干净候选交集唯一、且另有独立于收敛方向的 photo-foreground-extra 唯一边界佐证，才额外保守加入复核疑点；反方向的 model-foreground-extra surplus 不算佐证。',
  '不修改 Phase 42 原判据、阈值、锁与字段声明；不读颜色、不写文件、不改变模型/照片/账本。',
]);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const cleanZero = (v) => (Object.is(v, -0) ? 0 : v);
const round3 = (v) => cleanZero(Math.round(v * 1000) / 1000);

function uniqueSorted(values) {
  return [...new Set(values)].sort(byString);
}

function pushReason(list, code, limit) {
  if (typeof code === 'string' && code && !list.includes(code) && list.length < limit) list.push(code);
}

/** Hard minimums may only be raised; caps may only be lowered. */
function resolveThresholds(raw) {
  const d = OCCLUSION_ATTRIBUTION_THRESHOLDS;
  const src = isObj(raw) ? raw : {};
  const min = (key) => {
    const v = src[key];
    return Number.isInteger(v) && v >= d[key] ? v : d[key];
  };
  const max = (key) => {
    const v = src[key];
    return Number.isInteger(v) && v > 0 && v <= d[key] ? v : d[key];
  };
  return {
    minConvergenceViews: min('minConvergenceViews'),
    minUniqueSupportViews: min('minUniqueSupportViews'),
    minRegionPixels: min('minRegionPixels'),
    maxAmbiguities: max('maxAmbiguities'),
    maxDirections: max('maxDirections'),
    maxPartIds: max('maxPartIds'),
    maxReasons: max('maxReasons'),
    maxReportedPixels: max('maxReportedPixels'),
  };
}

/**
 * Canonical record for one ambiguous region.
 *
 * `clean` is true only when every boundary neighbour is a visible, non-weak,
 * unique owner and at least two such candidates exist.  tie / weak / single
 * candidate means the known set is partial → clue only, never convergence.
 */
function canonicalRegion(region, th) {
  if (!isObj(region)) return null;
  const candidates = Array.isArray(region.candidates)
    ? uniqueSorted(region.candidates.filter((id) => typeof id === 'string' && id.length > 0))
    : [];
  const pixels = Number.isInteger(region.pixels) ? region.pixels : 0;
  if (pixels < th.minRegionPixels) return null;
  const tie = region.tie === true;
  const weak = region.weak === true;
  return {
    candidates,
    signature: candidates.join('\u0000'),
    pixels,
    tie,
    weak,
    clean: !tie && !weak && candidates.length >= 2,
  };
}

/**
 * Resolve cross-view candidate convergence and build bounded reshoot clues.
 *
 * @param {object} input
 * @param {Array<object>} input.views usable prepared views (parallel to analyses)
 * @param {Array<object>} input.analyses results of analyzeView(view, th, true)
 * @param {Map<string,number>} input.uniquePixels photo-foreground-extra unique-boundary pixels per part (legacy flat)
 * @param {Map<string,Set<number>>} input.uniqueGroups photo-foreground-extra unique-boundary group ids per part
 * @param {Map<string,Map<number,number>>} [input.uniquePixelsByGroup] pure photo-foreground-extra pixels by part and independence group (max within a group)
 * @param {Set<string>} input.protected part ids that are locked or have empty field search
 * @param {object} [input.th]
 * @returns {{suspects:Array<object>, ambiguities:Array<object>, stats:object, warnings:Array<object>}}
 */
export function resolveOcclusionAttribution(input) {
  const th = resolveThresholds(input?.th);
  const views = Array.isArray(input?.views) ? input.views : [];
  const analyses = Array.isArray(input?.analyses) ? input.analyses : [];
  const uniquePixels = input?.uniquePixels instanceof Map ? input.uniquePixels : new Map();
  const uniqueGroups = input?.uniqueGroups instanceof Map ? input.uniqueGroups : new Map();
  const uniquePixelsByGroup = input?.uniquePixelsByGroup instanceof Map ? input.uniquePixelsByGroup : null;
  const protectedIds = input?.protected instanceof Set ? input.protected : new Set();

  const stats = {
    format: OCCLUSION_ATTRIBUTION_FORMAT,
    regions: 0,
    ignoredSmallRegions: 0,
    ignoredWithoutCandidates: 0,
    cleanRegions: 0,
    pollutedRegions: 0,
    clueRegions: 0,
    actionableRegions: 0,
    convergedParts: 0,
    convergedWithoutCorroboration: 0,
    allProtectedRegions: 0,
    suspects: 0,
    ambiguities: 0,
    ambiguitiesOmitted: 0,
    partIdsTruncated: 0,
    directionsTruncated: 0,
  };
  const warnings = [];

  // signature → { candidates:Set, groups:Map<group,{pixels,pose,clean}>, tie, weak }
  const regionMap = new Map();
  for (let i = 0; i < views.length && i < analyses.length; i += 1) {
    const view = views[i];
    const analysis = analyses[i];
    const group = isObj(view) && Number.isInteger(view.independenceGroup) ? view.independenceGroup : null;
    if (group === null || !isObj(analysis) || !Array.isArray(analysis.ambiguousRegions)) continue;
    const pose = isObj(view?.pose)
      ? { azimuth: round3(view.pose.az), elevation: round3(view.pose.el) }
      : null;
    for (const raw of analysis.ambiguousRegions) {
      const region = canonicalRegion(raw, th);
      if (!region) { stats.ignoredSmallRegions += 1; continue; }
      if (!region.candidates.length) { stats.ignoredWithoutCandidates += 1; continue; }
      stats.regions += 1;
      if (region.clean) stats.cleanRegions += 1;
      else stats.pollutedRegions += 1;
      let entry = regionMap.get(region.signature);
      if (!entry) {
        entry = { candidates: new Set(region.candidates), groups: new Map(), tie: false, weak: false };
        regionMap.set(region.signature, entry);
      }
      entry.tie = entry.tie || region.tie;
      entry.weak = entry.weak || region.weak;
      const prev = entry.groups.get(group);
      const next = {
        pixels: Math.max(prev?.pixels || 0, region.pixels),
        pose: (prev?.pose || pose),
        // A group/signature is clean only if ALL regions with that signature
        // in the group are clean.
        clean: (prev?.clean !== false) && region.clean,
      };
      entry.groups.set(group, next);
    }
  }

  // Part → group → candidate set, built ONLY from clean regions.
  const partGroups = new Map();
  for (const entry of regionMap.values()) {
    for (const [group, data] of entry.groups) {
      if (!data.clean) continue;
      for (const partId of entry.candidates) {
        let groups = partGroups.get(partId);
        if (!groups) { groups = new Map(); partGroups.set(partId, groups); }
        let set = groups.get(group);
        if (!set) { set = new Set(); groups.set(group, set); }
        for (const id of entry.candidates) set.add(id);
      }
    }
  }

  // Convergence + independent corroboration (must be outside the convergence groups).
  const converged = [];
  const convergedWithoutCorroboration = new Set();
  for (const [partId, groups] of partGroups) {
    if (groups.size < th.minConvergenceViews) continue;
    let common = null;
    for (const set of groups.values()) {
      common = common === null ? new Set(set) : new Set([...common].filter((id) => set.has(id)));
    }
    if (!common || common.size !== 1 || !common.has(partId)) continue;
    if (protectedIds.has(partId)) continue;
    const convGroups = new Set(groups.keys());
    const corroboration = uniqueGroups.get(partId);
    // Independent corroboration groups are those truly outside the convergence
    // directions.  Group pixels are already max-deduped by the collector.
    const independentGroups = corroboration instanceof Set
      ? [...corroboration].filter((g) => !convGroups.has(g))
      : [];
    const independentCount = independentGroups.length;
    let pixels;
    if (uniquePixelsByGroup) {
      const byGroup = uniquePixelsByGroup.get(partId);
      pixels = 0;
      if (byGroup instanceof Map) {
        // Sum across independent groups only; convergence groups never donate pixels.
        for (const g of independentGroups) pixels += byGroup.get(g) || 0;
      }
    } else {
      // Legacy flat map kept for pure-function callers that predate group detail.
      pixels = Number.isInteger(uniquePixels.get(partId)) ? uniquePixels.get(partId) : 0;
    }
    if (independentCount < th.minUniqueSupportViews || pixels <= 0) {
      convergedWithoutCorroboration.add(partId);
      continue;
    }
    converged.push({ partId, views: groups.size, groups: convGroups, score: pixels });
  }

  // Mutual conflict: two converged parts sharing any independence group cannot both be trusted.
  const conflicted = new Set();
  for (let i = 0; i < converged.length; i += 1) {
    for (let j = i + 1; j < converged.length; j += 1) {
      for (const group of converged[i].groups) {
        if (converged[j].groups.has(group)) {
          conflicted.add(converged[i].partId);
          conflicted.add(converged[j].partId);
          break;
        }
      }
    }
  }
  const suspects = [];
  for (const row of converged) {
    if (conflicted.has(row.partId)) continue;
    suspects.push({
      partId: row.partId,
      score: row.score,
      views: row.views,
      reasons: ['multi-view-candidate-convergence', 'unique-boundary-support'],
    });
  }
  suspects.sort((a, b) => (b.score - a.score) || (b.views - a.views) || byString(a.partId, b.partId));
  stats.suspects = suspects.length;
  stats.convergedParts = converged.length;
  stats.convergedWithoutCorroboration = convergedWithoutCorroboration.size;

  // Ambiguity clues: one per region signature, bounded and deterministic.
  const clues = [];
  for (const [signature, entry] of regionMap) {
    stats.clueRegions += 1;
    const candidates = uniqueSorted([...entry.candidates]);
    const protectedCount = candidates.filter((id) => protectedIds.has(id)).length;
    const actionableFull = candidates.filter((id) => !protectedIds.has(id));
    const partIdsTruncated = Math.max(0, actionableFull.length - th.maxPartIds);
    const partIds = actionableFull.slice(0, th.maxPartIds);
    const reasons = [];
    if (candidates.length > 1) pushReason(reasons, 'multi-adjacent-boundary', th.maxReasons);
    else pushReason(reasons, 'single-visible-adjacent-candidate', th.maxReasons);
    if (entry.tie) pushReason(reasons, 'tied-owner-neighbour', th.maxReasons);
    if (entry.weak) pushReason(reasons, 'weak-visible-neighbour', th.maxReasons);
    if (protectedCount > 0) pushReason(reasons, 'protected-candidate-excluded', th.maxReasons);
    if (partIdsTruncated > 0) pushReason(reasons, 'part-ids-truncated', th.maxReasons);
    const viewsCount = entry.groups.size;
    if (viewsCount < th.minConvergenceViews) pushReason(reasons, 'insufficient-independent-directions', th.maxReasons);

    const allDirections = [];
    const sortedGroups = [...entry.groups.entries()].sort((a, b) => a[0] - b[0]);
    for (const [, value] of sortedGroups) {
      if (!isObj(value?.pose)) continue;
      const pose = value.pose;
      if (allDirections.some((d) => d.azimuth === pose.azimuth && d.elevation === pose.elevation)) continue;
      if (allDirections.length < th.maxDirections) allDirections.push({ ...pose });
    }
    allDirections.sort((a, b) => (a.azimuth - b.azimuth) || (a.elevation - b.elevation));
    const directionsTruncated = Math.max(0, allDirections.length - th.maxDirections);
    const directions = allDirections.slice(0, th.maxDirections);
    if (directionsTruncated > 0) pushReason(reasons, 'directions-truncated', th.maxReasons);

    if (conflicted.size > 0 && candidates.some((id) => conflicted.has(id))) {
      pushReason(reasons, 'mutually-conflicting-evidence', th.maxReasons);
    }
    const convergedPart = candidates.find((id) => converged.some((row) => row.partId === id))
      || [...convergedWithoutCorroboration].find((id) => candidates.includes(id));
    if (convergedPart && !suspects.some((row) => row.partId === convergedPart)) {
      pushReason(reasons, 'converged-without-independent-corroboration', th.maxReasons);
    }
    if (partIds.length === 0) stats.allProtectedRegions += 1;
    reasons.sort(byString);

    let pixels = 0;
    for (const value of entry.groups.values()) pixels += value.pixels || 0;
    pixels = Math.min(pixels, th.maxReportedPixels);

    clues.push({
      partIds,
      views: viewsCount,
      directions,
      pixels,
      reasons: reasons.slice(0, th.maxReasons),
      _signature: signature,
      _truncatedParts: partIdsTruncated,
      _truncatedDirections: directionsTruncated,
    });
    stats.partIdsTruncated += partIdsTruncated;
    stats.directionsTruncated += directionsTruncated;
  }

  // All-protected regions yield no actionable clue at all.
  const usableClues = clues.filter((clue) => clue.partIds.length > 0);
  stats.actionableRegions = usableClues.length;
  stats.allProtectedRegions = clues.length - usableClues.length;

  usableClues.sort((a, b) => (b.views - a.views) || (b.pixels - a.pixels)
    || byString(a._signature, b._signature));
  const ambiguities = usableClues.slice(0, th.maxAmbiguities).map((clue) => ({
    partIds: clue.partIds,
    views: clue.views,
    directions: clue.directions,
    pixels: clue.pixels,
    reasons: clue.reasons,
  }));
  stats.ambiguities = ambiguities.length;
  stats.ambiguitiesOmitted = Math.max(0, usableClues.length - ambiguities.length);
  if (stats.ambiguitiesOmitted > 0) {
    warnings.push({
      code: 'ambiguities-truncated',
      total: usableClues.length,
      reported: ambiguities.length,
      msg: `遮挡歧义线索 ${usableClues.length} 条超过上限 ${th.maxAmbiguities}，仅按稳定排序保留 ${ambiguities.length} 条`,
    });
  }
  if (stats.partIdsTruncated > 0) {
    warnings.push({
      code: 'ambiguity-part-ids-truncated',
      omitted: stats.partIdsTruncated,
      msg: `部分线索的可行动实例号超过上限 ${th.maxPartIds}，另有 ${stats.partIdsTruncated} 项未列出（非锁排除）`,
    });
  }
  if (stats.directionsTruncated > 0) {
    warnings.push({
      code: 'ambiguity-directions-truncated',
      omitted: stats.directionsTruncated,
      msg: `部分线索的已登记方向超过上限 ${th.maxDirections}，另有 ${stats.directionsTruncated} 个方向未列出`,
    });
  }

  return { suspects, ambiguities, stats, warnings };
}

export default resolveOcclusionAttribution;
