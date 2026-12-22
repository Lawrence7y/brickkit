/**
 * Phase 47 B: second-round local structure composition (`refineStructure`).
 *
 * Round 1 (`solveStructure`) proposes atomic candidates (add ≤1 / remove ≤1 /
 * rebuild ≤2↔≤2) around real multi-view hints.  That round can only change ONE
 * local place at a time: when two independent places are both wrong or missing,
 * every single atomic candidate is incomplete, so none of them explains the
 * whole silhouette.  This module composes a small set of COMPLEMENTARY atomic
 * operations taken from the first-round record and evaluates each composite as
 * a brand-new candidate relative to the INITIAL baseline model:
 *
 *   clone(initial baseline) → delete all removeIds → append all addParts (in order)
 *     → evaluateStructureCandidate (production strict replay, locks, collision, recompute)
 *     → validateFreshReview (trusted upstream fresh review; locks re-collected)
 *     → production rankStructure (same registered cameras / fixed baseline frame)
 *     → paired residual comparison against the BEST first-round single candidate
 *       (per independent view group, only on groups that improved for BOTH).
 *
 * Contract (`.tmp/orca47/shared.md`):
 *   refineStructure(model, catalog, { review, contexts, hypotheses, ranking, mode,
 *                                     partNumbers, modelSha256, maxTrials })
 *
 *   - `review`     trusted fresh review (the object `loadFreshCorrectionContext`
 *                  returned); re-validated with `validateFreshReview`; never synthesised.
 *   - `contexts`   already-registered `{frame, registration}[]`; never re-registered and
 *                  no camera is registered for a candidate model.
 *   - `hypotheses` first-round atomic candidates `{id, kind, removeIds, addParts}`.
 *   - `ranking`    the ORIGINAL `rankStructure` result for those hypotheses.
 *   - `mode` / `partNumbers` / `modelSha256` echo the first-round request; composites must
 *                  obey them (kind set of mode, explicit design domain, remove ≤2 / add ≤2).
 *   - `maxTrials`  EVERY physical trial (one composite evaluated through
 *                  evaluateStructureCandidate) is deducted from this budget.  Pairing and
 *                  candidate count have their own hard caps (`REFINE_LIMITS`), disclosed.
 *
 * Output: { ok, errors[], warnings[], hypotheses[] (only NEW composite candidates with
 * unique, non-conflicting S?R?? ids), compositions[] (parent ids, before/after residual,
 * independent-group change, comparison verdict), rejected[], stats{...}, applied:0,
 * identityAccepted:false }.
 *
 * Never: writes nothing, accepts no synthetic review, registers no camera, never expands
 * the budget, never drops a regressed view, never claims improvement without a positive
 * paired delta.  Pure, synchronous, deterministic and read-only on all inputs.
 */
import { recompute } from '../assembly/mounts.js';
import { validate } from '../core.js';
import { STRICT_OPTS } from '../convert/trial-substitutions.js';
import { rankStructure } from '../photos/structure-evidence.js';
import { byString, clone, isObj } from './group-geometry.js';
import { createFieldGuard } from './field-guard.js';
import { collectBaselineContext } from './part-hypotheses-evaluate.js';
import { collectHypothesisLocks, validateFreshReview } from './part-hypotheses-candidates.js';
import {
  STRUCTURE_EVAL_LIMITS,
  analyzeBaselineStructure,
  createConnGraph,
  evaluateStructureCandidate,
  physicalMultisetSignature,
} from './structure-search-evaluate.js';
import { STRUCTURE_SEARCH_LIMITS, resolveStructureDomain } from './structure-search-candidates.js';

export const STRUCTURE_REFINE_FORMAT = 'brickkit-structure-refine/1';

const HEX64 = /^[0-9a-f]{64}$/;
const MODES = new Set(['auto', 'add', 'remove', 'rebuild']);
const KINDS = new Set(['add', 'remove', 'rebuild']);
const MAX_TRIALS_LIMIT = 100;
const SAFE_ID = /^[\w-]+$/;

export const REFINE_LIMITS = Object.freeze({
  /** final composite bound: remove ≤ 2, add ≤ 2 (same small-region evaluator limit) */
  maxRemoved: STRUCTURE_EVAL_LIMITS.maxRemoved,
  maxAdded: STRUCTURE_EVAL_LIMITS.maxAdded,
  /** first-round candidates accepted as input */
  maxInputHypotheses: 64,
  /** first-round candidates that may enter the pairing pool, strongest by the ORIGINAL rank */
  maxEligible: 16,
  /** bounded per-kind admission so one prolific kind cannot take every pool slot */
  eligibleByKind: Object.freeze({ remove: 8, add: 4, rebuild: 6 }),
  /**
   * Primary composition ("evidence + independence"): one ADD anchor witness (an added
   * part sticking out of the silhouette: every view must show it unless occluded) and
   * one REMOVE surplus witness (a part that shows up as surplus: optional evidence, a
   * view behind the part may stay silent).  Feasible at any judgeable weight.
   */
  maxSwaps: 16,
  swapsPerAddAnchor: 4,
  /** witness pairing: two anchor witnesses on the SAME baseline parent with disjoint support */
  maxSiblingWitnessPairs: 4,
  /** tie-break: improved candidates at different local places + disjoint groups */
  maxTieBreakPairs: 6,
  /** no-gain escape budget: extra pairs beyond the improved reasons when nothing improved */
  noGainNotes: 8,
  /** bounded composition rounds: swap, sibling witness, then at most one tie-break round */
  compositionRounds: 3,
  /** hard upper bound of unordered first-round pairs examined */
  pairLimit: 320,
  /** hard upper bound of composite candidates actually tried, on top of `maxTrials` */
  maxCandidates: 48,
  /** hard upper bound of original ranking rows consumed */
  maxRankingRows: 256,
  /** hard upper bound of `contexts` entries */
  maxContexts: 64,
  maxIssues: 48,
  maxWarnings: 48,
  maxRejected: 48,
  maxPairRecords: 48,
  maxRejectedTrials: 32,
  /** witness used only inside the paired comparison (not printed) */
});

export const REFINE_LIMITATIONS = Object.freeze([
  '本模块只做第二轮局部组合：把第一轮记录中的原子候选两两组合成相对初始模型的复合候选；不产生新的第一轮式原子候选，也不替换第一轮候选或原始排名。',
  '复合候选只与“第一轮最优单候选”在同一固定基准相机上的可见残差做配对比较；任何视角回退、裁切、不可用、歧义、截断或预算耗尽都不宣称改进，也不给出自动唯一结论（最终由上游 E 统一排名）。',
  '相机与取景框全部来自已登记上下文；不为候选模型重新配准、不注册新相机、不覆盖原排名票、不丢弃被回退票否决的视角。',
  '新增零件颜色来自上游原子候选的估计值，不作结构证据、不写 confirmed；候选可行或残差改善都不等于零件身份确认。',
  '配对只在被选中的少量互补候选之间进行（有独立硬上限并如实披露省略数）；未被选中的第一轮候选不在本轮重新评价。',
]);

/* ───────────────────────────── small utilities ───────────────────────────── */

const isStr = (v) => typeof v === 'string' && v.length > 0;
const numOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bump = (obj, key) => {
  const k = typeof key === 'string' && key ? key : 'unknown';
  obj[k] = (obj[k] || 0) + 1;
};
const sortNums = (list) => list.slice().sort((a, b) => a - b);

/**
 * Independent-view witness sets of one evaluated candidate:
 *   - `anchorGroups`: independent groups whose support comes from an ANCHOR-added part
 *     (its snap parent is a baseline instance, not another added part).  Such a support
 *     is multi-view consistent evidence: the added part sticks out of the silhouette and
 *     every judgeable view must show it unless occluded.
 *   - `surplusGroups`: groups whose support comes from a removal (a surplus part is
 *     optional evidence: a view behind it may honestly stay silent and is NOT a witness).
 *   - `hasAnchorWitness` / `hasSurplusWitness`: whether at least one such group exists.
 */
function witnessSets(hyp, supportGroups) {
  const addIds = new Set(hyp.addParts.filter((a) => isStr(a.id)).map((a) => a.id));
  const anchorAdd = hyp.addParts.some((a) => isObj(a.snap) && isStr(a.snap.on) && !addIds.has(a.snap.on));
  const hasRemove = hyp.removeIds.length > 0;
  // W1  pure add: adds only, anchored on a baseline instance.  The added part sticks out
  //     of the silhouette: every judgeable view must see it unless occluded → consistent
  //     multi-view witness evidence.
  // W2  removal surplus: removes only.  Optional evidence: views behind the removed part
  //     may honestly stay silent (they are never a veto).
  // W3  swap rebuild: removes AND adds a part anchored on a baseline instance.  It is the
  //     already combined form of W1+W2; another half-fitting part elsewhere may still be
  //     missing next to it.
  // W4  chain-add rebuild: removes and adds parts that only snap onto the OTHER added
  //     part (not a baseline instance).  Its step-1 add is itself optional, so the parent
  //     is neither a consistent anchor witness nor a pure removal surplus.
  const kind = hasRemove
    ? (anchorAdd ? 'swap' : 'removal')
    : (anchorAdd ? 'add' : 'chain-add');
  return {
    witnessKind: kind,
    anchorGroups: anchorAdd ? new Set(supportGroups) : new Set(),
    surplusGroups: hasRemove ? new Set(supportGroups) : new Set(),
  };
}

