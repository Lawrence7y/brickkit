/**
 * @fileoverview Phase 42 C: budget-adaptive candidate search policy for the
 * Phase 41 B part-hypothesis solver.
 *
 * This module is pure: it only describes bounded enumeration rounds, orders an
 * already generated option pool diversity-first, and summarizes honest stop
 * reasons. It never validates a model, never mutates inputs and never decides
 * identity. The caller (solvePartHypotheses) owns the real snap / seam / motion
 * / recompute evaluation and the trial budget.
 */
import { boxesSignature, byString, connectorsSignature, getDef } from './group-geometry.js';
import { partBoxes } from '../collision/boxes.js';
import { partConnectors } from '../connectors/matching.js';
import { candidatePartNumbers, generateTargetOptions, stableValueKey } from './part-hypotheses-candidates.js';

/**
 * Fixed, bounded round schedule. The first round is deliberately compact and
 * diversity-first; later rounds widen real connector/anchor/pose enumeration.
 * These are hard caps: adaptive search never grows beyond `expanded`, even if
 * budget remains. The `families` limits equal the Phase 41 B constants.
 */
export const ADAPTIVE_ROUNDS = Object.freeze([
  Object.freeze({ name: 'seed', maxPartNumbers: 4, maxOptionsPerTarget: 6, maxParentAnchors: 4, maxPosesPerDesign: 2, perKindCap: 1 }),
  Object.freeze({ name: 'families', maxPartNumbers: 8, maxOptionsPerTarget: 12, maxParentAnchors: 10, maxPosesPerDesign: 4, perKindCap: 2 }),
  Object.freeze({ name: 'expanded', maxPartNumbers: 12, maxOptionsPerTarget: 18, maxParentAnchors: 12, maxPosesPerDesign: 6, perKindCap: 3 }),
]);

/** Choose how many bounded rounds a budget can actually pay for. */
export function adaptiveRounds(maxTrials) {
  if (!Number.isInteger(maxTrials) || maxTrials <= 2) return ADAPTIVE_ROUNDS.slice(0, 1);
  if (maxTrials <= 8) return ADAPTIVE_ROUNDS.slice(0, 2);
  if (maxTrials <= 16) return ADAPTIVE_ROUNDS.slice();
  return [
    ADAPTIVE_ROUNDS[0],
    ADAPTIVE_ROUNDS[1],
    Object.freeze({
      name: 'expanded',
      maxPartNumbers: Math.min(48, Math.max(12, maxTrials * 2)),
      maxOptionsPerTarget: Math.min(48, Math.max(18, maxTrials + 6)),
      maxParentAnchors: 12,
      maxPosesPerDesign: 6,
      perKindCap: Math.min(6, Math.max(3, Math.ceil(maxTrials / 8))),
    }),
  ];
}

/**
 * World-space physical equivalence signature for a target option.
 * Excludes partNo and symmetric rot/receptor permutations when world geometry
 * and world connectors coincide, so physically indistinguishable catalog
 * aliases (e.g. 3004 vs 3065, 3048a vs 3048b vs 15571, 3023 vs 3023a) and
 * symmetric 180-deg poses share one class and are deferred behind genuinely
 * distinct 3D shapes and placements.
 */
export function optionPhysicalEquivalenceKey(option, catalog = null) {
  const parentKey = option?.dependsOn ? stableValueKey(option.dependsOn) : '-';
  const after = option?.after;
  if (catalog && after?.part) {
    const def = getDef(catalog, after.part);
    if (def) {
      try {
        const wBoxes = boxesSignature(partBoxes(after, def));
        const wConn = connectorsSignature(partConnectors(after, def));
        return JSON.stringify([parentKey, wBoxes, wConn, after.up || '+y', after.snot ?? 0]);
      } catch {
        // Fall through to metadata-based equivalence signature below.
      }
    }
  }
  const pose = [
    after?.at || null,
    after?.rot ?? 0,
    after?.up || '+y',
    after?.snot ?? 0,
  ];
  if (option?.boxesSig || option?.connSig) {
    return JSON.stringify([parentKey, option.boxesSig || '', option.connSig || '', ...pose]);
  }
  return JSON.stringify([parentKey, option?.partNo || '', ...pose]);
}

