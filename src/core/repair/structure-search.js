/**
 * Phase 45 A: physical structure solver for read-only photo review.
 *
 * `solveStructure(model, catalog, options)` turns real multi-view structure
 * hints into bounded atomic structural hypotheses and strictly validates each
 * one through the production pipeline (`snapPart` / `STRICT_OPTS` validate /
 * `recompute`). It never writes back, never confirms an identity and never
 * recommends uniquely on its own (ranking is Phase 45 B's job).
 *
 * Options (all optional except `review`):
 *   - `review`       fresh part-review report (`runPartReview` output) used for
 *                    lock provenance; a missing/inconsistent review fails closed.
 *   - `hints`        untrusted `{ anchors:[{parentId,stud,support}],
 *                    removeIds:string[], groups:string[][] }` from `locateStructure`.
 *   - `maxTrials`    integer 0..100, budget of complete strict trials (default 24).
 *   - `mode`         'auto' | 'add' | 'remove' | 'rebuild' (default 'auto').
 *   - `partNumbers`  explicit bounded design domain (`string[]`); omitted → the
 *                    disclosed bounded auto brick/plate family (never the whole
 *                    catalogue).
 *   - `maxCandidates` optional enumeration cap (1..240; default
 *                    `min(240, max(16, maxTrials*4))`) separate from `maxTrials`.
 *   - `observations` optional observations (user-confirmed locked facts).
 *   - `modelSha256`  optional 64-hex model hash (validated as in part hypotheses).
 *   - `fieldConstraints` is NOT supported (structural add/remove cannot be
 *                    independently verified by the field-delta guard) → fails
 *                    closed with `field-constraints-unsupported`.
 *
 * Result (plain object, deterministic, no paths/frames/buffers/timestamps):
 *   { ok, errors[], warnings[], hypotheses:[{id,kind,removeIds,addParts}],
 *     blocked[], stats{truncated,...}, limitations[], applied:0,
 *     identityAccepted:false }
 *
 * Pure, synchronous, read-only: inputs are never mutated.
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { STRICT_OPTS } from '../convert/trial-substitutions.js';
import { createFieldGuard } from './field-guard.js';
import { byString, clone, isObj } from './group-geometry.js';
import { collectHypothesisLocks, validateFreshReview } from './part-hypotheses-candidates.js';
import { collectBaselineContext } from './part-hypotheses-evaluate.js';
import { normalizeStructureHints, HINT_LIMITS } from './structure-search-hints.js';
import {
  AUTO_PART_FAMILY,
  STRUCTURE_SEARCH_FORMAT,
  STRUCTURE_SEARCH_LIMITS,
  compareStructureCandidates,
  enumerateStructureCandidates,
  resolveStructureDomain,
  structureEnumerationScope,
} from './structure-search-candidates.js';
import { analyzeBaselineStructure, evaluateStructureCandidate } from './structure-search-evaluate.js';
import { solveStructureExtended } from './structure-search-extended.js';

export { AUTO_PART_FAMILY, STRUCTURE_SEARCH_FORMAT, STRUCTURE_SEARCH_LIMITS };

const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;
const MAX_BLOCKED = 80;
const HEX64 = /^[0-9a-f]{64}$/;
const MODES = new Set(['auto', 'add', 'remove', 'rebuild']);

const LIMITATIONS = Object.freeze([
  '本求解器只生成供人工复核的原子结构候选（新增/移除/小区域重拼），不自动写回模型、不确认零件身份、不改变锁或照片清单。',
  '新增零件的颜色只是估计值（取被移除件或父件颜色），绝不写 confirmed；候选可行或证据支持度高都不等于身份确认。',
  'hints 不受信任：只有通过父件/stud/相邻性核验的条目参与搜索；条目级问题只记诊断，容器非法则失败关闭。',
  '自动件号域只是有界的常用砖/板族，不代表完整目录（omittedByScope 如实披露）；受限域需显式传 partNumbers。',
  '预算分别限制前置枚举（maxCandidates/probe 上限）与完整严格试算（maxTrials）；任一侧截断都会置 stats.truncated 并给出原因。',
  '每个候选都经真实 snapPart、严格 validate(STRICT_OPTS)、碰撞、锁不变量与 recompute 回放；不放松任何既有阈值。',
]);

export function structureSearchIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  return out;
}

/**
 * Shared replay definition: clone the baseline, delete `removeIds`, append
 * `addParts` in order, then run the production `recompute`. Returned model is a
 * fresh clone; the baseline is never mutated.
 */