function entryFields(hyp, row, ranking) {
  const supportGroups = new Set(row.supportGroups.filter(Number.isInteger));
  const anchorStuds = new Set();
  for (const a of hyp.addParts) if (isObj(a.snap) && isStr(a.snap.on)) anchorStuds.add(`${a.snap.on}#${a.snap.stud}`);
  return {
    hyp,
    row,
    rankIndex: ranking.ranked.indexOf(row),
    supportGroups,
    regressGroups: new Set(row.regressGroups.filter(Number.isInteger)),
    anchorStuds,
    pairKey: pairingKey(hyp),
    placeKey: placeKeyOf(hyp),
    ident: identitySignature(hyp),
    removes: hyp.removeIds.slice().sort(byString),
    adds: hyp.addParts.map(sanitizeAddedPart),
    ...witnessSets(hyp, supportGroups),
  };
}

function sanitizeAddedPart(a) {
  const out = { id: a.id, part: a.part, color: a.color, step: a.step };
  if (Array.isArray(a.at)) out.at = a.at.slice();
  if (a.rot !== undefined) out.rot = a.rot;
  if (a.up !== undefined) out.up = a.up;
  if (a.snot !== undefined) out.snot = a.snot;
  if (isObj(a.snap)) out.snap = { on: a.snap.on, stud: a.snap.stud, receptor: a.snap.receptor };
  return out;
}

function anchorPairsOf(a) {
  const out = [];
  if (isObj(a.snap)) out.push(`${isStr(a.snap.on) ? a.snap.on : ''}#${Number.isInteger(a.snap.stud) ? a.snap.stud : ''}`);
  return out;
}

/**
 * Canonical pairing key of one atomic operation.  Two first-round candidates sharing
 * a key touch the same local place with the same outcome and are never complementary:
 *   remove  → removed instance ids
 *   add     → anchored stud (one free stud can receive only one part: same stud = exclusive)
 *   rebuild → removed ids + every added part's anchor stud
 */
function pairingKey(h) {
  const rem = h.removeIds.slice().sort(byString).join('+');
  const anchors = h.addParts.map((a) => anchorPairsOf(a).join(',')).sort(byString).join(';');
  return `${h.kind}|${rem}|${anchors}`;
}

/** Local-place key of a candidate that OWNS an anchor stud (add / rebuild); null for a
 *  pure removal (a removal is complementary to an add on the same stud: the swap). */
function placeKeyOf(h) {
  if (!h.addParts.length) return null;
  const rem = h.removeIds.slice().sort(byString).join('+');
  const anchors = h.addParts.map((a) => anchorPairsOf(a).join(',')).sort(byString).join(';');
  return `${rem}#${anchors}`;
}

/** Identity of a candidate's operation SET, free of the fresh instance id. */
function identitySignature(candidate) {
  const rem = candidate.removeIds.slice().sort(byString);
  const adds = candidate.addParts.map((a) => {
    const at = Array.isArray(a.at) ? a.at.map((v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v)).join(',') : '';
    const snap = isObj(a.snap) ? `${a.snap.on}#${a.snap.stud}/${a.snap.receptor}` : '-';
    return `${a.part}|${a.color}|${at}|${a.rot ?? 0}|${a.up ?? '+y'}|${a.snot ?? 0}|${snap}`;
  }).sort(byString);
  return `${rem.join('+')}||${adds.join(';')}`;
}

/** Same physical replay definition as the shared contract, on a fresh clone. */
function replayComposite(model, candidate, catalog) {
  const replayed = clone(model);
  const removed = new Set(candidate.removeIds);
  replayed.parts = replayed.parts.filter((p) => !(isObj(p) && isStr(p.id) && removed.has(p.id)));
  for (const a of candidate.addParts) replayed.parts.push(clone(a));
  return recompute(replayed, catalog);
}

/* ───────────────────────────── main entry ───────────────────────────── */