/**
 * Bounded per-target option ceiling in multi-target mode so high-budget runs
 * don't fan out excessive parent variants into downstream child generators.
 */
export function multiTargetOptionLimit(targetCount, maxOptionsPerTarget) {
  const base = Math.max(1, maxOptionsPerTarget || 1);
  if (targetCount >= 3) return Math.min(base, 24);
  if (targetCount === 2) return Math.min(base, 32);
  return base;
}

/**
 * Hard ceiling on Cartesian combinations materialized per round in multi-target
 * mode, preventing O(K^3) object/string spikes when maxTrials <= 100.
 */
export function adaptiveCombinationLimit(targetCount, maxTrials) {
  if (targetCount <= 1) return Number.POSITIVE_INFINITY;
  const budget = Number.isInteger(maxTrials) && maxTrials > 0 ? maxTrials : 0;
  if (targetCount === 2) return Math.max(budget * 16, 1024);
  return Math.max(budget * 8, 512);
}

/**
 * Order a generated option pool so genuinely different designs, geometries and
 * parent branches are tried before extra poses or physically-equivalent aliases:
 *   1. explicit same-position / same-anchor replacements (distinct physics first),
 *   2. one representative per real catalog `kind`,
 *   3. one representative per distinct `(kind, footprint, height)` sub-family,
 *   4. physically-distinct options interleaved fairly across `dependsOn` parent branches,
 *   5. deferred tail of physically-equivalent aliases and remaining options.
 * `pool` entries are the already deduplicated, hard-filtered raw options from
 * generateTargetOptions; this function only reorders references.
 */
export function diversityOrderOptions(pool, catalog, outPhysKeys = null) {
  const input = Array.isArray(pool) ? pool : [];
  if (!input.length) return [];
  const used = new Set();
  const seenPhys = new Set();
  const seeds = [];
  const deferred = [];
  const physMap = new Map();
  const afterKeyMap = new Map();
  const defMetaMap = new Map();
  for (const option of input) {
    if (!option) continue;
    const eqKey = optionPhysicalEquivalenceKey(option, catalog);
    physMap.set(option, eqKey);
    if (outPhysKeys instanceof Map) outPhysKeys.set(option, eqKey);
    afterKeyMap.set(option, stableValueKey(option.after));
    const def = getDef(catalog, option?.partNo);
    const kind = def?.kind || '?';
    const sizeKey = Array.isArray(def?.size) ? def.size.join('x') : '?';
    defMetaMap.set(option, { kind, geomKey: `${kind}|${sizeKey}|${def?.h ?? '?'}` });
  }
  const physKeyOf = (option) => physMap.get(option) ?? optionPhysicalEquivalenceKey(option, catalog);
  const add = (option, dest = seeds) => {
    if (!option || used.has(option)) return false;
    used.add(option);
    seenPhys.add(physKeyOf(option));
    dest.push(option);
    return true;
  };
  const explicitSameAnchor = input.filter((option) => option?.source === 'explicit'
    && (option.poseRank ?? 2) <= 1
    && Math.abs(option.shift ?? 0) <= 1e-6);
  for (const option of explicitSameAnchor) {
    if (!seenPhys.has(physKeyOf(option))) add(option);
  }
  for (const option of explicitSameAnchor) add(option);
  // Phase 44D: bounded shape-evidence designs are ordered ahead of ordinary
  // family diversity so the limited option/trial budget reaches the geometry
  // the new independent-view silhouette evidence actually supports.
  const evidenceOptions = input.filter((option) => option?.source === 'shape-evidence');
  for (const option of evidenceOptions) {
    if (!seenPhys.has(physKeyOf(option))) add(option);
  }
  for (const option of evidenceOptions) add(option);

  const byScore = input.slice().sort((a, b) => (a.score - b.score)
    || ((a.designRank ?? 1000) - (b.designRank ?? 1000))
    || byString(String(a.partNo || ''), String(b.partNo || ''))
    || (afterKeyMap.get(a) || '').localeCompare(afterKeyMap.get(b) || ''));

  const families = new Set();
  for (const option of byScore) {
    if (used.has(option)) continue;
    const { kind } = defMetaMap.get(option) || { kind: '?' };
    if (families.has(kind)) continue;
    if (seenPhys.has(physKeyOf(option))) continue;
    families.add(kind);
    add(option);
  }
  for (const option of byScore) {
    if (used.has(option)) continue;
    const { kind } = defMetaMap.get(option) || { kind: '?' };
    if (families.has(kind)) continue;
    families.add(kind);
    add(option);
  }

  const geomFamilies = new Set();
  for (const option of byScore) {
    if (used.has(option)) continue;
    const { geomKey } = defMetaMap.get(option) || { geomKey: '?|?|?' };
    if (geomFamilies.has(geomKey)) continue;
    if (seenPhys.has(physKeyOf(option))) continue;
    geomFamilies.add(geomKey);
    add(option);
  }

  // Fair round-robin across parent branches (`dependsOn`) for remaining
  // physically distinct options, preventing one parent branch from hogging quota.
  const byParent = new Map();
  for (const option of input) {
    if (used.has(option)) continue;
    const pKey = option?.dependsOn ? stableValueKey(option.dependsOn) : '-';
    if (!byParent.has(pKey)) byParent.set(pKey, []);
    byParent.get(pKey).push(option);
  }
  const parentKeys = [...byParent.keys()].sort(byString);
  const cursors = new Map(parentKeys.map((k) => [k, 0]));
  while (true) {
    let progressed = false;
    for (const pKey of parentKeys) {
      const list = byParent.get(pKey);
      let cursor = cursors.get(pKey) || 0;
      while (cursor < list.length) {
        const option = list[cursor];
        cursor += 1;
        if (used.has(option)) continue;
        if (seenPhys.has(physKeyOf(option))) continue;
        add(option);
        progressed = true;
        break;
      }
      cursors.set(pKey, cursor);
    }
    if (!progressed) break;
  }

  for (const option of input) {
    if (used.has(option)) continue;
    add(option, deferred);
  }
  return [...seeds, ...deferred];
}