export function replayStructureHypothesis(model, hypothesis, catalog) {
  const removed = new Set(Array.isArray(hypothesis?.removeIds) ? hypothesis.removeIds : []);
  const replayed = clone(model);
  replayed.parts = replayed.parts.filter((p) => !(isObj(p) && typeof p.id === 'string' && removed.has(p.id)));
  for (const a of Array.isArray(hypothesis?.addParts) ? hypothesis.addParts : []) replayed.parts.push(clone(a));
  return recompute(replayed, catalog);
}

/**
 * Solve bounded atomic structural hypotheses around real multi-view hints.
 *
 * @param {object} model read-only model
 * @param {object} catalog merged catalog `{ parts, colors }`
 * @param {object} [options]
 * @returns {object} deterministic structure search report
 */
export function solveStructure(model, catalog, options = {}) {
  // Phase 46 A: selective opt-in for the extended search. Default path (no
  // `extended: true`) stays byte-compatible with Phase 45.
  if (isObj(options) && options.extended === true) {
    return solveStructureExtended(model, catalog, options);
  }
  const errors = [];
  const warnings = [];
  const blocked = [];
  const hypotheses = [];
  const reasons = [];
  const stats = {
    format: STRUCTURE_SEARCH_FORMAT,
    mode: null,
    budget: { maxTrials: 0, enumerationCap: 0, probeLimit: 0 },
    domain: null,
    evidence: null,
    enumeration: null,
    trials: { budget: 0, evaluated: 0, feasible: 0, rejected: 0, remaining: 0, truncated: false, rejectedByCode: {} },
    // top-level mirror of stats.trials.evaluated (compact summary consumers,
    // e.g. Phase 45 C's stage summary, check this integer against maxTrials)
    evaluated: 0,
    colorEstimated: true,
    truncated: false,
    reasons,
  };

  const blockedSeen = new Set();
  const block = (entry) => {
    if (!isObj(entry) || typeof entry.code !== 'string') return;
    const key = JSON.stringify([entry.code, entry.partId || '', entry.msg || '', entry.omitted ?? null]);
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    if (blocked.length < MAX_BLOCKED) blocked.push(entry);
  };
  const finish = (extra = {}) => {
    stats.reasons = [...new Set(reasons)].sort(byString);
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      hypotheses,
      blocked: blocked.slice(0, MAX_BLOCKED),
      stats,
      limitations: LIMITATIONS,
      applied: 0,
      identityAccepted: false,
      ...extra,
    };
  };

  // —— input protocol (fail-closed) ——
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(structureSearchIssue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(structureSearchIssue('invalid-catalog', 'catalog 必须是含合并 parts 表的对象'));
    return finish();
  }
  if (!isObj(options)) {
    errors.push(structureSearchIssue('invalid-options', 'options 必须是对象或省略'));
    return finish();
  }
  if (options.observations !== undefined && !isObj(options.observations)) {
    errors.push(structureSearchIssue('invalid-observations', 'options.observations 必须是对象'));
    return finish();
  }
  if (options.modelSha256 !== undefined
    && !(typeof options.modelSha256 === 'string' && HEX64.test(options.modelSha256))) {
    errors.push(structureSearchIssue('invalid-model-sha256', 'options.modelSha256 必须是 64 位十六进制字符串'));
    return finish();
  }
  if (options.extended !== undefined && options.extended !== false && options.extended !== true) {
    errors.push(structureSearchIssue('invalid-extended', 'options.extended 必须是布尔值；fail closed'));
    return finish();
  }
  if (options.contexts !== undefined) {
    errors.push(structureSearchIssue('contexts-require-extended',
      'options.contexts 只在 extended:true 的扩展求解中受支持；默认路径不接受上下文，fail closed'));
    return finish();
  }

  // —— field guard: active constraints cannot be verified for structural add/remove ——
  const guardOptions = {};
  if (Object.prototype.hasOwnProperty.call(options, 'fieldConstraints')) guardOptions.fieldConstraints = options.fieldConstraints;
  if (Object.prototype.hasOwnProperty.call(options, 'observations')) guardOptions.observations = options.observations;
  if (Object.prototype.hasOwnProperty.call(options, 'modelSha256')) guardOptions.modelSha256 = options.modelSha256;
  const fieldGuard = createFieldGuard(model, catalog, guardOptions);
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings || []) warnings.push(w);
    if (!fieldGuard.ok || fieldGuard.bailed) {
      for (const e of fieldGuard.errors || []) errors.push(e);
      if (!errors.length) errors.push(structureSearchIssue('field-constraints-invalid', '字段约束声明无效'));
      return finish();
    }
    errors.push(structureSearchIssue('field-constraints-unsupported',
      'structure-search 不接受 options.fieldConstraints：结构性增删改无法由字段增量守卫独立核验，fail closed'));
    return finish();
  }

  // —— fresh review → baseline locks (structured provenance) ——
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

  // —— budgets & mode ——
  const maxTrialsRaw = options.maxTrials === undefined ? DEFAULT_MAX_TRIALS : options.maxTrials;
  let maxTrials = DEFAULT_MAX_TRIALS;
  if (Number.isInteger(maxTrialsRaw) && maxTrialsRaw >= 0 && maxTrialsRaw <= MAX_TRIALS_LIMIT) {
    maxTrials = maxTrialsRaw;
    if (maxTrials === 0) {
      warnings.push(structureSearchIssue('trial-budget-zero', 'maxTrials=0：只做输入/证据/枚举校验，不执行任何完整试算'));
    }
  } else {
    errors.push(structureSearchIssue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数；fail closed`));
    return finish();
  }
  const modeRaw = options.mode === undefined ? 'auto' : options.mode;
  if (typeof modeRaw !== 'string' || !MODES.has(modeRaw)) {
    errors.push(structureSearchIssue('invalid-mode', 'mode 只能是 auto / add / remove / rebuild；fail closed'));
    return finish();
  }
  stats.mode = modeRaw;
  const kinds = modeRaw === 'auto' ? new Set(['add', 'remove', 'rebuild']) : new Set([modeRaw]);

  const capLimit = STRUCTURE_SEARCH_LIMITS.maxCandidatesLimit;
  let enumerationCap = Math.min(capLimit, Math.max(16, maxTrials * 4));
  if (options.maxCandidates !== undefined) {
    if (!Number.isInteger(options.maxCandidates) || options.maxCandidates < 1 || options.maxCandidates > capLimit) {
      errors.push(structureSearchIssue('invalid-max-candidates', `maxCandidates 必须是 1..${capLimit} 的整数；fail closed`));
      return finish();
    }
    enumerationCap = options.maxCandidates;
  }
  const probeLimit = enumerationCap * STRUCTURE_SEARCH_LIMITS.probeFactor;
  stats.budget = { maxTrials, enumerationCap, probeLimit };
  stats.trials.budget = maxTrials;

  // —— untrusted hints ——
  const hintsResult = normalizeStructureHints(model, catalog, options.hints, HINT_LIMITS);
  if (!hintsResult.ok) {
    for (const e of hintsResult.errors) errors.push(e);
    return finish();
  }
  for (const d of hintsResult.diagnostics) block(d);
  stats.evidence = {
    anchors: hintsResult.counts.anchors,
    removeIds: hintsResult.counts.removeIds,
    groups: hintsResult.counts.groups,
  };
  const hintTruncation = hintsOmissionReasons(hintsResult.counts);
  for (const r of hintTruncation) reasons.push(r);
  if (hintTruncation.length) stats.truncated = true;

  // —— bounded added-part design domain ——
  const domainResult = resolveStructureDomain(catalog, options.partNumbers, STRUCTURE_SEARCH_LIMITS);
  if (!domainResult.ok) {
    for (const e of domainResult.errors) errors.push(e);
    return finish();
  }
  stats.domain = domainResult.domain;

  // —— baseline strict validation + context + graph facts ——
  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(structureSearchIssue('baseline-validation-failed', `基线严格校验异常：${e?.message || String(e)}`));
    return finish();
  }
  if (!baselineReport.ok) {
    const codes = [...new Set((baselineReport.errors || []).map((x) => x.code))].sort(byString);
    errors.push(structureSearchIssue('baseline-invalid',
      `基线模型未通过严格校验（${codes.slice(0, 6).join(', ')}），fail closed：不生成任何候选`));
    reasons.push('baseline-invalid');
    return finish();
  }
  const baselineContext = collectBaselineContext(model, catalog);
  if (baselineContext.recompError) {
    errors.push(structureSearchIssue('baseline-recompute-failed', `基线装配重算失败：${baselineContext.recompError}`));
    return finish();
  }
  if (baselineContext.failures.size > 0) {
    const bad = [...baselineContext.failures.keys()].sort(byString);
    errors.push(structureSearchIssue('baseline-geometry-failed',
      `基线实例几何/连接器无效（${bad.slice(0, 6).join(', ')}），fail closed`));
    return finish();
  }
  const baselineStructure = analyzeBaselineStructure(model, catalog);

  // —— evidence gate: no evidence → no enumeration and no trials ——
  const evidenceForMode = (kinds.has('add') && hintsResult.anchors.length > 0)
    || (kinds.has('remove') && hintsResult.removeIds.length > 0)
    || (kinds.has('rebuild') && hintsResult.groups.length > 0);
  const domainUsed = (kinds.has('add') || kinds.has('rebuild')) && evidenceForMode;
  if (isObj(stats.domain)) {
    stats.domain.used = domainUsed;
    if (!domainUsed) {
      // the design domain was not used by this call (remove-only / no evidence):
      // disclose the scope without claiming omitted design candidates.
      stats.domain = {
        ...stats.domain,
        omittedByScope: 0,
        omittedByCap: 0,
        exhaustive: false,
        used: false,
      };
    }
  }
  if (domainUsed) for (const d of domainResult.diagnostics) block(d);
  if (!evidenceForMode) {
    reasons.push('no-evidence');
    stats.enumeration = {
      cap: enumerationCap, probes: 0, probeLimit, generated: 0, deduped: 0, kept: 0,
      byKind: { add: 0, remove: 0, rebuild: 0 },
      strata: { add: 0, remove: 0, rebuild: 0 },
      prefiltered: { geometry: 0, collision: 0, collisionCheckFailed: 0, lockedParent: 0, occupied: 0, dangling: 0 },
      pose: {
        capPerDesignSite: STRUCTURE_SEARCH_LIMITS.maxPosesPerDesign,
        doubleCapPerDesignSite: STRUCTURE_SEARCH_LIMITS.maxPosesForDouble,
        fallbackProbeCap: STRUCTURE_SEARCH_LIMITS.maxFallbackPoseProbes,
        truncated: false,
        truncatedKeys: 0,
        omittedDistinctLowerBound: 0,
        omittedCombos: 0,
        mismatches: 0,
        modes: {},
      },
      scope: structureEnumerationScope(STRUCTURE_SEARCH_LIMITS),
      truncated: false,
    };
    if (modeRaw !== 'auto') reasons.push('no-evidence-for-mode');
    return finish();
  }

  // —— bounded enumeration (separate budget) ——
  const enumResult = enumerateStructureCandidates({
    model,
    catalog,
    baselineContext,
    baselineStructure,
    hints: hintsResult,
    domain: domainResult.domain,
    locks,
    kinds,
    limits: {
      ...STRUCTURE_SEARCH_LIMITS,
      maxCandidates: enumerationCap,
      probeLimit,
    },
  });
  for (const d of enumResult.diagnostics) block(d);
  stats.enumeration = {
    cap: enumerationCap,
    probes: enumResult.counts.probes,
    probeLimit: enumResult.counts.probeLimit,
    generated: enumResult.counts.generated,
    deduped: enumResult.counts.deduped,
    kept: enumResult.counts.kept,
    byKind: enumResult.counts.byKind,
    strata: enumResult.counts.strata,
    prefiltered: enumResult.counts.prefiltered,
    pose: enumResult.counts.pose,
    scope: enumResult.counts.scope,
    truncated: enumResult.truncated,
  };
  if (enumResult.truncated) {
    stats.truncated = true;
    for (const r of enumResult.reasons) reasons.push(r);
  }
  if (domainUsed) {
    const domainTruncation = domainTruncationReasons(domainResult.domain);
    for (const r of domainTruncation) reasons.push(r);
    if (domainTruncation.length) stats.truncated = true;
  }

  const candidates = enumResult.candidates;
  if (!candidates.length) {
    reasons.push('no-feasible-candidates');
    return finish();
  }

  // —— complete strict trials (separate budget) ——
  // The trial budget is spent diversity-first across kinds (same fraction
  // family as the enumeration quota); the returned hypothesis list is then
  // re-sorted by evidence, so neither one prolific kind nor one anchor can
  // consume the whole budget.
  const trialCandidates = selectTrialCandidates(candidates, Math.max(0, maxTrials));
  const rejectedByCode = {};
  const feasibleCandidates = [];
  let rejected = 0;
  let evaluated = 0;
  for (const cand of trialCandidates) {
    const verdict = evaluateStructureCandidate({
      model,
      catalog,
      baselineReport,
      baselineContext,
      baselineStructure,
      candidate: cand,
      locks,
      fieldGuard,
    });
    evaluated += 1;
    if (verdict.ok) {
      feasibleCandidates.push({ cand, verdict });
    } else {
      rejected += 1;
      rejectedByCode[verdict.code] = (rejectedByCode[verdict.code] || 0) + 1;
      block(structureSearchIssue(verdict.code, verdict.msg, { partId: verdict.partId }));
    }
  }
  feasibleCandidates.sort((a, b) => compareStructureCandidates(a.cand, b.cand));
  for (let i = 0; i < feasibleCandidates.length; i++) {
    const cand = feasibleCandidates[i].cand;
    hypotheses.push({
      id: `S${String(i + 1).padStart(2, '0')}`,
      kind: cand.kind,
      removeIds: cand.removeIds.slice(),
      addParts: cand.addParts.map((a) => clone(a)),
    });
  }
  const feasible = feasibleCandidates.length;
  const remaining = Math.max(0, candidates.length - evaluated);
  stats.evaluated = evaluated;
  stats.trials = {
    budget: maxTrials,
    evaluated,
    feasible,
    rejected,
    remaining,
    truncated: remaining > 0,
    rejectedByCode: Object.fromEntries(Object.entries(rejectedByCode).sort(([a], [b]) => byString(a, b))),
  };
  if (remaining > 0) {
    stats.truncated = true;
    const code = maxTrials === 0 ? 'trial-budget-zero' : 'candidate-trial-budget-exhausted';
    reasons.push(maxTrials === 0 ? 'trial-budget-zero' : 'trial-budget-exhausted');
    block(structureSearchIssue(code,
      maxTrials === 0
        ? `maxTrials=0：${remaining} 个已枚举候选未做完整试算`
        : `试算预算 maxTrials=${maxTrials} 已用尽，${remaining} 个已枚举候选未做完整试算`,
      { omitted: remaining }));
  }
  if (feasible === 0 && evaluated > 0) reasons.push('no-feasible-candidates');

  return finish();
}

/**
 * Structural shape key of a candidate (kind + removed→added counts + two-add
 * structure: `chain` = the second added part is snapped onto the first added
 * part, `sibling` = both added parts snap on existing baseline parents).
 * Used only to stratify the trial budget; it never changes a candidate.
 */
function candidateShapeKey(candidate) {
  const adds = Array.isArray(candidate.addParts) ? candidate.addParts : [];
  const removes = Array.isArray(candidate.removeIds) ? candidate.removeIds : [];
  if (candidate.kind === 'remove') return 'remove';
  if (candidate.kind === 'add') return 'add';
  const chain = adds.length === 2 && adds[1]?.snap?.on === adds[0]?.id;
  const structure = adds.length <= 1 ? 'single' : (chain ? 'chain' : 'sibling');
  return `rebuild:${removes.length}->${adds.length}:${structure}`;
}

const candidateDesignKey = (candidate) => {
  const parts = [...new Set((candidate.addParts || []).map((a) => String(a?.part ?? '')))].sort(byString);
  return parts.length ? parts.join('+') : '-';
};

const candidateSiteKey = (candidate) => {
  const first = (candidate.addParts || [])[0];
  return first && first.snap && typeof first.snap.on === 'string' ? `${first.snap.on}#${first.snap.stud}` : '-';
};

const candidateGroupKey = (candidate) => {
  const ids = [...new Set(candidate.removeIds || [])].sort(byString);
  return ids.length ? ids.join('+') : '-';
};

const candidatePoseKey = (candidate) => {
  const adds = candidate.addParts || [];
  if (!adds.length) return '-';
  return adds
    .map((a) => `${Array.isArray(a.at) ? a.at.join(',') : ''}|${a.rot ?? 0}|${a.up || '+y'}`)
    .join(';');
};

// Stratification order: structural shape → design set → site (anchor stud) →
// removal group → world pose. At each level buckets are ordered by the first
// (strongest-evidence) candidate they contain, and candidates are taken
// round-robin across buckets before any bucket gets a second turn.
const TRIAL_STRATIFIERS = [
  candidateShapeKey,
  candidateDesignKey,
  candidateSiteKey,
  candidateGroupKey,
  candidatePoseKey,
];

function diversifyOrder(list, depth = 0) {
  if (!Array.isArray(list) || list.length <= 1 || depth >= TRIAL_STRATIFIERS.length) return list.slice();
  const keyOf = TRIAL_STRATIFIERS[depth];
  const groups = new Map();
  for (const candidate of list) {
    const key = keyOf(candidate);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  if (groups.size <= 1) return diversifyOrder(list, depth + 1);
  const buckets = [...groups.values()].map((bucket) => diversifyOrder(bucket, depth + 1));
  const out = [];
  for (let index = 0; ; index += 1) {
    let any = false;
    for (const bucket of buckets) {
      if (index < bucket.length) {
        out.push(bucket[index]);
        any = true;
      }
    }
    if (!any) break;
  }
  return out;
}

/**
 * Diversity-first trial selection over already evidence-sorted candidates.
 *
 * The input list is in evidence order (compareStructureCandidates). Instead of
 * spending the whole trial budget on the top-scoring tie block (which let one
 * design family, one structural shape or one anchor consume every trial), the
 * order is a recursive round-robin across structural shape → design set →
 * anchor site → removal group → world pose, each bucket keeping its internal
 * evidence order. Every bucket is therefore offered before any bucket gets a
 * second trial, within the same unchanged `maxTrials` budget; the first pick
 * overall is still the strongest-evidence candidate.
 */
function selectTrialCandidates(candidates, budget) {
  if (!Array.isArray(candidates) || !candidates.length || budget <= 0) return [];
  return diversifyOrder(candidates, 0).slice(0, budget);
}

function hintsOmissionReasons(counts) {
  const out = [];
  if (!isObj(counts)) return out;
  const omitted = ['anchors', 'removeIds', 'groups']
    .reduce((sum, key) => sum + (Number.isInteger(counts[key]?.omitted) ? counts[key].omitted : 0), 0);
  if (omitted > 0) out.push('hint-evidence-truncated');
  return out;
}

function domainTruncationReasons(domain) {
  const out = [];
  if (!isObj(domain)) return out;
  if (domain.exhaustive === false && domain.omittedByScope > 0) out.push('auto-domain-bounded');
  if (domain.omittedByCap > 0) out.push('part-numbers-truncated');
  if (domain.omittedByUnknown > 0) out.push('part-number-unknown');
  if (domain.omittedByUnsupported > 0) out.push('part-number-unsupported');
  return out;
}

export default solveStructure;