export function refineStructure(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const rejected = [];
  const pairRecords = [];
  const reasons = [];
  const compositions = [];
  const hypotheses = [];

  const isImprovedRow = (e) => e.row.verdict === 'improved';
  const stats = {
    format: STRUCTURE_REFINE_FORMAT,
    mode: null,
    budget: { maxTrials: 0, candidateCap: REFINE_LIMITS.maxCandidates, pairLimit: REFINE_LIMITS.pairLimit },
    input: {
      hypotheses: 0, eligible: 0, rankingRows: 0, rankingDecision: null,
      rankingBestId: null, rankingTruncated: false, viewCount: 0, partNumbers: null,
    },
    baseline: null,
    selection: { selected: 0, byKind: { add: 0, remove: 0, rebuild: 0 }, truncated: false, omitted: 0 },
    single: null,
    pairs: { considered: 0, examined: 0, skipped: 0, skippedByReason: {}, truncated: false, omitted: 0 },
    trials: { budget: 0, evaluated: 0, feasible: 0, rejected: 0, remaining: 0, truncated: false, rejectedByCode: {} },
    evaluated: 0,
    dedupe: { physicalDuplicates: 0, identityDuplicates: 0 },
    rejectedByCode: {},
    rejected: 0,
    ranking: null,
    truncated: false,
    reasons,
  };

  const finish = (extra = {}) => {
    stats.evaluated = stats.trials.evaluated;
    stats.trials.remaining = Math.max(0, stats.trials.budget - stats.trials.evaluated);
    stats.rejected = rejected.length;
    stats.rejectedByCode = { ...stats.trials.rejectedByCode };
    stats.reasons = [...new Set(reasons)].sort(byString);
    return {
      ok: errors.length === 0,
      errors: errors.slice(0, REFINE_LIMITS.maxIssues),
      warnings: warnings.slice(0, REFINE_LIMITS.maxWarnings),
      hypotheses,
      compositions,
      rejected: rejected.slice(0, REFINE_LIMITS.maxRejected),
      stats,
      limitations: REFINE_LIMITATIONS,
      applied: 0,
      identityAccepted: false,
      ...extra,
    };
  };
  const fail = (code, msg) => {
    errors.push({ code, msg });
    return finish();
  };
  const reject = (code, msg, pair) => {
    rejected.push({ code, msg, pair: pair ? [pair.a.hyp.id, pair.b.hyp.id].sort(byString) : null });
    if (pairRecords.length < REFINE_LIMITS.maxPairRecords) {
      pairRecords.push({ pair: pair ? [pair.a.hyp.id, pair.b.hyp.id].sort(byString) : null, reason: code });
    }
  };

  /* ── 1. protocol (fail-closed) ── */
  if (!isObj(model) || !Array.isArray(model.parts)) return fail('invalid-model', 'model 必须是含 parts 数组的对象');
  if (!isObj(catalog) || !isObj(catalog.parts)) return fail('invalid-catalog', 'catalog 必须是含合并 parts 表的对象');
  if (!isObj(options)) return fail('invalid-options', 'options 必须是对象或省略');
  const opts = options;

  if (opts.modelSha256 !== undefined && !(typeof opts.modelSha256 === 'string' && HEX64.test(opts.modelSha256))) {
    return fail('invalid-model-sha256', 'options.modelSha256 必须是 64 位十六进制字符串');
  }
  if (opts.mode !== undefined && (typeof opts.mode !== 'string' || !MODES.has(opts.mode))) {
    return fail('invalid-mode', 'mode 只能是 auto / add / remove / rebuild；fail closed');
  }
  const mode = opts.mode === undefined ? 'auto' : opts.mode;
  stats.mode = mode;

  const maxTrials = opts.maxTrials === undefined ? 0 : opts.maxTrials;
  if (!Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > MAX_TRIALS_LIMIT) {
    return fail('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数；fail closed`);
  }
  stats.budget.maxTrials = maxTrials;
  stats.trials.budget = maxTrials;
  if (maxTrials === 0) {
    warnings.push({ code: 'trial-budget-zero', msg: 'maxTrials=0：只做输入与配对校验，不执行任何物理试算' });
  }

  let partNumbers = null;
  if (opts.partNumbers !== undefined && opts.partNumbers !== null) {
    if (!Array.isArray(opts.partNumbers) || opts.partNumbers.length < 1
      || opts.partNumbers.length > STRUCTURE_SEARCH_LIMITS.maxExplicitPartNumbers
      || opts.partNumbers.some((v) => typeof v !== 'string' || !SAFE_ID.test(v))) {
      return fail('invalid-part-numbers', 'partNumbers 必须是 1..48 个合法件号字符串');
    }
    partNumbers = [...new Set(opts.partNumbers)];
    stats.input.partNumbers = partNumbers.length;
  }

  if (!Array.isArray(opts.contexts) || opts.contexts.length === 0) {
    return fail('invalid-contexts', 'contexts 必须是已登记视角的 {frame, registration} 非空数组');
  }
  if (opts.contexts.length > REFINE_LIMITS.maxContexts) {
    return fail('contexts-budget-exceeded', `contexts 数量 ${opts.contexts.length} 超出上限 ${REFINE_LIMITS.maxContexts}`);
  }
  // Context shape: every entry must be a registered {frame, registration} pair that names
  // the SAME photo and SHA.  The payload is never copied into the output; only the
  // pairing is checked so a mis-ordered / mismatched context list cannot pair a frame
  // with another photo's registration.
  for (let i = 0; i < opts.contexts.length; i += 1) {
    const c = opts.contexts[i];
    const okPair = isObj(c) && isObj(c.frame) && isObj(c.registration)
      && isStr(c.frame.photoId) && isStr(c.frame.sha256)
      && c.registration.photoId === c.frame.photoId && c.registration.sha256 === c.frame.sha256;
    if (!okPair) return fail('invalid-contexts', `contexts[${i}] 必须是同一 photoId/sha256 的已登记 {frame, registration}`);
  }
  stats.input.viewCount = opts.contexts.length;

  /* ── 2. trusted fresh review + locks ── */
  if (opts.review === undefined || opts.review === null) {
    return fail('review-required', '缺少 options.review：第二轮必须使用可信上游新鲜复核锁，fail closed');
  }
  const freshReview = validateFreshReview(opts.review, model);
  if (!freshReview.ok) {
    for (const e of (freshReview.errors || []).slice(0, 8)) {
      errors.push({ code: e.code || 'review-invalid', msg: e.msg || '新鲜复核无效' });
    }
    if (!errors.length) errors.push({ code: 'review-invalid', msg: '新鲜复核无效' });
    return finish();
  }
  const lockResult = collectHypothesisLocks(model, opts.review, undefined);
  if (!lockResult.ok) {
    for (const e of (lockResult.errors || []).slice(0, 8)) {
      errors.push({ code: e.code || 'locks-invalid', msg: e.msg || '锁收集失败' });
    }
    if (!errors.length) errors.push({ code: 'locks-invalid', msg: '锁收集失败' });
    return finish();
  }
  const locks = lockResult.locked;

  // An ACTIVE field-constraint guard blocks structural add/remove (same rule as solver/evaluator).
  const guardOptions = {};
  if (Object.prototype.hasOwnProperty.call(opts, 'fieldConstraints')) guardOptions.fieldConstraints = opts.fieldConstraints;
  if (Object.prototype.hasOwnProperty.call(opts, 'observations')) guardOptions.observations = opts.observations;
  if (Object.prototype.hasOwnProperty.call(opts, 'modelSha256')) guardOptions.modelSha256 = opts.modelSha256;
  const fieldGuard = createFieldGuard(model, catalog, guardOptions);
  if (fieldGuard.active) {
    for (const w of (fieldGuard.warnings || []).slice(0, 8)) {
      warnings.push({ code: w.code || 'field-guard-warning', msg: w.msg || '字段约束告警' });
    }
    if (!fieldGuard.ok || fieldGuard.bailed) {
      for (const e of (fieldGuard.errors || []).slice(0, 8)) {
        errors.push({ code: e.code || 'field-constraints-invalid', msg: e.msg || '字段约束声明无效' });
      }
      if (!errors.length) errors.push({ code: 'field-constraints-invalid', msg: '字段约束声明无效' });
      return finish();
    }
    return fail('field-constraints-unsupported', 'refineStructure 不接受字段锁：结构性组合无法由字段增量守卫独立核验，fail closed');
  }

  /* ── 3. design domain (explicit domain stays explicit) ── */
  let domainSet = null;
  if (partNumbers) {
    const domainResult = resolveStructureDomain(catalog, partNumbers, STRUCTURE_SEARCH_LIMITS);
    if (!domainResult.ok) {
      for (const e of (domainResult.errors || []).slice(0, 8)) {
        errors.push({ code: e.code || 'invalid-part-numbers', msg: e.msg || '件号域非法' });
      }
      if (!errors.length) errors.push({ code: 'invalid-part-numbers', msg: '件号域非法' });
      return finish();
    }
    domainSet = new Set(partNumbers);
  }

  /* ── 4. first-round hypotheses + original ranking ── */
  if (!Array.isArray(opts.hypotheses)) return fail('invalid-hypotheses', 'hypotheses 必须是第一轮候选数组');
  stats.input.hypotheses = opts.hypotheses.length;
  if (opts.hypotheses.length > REFINE_LIMITS.maxInputHypotheses) {
    return fail('hypothesis-budget-exceeded', `第一轮候选 ${opts.hypotheses.length} 超出输入上限 ${REFINE_LIMITS.maxInputHypotheses}`);
  }
  const baseIds = new Set();
  for (const p of model.parts) if (isObj(p) && isStr(p.id)) baseIds.add(p.id);
  const inputById = new Map();
  for (const h of opts.hypotheses) {
    if (!isObj(h) || !isStr(h.id) || !KINDS.has(h.kind) || !Array.isArray(h.removeIds) || !Array.isArray(h.addParts)) {
      return fail('hypothesis-malformed', '第一轮候选必须含合法 id/kind/removeIds/addParts');
    }
    if (inputById.has(h.id)) return fail('hypothesis-duplicate', `第一轮候选 id 重复：${h.id}`);
    if (h.removeIds.length > REFINE_LIMITS.maxRemoved || h.addParts.length > REFINE_LIMITS.maxAdded) {
      return fail('hypothesis-scope-exceeded', `第一轮候选 ${h.id} 超出小区域改动上限`);
    }
    const seenRemove = new Set();
    for (const id of h.removeIds) {
      if (typeof id !== 'string' || !baseIds.has(id) || seenRemove.has(id)) {
        return fail('hypothesis-unknown-remove-id', `第一轮候选 ${h.id} 的 removeIds 非法、未知或重复`);
      }
      seenRemove.add(id);
    }
    if (h.removeIds.length + h.addParts.length === 0) return fail('hypothesis-malformed', `第一轮候选 ${h.id} 没有任何改动`);
    if ((h.kind === 'add' && (h.removeIds.length || !h.addParts.length))
      || (h.kind === 'remove' && (h.addParts.length || !h.removeIds.length))
      || (h.kind === 'rebuild' && (!h.addParts.length || !h.removeIds.length))) {
      return fail('hypothesis-kind-mismatch', `第一轮候选 ${h.id} 的 kind 与增删数量不符`);
    }
    if (mode !== 'auto' && h.kind !== mode) {
      return fail('hypothesis-mode-mismatch', `第一轮候选 ${h.id} 的 kind 不在 mode=${mode} 范围内`);
    }
    const seenAdd = new Set();
    for (const a of h.addParts) {
      if (!isObj(a) || !isStr(a.id) || !isStr(a.part) || !Number.isInteger(a.color) || !Number.isInteger(a.step)
        || seenAdd.has(a.id) || baseIds.has(a.id) || seenRemove.has(a.id)) {
        return fail('hypothesis-part-malformed', `第一轮候选 ${h.id} 的新增件不完整、id 与基线冲突或重复`);
      }
      if (!Object.prototype.hasOwnProperty.call(catalog.parts, a.part)) {
        return fail('hypothesis-unknown-part', `第一轮候选 ${h.id} 新增件 ${a.part} 不在目录中`);
      }
      if (domainSet && !domainSet.has(a.part)) {
        return fail('hypothesis-domain-violation', `第一轮候选 ${h.id} 新增件 ${a.part} 不在显式件号域内`);
      }
      seenAdd.add(a.id);
    }
    inputById.set(h.id, h);
  }

  if (!isObj(opts.ranking)) return fail('ranking-required', 'ranking 必须是原始 rankStructure 结果对象');
  const ranking = opts.ranking;
  if (ranking.ok !== true) return fail('ranking-failed', '原始 rankStructure 结果未成功（ok!==true），拒绝以失效排名筛选');
  if (!Array.isArray(ranking.ranked)) return fail('ranking-invalid', '原始排名缺少 ranked 数组');
  if (ranking.ranked.length > REFINE_LIMITS.maxRankingRows) {
    return fail('ranking-budget-exceeded', `原始排名行数 ${ranking.ranked.length} 超出上限 ${REFINE_LIMITS.maxRankingRows}`);
  }
  stats.input.rankingRows = ranking.ranked.length;
  stats.input.rankingDecision = typeof ranking.decision === 'string' ? ranking.decision : null;
  stats.input.rankingBestId = typeof ranking.bestId === 'string' ? ranking.bestId : null;
  if (typeof ranking.truncated !== 'boolean') return fail('ranking-invalid', '原始排名 truncated 必须是布尔值');
  stats.input.rankingTruncated = ranking.truncated;
  if (ranking.bestId !== null && typeof ranking.bestId !== 'string') return fail('ranking-invalid', '原始排名 bestId 必须是字符串或 null');
  if (!['review-candidate', 'ambiguous', 'insufficient', 'keep'].includes(ranking.decision)) {
    return fail('ranking-invalid', '原始排名 decision 非法');
  }
  const rankedIds = new Set();
  const rankedById = new Map();
  for (const row of ranking.ranked) {
    if (!isObj(row) || !isStr(row.id) || rankedIds.has(row.id) || !inputById.has(row.id)) {
      return fail('ranking-invalid', '原始排名含未知/重复候选或缺少 id');
    }
    if (!Number.isInteger(row.support) || row.support < 0 || !Number.isInteger(row.regress) || row.regress < 0
      || numOrNull(row.netPixels) === null || !Array.isArray(row.supportGroups) || !Array.isArray(row.regressGroups)) {
      return fail('ranking-invalid', `排名行 ${row.id} 票数/净改善/独立组字段畸形`);
    }
    if (!['improved', 'regressed', 'inconclusive'].includes(row.verdict)) {
      return fail('ranking-invalid', `排名行 ${row.id} verdict 非法`);
    }
    rankedIds.add(row.id);
    rankedById.set(row.id, row);
  }
  if (!ranking.truncated && rankedIds.size !== inputById.size) {
    return fail('ranking-coverage-missing', '非截断原始排名必须覆盖全部第一轮候选');
  }
  if (ranking.truncated && ranking.decision === 'review-candidate') {
    return fail('ranking-invalid', '截断的原始排名不得自称 review-candidate');
  }
  if (ranking.bestId !== null) {
    const bestRow = rankedById.get(ranking.bestId);
    if (!bestRow || ranking.ranked[0]?.id !== ranking.bestId || bestRow.verdict !== 'improved' || ranking.truncated) {
      return fail('ranking-invalid', '原始排名 bestId 必须等于榜首 improved 行且排名未截断');
    }
  }
  if (ranking.decision === 'review-candidate' && ranking.bestId === null) {
    return fail('ranking-invalid', 'review-candidate 必须给出 bestId');
  }

  /* ── 5. initial baseline facts (never mutated) ── */
  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    return fail('baseline-validation-failed', `基线严格校验异常：${e?.message || String(e)}`);
  }
  if (!baselineReport.ok) return fail('baseline-invalid', '初始基线模型未通过严格校验，fail closed');
  const baselineContext = collectBaselineContext(model, catalog);
  if (baselineContext.recompError) return fail('baseline-recompute-failed', `初始基线装配重算失败：${baselineContext.recompError}`);
  if (baselineContext.failures.size > 0) return fail('baseline-geometry-failed', '初始基线存在无效几何/连接器，fail closed');
  const baselineStructure = analyzeBaselineStructure(model, catalog);
  const baselineGraph = baselineStructure.graph;
  const baselineGraphReplay = createConnGraph(model.parts, catalog);
  stats.baseline = {
    parts: model.parts.length,
    removeTargets: baselineContext.byId.size,
    firstRoundAddIds: [...new Set([...inputById.values()].flatMap((h) => h.addParts.map((a) => a.id)))].length,
  };

  /* ── 6. selection: first-round rows with positive evidence and a rank row ── */
  // Operation-set identities of the whole first-round record: a composite that exactly
  // reproduces a first round candidate (e.g. a remove + add pair reassembling a rebuild)
  // is NOT a new composite and must not be returned as one.
  const inputIdentities = new Set();
  for (const h of inputById.values()) inputIdentities.add(identitySignature(h));

  // Eligibility: a first-round candidate may enter the pairing pool when it has a rank
  // row, is not skipped and shows positive evidence: either `improved`, or an
  // `inconclusive` row with >= 1 independent support group and no regression ("partial
  // evidence").  Improved rows come first in the ORIGINAL rank order, then the partial
  // ones (also in rank order): two partial-evidence places may only become complete when
  // composed.  A regressed row, or an inconclusive row with 0 support, never enters as a
  // witness — it is only counted in `stats.selection.ineligible`.
  const eligibleImproved = [];
  const eligiblePartial = [];
  // `noEvidence`: a skipped row or an inconclusive row with zero support (and no
  // regression) — it never enters the pool as a witness.  A row with regression votes is
  // counted as `regressed` even when it has some support.  The two are kept apart.
  stats.selection.ineligible = { noRankRow: 0, noEvidence: 0, regressed: 0 };
  for (const h of inputById.values()) {
    const row = rankedById.get(h.id);
    if (!row) { stats.selection.ineligible.noRankRow += 1; continue; }
    if (row.skipped === true) { stats.selection.ineligible.noEvidence += 1; continue; }
    const entry = () => entryFields(h, row, ranking);
    if (row.verdict === 'improved') { eligibleImproved.push(entry()); continue; }
    if (row.verdict === 'inconclusive' && row.regress === 0 && row.support >= 1) { eligiblePartial.push(entry()); continue; }
    if (row.regress > 0 || row.verdict === 'regressed') { stats.selection.ineligible.regressed += 1; continue; }
    stats.selection.ineligible.noEvidence += 1;
  }
  const byRank = (a, b) => (a.rankIndex - b.rankIndex) || byString(a.hyp.id, b.hyp.id);
  eligibleImproved.sort(byRank);
  eligiblePartial.sort(byRank);
  const eligible = [...eligibleImproved, ...eligiblePartial];
  const partialEligible = eligiblePartial.length;
  // Bounded admission, diversity-first: take eligible first-round candidates in ORIGINAL
  // ranking order, but at most `eligibleByKind[kind]` per kind until the pool is full; the
  // remaining pool slots are filled by distinct local place and then strictly in rank
  // order.  This keeps a prolific kind (e.g. many rebuild poses) from flushing the
  // complementary kind out of the pool.
  const kindTaken = { add: 0, remove: 0, rebuild: 0 };
  const selected = [];
  const selectedHere = new Set();
  const take = (e) => {
    if (selectedHere.has(e.hyp.id) || selected.length >= REFINE_LIMITS.maxEligible) return;
    selectedHere.add(e.hyp.id);
    selected.push(e);
  };
  // Partial-evidence candidates can only enter AFTER every improved candidate had its
  // chance: they fill the remaining room of the same bounded pool (most-ranked first).
  for (const e of eligibleImproved) {
    if (selected.length >= REFINE_LIMITS.maxEligible) break;
    const cap = REFINE_LIMITS.eligibleByKind[e.hyp.kind] ?? 0;
    if (kindTaken[e.hyp.kind] < cap) {
      take(e);
      kindTaken[e.hyp.kind] += 1;
    }
  }
  // Diversity fill: the pool is filled by distinct local places first, then by ORIGINAL
  // rank order.  A second witness may sit at a DIFFERENT local place with the SAME
  // support groups (e.g. two surplus bricks in one view group): those groups are shared
  // VIEW evidence, not a duplicate candidate — two different instances/positions are
  // complementary operations and must both be eligible for composition.  Within one
  // local place only the strongest row enters the pool (same operation, no value).
  const placeTaken = new Set();
  for (const e of eligible) {
    if (selected.length >= REFINE_LIMITS.maxEligible) break;
    if (selectedHere.has(e.hyp.id)) continue;
    const pk = e.placeKey || e.pairKey;
    if (placeTaken.has(pk)) continue;
    take(e);
    placeTaken.add(pk);
  }
  // Fill the remaining pool slots strictly in ORIGINAL ranking order.
  for (const e of eligible) {
    if (selected.length >= REFINE_LIMITS.maxEligible) break;
    if (!selectedHere.has(e.hyp.id)) take(e);
  }
  selected.sort((a, b) => (a.rankIndex - b.rankIndex) || byString(a.hyp.id, b.hyp.id));
  const selectionOmitted = eligible.length - selected.length;
  stats.input.eligible = eligible.length;
  stats.selection.selected = selected.length;
  for (const e of selected) stats.selection.byKind[e.hyp.kind] += 1;
  stats.selection.diversityFill = 'kind-cap-then-local-place-then-rank';
  stats.input.partialEvidence = partialEligible;
  if (selectionOmitted > 0) {
    stats.selection.truncated = true;
    stats.selection.omitted = selectionOmitted;
    reasons.push('selection-truncated');
    warnings.push({ code: 'selection-truncated', msg: `配对池只保留原始排名最前的 ${selected.length} 个改进候选（每个类型有界），${selectionOmitted} 个未进入组合（有界选择）` });
  }

  /* ── 7. first-round single reference (paired baseline for residual improvement) ── */
  const entryOf = (hyp, row) => selected.find((e) => e.hyp.id === hyp.id)
    || entryFields(hyp, row, ranking);
  // The single reference is chosen by the ORIGINAL first-round ranking only (never by
  // this module's own view): the original unique candidate when present, else the best
  // IMPROVED row by its own netPixels (ties broken by the original rank index), else the
  // top-ranked row.  Note `eligible[0]` is the first improved row in rank order, which is
  // not necessarily the strongest netPixels row (rank order puts near-ties by id).
  let single = null;
  if (isStr(ranking.bestId) && rankedById.has(ranking.bestId)) {
    single = entryOf(inputById.get(ranking.bestId), rankedById.get(ranking.bestId));
  }
  if (!single && eligible.length) {
    const bestEligible = eligible.slice().sort((a, b) => {
      if (isImprovedRow(a) !== isImprovedRow(b)) return isImprovedRow(a) ? -1 : 1;
      return (b.row.netPixels - a.row.netPixels) || (a.rankIndex - b.rankIndex) || byString(a.hyp.id, b.hyp.id);
    })[0];
    single = bestEligible || eligible[0];
  }
  if (!single && ranking.ranked.length) single = entryOf(inputById.get(ranking.ranked[0].id), ranking.ranked[0]);
  stats.single = single ? {
    id: single.hyp.id,
    kind: single.hyp.kind,
    verdict: single.row.verdict,
    support: single.row.support,
    regress: single.row.regress,
    netPixels: single.row.netPixels,
    beforeError: numOrNull(single.row.beforeError),
    afterError: numOrNull(single.row.afterError),
    supportGroups: sortNums(single.row.supportGroups),
    regressGroups: sortNums(single.row.regressGroups),
    rankIndex: single.rankIndex,
  } : null;
  if (!single) reasons.push('no-single-reference');

  // Instance ids already in use: baseline ids, every added instance id in the first-round
  // record and every candidate id.  Composite added instances are renamed to
  // `<firstParentId>_<n>` (deterministic, never an existing id).
  const usedIds = new Set(baseIds);
  for (const h of inputById.values()) for (const a of h.addParts) usedIds.add(a.id);
  const usedNames = new Set(inputById.keys());

  /* ── 8. pairing plan (hard caps, deterministic, complementarity-first) ── */
  // Each parent is atomic (≤2 removed / ≤2 added); a merged composite must keep the
  // small-region bound remove ≤2 / add ≤2 and obey the requested mode.  Parent A is the
  // lower-rank parent, so the added parts keep a stable order.
  const ADDS_FULL = 2;
  const skipReason = (a, b, { allowSwapSamePlace = false } = {}) => {
    if (a.hyp.id === b.hyp.id) return 'same-candidate';
    // Same local place: the SAME removal group with the SAME anchor studs, or the SAME
    // anchor studs alone when neither parent removes anything.  A remove-only candidate
    // and an anchor-add candidate at that same stud are COMPLEMENTARY (a swap: remove the
    // surplus part, add the missing one on the freed stud), not the same place.
    if (a.placeKey && b.placeKey && a.placeKey === b.placeKey) return 'same-local-place';
    // two remove-only candidates over the SAME removed set describe the same removal
    if (!a.placeKey && !b.placeKey && a.removes.join('+') === b.removes.join('+')) return 'same-local-place';
    // two anchor-add witnesses claiming the very same added stud are mutually exclusive
    // (the physical check below also catches it, but this is the semantic reason).  Only
    // when BOTH parents are additions that share the same anchor stud.
    if (a.anchorStuds && b.anchorStuds && a.adds.length > 0 && b.adds.length > 0
      && a.adds.length === 1 && b.adds.length === 1
      && a.anchorStuds.size === 1 && b.anchorStuds.size === 1
      && [...a.anchorStuds][0] === [...b.anchorStuds][0]) return 'same-local-place';
    // an empty-place check: no removal and no added part at all
    if (!a.adds.length && !b.adds.length && !a.removes.length && !b.removes.length) return 'empty-composite';
    // A 2-add rebuild is a chain in the same local place; it cannot be composed with
    // anything into the small-region bound (remove ≤2 / add ≤2).
    if (a.adds.length >= ADDS_FULL || b.adds.length >= ADDS_FULL) return 'add-scope-exceeded';
    const remA = new Set(a.removes);
    const remB = new Set(b.removes);
    const rem = new Set([...remA, ...remB]);
    const adds = [...a.adds, ...b.adds];
    if (adds.length > ADDS_FULL) return 'add-scope-exceeded';
    if (rem.size + adds.length === 0) return 'empty-composite';
    const finalKind = adds.length && rem.size ? 'rebuild' : (adds.length ? 'add' : 'remove');
    if (mode !== 'auto' && finalKind !== mode) return 'mode-mismatch';
    // provable physical exclusivity: ONE parent stud can clutch only one added part
    // (the receptor differs per added part, so the receptor index alone is not the
    // conflict: the anchor stud is).  Two adds claiming the same `parent#stud` are
    // mutually exclusive; the strict evaluator would reject the collision anyway.
    const anchorSeen = new Set();
    for (const add of adds) {
      if (!isObj(add.snap)) continue;
      const key = `${add.snap.on}#${add.snap.stud}`;
      if (anchorSeen.has(key)) return 'physical-exclusive';
      anchorSeen.add(key);
    }
    // swap-at-the-same-place: one parent removes the very instance the other parent's
    // added part is snapped on (`snap.on` ∈ the other parent's removeIds).  That is one
    // in-place substitution, never two complementary operations and the first round
    // already expressed it as a single rebuild candidate.  Only the dedicated
    // `swapSamePlace` round may propose it (allowSwapSamePlace).
    if (!allowSwapSamePlace) {
      for (const add of adds) {
        if (!isObj(add.snap)) continue;
        if (remA.has(add.snap.on) || remB.has(add.snap.on)) return 'same-place-substitution';
      }
    }
    // Added instance ids are re-assigned at merge time (`<firstParentId>_<n>`), so two
    // first-round parents reusing the same fresh id (`s1`) are NOT a conflict: the only
    // id case that cannot be resolved by renaming is an addition that collides with a
    // REMAINING baseline instance (already excluded for single first-round candidates by
    // their own kind rules); nothing else to skip here.
    return null;
  };

  // ── bounded composition orders over the SAME selected pool and the SAME budget ──
  // Round 1 (swap): one ADD anchor witness (every judgeable view must show the added part
  //   unless occluded: multi-view consistent evidence) paired with one REMOVE surplus
  //   witness (optional evidence: views behind the part may honestly stay silent, so the
  //   pairing is feasible at ANY judgeable weight and never vetoed by a silent view).  A
  //   first round may know one and not the other; a swap is the complementary completion.
  // Round 1b (sibling witness): two anchor witnesses on the SAME baseline parent with
  //   disjoint support groups — same local object, independent evidence.
  // Round 2 (direct): two distinct selected candidates at DIFFERENT local places,
  //   both improved or with positive partial evidence.  Shared support groups do NOT
  //   veto the pair (two different operations may be seen by the same view groups; a
  //   group is never counted twice by the paired comparison below).  "compound > either
  //   parent" is weaker than "> first-round single" and is disclosed separately, never
  //   reported as improved.  Bounded so the swap round is not drowned by near-duplicates.
  // Pair keys are the unordered candidate-id pair; round/order are fixed by the order
  // above, so the plan is deterministic.  Every pair seen is counted as `considered`.
  // The plan is built INDEPENDENTLY of the trial budget: the budget only bounds how many
  // planned pairs are actually tried (below).  A plan that stopped at `maxTrials` would
  // make every budget look sufficient (`notTried === 0`) and hide real truncation.
  const planLimit = REFINE_LIMITS.pairLimit;
  const pairKeyed = new Map();
  const skippedByReason = {};
  let omitted = 0;
  const makePair = (x, y, round) => {
    const [a, b] = byString(x.hyp.id, y.hyp.id) <= 0 ? [x, y] : [y, x];
    return { a, b, round, i: Math.min(x.rankIndex, y.rankIndex), j: Math.max(x.rankIndex, y.rankIndex) };
  };
  const seenPairs = new Set();
  let considered = 0;
  const offer = (x, y, round, { allowSwapSamePlace = false } = {}) => {
    const key = [x.hyp.id, y.hyp.id].sort(byString).join('+');
    if (pairKeyed.has(key) || seenPairs.has(key)) return false;
    seenPairs.add(key);
    considered += 1;
    // `allowSwapSamePlace` is only set by the dedicated swap-at-the-same-place plan (a
    // removal witness + an add witness whose added part is snapped on an instance that
    // removal removes: one in-place substitution, not a duplicate); other same-place
    // pairs are rejected by skipReason.
    if (pairKeyed.size >= planLimit) { omitted += 1; return false; }
    const why = allowSwapSamePlace
      ? skipReason(x, y, { allowSwapSamePlace: true })
      : skipReason(x, y);
    if (why) { bump(skippedByReason, why); return false; }
    pairKeyed.set(key, makePair(x, y, round));
    return true;
  };
  const byRound = { swap: 0, sibling: 0, direct: 0 };
  // ── complementary witness classes (see witnessSets) ──
  const isImproved = (e) => e.row.verdict === 'improved';
  const isPartialEv = (e) => !isImproved(e) && e.row.verdict !== 'regressed';
  const picks = (kind, n) => {
    const pool = selected.filter((e) => e.witnessKind === kind);
    const improved = pool.filter(isImproved).sort(byRank);
    const others = pool.filter(isPartialEv).sort(byRank);
    return [...improved, ...others].slice(0, n);
  };
  const pureAdds = picks('add', 6);
  const removals = picks('removal', REFINE_LIMITS.maxEligible);
  const swaps = picks('swap', 8);
  const chainAdds = picks('chain-add', 4);

  // Phase 1: two-missing parts — two pure anchor witnesses at different studs.
  let siblingCount = 0;
  for (let i = 0; i < pureAdds.length && siblingCount < REFINE_LIMITS.maxSiblingWitnessPairs && pairKeyed.size < planLimit; i += 1) {
    for (let j = i + 1; j < pureAdds.length && siblingCount < REFINE_LIMITS.maxSiblingWitnessPairs && pairKeyed.size < planLimit; j += 1) {
      if (offer(pureAdds[i], pureAdds[j], 'sibling')) { siblingCount += 1; byRound.sibling += 1; }
    }
  }
  // Phase 2: a swap rebuild (already half-fitting: its anchor is visible, its removal is
  // optional) + one other missing part (anchor add or the first step of a chain add).
  const swapPlusCount = { n: 0 };
  for (const w of swaps) {
    for (const a of [...pureAdds, ...chainAdds]) {
      if (swapPlusCount.n >= REFINE_LIMITS.maxSiblingWitnessPairs || pairKeyed.size >= planLimit) break;
      if (w.hyp.id === a.hyp.id) continue;
      if (offer(a, w, 'sibling')) { swapPlusCount.n += 1; byRound.sibling += 1; }
    }
  }
  // Phase 3: an anchor witness (pure add, or a swap rebuild) + a removal surplus witness
  // at a DIFFERENT place (the rebuilt/add part's anchor is not the removed instance).
  let swapCount = 0;
  for (const w of [...swaps, ...pureAdds]) {
    if (swapCount >= REFINE_LIMITS.maxSwaps || pairKeyed.size >= planLimit) break;
    let taken = 0;
    for (const s of removals) {
      if (taken >= REFINE_LIMITS.swapsPerAddAnchor || swapCount >= REFINE_LIMITS.maxSwaps) break;
      if (offer(w, s, 'swap')) { taken += 1; swapCount += 1; byRound.swap += 1; }
    }
  }
  // Phase 4: the same-place swap (a removal witness + an ADD witness that is another
  // part of the same place: its snap.on is an instance the removal witness removes — a
  // surplus part removed and a missing part placed on its freed stud).  Every selected
  // anchor-add candidate is eligible here (not only the partial-evidence ones); bounded.
  let samePlaceSwap = 0;
  for (const s of removals) {
    if (samePlaceSwap >= REFINE_LIMITS.maxSiblingWitnessPairs || pairKeyed.size >= planLimit) break;
    for (const w of selected) {
      if (w.hyp.id === s.hyp.id) continue;
      if (!w.adds.length) continue;
      // same-place substitution: the add's anchor parent is one of the removed instances
      if (!w.hyp.addParts.some((a) => isObj(a.snap) && isStr(a.snap.on) && s.hyp.removeIds.includes(a.snap.on))) continue;
      if (offer(w, s, 'sibling', { allowSwapSamePlace: true })) { samePlaceSwap += 1; byRound.sibling += 1; }
      if (samePlaceSwap >= REFINE_LIMITS.maxSiblingWitnessPairs) break;
    }
  }
  // round 2: direct pairs — two selected atomic candidates at different places (both
  // improved or partial).  Shared support groups do NOT veto the pair: two distinct
  // operations (different instances / local places) may legitimately be seen by the same
  // view groups, and a composition is never credited with extra support from reusing a
  // group (the group-based paired comparison below counts each group once).
  let directCount = 0;
  for (let i = 0; i < selected.length && directCount < REFINE_LIMITS.maxTieBreakPairs && pairKeyed.size < planLimit; i += 1) {
    for (let j = i + 1; j < selected.length && directCount < REFINE_LIMITS.maxTieBreakPairs && pairKeyed.size < planLimit; j += 1) {
      const x = selected[i];
      const y = selected[j];
      if (x.pairKey === y.pairKey) continue;
      if (offer(x, y, 'direct')) { directCount += 1; byRound.direct += 1; }
    }
  }
  // candidate-id order (deterministic, independent of any view result);
  // the round label is kept for disclosure only.
  const strengthOf = (e) => (e.row.verdict === 'improved' ? 2 : 1);
  const pairPlan = [...pairKeyed.values()].sort((p, q) => (
    (strengthOf(q.a) + strengthOf(q.b)) - (strengthOf(p.a) + strengthOf(p.b)))
    || byString(p.a.hyp.id, q.a.hyp.id) || byString(p.b.hyp.id, q.b.hyp.id));
  const planTruncated = omitted > 0;
  stats.pairs = {
    considered,
    examined: pairPlan.length,
    byRound,
    skippedByReason: Object.fromEntries(Object.entries(skippedByReason).sort(([a], [b]) => byString(a, b))),
    omitted,
    truncated: planTruncated,
    order: 'plan-sorted-by-parent-strength-then-parent-id',
  };
  if (planTruncated) {
    stats.truncated = true;
    reasons.push('pair-plan-truncated');
    warnings.push({ code: 'pair-plan-truncated', msg: `配对计划受硬上限约束（最多 ${planLimit} 对），${omitted} 对未列入（有界配对）` });
  }
  // NOTE: input-side limits (first-round ranking truncation, selection truncation) make
  // the composite SET incomplete, not the verdict on the composites that were tried.  They
  // are disclosed as structured counters and stay out of `stats.truncated`; the verdict
  // guard only reacts to THIS round's own truncations (pair plan, trials, ranking).
  if (!pairPlan.length) reasons.push('no-complementary-pairs');

  // Evidence-driven naming: first-round candidates reuse the same fresh instance ids
  // (`s1`) across different places.  A composite therefore renames its added instances
  // deterministically to `<firstParentId>_1`, `<firstParentId>_2` (rank order, never an
  // existing baseline/first-round/composite id), rewriting every `snap.on` that pointed
  // at a renamed sibling (a chain parent's child keeps pointing at its own parent).
  const addIdMapFor = (pair) => {
    // key: `${parentId}\u0000${instanceId}` → fresh instance id, so the same first-round
    // instance id (`s1`) reused by two different parents never collides.
    const map = new Map();
    const taken = new Set();
    const key = (p, a) => `${p.hyp.id}\u0000${a.id}`;
    const take = (p) => {
      let n = 1;
      for (const a of p.adds) {
        // a chain parent's child keeps pointing at its own parent: only top-level
        // additions (not snapped on another added part) get a fresh name
        const chainRef = isObj(a.snap) && p.adds.some((o) => o.id === a.snap.on);
        if (chainRef || map.has(key(p, a))) continue;
        let id = `R${p.hyp.id}_${n}`;
        while (usedIds.has(id) || usedNames.has(id) || taken.has(id)) { n += 1; id = `R${p.hyp.id}_${n}`; }
        map.set(key(p, a), id);
        taken.add(id);
        n += 1;
      }
    };
    take(pair.a);
    take(pair.b);
    return { map, key };
  };

  /* ── 9. composite trials (one physical trial per candidate, maxTrials deducted) ── */
  // Physical-signature dedupe compares every feasible composite against: the baseline,
  // each selected first-round candidate and later composites.  For the selected first-round
  // candidates the signature is the exact same `physicalMultisetSignature` over the replay
  // of the candidate on the INITIAL model (no trial consumed: no evaluateStructureCandidate
  // rule is re-run, only world box/connector geometry is collected).
  const seenPhysical = new Map();
  const firstRoundPhysical = new Set();
  for (const e of selected) {
    try {
      const replay = replayComposite(model, e.hyp, catalog);
      const sig = physicalMultisetSignature(replay.parts, createConnGraph(replay.parts, catalog));
      if (sig !== null) firstRoundPhysical.add(sig);
    } catch { /* a candidate that cannot replay is simply not deduped against */ }
  }
  const seenIdentities = new Set(inputIdentities);
  let trialed = 0;
  let trialTruncated = false;
  let candidateCapHit = false;
  let rejectionCapHit = false;
  for (const pair of pairPlan) {
    if (rejectionCapHit) break;
    if (stats.trials.rejected >= REFINE_LIMITS.maxRejectedTrials) { rejectionCapHit = true; break; }
    if (trialed >= REFINE_LIMITS.maxCandidates) { candidateCapHit = true; break; }
    // The budget is exhausted exactly when this offered pair was NOT tried: `trialed`
    // counts every consumed trial (including ones the evaluator rejected later), and
    // the loop only reaches this line while pairs remain in the plan.
    if (trialed >= maxTrials) { trialTruncated = true; break; }
    // merge: removeIds from both parents (sorted, unique), added parts in parent order.
    // Every composite is recomputed against the INITIAL model: its own fresh snapshot was
    // classified against the initial model too, so ids are re-assigned deterministically
    // (`<id>c1`, `<id>c2`) and every `snap.on`/internal reference is rewritten in one pass
    // (a chain parent's second part references the first added instance).  First-round
    // candidate ids are never reused for a composite.
    const removeIds = [...new Set([...pair.a.removes, ...pair.b.removes])].sort(byString);
    const { map: rename, key: renameKey } = addIdMapFor(pair);
    const addParts = [
      ...pair.a.adds.map((src) => ({ src, parent: pair.a })),
      ...pair.b.adds.map((src) => ({ src, parent: pair.b })),
    ].map(({ src, parent }) => {
      const a = clone(src);
      a.id = rename.get(renameKey(parent, src)) || a.id;
      if (isObj(a.snap)) {
        const ownParent = parent.adds.some((o) => o.id === a.snap.on && o.id !== src.id);
        if (ownParent) a.snap.on = rename.get(renameKey(parent, { id: a.snap.on })) || a.snap.on;
        else if (rename.has(renameKey(parent, { id: a.snap.on }))) a.snap.on = rename.get(renameKey(parent, { id: a.snap.on }));
      }
      return a;
    });
    trialed += 1;
    stats.trials.evaluated += 1;
    const kind = addParts.length && removeIds.length ? 'rebuild' : (addParts.length ? 'add' : 'remove');
    const candidate = {
      kind,
      removeIds,
      addParts,
      evidence: [...pair.a.removes.map((id) => `remove:${id}`), ...pair.b.removes.map((id) => `remove:${id}`)]
        .concat(pair.a.adds.map((a) => `add:${a.part}@${a.snap?.on ?? ''}#${a.snap?.stud ?? ''}`))
        .concat(pair.b.adds.map((a) => `add:${a.part}@${a.snap?.on ?? ''}#${a.snap?.stud ?? ''}`))
        .slice(0, 8),
    };
    // id hygiene before the strict evaluator: an added instance id may never collide with
    // a remaining baseline instance or with another added part
    const remaining = new Set(baseIds);
    for (const id of removeIds) remaining.delete(id);
    const addIds = new Set();
    let idProblem = null;
    for (const a of addParts) {
      if (remaining.has(a.id) || addIds.has(a.id)) { idProblem = `新增件 id ${a.id} 与剩余基线/其它新增件冲突`; break; }
      addIds.add(a.id);
    }
    if (idProblem) {
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, 'id-conflict');
      reject('id-conflict', idProblem, pair);
      continue;
    }
    for (const id of rename.values()) { usedIds.add(id); usedNames.add(id); }
    const ident = identitySignature(candidate);
    if (seenIdentities.has(ident)) {
      // exact same operation set as a first-round single candidate or an earlier composite
      stats.dedupe.identityDuplicates += 1;
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, 'duplicate-composite');
      reject('duplicate-composite', '组合后的操作集合与某个第一轮候选或已产生复合候选完全相同', pair);
      continue;
    }
    const verdict = evaluateStructureCandidate({
      model, catalog, baselineReport, baselineContext, baselineStructure,
      candidate, locks, fieldGuard,
    });
    if (!verdict.ok) {
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, verdict.code);
      reject(verdict.code, verdict.msg, pair);
      continue;
    }
    // strict production replay, on a fresh clone of the INITIAL model
    let replayed;
    try {
      replayed = replayComposite(model, candidate, catalog);
    } catch (e) {
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, 'replay-failed');
      reject('replay-failed', `严格回放异常：${e?.message || String(e)}`, pair);
      continue;
    }
    let physSig;
    try {
      physSig = physicalMultisetSignature(replayed.parts, createConnGraph(replayed.parts, catalog));
    } catch {
      physSig = null;
    }
    if (physSig === null) {
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, 'signature-failed');
      reject('signature-failed', '复合候选物理签名无法构造', pair);
      continue;
    }
    if (seenPhysical.has(physSig) || firstRoundPhysical.has(physSig)) {
      stats.dedupe.physicalDuplicates += 1;
      stats.trials.rejected += 1;
      bump(stats.trials.rejectedByCode, 'duplicate-composite');
      const which = seenPhysical.has(physSig) ? seenPhysical.get(physSig) : '某个第一轮候选';
      reject('duplicate-composite', `与 ${which} 世界几何/连接器物理等价（签名去重）`, pair);
      continue;
    }
    seenPhysical.set(physSig, `pending#${trialed}`);
    seenIdentities.add(ident);
    stats.trials.feasible += 1;
    const id = nextCompositeId(usedIds, usedNames);
    usedIds.add(id);
    usedNames.add(id);
    seenPhysical.set(physSig, id);
    const composite = {
      id, kind, removeIds: removeIds.slice(), addParts: addParts.map((a) => sanitizeAddedPart(a)),
      // traceable evidence in the same restricted vocabulary the solver publishes:
      // one `remove:<id>` per removed instance and one `anchor:<parent>:<stud>` per added
      // part.  Enough to re-evaluate the candidate directly (evaluateStructureCandidate
      // refuses a candidate without evidence).  No paths, no pixels, no payloads.
      evidence: [
        ...removeIds.map((rid) => `remove:${rid}`),
        ...addParts.map((a) => `anchor:${a.snap?.on ?? ''}:${a.snap?.stud ?? ''}`),
      ].slice(0, 8),
    };
    hypotheses.push(composite);
    compositions.push({
      id,
      parentIds: [pair.a.hyp.id, pair.b.hyp.id].sort(byString),
      kind,
      removeIds: composite.removeIds.slice(),
      addParts: composite.addParts.map((a) => ({ id: a.id, part: a.part, color: a.color, snap: clone(a.snap) })),
      parents: [parentView(pair.a), parentView(pair.b)],
      round: pair.round,
      parentIndependence: {
        distinctLocalPlaces: pair.a.pairKey !== pair.b.pairKey,
        distinctViewGroups: ![...pair.a.supportGroups].some((g) => pair.b.supportGroups.has(g)),
        witnessKinds: [pair.a.witnessKind || null, pair.b.witnessKind || null],
      },
      trialIndex: stats.trials.evaluated,
      rank: null,
      rankIndex: null,
      verdict: null,
      improved: false,
      comparison: null,
    });
  }
  // honest disclosure of what the budgets did (or did not) cover
  const notTried = pairPlan.length - trialed;
  stats.trials.remaining = Math.max(0, maxTrials - stats.trials.evaluated);
  // budget exhaustion: the loop stopped because `trialed === maxTrials` while pairs still
  // remained.  When the plan is exactly as long as the budget and every pair was tried,
  // nothing was cut (notTried===0 and trialTruncated stays false).
  stats.trials.truncated = trialTruncated || candidateCapHit || notTried > 0;
  if (trialTruncated) {
    stats.truncated = true;
    reasons.push('trial-budget-exhausted');
    warnings.push({ code: 'trial-budget-exhausted', msg: `给定 maxTrials=${maxTrials} 已全部用于复合试算，${notTried} 对未试算` });
  }
  if (candidateCapHit) {
    stats.truncated = true;
    reasons.push('candidate-cap');
    warnings.push({ code: 'candidate-cap', msg: `复合候选达到硬上限 ${REFINE_LIMITS.maxCandidates}，${notTried} 对未试算` });
  }
  if (rejectionCapHit) {
    stats.truncated = true;
    reasons.push('rejection-cap');
    warnings.push({ code: 'rejection-cap', msg: `被拒复合试算达到硬上限 ${REFINE_LIMITS.maxRejectedTrials}，${notTried} 对未试算` });
  }
  stats.pairs.notTried = Math.max(0, notTried);
  if (stats.trials.evaluated > maxTrials || stats.trials.evaluated > REFINE_LIMITS.maxCandidates) {
    return fail('trial-budget-overrun', '内部错误：复合试算超过给定预算上限');
  }
  if (!hypotheses.length) {
    if (maxTrials === 0) reasons.push('trial-budget-zero');
    reasons.push('no-feasible-composites');
    return finish();
  }

  /* ── 10. production rankStructure on the composites (+ the single reference) ── */
  const rankingTruncated = ranking.truncated === true;
  const rankInput = hypotheses.map((h) => ({
    id: h.id, kind: h.kind, removeIds: h.removeIds.slice(), addParts: h.addParts.map(clone),
  }));
  if (single) {
    rankInput.push({
      id: single.hyp.id, kind: single.hyp.kind,
      removeIds: single.hyp.removeIds.slice(), addParts: single.hyp.addParts.map(clone),
    });
  }
  let ranked;
  try {
    // The second-round ranking is a FRESH production rankStructure call over the
    // composites + the single reference.  The first-round truncation flag is NOT passed
    // in (it was about the first-round enumeration, already disclosed in the input
    // record): this call has its own complete coverage check below.
    ranked = rankStructure(model, catalog, opts.contexts, rankInput, {});
  } catch (e) {
    return fail('rank-stage-failed', `第二轮 rankStructure 执行失败：${e?.message || String(e)}`);
  }
  if (!isObj(ranked) || ranked.ok !== true || !Array.isArray(ranked.ranked)) {
    const code = Array.isArray(ranked?.errors) && ranked.errors[0]?.code ? String(ranked.errors[0].code) : 'rank-invalid';
    const msg = Array.isArray(ranked?.errors) && ranked.errors[0]?.msg ? String(ranked.errors[0].msg).slice(0, 200) : '第二轮生产排名未返回成功结果';
    return fail('rank-failed', `第二轮生产排名未返回成功结果（${code}：${msg}）`);
  }
  if (rankingTruncated) {
    // first-round evidence was incomplete: disclosed, but it does not invalidate a
    // complete second-round assessment of the composites that did pass strict replay.
    reasons.push('first-round-ranking-truncated');
  }
  const rankRows = new Map();
  for (const row of ranked.ranked) if (isObj(row) && isStr(row.id)) rankRows.set(row.id, row);
  const expectedIds = new Set(rankInput.map((h) => h.id));
  const partialRanking = expectedIds.size !== rankRows.size || [...expectedIds].some((id) => !rankRows.has(id))
    || rankRows.size > expectedIds.size;
  const rankTruncated = ranked.truncated === true || ranked.stats?.truncated === true;
  if (partialRanking) {
    stats.truncated = true;
    reasons.push('ranking-partial');
    warnings.push({ code: 'ranking-partial', msg: '第二轮生产排名未完整覆盖复合候选与被比较的单候选，不能宣称改进' });
  }
  if (rankTruncated) {
    stats.truncated = true;
    reasons.push('ranking-stage-truncated');
  }

  /* ── 11. paired residual comparison against the single reference ── */
  const singleRankRow = single ? rankRows.get(single.hyp.id) ?? null : null;
  const compareCtx = {
    // only the second-round's OWN completeness guards the verdict
    truncated: partialRanking || rankTruncated || ranked.truncated === true,
  };
  for (const comp of compositions) {
    const row = rankRows.get(comp.id) || null;
    comp.rank = row ? publicRankRow(row) : null;
    comp.rankIndex = row ? ranked.ranked.indexOf(row) : -1;
    comp.verdict = row ? row.verdict : 'unranked';
    comp.comparison = compareWithSingle(row, singleRankRow, single, ranked, compareCtx);
    comp.improved = comp.comparison.verdict === 'improved';
  }
  // Tie-break tier (only meaningful for `direct` pairs): did each parent's own visible
  // gain survive in the compound on its OWN support group?  "compound > either parent"
  // is weaker than "compound > first-round single candidate"; it is disclosed separately
  // and never reported as `improved`.
  for (const comp of compositions) {
    if (comp.round === 'direct' && comp.rank) {
      const row = rankRows.get(comp.id);
      const gains = [];
      for (const p of comp.parents) {
        const pRow = rankedById.get(p.id);
        const g = row && pRow ? compoundVsParent(row, pRow) : null;
        gains.push({ parentId: p.id, deltaNetPixels: g });
      }
      const both = gains.every((g) => Number.isInteger(g.deltaNetPixels) && g.deltaNetPixels > 0);
      comp.tieBreak = both ? 'compound-exceeds-both-parents' : 'compound-not-above-both-parents';
      comp.tieBreakGains = gains;
      if (both) comp.comparison.pairGain = 'compound-exceeds-both-parents';
    }
  }
  const improvedCount = compositions.filter((c) => c.improved).length;
  reasons.push(improvedCount > 0 ? 'composite-residual-improved' : 'no-composite-improvement');
  if (stats.dedupe.identityDuplicates > 0 || stats.dedupe.physicalDuplicates > 0) reasons.push('duplicate-composites-rejected');
  if (stats.pairs.skipped > 0) reasons.push('pairs-skipped-noncomplementary');
  const directWins = compositions.filter((c) => c.round === 'direct' && c.tieBreak === 'compound-exceeds-both-parents').length;
  if (directWins > 0) reasons.push('compound-exceeds-both-parents');
  stats.ranking = {
    ok: true,
    engine: typeof ranked.stats?.engine === 'string' ? ranked.stats.engine : null,
    fineGeometryAvailable: ranked.stats?.fineGeometryAvailable === true,
    decision: typeof ranked.decision === 'string' ? ranked.decision : null,
    bestId: typeof ranked.bestId === 'string' ? ranked.bestId : null,
    rows: ranked.ranked.length,
    expectedRows: expectedIds.size,
    partial: partialRanking,
    // second-round completeness only; the first-round flag is in stats.input
    truncated: rankTruncated || partialRanking,
    firstRoundRankingTruncated: rankingTruncated,
    improvedComposites: improvedCount,
    // this module only feeds candidates to the unified final ranking (E); it never
    // claims a unique conclusion or an improved verdict on its own
    feederOnly: true,
  };
  if (partialRanking) {
    // a partial ranking cannot name a comparable lead
    for (const comp of compositions) {
      comp.improved = false;
      comp.comparison.verdict = 'not-comparable';
      comp.comparison.reason = 'ranking-partial';
    }
    stats.ranking.improvedComposites = 0;
    reasons.push('no-composite-improvement');
  }

  /* ── 12. deterministic id audit ── */
  const outIds = new Set();
  for (const h of hypotheses) {
    if (outIds.has(h.id) || baseIds.has(h.id) || inputById.has(h.id)) {
      return fail('id-conflict', `复合候选 id ${h.id} 与已有实例/第一轮候选冲突`);
    }
    outIds.add(h.id);
    if (!SAFE_ID.test(h.id)) return fail('id-conflict', '复合候选 id 非法');
  }

  return finish();
}