/**
 * Interleave multi-target combinations across joint (2+ changed targets) and
 * per-target single changes, deferring physically-equivalent alias combinations
 * behind primary combinations so bounded budgets explore both joint and single fixes.
 */
export function interleaveCombinations(combinations, targetOrder) {
  const cmp = (a, b) => (a.equivDuplicates || 0) - (b.equivDuplicates || 0)
    || b.priority - a.priority
    || a.score - b.score
    || byString(a.keys, b.keys);
  if (!Array.isArray(targetOrder) || targetOrder.length <= 1) {
    return combinations.slice().sort(cmp);
  }
  const primary = [];
  const secondary = [];
  for (const combo of combinations) {
    if ((combo.equivDuplicates || 0) > 0) secondary.push(combo);
    else primary.push(combo);
  }
  const joint = [];
  const singles = new Map(targetOrder.map((id) => [id, []]));
  for (const combo of primary) {
    if (combo.changeCount >= 2) {
      joint.push(combo);
    } else {
      let changedId = null;
      for (let i = 0; i < combo.targetIds.length; i++) {
        if (combo.options[i]?.key !== 'baseline') {
          changedId = combo.targetIds[i];
          break;
        }
      }
      if (changedId && singles.has(changedId)) singles.get(changedId).push(combo);
      else joint.push(combo);
    }
  }
  joint.sort(cmp);
  const buckets = [joint];
  for (const id of targetOrder) {
    const list = singles.get(id);
    if (list && list.length) {
      list.sort(cmp);
      buckets.push(list);
    }
  }
  const ordered = [];
  const cursors = buckets.map(() => 0);
  while (true) {
    let progressed = false;
    for (let i = 0; i < buckets.length; i++) {
      const c = cursors[i];
      if (c < buckets[i].length) {
        ordered.push(buckets[i][c]);
        cursors[i] = c + 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  secondary.sort(cmp);
  return [...ordered, ...secondary];
}

/**
 * Cumulative trial ceiling per adaptive round for multi-target runs so the
 * Cartesian product of `seed` parts cannot starve `families` / `expanded`.
 */
export function adaptiveRoundBudgetCap(roundIndex, roundCount, maxTrials, targetCount) {
  if (!Number.isInteger(maxTrials) || maxTrials <= 0) return 0;
  if (roundCount <= 1 || targetCount <= 1 || roundIndex >= roundCount - 1) return maxTrials;
  if (roundIndex === 0) return Math.min(maxTrials, Math.max(2, Math.floor(maxTrials * 0.35)));
  return Math.min(maxTrials, Math.max(4, Math.floor(maxTrials * 0.7)));
}

/**
 * Compute the final *unresolved* catalog coverage for one target across all
 * rounds. Only the real supported catalog family is considered; per-round
 * design sets and option pose keys are unioned with stable keys, so nested
 * rounds cannot inflate the count and different instances are never mixed.
 * `omitted` keeps the original unit of candidate-families-truncated: part
 * numbers not covered by any round, not reason kinds or pose permutations.
 */
export function adaptiveCatalogCoverage({ catalog, target, baseDef, explicitAlternatives, rounds }) {
  const wide = Object.freeze({
    maxPartNumbers: Number.MAX_SAFE_INTEGER,
    maxOptionsPerTarget: Number.MAX_SAFE_INTEGER,
    maxParentAnchors: Number.MAX_SAFE_INTEGER,
    maxPosesPerDesign: Number.MAX_SAFE_INTEGER,
    perKindCap: Number.MAX_SAFE_INTEGER,
  });
  const full = candidatePartNumbers(catalog, target, baseDef, explicitAlternatives, null, wide)
    .filter((entry) => entry.source !== 'baseline');
  const fullParts = new Set(full.map((entry) => entry.part));
  const coveredParts = new Set();
  const coveredPoseKeys = new Set();
  const perRound = [];
  for (const config of rounds) {
    const designs = candidatePartNumbers(catalog, target, baseDef, explicitAlternatives, null, config);
    const parts = designs.filter((entry) => entry.source !== 'baseline').map((entry) => entry.part);
    for (const part of parts) coveredParts.add(part);
    // Valid emitted options carry a physical pose key; union stable keys so
    // snap-notation variants are not double counted across rounds/instances.
    const pool = [];
    const generated = generateTargetOptions({
      model: { parts: [target] }, catalog, target, baseDef,
      explicitAlternatives, targetParentId: null,
      optionsByTarget: new Map(), blocked: [], locks: new Map(),
      limits: config, collectPool: pool,
    });
    for (const option of generated) {
      if (option.partNo && option.after) coveredPoseKeys.add(stableValueKey([option.partNo, option.after]));
    }
    perRound.push({ round: config.name, designs: parts.length });
  }
  const omittedParts = [...fullParts].filter((part) => !coveredParts.has(part)).sort(byString);
  return {
    partId: target.id,
    full: fullParts.size,
    covered: coveredParts.size,
    omitted: omittedParts.length,
    omittedParts,
    coveredPoseKeys,
    perRound,
  };
}

/**
 * Compact, honest adaptive summary. `rounds` is capped so a 100-trial search
 * cannot produce a huge report; `nonExhaustiveReasons` is the machine-readable
 * answer to "why is this not a claim of uniqueness".
 */
export function buildAdaptiveStats({
  rounds = [],
  stopReason = 'exhausted',
  partNumbersCovered = 0,
  catalogCoverage = [],
  prefiltered = {},
  remainingCombinations = 0,
  nonExhaustiveReasons = [],
  limits = null,
}) {
  const reasons = [...new Set(nonExhaustiveReasons.filter((x) => typeof x === 'string' && x))].sort(byString);
  return {
    enabled: true,
    rounds: rounds.slice(0, 8),
    partNumbersCovered,
    catalogCoverage,
    prefiltered,
    remainingCombinations,
    stopReason,
    exhaustive: reasons.length === 0,
    nonExhaustiveReasons: reasons.slice(0, 12),
    limits,
  };
}

export default adaptiveRounds;
