/**
 * @fileoverview Phase 41 B: finite joint hypotheses over real directory families
 * and real snapping. Synchronous, deterministic, read-only and fail-closed.
 *
 * solvePartHypotheses(model, catalog, options) enumerates bounded alternatives
 * for 1..3 existing target instances, replays every complete change set through
 * the production validator / seam / motion / assembly audits / real connector
 * solver and assembly recompute, and never writes back or confirms identity.
 */
import { validate } from '../core.js';
import { partBoxes } from '../collision/boxes.js';
import { partConnectors, snapPart } from '../connectors/matching.js';
import { STRICT_OPTS } from '../convert/trial-substitutions.js';
import { createFieldGuard } from './field-guard.js';
import { boxesSignature, byString, clone, connectorsSignature, getDef, isObj } from './group-geometry.js';
import {
  candidateIssue,
  collectHypothesisLocks,
  generateTargetOptions,
  hypothesisGeometrySupported,
  stableValueKey,
  validateFreshReview,
} from './part-hypotheses-candidates.js';
import { LOCK_SOURCE, markAllLocksStrict, recordLockSource } from './part-hypotheses-locks.js';
import { collectBaselineContext, evaluateHypothesis } from './part-hypotheses-evaluate.js';
import {
  adaptiveCatalogCoverage,
  adaptiveCombinationLimit,
  adaptiveRoundBudgetCap,
  adaptiveRounds,
  buildAdaptiveStats,
  diversityOrderOptions,
  interleaveCombinations,
  multiTargetOptionLimit,
  optionPhysicalEquivalenceKey,
} from './adaptive-part-search.js';
import { SHAPE_EVIDENCE_FORMAT, SHAPE_EVIDENCE_INTERNAL } from './part-hypotheses-shape-evidence.js';

export const PART_HYPOTHESES_FORMAT = 'brickkit-part-hypotheses/1';

const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;
const MAX_TARGETS = 3;
const MAX_BLOCKED = 80;
const HEX64 = /^[0-9a-f]{64}$/;
const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

export function partHypothesisIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  return out;
}