/** Deterministic, non-conflicting composite id: `S<rank-index>R<serial>`. */
function nextCompositeId(usedIds, usedNames) {
  for (let n = 1; n < 10000; n += 1) {
    const id = `SR${String(n).padStart(2, '0')}`;
    if (!usedIds.has(id) && !usedNames.has(id)) return id;
  }
  // widen deterministically (never expected: base models with SRxx ids are pathological)
  for (let n = 10000; n < 100000; n += 1) {
    const id = `SR${n}`;
    if (!usedIds.has(id) && !usedNames.has(id)) return id;
  }
  return `SR${Date.now() % 100000}`;
}

function parentView(entry) {
  return {
    id: entry.hyp.id,
    kind: entry.hyp.kind,
    verdict: entry.row.verdict,
    support: entry.row.support,
    regress: entry.row.regress,
    netPixels: entry.row.netPixels,
    supportGroups: sortNums(entry.row.supportGroups),
    regressGroups: sortNums(entry.row.regressGroups),
    rankIndex: entry.rankIndex,
  };
}

function publicRankRow(row) {
  return {
    id: row.id,
    verdict: row.verdict,
    support: row.support,
    regress: row.regress,
    netPixels: row.netPixels,
    beforeError: numOrNull(row.beforeError),
    afterError: numOrNull(row.afterError),
    supportGroups: Array.isArray(row.supportGroups) ? sortNums(row.supportGroups) : [],
    regressGroups: Array.isArray(row.regressGroups) ? sortNums(row.regressGroups) : [],
    reasons: Array.isArray(row.reasons) ? row.reasons.slice(0, 8) : [],
  };
}

/** Visible gain of the compound over ONE parent (same call, same fixed cameras). */
function compoundVsParent(compoundRow, parentRow) {
  if (!isObj(compoundRow) || !isObj(parentRow)) return null;
  const c = numOrNull(compoundRow.netPixels);
  const p = numOrNull(parentRow.netPixels);
  if (c === null || p === null) return null;
  return c - p;
}

/**
 * Paired visible-residual comparison of ONE composite against the first-round single
 * reference, from the same production `rankStructure` call (same fixed cameras):
 *
 *   - the single reference must be comparable: `improved`, never regressed, not clipped;
 *   - the composite must be `improved` with no regressed view and no clipped view;
 *   - only independent view GROUPS supported by BOTH rows are compared (paired on the
 *     same fixed camera group), so a composite that merely adds an unrelated improvement
 *     cannot claim a "residual improvement" over the single candidate;
 *   - delta(group) = netPixels(composite) - netPixels(single) summed over paired groups;
 *     the improvement must be strictly positive, with at least one paired group, and no
 *     pair may lose anything;
 *   - losing a supported group (`independentGroupsLost > 0`) is a hard veto, while gaining
 *     a new supported group without losing one is allowed.
 *
 * Never claims improvement when the ranking was truncated/partial, the composite regressed
 * anywhere, an independently SUPPORTED group of the single reference is lost by the
 * composite (`independentGroupsLost > 0`), or the single reference itself is not improved.
 * New support groups are allowed (e.g. a partial-evidence single gains the missing group in
 * the composite).
 */