function normalizedPartIds(raw, errors) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_TARGETS) {
    errors.push(partHypothesisIssue('invalid-part-ids', `options.partIds 必须是 1..${MAX_TARGETS} 个现有实例 id`));
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const id of raw.slice().sort(byString)) {
    if (typeof id !== 'string' || !id || seen.has(id)) {
      errors.push(partHypothesisIssue('invalid-part-ids', 'partIds 必须是非空且互不重复的实例 id'));
      return [];
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeAlternatives(raw, partIds, errors) {
  if (raw === undefined) return new Map();
  if (!isObj(raw)) {
    errors.push(partHypothesisIssue('invalid-alternatives', 'options.alternatives 必须是 { partId: string[] } 映射'));
    return new Map();
  }
  const out = new Map();
  const allowed = new Set(partIds);
  for (const [id, list] of Object.entries(raw).sort(([a], [b]) => byString(a, b))) {
    if (!allowed.has(id)) {
      errors.push(partHypothesisIssue('invalid-alternatives', `alternatives 指向非目标实例 ${id}`, { partId: id }));
      continue;
    }
    if (!Array.isArray(list)) {
      errors.push(partHypothesisIssue('invalid-alternatives', `${id} 的候选必须是字符串数组`, { partId: id }));
      continue;
    }
    const unique = [];
    const seen = new Set();
    let bad = false;
    for (const value of list) {
      if (typeof value !== 'string' || !value) {
        bad = true;
        continue;
      }
      if (seen.has(value)) continue;
      seen.add(value);
      unique.push(value);
    }
    if (bad) {
      errors.push(partHypothesisIssue('invalid-alternatives', `${id} 的候选包含非法件号`, { partId: id }));
      continue;
    }
    out.set(id, unique);
  }
  return out;
}

function dependencyOrder(partIds, model) {
  const set = new Set(partIds);
  const parent = new Map();
  for (const id of partIds) {
    const p = model.parts.find((row) => row?.id === id);
    const on = p && isObj(p.snap) ? p.snap.on : null;
    parent.set(id, set.has(on) ? on : null);
  }
  const out = [];
  const state = new Map();
  const visit = (id, stack = []) => {
    if (state.get(id) === 'done') return true;
    if (state.get(id) === 'visit' || stack.includes(id)) return false;
    state.set(id, 'visit');
    const up = parent.get(id);
    if (up && !visit(up, [...stack, id])) return false;
    state.set(id, 'done');
    out.push(id);
    return true;
  };
  for (const id of partIds.slice().sort(byString)) if (!visit(id)) return null;
  return out;
}

function optionDependentConsistent(option, current) {
  if (!option.dependsOn) return true;
  for (const [pid, key] of Object.entries(option.dependsOn).sort(([a], [b]) => byString(a, b))) {
    if (current.get(pid)?.key !== key) return false;
  }
  return true;
}

/**
 * Verify whether `childAfter` snapped to `parentAfter` remains physically valid
 * and aligned with `src/core/assembly/mounts.js` `recompute` (`snapPart` defaults
 * `stud ?? 0` / `receptor ?? 0`, `under` flip, `s.rot` / `s.up`, and `s.along`).
 * Returns `true` when incompatibility cannot be proven so strict validation decides.
 */
export function baselineChildStillSnaps(parentAfter, childAfter, catalog) {
  const s = childAfter?.snap;
  if (!isObj(s) || s.on !== parentAfter?.id) return true;
  if (childAfter.subassembly || childAfter.mount) return true;
  const pDef = getDef(catalog, parentAfter.part);
  const cDef = getDef(catalog, childAfter.part);
  if (!pDef || !cDef || !Array.isArray(parentAfter.at) || !Array.isArray(childAfter.at)) return true;
  const hasStud = Object.hasOwn(s, 'stud');
  const hasRec = Object.hasOwn(s, 'receptor');
  if (hasStud !== hasRec) return true;
  const studIdx = hasStud ? s.stud : 0;
  const recIdx = hasRec ? s.receptor : 0;
  if (!Number.isInteger(studIdx) || studIdx < 0 || !Number.isInteger(recIdx) || recIdx < 0) return true;
  const childSpec = {
    ...childAfter,
    rot: s.rot !== undefined ? s.rot : (childAfter.rot || 0),
    ...(s.up !== undefined ? { up: s.up } : { up: undefined }),
  };
  const snapOpts = {
    under: Boolean(s.under),
    ...(s.along !== undefined ? { along: s.along } : {}),
  };
  let snapped;
  try {
    snapped = snapPart(parentAfter, pDef, studIdx, childSpec, cDef, recIdx, snapOpts);
  } catch (err) {
    const msg = err?.message || '';
    if (/^(父零件|子零件|沿杆偏移 along|snap 结果不成立)/.test(msg)) return false;
    return true;
  }
  if ((snapped.rot ?? 0) !== (childAfter.rot ?? 0) || (snapped.up || '+y') !== (childAfter.up || '+y')) {
    return false;
  }
  try {
    return boxesSignature(partBoxes(snapped, cDef)) === boxesSignature(partBoxes(childAfter, cDef))
      && connectorsSignature(partConnectors(snapped, cDef)) === connectorsSignature(partConnectors(childAfter, cDef));
  } catch {
    return true;
  }
}

function buildComboEntry(order, chosen) {
  const changed = chosen.filter((o) => o.key !== 'baseline');
  if (!changed.length) return null;
  const keys = chosen.map((o) => o.key).join('|');
  const score = chosen.reduce((sum, o) => sum + o.score, 0);
  const identityChanges = chosen.filter((o) => o.partChanged).length;
  const poseChanges = changed.length - identityChanges;
  const equivDuplicates = chosen.filter((o) => o._equivDup === true).length;
  return {
    options: chosen,
    targetIds: order.slice(),
    keys,
    changeCount: changed.length,
    identityChanges,
    poseChanges,
    equivDuplicates,
    // Prefer genuine part-number changes and joint branches over same-shape
    // rotations / snap-notation variants when the trial budget is limited.
    priority: identityChanges * 100 + changed.length * 10 - poseChanges,
    score,
  };
}

export function enumerateCombinations(order, optionsByTarget, pruneOpts = null) {
  const k = order.length;
  const lists = order.map((id) => optionsByTarget.get(id) || []);
  if (!k || lists.some((l) => !l.length)) return [];

  const orderSet = pruneOpts?.pruneBrokenChildBaseline ? new Set(order) : null;
  const catalog = pruneOpts?.catalog || null;
  const maxCombinations = Number.isInteger(pruneOpts?.maxCombinations) && pruneOpts.maxCombinations > 0
    ? pruneOpts.maxCombinations
    : Number.POSITIVE_INFINITY;

  const isOptionCompatible = (option, chosenById, countPruned = true) => {
    if (!optionDependentConsistent(option, chosenById)) return false;
    if (orderSet && catalog && option.key === 'baseline') {
      const snapOn = option.after?.snap?.on;
      if (typeof snapOn === 'string' && orderSet.has(snapOn)) {
        const parentOpt = chosenById.get(snapOn);
        if (parentOpt && parentOpt.key !== 'baseline'
          && !baselineChildStillSnaps(parentOpt.after, option.after, catalog)) {
          if (countPruned && pruneOpts) pruneOpts.incompatibleChildBaseline += 1;
          return false;
        }
      }
    }
    return true;
  };

  // Pre-index dependsOn buckets for faster parent-child matching and exact
  // realizable space counting (without allocating full Cartesian tuples).
  const depInfo = lists.map((list) => {
    const depParent = list.find((o) => o.dependsOn)?.dependsOn
      ? Object.keys(list.find((o) => o.dependsOn).dependsOn)[0]
      : null;
    if (!depParent) return null;
    const baseline = [];
    const byParentKey = new Map();
    for (const o of list) {
      if (o.key === 'baseline' || !o.dependsOn?.[depParent]) {
        baseline.push(o);
      } else {
        const pk = o.dependsOn[depParent];
        if (!byParentKey.has(pk)) byParentKey.set(pk, []);
        byParentKey.get(pk).push(o);
      }
    }
    return { depParent, baseline, byParentKey };
  });

  const matchingOptionsFor = (depth, chosenById, countPruned = true) => {
    const info = depInfo[depth];
    const pOpt = info ? chosenById.get(info.depParent) : null;
    const parentMatched = pOpt ? (info.byParentKey.get(pOpt.key) || []) : [];
    const candidates = info ? [...info.baseline, ...parentMatched] : lists[depth];
    const outList = [];
    for (const o of candidates) {
      if (isOptionCompatible(o, chosenById, countPruned)) outList.push(o);
    }
    return outList;
  };

  const countRealizableCombinations = () => {
    if (!Number.isFinite(maxCombinations)) return Number.POSITIVE_INFINITY;
    const chosenById = new Map();
    let total = 0;
    const countWalk = (depth, changedAny) => {
      if (depth === k - 1) {
        const info = depInfo[depth];
        if (!info) {
          if (!orderSet || !catalog) {
            total += lists[depth].length - (changedAny ? 0 : 1);
            return;
          }
          for (const o of lists[depth]) {
            if (!changedAny && o.key === 'baseline') continue;
            if (isOptionCompatible(o, chosenById, false)) total += 1;
          }
          return;
        }
        const matched = matchingOptionsFor(depth, chosenById, false);
        for (const o of matched) {
          if (!changedAny && o.key === 'baseline') continue;
          total += 1;
        }
        return;
      }
      const id = order[depth];
      const candidates = matchingOptionsFor(depth, chosenById, false);
      for (const o of candidates) {
        chosenById.set(id, o);
        countWalk(depth + 1, changedAny || o.key !== 'baseline');
      }
      chosenById.delete(id);
    };
    countWalk(0, false);
    return total;
  };

  const naiveProduct = lists.reduce((acc, l) => acc * l.length, 1);
  const out = [];
  const current = new Map();
  const realizableTotal = naiveProduct <= maxCombinations ? naiveProduct : countRealizableCombinations();

  if (k <= 1 || realizableTotal <= maxCombinations) {
    const walk = (depth) => {
      if (depth === k) {
        const entry = buildComboEntry(order, order.map((id) => current.get(id)));
        if (entry) out.push(entry);
        return;
      }
      const id = order[depth];
      for (const option of lists[depth]) {
        if (!isOptionCompatible(option, current, true)) continue;
        current.set(id, option);
        walk(depth + 1);
      }
      current.delete(id);
    };
    walk(0);
    if (pruneOpts) pruneOpts.comboTruncated = 0;
  } else {
    // Stratified bounded generation for huge Cartesian spaces (e.g. 3 independent targets):
    // 1) All valid single-target changes; 2) progressive rank-sum waves for weights 2..k.
    const baselines = lists.map((l) => l.find((o) => o.key === 'baseline') || l[0]);
    const nonBaselines = lists.map((l) => l.filter((o) => o.key !== 'baseline'));

    // Wave 1: all valid single-target repairs (changeCount === 1).
    for (let d = 0; d < k && out.length < maxCombinations; d++) {
      for (const cand of nonBaselines[d]) {
        if (out.length >= maxCombinations) break;
        current.clear();
        let valid = true;
        const chosen = [];
        for (let j = 0; j < k; j++) {
          const opt = j === d ? cand : baselines[j];
          if (!isOptionCompatible(opt, current, true)) { valid = false; break; }
          current.set(order[j], opt);
          chosen.push(opt);
        }
        if (valid) {
          const entry = buildComboEntry(order, chosen);
          if (entry) out.push(entry);
        }
      }
    }

    // Waves 2..k: deterministic rank-sum progressive deepening up to maxCombinations.
    const indexTuplesByWeight = [];
    const buildSubsets = (start, need, acc) => {
      if (acc.length === need) { indexTuplesByWeight.push(acc.slice()); return; }
      for (let i = start; i <= k - (need - acc.length); i++) {
        acc.push(i);
        buildSubsets(i + 1, need, acc);
        acc.pop();
      }
    };
    const seenKeys = new Set(out.map((c) => c.keys));
    for (let w = 2; w <= k && out.length < maxCombinations; w++) {
      indexTuplesByWeight.length = 0;
      buildSubsets(0, w, []);
      const remainingWeights = k - w + 1;
      const quotaLeft = maxCombinations - out.length;
      const waveTarget = w === k ? maxCombinations : out.length + Math.max(1, Math.floor(quotaLeft / remainingWeights));
      const maxRankSum = indexTuplesByWeight.reduce(
        (mx, dims) => Math.max(mx, dims.reduce((s, d) => s + Math.max(0, nonBaselines[d].length - 1), 0)),
        0
      );
      for (let rankSum = 0; rankSum <= maxRankSum && out.length < waveTarget && out.length < maxCombinations; rankSum++) {
        for (const dims of indexTuplesByWeight) {
          if (out.length >= waveTarget || out.length >= maxCombinations) break;
          const activeSet = new Set(dims);
          const pick = new Array(k);
          const fillWave = (dIdx, activePos, budgetLeft) => {
            if (out.length >= waveTarget || out.length >= maxCombinations) return;
            if (dIdx === k) {
              if (budgetLeft !== 0) return;
              const entry = buildComboEntry(order, pick.slice());
              if (entry && !seenKeys.has(entry.keys)) {
                seenKeys.add(entry.keys);
                out.push(entry);
              }
              return;
            }
            if (!activeSet.has(dIdx)) {
              const bOpt = baselines[dIdx];
              if (!isOptionCompatible(bOpt, current, true)) return;
              current.set(order[dIdx], bOpt);
              pick[dIdx] = bOpt;
              fillWave(dIdx + 1, activePos, budgetLeft);
              current.delete(order[dIdx]);
              return;
            }
            const remainingActive = dims.length - activePos - 1;
            const list = nonBaselines[dIdx];
            const minR = remainingActive === 0 ? budgetLeft : 0;
            const maxR = Math.min(budgetLeft, list.length - 1);
            for (let r = minR; r <= maxR && out.length < waveTarget && out.length < maxCombinations; r++) {
              const opt = list[r];
              if (!isOptionCompatible(opt, current, true)) continue;
              current.set(order[dIdx], opt);
              pick[dIdx] = opt;
              fillWave(dIdx + 1, activePos + 1, budgetLeft - r);
            }
            current.delete(order[dIdx]);
          };
          current.clear();
          fillWave(0, 0, rankSum);
        }
      }
    }
    if (pruneOpts) pruneOpts.comboTruncated = Math.max(0, realizableTotal - out.length);
  }

  out.sort((a, b) => b.priority - a.priority
    || a.score - b.score
    || byString(a.keys, b.keys));
  return out;
}

/**
 * Phase 42 C adaptive path. Same validators, same budget accounting, but the
 * candidate space is grown in bounded rounds (diversity-first seed → Phase 41
 * limits → expanded hard cap). Every complete change set is evaluated at most
 * once across all rounds, so retries never charge the trial budget twice.
 */
function solveAdaptive({
  model,
  catalog,
  alternatives,
  evidenceByTarget,
  maxTrials,
  byId,
  baselineReport,
  baselineContext,
  locks,
  fieldGuard,
  targetOrder,
  stats,
  hypotheses,
  blocked,
  errors,
}) {
  // Global union of unique change sets across all rounds. Budget, combinations
  // and "remaining" are always measured against this union, never against the
  // largest per-round count: later rounds may reuse or narrow earlier options.
  const seenHypotheses = new Set();
  const evaluatedHypotheses = new Set();
  const seenDiagnosticKeys = new Set();
  const covered = new Set();
  const catalogCoverage = new Map();
  const prefiltered = { noOp: 0, frozen: 0, incompatibleChildBaseline: 0 };
  const nonExhaustive = new Set();
  const roundLogs = [];
  const rounds = adaptiveRounds(maxTrials);
  const deferredCombos = new Map();
  // Exclusions are keyed by stable diagnostics instead of summed per round:
  // 98 + 94 + 90 must not become 282 for a 102-member catalog family.
  const exclusionKeys = new Set();
  let stopReason = 'exhausted';
  let bailed = false;
  let budgetExhausted = false;
  let zeroBudget = false;

  const blockUnique = (entry) => {
    const key = JSON.stringify([entry.partId || '', entry.code, entry.msg]);
    if (seenDiagnosticKeys.has(key)) return false;
    seenDiagnosticKeys.add(key);
    if (blocked.length < MAX_BLOCKED) blocked.push(entry);
    return true;
  };
  const exclusionKeyOf = (diagnostic) => JSON.stringify([
    diagnostic.code, diagnostic.partId || '', diagnostic.count ?? null,
    diagnostic.max ?? null, diagnostic.total ?? null,
  ]);
  const omitCountOf = (diagnostic) => (
    Number.isInteger(diagnostic.omitted) && diagnostic.omitted > 0 ? diagnostic.omitted : 0
  );

  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex++) {
    const config = rounds[roundIndex];
    const diagnostics = [];
    const counts = { noOp: 0, frozen: 0, rawOptions: 0, kept: 0 };
    const optionsByTarget = new Map();
    const afterKeyByOpt = new Map();
    const perTargetCap = multiTargetOptionLimit(targetOrder.length, config.maxOptionsPerTarget);
    let optionsGenerated = 0;
    const roundExclusions = [];

    for (const id of targetOrder) {
      const target = byId.get(id);
      const lockReason = locks.get(id) || fieldGuard?.lockedReason?.(id);
      if (lockReason) {
        blockUnique(partHypothesisIssue('target-locked', `${id} 被锁定/确认，不生成候选：${lockReason}`, { partId: id }));
        optionsByTarget.set(id, []);
        continue;
      }
      const baseDef = getDef(catalog, target.part);
      if (!baseDef || !hypothesisGeometrySupported(target, baseDef)) {
        blockUnique(partHypothesisIssue('target-geometry-unsupported', `${id} 的基线 ${String(target.part)} 不是可自动求解的刚性几何`, { partId: id }));
        optionsByTarget.set(id, []);
        continue;
      }
      if (baselineContext.failures.has(id)) {
        blockUnique(partHypothesisIssue('baseline-geometry-failed', `${id} 的基线几何无效：${baselineContext.failures.get(id)}`, { partId: id }));
        optionsByTarget.set(id, []);
        continue;
      }
      const neighbors = baselineContext.neighbors.get(id) || [];
      const hasSnapTie = Boolean(target.snap?.on) || model.parts.some((p) => p?.snap?.on === id);
      if (!neighbors.length && !hasSnapTie) {
        blockUnique(partHypothesisIssue('no-connector-evidence', `${id} 没有真实直接扣合或 snap 依赖，缺少连接证据`, { partId: id }));
        optionsByTarget.set(id, []);
        continue;
      }
      const parentId = target.snap?.on && byId.has(target.snap.on) && targetOrder.includes(target.snap.on)
        ? target.snap.on
        : null;
      const pool = [];
      const generated = generateTargetOptions({
        model,
        catalog,
        target,
        baseDef,
        explicitAlternatives: alternatives.get(id),
        targetParentId: parentId,
        optionsByTarget,
        blocked: diagnostics,
        locks,
        limits: config,
        collectPool: pool,
        counts,
        evidenceDesigns: roundIndex === 0 ? null : (evidenceByTarget.get(id)?.designs ?? null),
      });
      optionsGenerated += generated.length;
      const baselineOption = generated[0] || {
        key: 'baseline', partNo: target.part, after: clone(target), dependsOn: null,
      };
      const parentByKey = parentId
        ? new Map((optionsByTarget.get(parentId) || []).map((o) => [o.key, o]))
        : null;
      const compatiblePool = parentByKey
        ? pool.filter((option) => {
          const depKey = option?.dependsOn?.[parentId];
          const pOpt = depKey ? parentByKey.get(depKey) : null;
          if (!pOpt || option?.after?.snap?.on !== parentId) return true;
          const ok = baselineChildStillSnaps(pOpt.after, option.after, catalog);
          if (!ok) prefiltered.incompatibleChildBaseline += 1;
          return ok;
        })
        : pool;
      const physKeys = new Map();
      const ordered = diversityOrderOptions(compatiblePool, catalog, physKeys);
      const opts = [baselineOption, ...ordered].slice(0, perTargetCap);
      const postFilterOmitted = Math.max(0, compatiblePool.length - Math.max(0, opts.length - 1));
      if (postFilterOmitted > 0) {
        roundExclusions.push({
          code: 'candidate-options-truncated',
          partId: id,
          omitted: postFilterOmitted,
          msg: `${id} 的姿态候选超过上限，${postFilterOmitted} 个有效分支未搜索`,
        });
        exclusionKeys.add(JSON.stringify(['candidate-options-truncated', id, null, null, null]));
      }
      const seenEquiv = new Set();
      for (const option of opts) {
        if (option.key === 'baseline') continue;
        const eqKey = physKeys.get(option) ?? optionPhysicalEquivalenceKey(option, catalog);
        option._equivDup = seenEquiv.has(eqKey);
        seenEquiv.add(eqKey);
        afterKeyByOpt.set(option, stableValueKey(option.after));
      }
      optionsByTarget.set(id, opts);
      for (const option of opts) {
        if (option.partNo && option.source !== 'shape-evidence') covered.add(option.partNo);
      }
    }
    stats.optionsGenerated += optionsGenerated;
    prefiltered.noOp += counts.noOp;
    prefiltered.frozen += counts.frozen;

    // All diagnostics are preserved except candidate-options-truncated, which is
    // recomputed above from post-filter compatiblePool so broken pruned child
    // branches are never double-counted as omitted valid options.
    const orderedDiagnostics = diagnostics.slice().sort((a, b) =>
      byString(a.partId || '', b.partId || '') || byString(a.code, b.code) || byString(a.msg, b.msg));
    for (const diagnostic of orderedDiagnostics) {
      if (diagnostic.code === 'candidate-options-truncated') continue;
      if (diagnostic.code === 'candidate-families-truncated') {
        const key = exclusionKeyOf(diagnostic);
        roundExclusions.push({
          code: diagnostic.code,
          partId: diagnostic.partId || '',
          omitted: omitCountOf(diagnostic),
          msg: diagnostic.msg,
        });
        exclusionKeys.add(key);
      } else {
        blockUnique(diagnostic);
      }
    }

    const pruneOpts = {
      pruneBrokenChildBaseline: targetOrder.length >= 2,
      catalog,
      incompatibleChildBaseline: 0,
      comboTruncated: 0,
      maxCombinations: adaptiveCombinationLimit(targetOrder.length, maxTrials),
    };
    const rawCombinations = enumerateCombinations(targetOrder, optionsByTarget, pruneOpts);
    prefiltered.incompatibleChildBaseline += pruneOpts.incompatibleChildBaseline;
    if (pruneOpts.comboTruncated > 0) {
      roundExclusions.push({
        code: 'candidate-combinations-truncated',
        partId: '',
        omitted: pruneOpts.comboTruncated,
        msg: `多目标组合空间过大，仅展开前 ${rawCombinations.length} 个分层组合，至少 ${pruneOpts.comboTruncated} 个可组合分支未展开`,
      });
      exclusionKeys.add(JSON.stringify(['candidate-combinations-truncated', '', null, null, null]));
    }
    const combinations = interleaveCombinations(rawCombinations, targetOrder);
    const comboSigOf = (combo) => {
      if (combo._sig) return combo._sig;
      const parts = [];
      for (let i = 0; i < combo.targetIds.length; i++) {
        const option = combo.options[i];
        if (option.key === 'baseline') continue;
        let ak = afterKeyByOpt.get(option);
        if (ak === undefined) {
          ak = stableValueKey(option.after);
          afterKeyByOpt.set(option, ak);
        }
        parts.push(`${JSON.stringify(combo.targetIds[i])}:${ak}`);
      }
      combo._sig = parts.length ? `[${parts.join(',')}]` : '';
      return combo._sig;
    };
    let roundUnseen = 0;
    for (const combo of combinations) {
      const signature = comboSigOf(combo);
      if (!signature) continue;
      if (!seenHypotheses.has(signature)) roundUnseen += 1;
      seenHypotheses.add(signature);
    }
    const isFinalRound = roundIndex === rounds.length - 1;
    const roundEvalLimit = adaptiveRoundBudgetCap(roundIndex, rounds.length, maxTrials, targetOrder.length);
    let roundEvaluated = 0;
    let roundFeasible = 0;
    let roundRejected = 0;
    let roundSkipped = 0;
    const runCombo = (combo) => {
      const signature = comboSigOf(combo);
      if (!signature) {
        roundSkipped += 1;
        return 'continue';
      }
      if (evaluatedHypotheses.has(signature)) {
        roundSkipped += 1;
        return 'continue';
      }
      // Budget applies only to a genuinely new unique branch. A repeated combo
      // must never consume budget or stop the round early.
      if (stats.evaluated >= maxTrials) {
        budgetExhausted = true;
        zeroBudget = maxTrials === 0;
        return 'budget';
      }
      if (!isFinalRound && stats.evaluated >= roundEvalLimit) {
        if (!deferredCombos.has(signature)) deferredCombos.set(signature, combo);
        return 'round-quota';
      }
      const changes = [];
      for (let i = 0; i < combo.targetIds.length; i++) {
        const option = combo.options[i];
        if (option.key === 'baseline') continue;
        changes.push({ partId: combo.targetIds[i], after: clone(option.after) });
      }
      evaluatedHypotheses.add(signature);
      deferredCombos.delete(signature);
      stats.evaluated += 1;
      roundEvaluated += 1;
      const verdict = evaluateHypothesis({
        model, catalog, baselineReport, baselineContext, changes, locks, fieldGuard,
      });
      if (verdict.ok) {
        hypotheses.push({
          id: `H${String(hypotheses.length + 1).padStart(2, '0')}`,
          changes,
          connections: verdict.connections,
          reasons: verdict.reasons,
        });
        stats.feasible += 1;
        roundFeasible += 1;
      } else {
        stats.rejected += 1;
        roundRejected += 1;
        blockUnique(partHypothesisIssue(verdict.code, verdict.msg, { partId: verdict.partId }));
      }
      if (fieldGuard?.bailed) {
        for (const e of fieldGuard.bailIssues) errors.push(e);
        bailed = true;
        return 'bailed';
      }
      return 'ok';
    };
    let pausedByRoundQuota = false;
    for (const combo of combinations) {
      const status = runCombo(combo);
      if (status === 'budget' || status === 'bailed') break;
      if (status === 'round-quota') {
        pausedByRoundQuota = true;
        continue;
      }
    }
    if (isFinalRound && !bailed && !budgetExhausted && !pausedByRoundQuota && deferredCombos.size > 0) {
      for (const combo of deferredCombos.values()) {
        const status = runCombo(combo);
        if (status === 'budget' || status === 'bailed') break;
      }
    }
    stats.combinations = seenHypotheses.size;
    roundLogs.push({
      round: config.name,
      limits: {
        maxPartNumbers: config.maxPartNumbers,
        maxOptionsPerTarget: config.maxOptionsPerTarget,
        maxParentAnchors: config.maxParentAnchors,
        maxPosesPerDesign: config.maxPosesPerDesign,
      },
      optionsGenerated,
      combinations: combinations.length,
      unseenCombinations: roundUnseen,
      evaluated: roundEvaluated,
      feasible: roundFeasible,
      rejected: roundRejected,
      skipped: roundSkipped,
      unresolvedExclusions: roundExclusions.length,
      exclusions: roundExclusions.map((entry) => ({
        code: entry.code, partId: entry.partId, omitted: entry.omitted, msg: entry.msg,
      })),
      budgetLeft: Math.max(0, maxTrials - stats.evaluated),
    });
    if (bailed) {
      stopReason = 'field-guard-bailed';
      nonExhaustive.add('field-guard-bailed');
      break;
    }
    if (budgetExhausted) {
      stopReason = zeroBudget ? 'trial-budget-zero' : 'budget-exhausted';
      nonExhaustive.add(zeroBudget ? 'trial-budget-zero' : 'trial-budget-exhausted');
      break;
    }
  }

  // Final accounting is a union over unique branches, not the last round's
  // rounded-up quota and not the sum of per-round exclusion messages.
  for (const id of targetOrder) {
    const target = byId.get(id);
    const baseDef = getDef(catalog, target.part);
    if (!baseDef || !hypothesisGeometrySupported(target, baseDef) || alternatives.has(id)) continue;
    catalogCoverage.set(id, adaptiveCatalogCoverage({
      catalog, target, baseDef, explicitAlternatives: undefined, rounds,
    }));
  }
  const finalCatalogOmitted = [...catalogCoverage.values()].reduce((sum, row) => sum + row.omitted, 0);
  const remaining = Math.max(0, seenHypotheses.size - evaluatedHypotheses.size);
  const unresolved = [];
  if (bailed || budgetExhausted) {
    // Budget/field-guard stop wins: even a narrow final round cannot prove the
    // full bounded search complete. Report the largest unresolved counts per
    // target/code, not the sum of overlapping per-round diagnostics.
    const byKey = new Map();
    for (const round of roundLogs) {
      for (const entry of round.exclusions) {
        const key = `${entry.code}|${entry.partId}`;
        const old = byKey.get(key);
        if (!old || entry.omitted > old.omitted) byKey.set(key, entry);
      }
    }
    unresolved.push(...byKey.values());
  } else {
    // Temporary pruning that a later round covered is no longer a limitation.
    const lastRound = roundLogs.at(-1);
    unresolved.push(...(lastRound?.exclusions || []));
  }
  // Catalog-family coverage is computed from the real supported design set.
  // Nested rounds yield 90 unresolved designs for the 102-member family.
  // Family diagnostics are always replaced by this verifiable final count;
  // per-round omitted values are only provisional and must not leak.
  const withoutFamilies = unresolved.filter((entry) => entry.code !== 'candidate-families-truncated');
  unresolved.length = 0;
  unresolved.push(...withoutFamilies);
  for (const [partId, coverage] of catalogCoverage) {
    if (coverage.omitted > 0 && !unresolved.some((entry) =>
      entry.partId === partId && entry.code === 'candidate-families-truncated')) {
      unresolved.push({
        code: 'candidate-families-truncated', partId,
        omitted: coverage.omitted,
        msg: `${partId} 的同底面目录族共 ${coverage.full} 个件号，自适应最终覆盖 ${coverage.covered} 个，${coverage.omitted} 个未搜索`,
      });
    }
  }
  for (const entry of unresolved) nonExhaustive.add(entry.code);
  if (zeroBudget && seenHypotheses.size > 0) {
    stats.truncated = true;
    nonExhaustive.add('trial-budget-zero');
    blockUnique(partHypothesisIssue('trial-budget-zero', `maxTrials=0：${seenHypotheses.size} 个联合分支未搜索`));
  }
  if (remaining > 0 && !budgetExhausted && !bailed) {
    nonExhaustive.add('search-hard-cap');
    if (stopReason === 'exhausted') stopReason = 'hard-cap';
  }
  if (unresolved.length > 0 && !budgetExhausted && !bailed && stopReason === 'exhausted') {
    stopReason = 'hard-cap';
  }
  if (budgetExhausted && remaining > 0 && !zeroBudget) {
    blockUnique(partHypothesisIssue(
      'trial-budget-exhausted',
      `试算预算 maxTrials=${maxTrials} 已用尽，${remaining} 个唯一联合分支未搜索`
    ));
  }
  if (remaining > 0 || nonExhaustive.size) stats.truncated = true;

  // Emit only unresolved final diagnostics with their real omitted counts.
  if (!bailed && !budgetExhausted && !zeroBudget) {
    const stale = [];
    for (let i = blocked.length - 1; i >= 0; i--) {
      if ((blocked[i].code === 'candidate-options-truncated'
        || blocked[i].code === 'candidate-families-truncated'
        || blocked[i].code === 'candidate-combinations-truncated')
        && !unresolved.some((entry) => entry.code === blocked[i].code
          && entry.partId === (blocked[i].partId || ''))) stale.push(i);
    }
    for (const i of stale) blocked.splice(i, 1);
  }
  for (const entry of unresolved) {
    if (entry.omitted <= 0) continue;
    blockUnique({
      code: entry.code,
      msg: entry.msg,
      ...(entry.partId ? { partId: entry.partId } : {}),
      omitted: entry.omitted,
    });
  }
  stats.candidatesTruncated = finalCatalogOmitted;

  stats.adaptive = buildAdaptiveStats({
    rounds: roundLogs,
    stopReason,
    partNumbersCovered: covered.size,
    catalogCoverage: [...catalogCoverage.values()].map((row) => ({
      partId: row.partId, full: row.full, covered: row.covered, omitted: row.omitted,
    })),
    prefiltered,
    remainingCombinations: remaining,
    nonExhaustiveReasons: [...nonExhaustive],
    limits: rounds.slice(),
  });
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Only the raw internal module result carries the marker + format + safe fields. */
function validShapeEvidenceResult(shapeEvidence) {
  return isObj(shapeEvidence)
    && shapeEvidence[SHAPE_EVIDENCE_INTERNAL] === true
    && shapeEvidence.format === SHAPE_EVIDENCE_FORMAT
    && shapeEvidence.ok === true
    && Array.isArray(shapeEvidence.errors) && shapeEvidence.errors.length === 0
    && Array.isArray(shapeEvidence.warnings)
    && isObj(shapeEvidence.targets)
    && Array.isArray(shapeEvidence.limitations)
    && shapeEvidence.identityAccepted === false && shapeEvidence.applied === 0;
}

function validShapeEvidenceRow(row) {
  return isObj(row)
    && isObj(row.trigger) && row.trigger.truncated === true
    && typeof row.status === 'string'
    && Array.isArray(row.candidates)
    && isObj(row.stats)
    && typeof row.truncated === 'boolean';
}

/**
 * Phase 44D v2: extract bounded cross-footprint designs ONLY from an internal,
 * trigger-proven raw module result.  A cleaned display copy (no symbol marker)
 * or malformed payload is ignored.  Explicit alternatives always win, and
 * non-adaptive/zero-budget callers never reach this function with evidence.
 */
function collectShapeEvidenceTargets(shapeEvidence, partIds, alternatives, catalog, maxTrials) {
  const out = new Map();
  if (!validShapeEvidenceResult(shapeEvidence)) return out;
  for (const id of partIds) {
    if (alternatives.has(id)) continue;
    if (!hasOwn(shapeEvidence.targets, id)) continue;
    const row = shapeEvidence.targets[id];
    if (!validShapeEvidenceRow(row) || row.status !== 'expanded') continue;
    if (row.trigger.maxTrials !== maxTrials) continue; // proof must match the real solver budget
    const designs = [];
    const seen = new Set();
    for (const cand of row.candidates.slice(0, 8)) {
      const part = isObj(cand) && typeof cand.part === 'string' ? cand.part : null;
      if (!part || seen.has(part) || !getDef(catalog, part)) continue;
      seen.add(part);
      designs.push({ part });
    }
    if (designs.length) out.set(id, { designs });
  }
  return out;
}

function shapeEvidenceSummary(shapeEvidence, partIds, maxTrials) {
  if (!validShapeEvidenceResult(shapeEvidence)) return null;
  const rows = [];
  let omitted = 0;
  let truncated = false;
  let insufficient = false;
  for (const id of partIds) {
    if (!hasOwn(shapeEvidence.targets, id)) continue;
    const row = shapeEvidence.targets[id];
    if (!validShapeEvidenceRow(row)) continue;
    if (row.trigger.maxTrials !== maxTrials) continue;
    const st = row.stats;
    const count = (key) => (Number.isInteger(st[key]) && st[key] > 0 ? st[key] : 0);
    const rowOmitted = count('omittedUnscanned') + count('omittedNotShortlisted')
      + count('omittedQualifiedNotEmitted') + count('skippedBoxes') + count('skippedBoxErrors')
      + count('exactEvaluationErrors');
    omitted += rowOmitted;
    if (row.truncated === true) truncated = true;
    if (row.status === 'insufficient-independent-views') insufficient = true;
    rows.push({
      partId: id,
      status: row.status,
      emitted: row.candidates.length,
      eligibleDefs: count('eligibleDefs'),
      omitted: rowOmitted,
      truncated: row.truncated === true,
      sameFootprintFull: Number.isInteger(row.trigger.full) ? row.trigger.full : null,
      sameFootprintCovered: Number.isInteger(row.trigger.covered) ? row.trigger.covered : null,
      triggerRound: typeof row.trigger.round === 'string' ? row.trigger.round : null,
      maxTrials: Number.isInteger(row.trigger.maxTrials) ? row.trigger.maxTrials : null,
      groupsOver32: row.stats.groupsOver32 === true,
    });
  }
  if (!rows.length) return null;
  return { targets: rows, omitted, truncated: truncated || omitted > 0, insufficient };
}

function applyShapeEvidenceOutcome(shapeEvidence, partIds, stats, block, maxTrials) {
  const se = shapeEvidenceSummary(shapeEvidence, partIds, maxTrials);
  if (!se) return;
  stats.shapeEvidence = se;
  const reasons = [];
  if (se.truncated) {
    stats.truncated = true;
    reasons.push('shape-evidence-expansion-bounded');
    block(partHypothesisIssue('shape-evidence-expansion-bounded',
      `形状证据跨底面候选扩展是有界枚举：${se.omitted} 个候选未纳入精确评估或未输出，不能视为完整`));
  }
  if (se.insufficient) {
    stats.truncated = true;
    reasons.push('shape-evidence-insufficient-independent-views');
    block(partHypothesisIssue('shape-evidence-insufficient-independent-views',
      '独立视角不足两个：跨底面形状证据未扩展，保持原候选域'));
  }
  if (reasons.length && isObj(stats.adaptive)) {
    const merged = [...new Set([...(Array.isArray(stats.adaptive.nonExhaustiveReasons) ? stats.adaptive.nonExhaustiveReasons : []), ...reasons])]
      .filter((x) => typeof x === 'string' && x).sort(byString);
    stats.adaptive.nonExhaustiveReasons = merged.slice(0, 12);
    stats.adaptive.exhaustive = merged.length === 0;
  }
}

/**
 * Solve bounded joint part hypotheses from real connector grammar.
 *
 * @param {object} model read-only model
 * @param {object} catalog read-only merged catalog `{ parts, colors }`
 * @param {{partIds:string[], alternatives?:object, maxTrials?:number,
 *   modelSha256?:string, observations?:object, fieldConstraints?:object,
 *   review?:object}} [options]
 * @returns {object} deterministic hypothesis report
 */
export function solvePartHypotheses(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const blocked = [];
  const hypotheses = [];
  const stats = {
    format: PART_HYPOTHESES_FORMAT,
    budget: DEFAULT_MAX_TRIALS,
    targets: 0,
    optionsGenerated: 0,
    combinations: 0,
    evaluated: 0,
    feasible: 0,
    rejected: 0,
    truncated: false,
    candidatesTruncated: 0,
  };

  const finish = (extra = {}) => {
    const result = {
      ok: errors.length === 0,
      errors,
      warnings,
      hypotheses,
      stats,
      blocked: blocked.slice(0, MAX_BLOCKED),
      identityAccepted: false,
      applied: 0,
      ...extra,
    };
    if (fieldGuard?.active) result.fieldChecks = fieldGuard.fieldChecks();
    return result;
  };
  const block = (entry) => {
    if (blocked.length < MAX_BLOCKED) blocked.push(entry);
  };

  let fieldGuard = { active: false };
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(partHypothesisIssue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(partHypothesisIssue('invalid-catalog', 'catalog 必须是含合并 parts 表的对象'));
    return finish();
  }
  if (!isObj(options)) {
    errors.push(partHypothesisIssue('invalid-options', 'options 必须是对象或省略'));
    return finish();
  }
  if (options.observations !== undefined && !isObj(options.observations)) {
    errors.push(partHypothesisIssue('invalid-observations', 'options.observations 必须是对象'));
    return finish();
  }
  if (options.modelSha256 !== undefined
    && !(typeof options.modelSha256 === 'string' && HEX64.test(options.modelSha256))) {
    errors.push(partHypothesisIssue('invalid-model-sha256', 'options.modelSha256 必须是 64 位十六进制字符串'));
    return finish();
  }
  const maxTrialsRaw = options.maxTrials === undefined ? DEFAULT_MAX_TRIALS : options.maxTrials;
  let maxTrials = DEFAULT_MAX_TRIALS;
  if (Number.isInteger(maxTrialsRaw) && maxTrialsRaw >= 0 && maxTrialsRaw <= MAX_TRIALS_LIMIT) {
    maxTrials = maxTrialsRaw;
    if (maxTrials === 0) warnings.push(partHypothesisIssue('trial-budget-zero', 'maxTrials=0：只校验基线，不执行任何联合试换'));
  } else {
    errors.push(partHypothesisIssue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数；fail closed`));
    maxTrials = 0;
  }
  stats.budget = maxTrials;

  const guardOptions = {};
  if (Object.prototype.hasOwnProperty.call(options, 'fieldConstraints')) guardOptions.fieldConstraints = options.fieldConstraints;
  if (Object.prototype.hasOwnProperty.call(options, 'observations')) guardOptions.observations = options.observations;
  if (Object.prototype.hasOwnProperty.call(options, 'modelSha256')) guardOptions.modelSha256 = options.modelSha256;
  fieldGuard = createFieldGuard(model, catalog, guardOptions);
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings) warnings.push(w);
    if (!fieldGuard.ok) {
      for (const e of fieldGuard.errors) errors.push(e);
      return finish();
    }
  }

  const freshReview = validateFreshReview(options.review, model);
  if (!freshReview.ok) {
    for (const e of freshReview.errors) errors.push(e);
    return finish();
  }
  const lockResult = collectHypothesisLocks(model, options.review, options.observations);
  if (!lockResult.ok) {
    for (const e of lockResult.errors) errors.push(e);
    return finish();
  }
  const locks = lockResult.locked;
  if (fieldGuard.active) {
    // Active field constraints are a strict lock source: even a neighbour
    // already locked by a pure snap dependency must not relax exact endpoints.
    markAllLocksStrict(locks, LOCK_SOURCE.FIELD_GUARD);
    for (const id of model.parts.filter((p) => isObj(p) && typeof p.id === 'string').map((p) => p.id)) {
      const reason = fieldGuard.lockedReason(id);
      if (reason) {
        if (!locks.has(id)) locks.set(id, reason);
        recordLockSource(locks, id, LOCK_SOURCE.FIELD_GUARD);
      }
    }
  }

  const partIds = normalizedPartIds(options.partIds, errors);
  stats.targets = partIds.length;
  if (errors.length) return finish();
  const byId = new Map();
  const indexById = new Map();
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) {
      errors.push(partHypothesisIssue('invalid-model-part', `model.parts[${i}] 缺少合法 id`));
      continue;
    }
    if (byId.has(p.id)) {
      errors.push(partHypothesisIssue('duplicate-model-part', `model.parts 存在重复 id ${p.id}`, { partId: p.id }));
      continue;
    }
    byId.set(p.id, p);
    indexById.set(p.id, i);
  }
  for (const id of partIds) {
    if (!byId.has(id)) errors.push(partHypothesisIssue('unknown-part-id', `partIds 指向不存在的实例 ${id}`, { partId: id }));
  }
  const alternatives = normalizeAlternatives(options.alternatives, partIds, errors);
  for (const [partId, list] of alternatives) {
    for (const partNo of list) {
      if (!getDef(catalog, partNo)) {
        errors.push(partHypothesisIssue('unknown-candidate-part', `显式候选 ${partNo} 不在合并目录中，拒绝静默忽略（${partId}）`, { partId }));
      }
    }
  }
  if (errors.length) return finish();
  // Phase 44D v2: only an internal raw shapeEvidence result is usable, and
  // only for adaptive searches with a positive trial budget.
  const shapeEvidenceUsable = options.adaptive === true && maxTrials > 0
    && alternatives.size === 0 && validShapeEvidenceResult(options.shapeEvidence);
  const evidenceByTarget = shapeEvidenceUsable
    ? collectShapeEvidenceTargets(options.shapeEvidence, partIds, alternatives, catalog, maxTrials)
    : new Map();

  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(partHypothesisIssue('baseline-validation-failed', `基线校验异常：${e?.message || String(e)}`));
    return finish();
  }
  if (!baselineReport.ok || (baselineReport.errors || []).length) {
    errors.push(partHypothesisIssue('baseline-invalid', `基线已有 ${(baselineReport.errors || []).length} 条结构错误，禁止在其上生成自动假设`));
    return finish();
  }
  warnings.push(partHypothesisIssue('baseline-scope', '审计固定为 seamAudit + motionAudit + assemblyAudit + strictAssembly + submodel；候选不得新增任何 error/warning'));
  warnings.push(partHypothesisIssue('evidence-not-identity', '颜色、外观评分、件号顺序与 review 候选排名不作为身份确认证据'));
  for (const w of baselineReport.warnings || []) {
    warnings.push(partHypothesisIssue('baseline-warning', `基线预存告警 ${w.code || 'unknown'}：${w.msg || ''}`));
  }
  const baselineContext = collectBaselineContext(model, catalog);
  if (baselineContext.recompError) {
    warnings.push(partHypothesisIssue('baseline-recompute-failed', `基线装配重算存在预存失败（${baselineContext.recompError}），所有候选将因无法回放而拒绝`));
  }
  if (baselineContext.failures.size) {
    warnings.push(partHypothesisIssue('baseline-geometry-failed', `基线几何签名生成失败：${sample([...baselineContext.failures.keys()])}`));
  }
  if (fieldGuard?.bailed) {
    for (const e of fieldGuard.bailIssues) errors.push(e);
    return finish();
  }

  const targetOrder = dependencyOrder(partIds, model);
  if (!targetOrder) {
    errors.push(partHypothesisIssue('cyclic-targets', '目标实例之间存在 snap.on 环，拒绝联合求解'));
    return finish();
  }
  if (options.adaptive === true) {
    solveAdaptive({
      model, catalog, alternatives, evidenceByTarget, maxTrials, byId, baselineReport, baselineContext,
      locks, fieldGuard, targetOrder, stats, hypotheses, blocked, errors,
    });
    if (shapeEvidenceUsable) applyShapeEvidenceOutcome(options.shapeEvidence, partIds, stats, block, maxTrials);
    return finish();
  }
  const optionsByTarget = new Map();
  const generationDiagnostics = [];
  for (const id of targetOrder) {
    const target = byId.get(id);
    const lockReason = locks.get(id) || fieldGuard?.lockedReason?.(id);
    if (lockReason) {
      block(partHypothesisIssue('target-locked', `${id} 被锁定/确认，不生成候选：${lockReason}`, { partId: id }));
      optionsByTarget.set(id, []);
      continue;
    }
    const baseDef = getDef(catalog, target.part);
    if (!baseDef || !hypothesisGeometrySupported(target, baseDef)) {
      block(partHypothesisIssue('target-geometry-unsupported', `${id} 的基线 ${String(target.part)} 不是可自动求解的刚性几何`, { partId: id }));
      optionsByTarget.set(id, []);
      continue;
    }
    if (baselineContext.failures.has(id)) {
      block(partHypothesisIssue('baseline-geometry-failed', `${id} 的基线几何无效：${baselineContext.failures.get(id)}`, { partId: id }));
      optionsByTarget.set(id, []);
      continue;
    }
    const neighbors = baselineContext.neighbors.get(id) || [];
    const hasSnapTie = Boolean(target.snap?.on) || model.parts.some((p) => p?.snap?.on === id);
    if (!neighbors.length && !hasSnapTie) {
      block(partHypothesisIssue('no-connector-evidence', `${id} 没有真实直接扣合或 snap 依赖，缺少连接证据`, { partId: id }));
      optionsByTarget.set(id, []);
      continue;
    }
    const parentId = target.snap?.on && byId.has(target.snap.on) && partIds.includes(target.snap.on)
      ? target.snap.on
      : null;
    const diagnostics = [];
    const generated = generateTargetOptions({
      model,
      catalog,
      target,
      baseDef,
      explicitAlternatives: alternatives.get(id),
      targetParentId: parentId,
      optionsByTarget,
      blocked: diagnostics,
      locks,
    });
    optionsByTarget.set(id, generated);
    stats.optionsGenerated += generated.length;
    generationDiagnostics.push(...diagnostics);
  }
  const seenDiagnostics = new Set();
  const orderedDiagnostics = generationDiagnostics.slice().sort((a, b) =>
    byString(a.partId || '', b.partId || '') || byString(a.code, b.code) || byString(a.msg, b.msg));
  for (const d of orderedDiagnostics) {
    const key = JSON.stringify([d.partId || '', d.code, d.msg]);
    if (seenDiagnostics.has(key)) continue;
    seenDiagnostics.add(key);
    block(d);
    if (d.code === 'candidate-options-truncated' || d.code === 'candidate-families-truncated') {
      stats.candidatesTruncated += Number.isInteger(d.omitted) && d.omitted > 0 ? d.omitted : 0;
      stats.truncated = true;
    }
  }

  const combinations = enumerateCombinations(targetOrder, optionsByTarget);
  stats.combinations = combinations.length;
  if (!combinations.length) {
    if (maxTrials === 0) stats.truncated = false;
    return finish();
  }
  const seenHypotheses = new Set();
  let budgetExhausted = false;
  for (const combo of combinations) {
    if (stats.evaluated >= maxTrials) {
      budgetExhausted = true;
      stats.truncated = true;
      break;
    }
    const changes = [];
    for (let i = 0; i < combo.targetIds.length; i++) {
      const id = combo.targetIds[i];
      const opt = combo.options[i];
      if (opt.key === 'baseline') continue;
      changes.push({ partId: id, after: clone(opt.after) });
    }
    if (!changes.length) continue;
    const signature = stableValueKey(changes);
    if (seenHypotheses.has(signature)) continue;
    seenHypotheses.add(signature);
    stats.evaluated += 1;
    const verdict = evaluateHypothesis({
      model,
      catalog,
      baselineReport,
      baselineContext,
      changes,
      locks,
      fieldGuard,
    });
    if (verdict.ok) {
      hypotheses.push({
        id: `H${String(hypotheses.length + 1).padStart(2, '0')}`,
        changes,
        connections: verdict.connections,
        reasons: verdict.reasons,
      });
      stats.feasible += 1;
    } else {
      stats.rejected += 1;
      block(partHypothesisIssue(verdict.code, verdict.msg, { partId: verdict.partId }));
    }
    if (fieldGuard?.bailed) {
      for (const e of fieldGuard.bailIssues) errors.push(e);
      stats.truncated = true;
      break;
    }
  }
  if (stats.evaluated < combinations.length) stats.truncated = true;
  if (budgetExhausted) {
    block(partHypothesisIssue('trial-budget-exhausted', `试算预算 maxTrials=${maxTrials} 已用尽，${combinations.length - stats.evaluated} 个联合分支未搜索`));
  }
  if (maxTrials === 0 && combinations.length) {
    stats.truncated = true;
    block(partHypothesisIssue('trial-budget-zero', `maxTrials=0：${combinations.length} 个联合分支未搜索`));
  }
  return finish();
}

export default solvePartHypotheses;