export function compareWithSingle(row, singleRankRow, single, ranked, { truncated }) {
  const out = {
    against: single ? single.hyp.id : null,
    verdict: 'not-comparable',
    reason: null,
    pairedGroups: [],
    groupDeltas: {},
    deltaNetPixels: null,
    independentGroupsGained: 0,
    independentGroupsLost: 0,
    supportGroups: row ? sortNums(row.supportGroups) : [],
    singleSupportGroups: singleRankRow ? sortNums(singleRankRow.supportGroups) : [],
    singleNetPixels: singleRankRow ? singleRankRow.netPixels : null,
    compositeNetPixels: row ? row.netPixels : null,
  };
  if (!single) { out.reason = 'no-single-reference'; return out; }
  if (!row) { out.reason = 'composite-not-ranked'; return out; }
  if (!singleRankRow) { out.reason = 'single-not-ranked'; return out; }
  // A degenerate single reference (0 support, net <= 0) was not improved by the first
  // round either: "hardly" an improvement baseline.  Never claim a feed-over gain on it.
  if (singleRankRow.support < 1 || !(singleRankRow.netPixels > 0)) {
    out.reason = 'single-reference-not-improved';
    return out;
  }
  if (truncated) { out.reason = 'truncated-ranking'; return out; }
  if (row.skipped === true) { out.reason = 'composite-skipped'; return out; }
  if (singleRankRow.skipped === true) { out.reason = 'single-skipped'; return out; }
  if (row.regress > 0 || (Array.isArray(row.regressGroups) && row.regressGroups.length > 0)) {
    out.reason = 'composite-regressed';
    return out;
  }
  if (singleRankRow.regress > 0 || (Array.isArray(singleRankRow.regressGroups) && singleRankRow.regressGroups.length > 0)) {
    out.reason = 'single-reference-regressed';
    return out;
  }
  if (row.verdict !== 'improved') { out.reason = 'composite-not-improved'; return out; }
  if (singleRankRow.verdict !== 'improved' && singleRankRow.verdict !== 'inconclusive') {
    out.reason = 'single-reference-not-improved';
    return out;
  }
  const viewsOf = (r) => Array.isArray(r.views) ? r.views : [];
  const views = viewsOf(row);
  const singleViews = viewsOf(singleRankRow);
  if (!views.length || !singleViews.length) { out.reason = 'view-rows-missing'; return out; }
  const byGroup = (list) => {
    const map = new Map();
    for (const v of list) {
      if (!isObj(v) || !Number.isInteger(v.independenceGroup)) continue;
      if (!map.has(v.independenceGroup)) map.set(v.independenceGroup, []);
      map.get(v.independenceGroup).push(v);
    }
    return map;
  };
  const groups = byGroup(views);
  const singleGroups = byGroup(singleViews);
  const supportSet = new Set(Array.isArray(row.supportGroups) ? row.supportGroups.map(Number) : []);
  const singleSupportSet = new Set(Array.isArray(singleRankRow.supportGroups) ? singleRankRow.supportGroups.map(Number) : []);
  if (groups.size !== singleGroups.size) { out.reason = 'view-group-set-mismatch'; return out; }
  let paired = 0;
  let deltaTotal = 0;
  let lostAny = false;
  for (const [gid, rows] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    const ref = singleGroups.get(gid);
    if (!ref || ref.length !== rows.length) { out.reason = 'view-group-set-mismatch'; return out; }
    if (!supportSet.has(gid) || !singleSupportSet.has(gid)) continue;
    if (rows.some((v) => v.clipped === true || v.verdict !== 'support') || ref.some((v) => v.clipped === true || v.verdict !== 'support')) {
      continue;
    }
    // paired on the SAME registered photo of that group
    const byPhoto = new Map(ref.map((v) => [v.photoId, v]));
    let delta = 0;
    let complete = true;
    for (const v of rows) {
      const u = byPhoto.get(v.photoId);
      if (!u) { complete = false; break; }
      delta += (numOrNull(v.netPixels) ?? 0) - (numOrNull(u.netPixels) ?? 0);
    }
    if (!complete) { out.reason = 'view-group-set-mismatch'; return out; }
    if (delta < 0) lostAny = true;
    out.groupDeltas[String(gid)] = delta;
    out.pairedGroups.push(gid);
    deltaTotal += delta;
    paired += 1;
  }
  const newSupport = [...supportSet].filter((g) => !singleSupportSet.has(g));
  const lostSupport = [...singleSupportSet].filter((g) => !supportSet.has(g));
  out.independentGroupsGained = newSupport.length;
  out.independentGroupsLost = lostSupport.length;
  out.deltaNetPixels = deltaTotal;
  if (!paired) { out.reason = 'no-paired-improved-group'; return out; }
  if (lostAny) { out.reason = 'paired-group-net-loss'; return out; }
  // losing an independently supported group of the single reference is a hard veto: a
  // gain on another group must not be reported as an improvement while a previously
  // supported group disappears from the composite
  if (lostSupport.length > 0) { out.reason = 'independent-group-lost'; return out; }
  if (deltaTotal <= 0) { out.reason = 'no-positive-paired-delta'; return out; }
  if (row.netPixels <= singleRankRow.netPixels) { out.reason = 'composite-total-not-better'; return out; }
  out.verdict = 'improved';
  out.reason = 'paired-group-residual-improved';
  return out;
}

export default refineStructure;
