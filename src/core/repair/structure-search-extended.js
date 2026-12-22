/**
 * Phase 46 A: extended physical structure solver.
 *
 * `solveStructure(model, catalog, { ...legacyOptions, extended: true, contexts })`
 * dispatches here from `structure-search.js`. The default path (no
 * `extended: true`) stays byte-compatible with Phase 45; this module is only
 * reachable when a caller opts in explicitly.
 *
 * Differences from the legacy solver (all disclosed in `stats.extended`):
 *   - automatic design domain is selected from the merged supported catalogue
 *     by model-local size/kind/duplicate clues, anchor/free-region geometry and
 *     real connector interfaces (bounded, evidence-ranked, 48 slots default);
 *   - physical dedupe, provable no-op rebuild prefilter and local AABB
 *     precheck reduce synonymous/ impossible attempts;
 *   - rebuild enumeration pulls fairly across anchors, groups and modes
 *     (single / new parent-child chain / sibling) with evidence-ranked
 *     companion pairs, and trial selection keeps quotas for modes, groups,
 *     designs, sites and rotations;
 *   - explicit `partNumbers` stays a hard boundary and small explicit domains
 *     are provably exhaustive without fake truncation.
 *
 * Unchanged: strict `snapPart`/`validate(STRICT_OPTS)`/`recompute` evaluation,
 * locks (strict whole-part and contacts), collision gates, field-guard refusal,
 * fixed replay definition, `applied:0`, `identityAccepted:false`, read-only.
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
} from './structure-search-candidates.js';
import { analyzeBaselineStructure, evaluateStructureCandidate } from './structure-search-evaluate.js';
import {
  EXTENDED_SEARCH_LIMITS,
  resolveExtendedDomain,
} from './structure-search-extended-domain.js';
import {
  candidateModeKey,
  enumerateExtendedCandidates,
} from './structure-search-extended-enumerate.js';
import {
  buildStructureGuidance,
  scoreGuidanceCandidate,
  STRUCTURE_GUIDANCE_FORMAT,
  STRUCTURE_GUIDANCE_VERSION,
  STRUCTURE_GUIDANCE_LIMITS,
} from '../photos/structure-guidance.js';

export { AUTO_PART_FAMILY, EXTENDED_SEARCH_LIMITS, STRUCTURE_SEARCH_FORMAT, STRUCTURE_SEARCH_LIMITS };

const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;
const MAX_BLOCKED = 80;
const HEX64 = /^[0-9a-f]{64}$/;
const MODES = new Set(['auto', 'add', 'remove', 'rebuild']);

const EXTENDED_LIMITATIONS_BASE = Object.freeze([
  '本求解器只生成供人工复核的原子结构候选（新增/移除/小区域重拼），不自动写回模型、不确认零件身份、不改变锁或照片清单。',
  '新增零件的颜色只是估计值（取被移除件或父件颜色），绝不写 confirmed；候选可行或证据支持度高都不等于身份确认。',
  'hints 不受信任：只有通过父件/stud/相邻性核验的条目参与搜索；条目级问题只记诊断，容器非法则失败关闭。',
  '扩展自动件号域从合并目录按受支持几何、真实接口、模型局部尺寸/重复件与锚点/局部自由区证据有界筛选，仍不是完整目录（stats.domain 与 stats.extended.domain 披露各级省略计数），不声称穷尽。',
  '支持范围：刚体且几何完整的砖/板/光面/圆件/跳板/斜坡/拱/楔/角/穹/碟/锥/SNOT/支架等（EXTENDED_KINDS）；门/窗/铰链/科技/人仔/杂项与不完整几何不进入自动域并计入 omittedBySize / omittedByUnsupported。',
  '自动域上限 48 个设计（按 kind×footprint 分桶与尺寸类轮转取代表形状）；多件重拼每组的证据排序组合对上限 256；姿态、枚举与试算均有独立上限，任一侧截断都会置 stats.truncated 并给出原因与计数。',
  '候选枚举恰好达到 maxCandidates 时，只在原硬探测预算内做有限确认：最多再找一条未保留的非重复预筛合法候选（omitted 为已证实下界 1）或确认全部流已耗尽（不截断）；探测预算不足时标 unknown 且不把探测次数当作遗漏。',
  '每个候选都经真实 snapPart、严格 validate(STRICT_OPTS)、碰撞、锁不变量与 recompute 回放；证据排序只影响先试谁，绝不放松任何既有阈值或跳过严格验证。',
]);

/** Legacy extended wording (contexts are only counted) — unchanged for the plain extended path. */
const EXTENDED_CONTEXTS_LIMITATION = '已登记的 contexts 仅用于披露视角数量；照片缺失区域的线索只通过经校验的 hints 锚点（locateStructure 输出）进入，求解器不重新读取原始像素。';

/**
 * Guided-mode wording only (Phase 47 A): when `guided:true`, the registered
 * frames really are read for residual geometry, so the legacy "counting only"
 * wording must not be claimed. Disclosed in `limitations`.
 */
const GUIDED_CONTEXTS_LIMITATION = 'extended:true 且 guided:true 时（stats.guidance 披露）：会从实际登记帧提取相对原模型的缺失/多余前景像素区域，按独立视角组（SHA-256+球面方向去重）与多个可用视角的支持在试算前重新排序候选具体设计/姿态；只用预算内的 box 投影与共享 warp，不做全目录全姿态精细投影。独立组超过 8 组或可用视角超过 16 时按确定的几何规则（可靠性与方向覆盖，与遍历/组号/photoId 无关）选组，并在 stats.guidance.stats 中披露可用/使用/省略的组数与视角数。候选打分与栅格预算按整候选原子检查（不取前缀分），省略数在 scoring.omittedScores / budget.rasterBudgetHit 披露并把真实截断向外传递。配准/裁切/噪点/预算失效时弃权并退回原扩展次序（stats.guidance.order.fallback）；仍不改变试算、枚举、自动域 48 件、姿态、锁/回放与显式件号任何硬规则，也不改变正式 rankStructure 判断。';

const EXTENDED_LIMITATIONS = Object.freeze([...EXTENDED_LIMITATIONS_BASE, EXTENDED_CONTEXTS_LIMITATION]);
const GUIDED_LIMITATIONS = Object.freeze([...EXTENDED_LIMITATIONS_BASE, GUIDED_CONTEXTS_LIMITATION]);

function extIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  return out;
}

function emptyPose(limits) {
  return {
    capPerDesignSite: limits.maxPosesPerDesign,
    doubleCapPerDesignSite: limits.maxPosesForDouble,
    fallbackProbeCap: limits.maxFallbackPoseProbes,
    truncated: false,
    truncatedKeys: 0,
    omittedDistinctLowerBound: 0,
    omittedCombos: 0,
    mismatches: 0,
    modes: {},
  };
}

function extendedScope(limits) {
  return {
    anchorSites: {
      inPlace: true,
      adjacentSameParent: limits.maxAdjacentSites,
      adjacentNeighborParent: limits.maxNeighborSites,
    },
    rebuildSites: {
      freedInPlace: true,
      hintAnchors: true,
      adjacentSameParent: limits.maxAdjacentSites * 2,
      adjacentNeighbor: limits.maxNeighborSites,
    },
    poseCapPerDesignSite: limits.maxPosesPerDesign,
    doubleAddPoseCapPerDesignSite: limits.maxPosesForDouble,
    companionDesigns: 'evidence-ranked-pairs-per-design',
    chainAnchors: 'all-top-studs-of-first-added-part',
    doubleAddSites: 'all-rebuild-sites',
    dedupe: 'world-boxes+connectors+part-number',
  };
}

function emptyEnumeration(cap, probeLimit, limits) {
  return {
    cap,
    probes: 0,
    probeLimit,
    generated: 0,
    deduped: 0,
    attemptRejects: 0,
    siteRejects: 0,
    kept: 0,
    byKind: { add: 0, remove: 0, rebuild: 0 },
    strata: { add: 0, remove: 0, rebuild: 0 },
    prefiltered: {
      geometry: 0, collision: 0, collisionCheckFailed: 0, lockedParent: 0, occupied: 0, dangling: 0, noOp: 0,
    },
    pose: emptyPose(limits),
    scope: extendedScope(limits),
    capOmission: {
      capReached: false, confirmedOmitted: false, omittedLowerBound: 0,
      unknown: false, confirmationProbes: 0, confirmationExhausted: false,
    },
    truncated: false,
  };
}

/* ───────────────────────── stratified trial selection ───────────────────────── */

const candidateGroupKey = (candidate) => {
  const ids = [...new Set(candidate.removeIds || [])].sort(byString);
  return ids.length ? ids.join('+') : '-';
};

const candidateDesignKey = (candidate) => {
  const parts = [...new Set((candidate.addParts || []).map((a) => String(a?.part ?? '')))].sort(byString);
  return parts.length ? parts.join('+') : '-';
};

const candidateSiteKey = (candidate) => {
  const adds = candidate.addParts || [];
  if (!adds.length) return '-';
  const keys = adds
    .map((a) => (a && a.snap && typeof a.snap.on === 'string' ? `${a.snap.on}#${a.snap.stud}` : '-'))
    .sort(byString);
  return keys.join('+');
};

const candidateRotationKey = (candidate) => {
  const adds = candidate.addParts || [];
  if (!adds.length) return '-';
  return adds.map((a) => String(a.rot ?? 0)).sort(byString).join('+');
};

const candidatePoseKey = (candidate) => {
  const adds = candidate.addParts || [];
  if (!adds.length) return '-';
  return adds
    .map((a) => `${Array.isArray(a.at) ? a.at.join(',') : ''}|${a.rot ?? 0}|${a.up || '+y'}`)
    .join(';');
};

// Stratification order for extended trial allocation: structural mode first,
// then removal group, design set, rotation, anchor site and exact world pose.
// At each level buckets are ordered by their strongest (evidence-sorted) member
// and candidates are taken round-robin across buckets before any bucket gets a
// second turn, so no single mode/group/design/rotation/site consumes the budget
// and evidence priority (design order) is never inverted by a pose variant.
const EXTENDED_TRIAL_STRATIFIERS = [
  candidateModeKey,
  candidateGroupKey,
  candidateDesignKey,
  candidateRotationKey,
  candidateSiteKey,
  candidatePoseKey,
];

function diversifyOrderExtended(list, depth = 0) {
  if (!Array.isArray(list) || list.length <= 1 || depth >= EXTENDED_TRIAL_STRATIFIERS.length) return list.slice();
  const keyOf = EXTENDED_TRIAL_STRATIFIERS[depth];
  const groups = new Map();
  for (const candidate of list) {
    const key = keyOf(candidate);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(candidate);
  }
  if (groups.size <= 1) return diversifyOrderExtended(list, depth + 1);
  const buckets = [...groups.values()].map((bucket) => diversifyOrderExtended(bucket, depth + 1));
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

function selectExtendedTrialCandidates(candidates, budget) {
  if (!Array.isArray(candidates) || !candidates.length || budget <= 0) return [];
  return diversifyOrderExtended(candidates, 0).slice(0, budget);
}

/* ───────────────────────── guided trial ordering (Phase 47 A) ───────────────────────── */

/**
 * Coarse guidance band for one candidate score: strong support (>= 2
 * independent groups) / support / weak / conflict / unscored. Bands are
 * ordered so real photo-residual support is tried before unsupported designs,
 * at the same per-band fairness. A single independent group can never reach
 * the top band: one tilted view alone must not promote a candidate above
 * multi-view-supported ones.
 */
function guidanceBand(score, supportGroups = 0) {
  if (!Number.isFinite(score)) return 0;
  if (score >= STRUCTURE_GUIDANCE_LIMITS.strongSupport && supportGroups >= 2) return 4;
  if (score > 0) return 3;
  if (score === 0) return 2;
  return 1;
}

const GUIDANCE_BAND_ORDER = Object.freeze([4, 3, 2, 1, 0]);

/**
 * Order candidates by guidance band, preserving the extended fair stratified
 * order *inside* every band. This never drops a candidate, never changes the
 * budget and never relaxes a hard filter: it only decides who is tried first.
 * When guidance is not engaged, the original order is returned unchanged.
 */
function orderCandidatesByGuidance(candidates, guidance) {
  if (!Array.isArray(candidates) || candidates.length <= 1) return candidates.slice();
  if (!guidance || guidance.engaged !== true) return candidates.slice();
  const baseOrder = diversifyOrderExtended(candidates, 0);
  const scoreOf = new Map();
  for (const cand of candidates) {
    const scored = guidance.scoreOf(cand);
    scoreOf.set(cand, scored);
  }
  const buckets = new Map();
  for (const band of GUIDANCE_BAND_ORDER) buckets.set(band, []);
  for (const cand of baseOrder) {
    const scored = scoreOf.get(cand);
    const band = guidanceBand(scored?.score ?? 0, scored?.supportGroups ?? 0);
    if (!buckets.has(band)) buckets.set(band, []);
    buckets.get(band).push(cand);
  }
  const out = [];
  for (const band of [...GUIDANCE_BAND_ORDER, ...[...buckets.keys()].filter((b) => !GUIDANCE_BAND_ORDER.includes(b)).sort((a, b) => b - a)]) {
    const bucket = buckets.get(band) || [];
    if (!bucket.length) continue;
    // Fairness inside the band: order by descending guidance score, then
    // round-robin across design keys so a design with many similar poses can
    // never monopolise the budget. Ties fall back to the fair stratified order.
    const scoreOfCand = (c) => scoreOf.get(c)?.score ?? 0;
    const ranked = bucket.slice().sort((a, b) => scoreOfCand(b) - scoreOfCand(a));
    const byDesign = new Map();
    for (const c of ranked) {
      const key = candidateDesignKey(c);
      if (!byDesign.has(key)) byDesign.set(key, []);
      byDesign.get(key).push(c);
    }
    const designLists = [...byDesign.values()];
    for (let i = 0; ; i += 1) {
      let any = false;
      for (const list of designLists) {
        if (i < list.length) { out.push(list[i]); any = true; }
      }
      if (!any) break;
    }
  }
  return out;
}

function summarizeCoverage(list) {
  const modes = new Map();
  const groups = new Set();
  const designs = new Set();
  const rotations = new Set();
  const sites = new Set();
  let addCount = 0;
  let removeCount = 0;
  let rebuildCount = 0;
  for (const c of Array.isArray(list) ? list : []) {
    if (c.kind === 'add') addCount += 1;
    else if (c.kind === 'remove') removeCount += 1;
    else rebuildCount += 1;
    const mode = candidateModeKey(c);
    modes.set(mode, (modes.get(mode) || 0) + 1);
    groups.add(candidateGroupKey(c));
    designs.add(candidateDesignKey(c));
    sites.add(candidateSiteKey(c));
    for (const a of c.addParts || []) rotations.add(a.rot ?? 0);
  }
  return {
    total: Array.isArray(list) ? list.length : 0,
    kinds: { add: addCount, remove: removeCount, rebuild: rebuildCount },
    modes: Object.fromEntries([...modes.entries()].sort((a, b) => byString(a[0], b[0]))),
    distinctGroups: groups.size,
    distinctDesigns: designs.size,
    distinctSites: sites.size,
    distinctRotations: rotations.size,
  };
}

function domainOmissionReasons(domain) {
  const out = [];
  if (!isObj(domain)) return out;
  if (domain.source === 'explicit') {
    if (domain.omittedByCap > 0) out.push('part-numbers-truncated');
    if (domain.omittedByUnknown > 0) out.push('part-number-unknown');
    if (domain.omittedByUnsupported > 0) out.push('part-number-unsupported');
  } else {
    if (domain.exhaustive === false && domain.omittedByScope > 0) out.push('auto-domain-bounded');
    if (domain.omittedByCap > 0) out.push('part-numbers-truncated');
  }
  return out;
}

function hintOmissionReasons(counts) {
  const out = [];
  if (!isObj(counts)) return out;
  const omitted = ['anchors', 'removeIds', 'groups']
    .reduce((sum, key) => sum + (Number.isInteger(counts[key]?.omitted) ? counts[key].omitted : 0), 0);
  if (omitted > 0) out.push('hint-evidence-truncated');
  return out;
}

/* ───────────────────────── extended solver ───────────────────────── */

export function solveStructureExtended(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const blocked = [];
  const hypotheses = [];
  const reasons = [];
  const limits = { ...STRUCTURE_SEARCH_LIMITS, ...EXTENDED_SEARCH_LIMITS };
  const stats = {
    format: STRUCTURE_SEARCH_FORMAT,
    mode: null,
    budget: { maxTrials: 0, enumerationCap: 0, probeLimit: 0 },
    domain: null,
    evidence: null,
    enumeration: null,
    trials: { budget: 0, evaluated: 0, feasible: 0, rejected: 0, remaining: 0, truncated: false, rejectedByCode: {} },
    evaluated: 0,
    colorEstimated: true,
    truncated: false,
    reasons,
    extended: {
      enabled: true,
      version: 1,
      registeredContexts: 0,
      domainCount: 0,
      domainExhaustive: false,
      outsideLegacyFamily: 0,
      modesEvaluated: 0,
      groupsEvaluated: 0,
      physicalDuplicatesRemoved: 0,
      noOpPrefiltered: 0,
      domain: null,
      enumeration: null,
      trials: null,
      scope: {
        maxAutoPartNumbers: limits.maxAutoPartNumbers,
        perFootprintBucket: limits.maxPerFootprintBucket,
        pairCombosLimit: limits.maxPairCombos,
        maxCandidatesLimit: limits.maxCandidatesLimit,
        maxPosesPerDesign: limits.maxPosesPerDesign,
        maxPosesForDouble: limits.maxPosesForDouble,
        maxFallbackPoseProbes: limits.maxFallbackPoseProbes,
        probeFactor: limits.probeFactor,
      },
      metrics: null,
    },
  };

  const blockedSeen = new Set();
  const block = (entry) => {
    if (!isObj(entry) || typeof entry.code !== 'string') return;
    const key = JSON.stringify([entry.code, entry.partId || '', entry.msg || '', entry.omitted ?? null]);
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    if (blocked.length < MAX_BLOCKED) blocked.push(entry);
  };
  let contextsCount = 0;
  let guidedEnabled = false;
  const finish = (extra = {}) => {
    stats.reasons = [...new Set(reasons)].sort(byString);
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      hypotheses,
      blocked: blocked.slice(0, MAX_BLOCKED),
      stats,
      limitations: guidedEnabled ? GUIDED_LIMITATIONS : EXTENDED_LIMITATIONS,
      applied: 0,
      identityAccepted: false,
      ...extra,
    };
  };

  // —— input protocol (fail-closed, same as legacy plus contexts) ——
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(extIssue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(extIssue('invalid-catalog', 'catalog 必须是含合并 parts 表的对象'));
    return finish();
  }
  if (!isObj(options)) {
    errors.push(extIssue('invalid-options', 'options 必须是对象或省略'));
    return finish();
  }
  if (options.contexts !== undefined) {
    if (!Array.isArray(options.contexts)) {
      errors.push(extIssue('invalid-contexts', 'options.contexts 必须是已登记上下文数组'));
      return finish();
    }
    for (const entry of options.contexts) {
      if (!isObj(entry) || !isObj(entry.frame) || !isObj(entry.registration)) {
        errors.push(extIssue('invalid-contexts', 'options.contexts 的每一项必须含 frame 与 registration 对象'));
        return finish();
      }
    }
    contextsCount = options.contexts.length;
  }
  stats.extended.registeredContexts = contextsCount;
  if (options.guided !== undefined && typeof options.guided !== 'boolean') {
    errors.push(extIssue('invalid-guided', 'options.guided 必须是布尔值；fail closed'));
    return finish();
  }
  guidedEnabled = options.guided === true;
  if (guidedEnabled && contextsCount === 0) {
    errors.push(extIssue('guided-requires-contexts', 'guided:true 需要已登记的 contexts 才能提取照片残差；缺上下文 fail closed'));
    return finish();
  }
  // Disclosed guidance envelope (only present when guided:true; omitted otherwise
  // so the plain extended path stays byte-compatible).
  if (guidedEnabled) {
    stats.guidance = {
      format: STRUCTURE_GUIDANCE_FORMAT,
      version: STRUCTURE_GUIDANCE_VERSION,
      enabled: true,
      engaged: false,
      reason: 'not-evaluated',
      contexts: contextsCount,
      usableViews: 0,
      independentGroups: 0,
      stats: {
        residualViews: 0, riskyViews: 0, unusableViews: 0,
        groupsAvailable: 0, groupsUsed: 0, groupsOmitted: 0,
        viewsAvailable: 0, viewsUsed: 0, viewsOmitted: 0,
        truncated: false, missingPixels: 0, surplusPixels: 0,
      },
      scoring: { scoredCandidates: 0, omittedScores: 0, scoredRequested: 0, candidateBudgetHit: false, maxScore: 0, minScore: 0 },
      order: { changed: false, orderChanges: 0, fallback: true },
      budget: {
        maxGuidanceViews: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews,
        maxGuidanceGroups: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups,
        maxScoredCandidates: STRUCTURE_GUIDANCE_LIMITS.maxScoredCandidates,
        maxGuidanceRasters: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters,
        rastersUsed: 0,
        rastersRemaining: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters,
        rasterBudgetHit: false,
      },
    };
  }
  if (options.observations !== undefined && !isObj(options.observations)) {
    errors.push(extIssue('invalid-observations', 'options.observations 必须是对象'));
    return finish();
  }
  if (options.modelSha256 !== undefined
    && !(typeof options.modelSha256 === 'string' && HEX64.test(options.modelSha256))) {
    errors.push(extIssue('invalid-model-sha256', 'options.modelSha256 必须是 64 位十六进制字符串'));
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
      if (!errors.length) errors.push(extIssue('field-constraints-invalid', '字段约束声明无效'));
      return finish();
    }
    errors.push(extIssue('field-constraints-unsupported',
      'structure-search 不接受 options.fieldConstraints：结构性增删改无法由字段增量守卫独立核验，fail closed'));
    return finish();
  }

  // —— fresh review → baseline locks (same strict provenance as legacy) ——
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
      warnings.push(extIssue('trial-budget-zero', 'maxTrials=0：只做输入/证据/枚举校验，不执行任何完整试算'));
    }
  } else {
    errors.push(extIssue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数；fail closed`));
    return finish();
  }
  const modeRaw = options.mode === undefined ? 'auto' : options.mode;
  if (typeof modeRaw !== 'string' || !MODES.has(modeRaw)) {
    errors.push(extIssue('invalid-mode', 'mode 只能是 auto / add / remove / rebuild；fail closed'));
    return finish();
  }
  stats.mode = modeRaw;
  const kinds = modeRaw === 'auto' ? new Set(['add', 'remove', 'rebuild']) : new Set([modeRaw]);

  const capLimit = STRUCTURE_SEARCH_LIMITS.maxCandidatesLimit;
  let enumerationCap = Math.min(capLimit, Math.max(16, maxTrials * 4));
  if (options.maxCandidates !== undefined) {
    if (!Number.isInteger(options.maxCandidates) || options.maxCandidates < 1 || options.maxCandidates > capLimit) {
      errors.push(extIssue('invalid-max-candidates', `maxCandidates 必须是 1..${capLimit} 的整数；fail closed`));
      return finish();
    }
    enumerationCap = options.maxCandidates;
  }
  const probeLimit = Math.max(1, enumerationCap * limits.probeFactor);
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
  const hintTruncation = hintOmissionReasons(hintsResult.counts);
  for (const r of hintTruncation) reasons.push(r);
  if (hintTruncation.length) stats.truncated = true;

  // —— baseline strict validation + context + graph facts (before domain evidence) ——
  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(extIssue('baseline-validation-failed', `基线严格校验异常：${e?.message || String(e)}`));
    return finish();
  }
  if (!baselineReport.ok) {
    const codes = [...new Set((baselineReport.errors || []).map((x) => x.code))].sort(byString);
    errors.push(extIssue('baseline-invalid',
      `基线模型未通过严格校验（${codes.slice(0, 6).join(', ')}），fail closed：不生成任何候选`));
    reasons.push('baseline-invalid');
    return finish();
  }
  const baselineContext = collectBaselineContext(model, catalog);
  if (baselineContext.recompError) {
    errors.push(extIssue('baseline-recompute-failed', `基线装配重算失败：${baselineContext.recompError}`));
    return finish();
  }
  if (baselineContext.failures.size > 0) {
    const bad = [...baselineContext.failures.keys()].sort(byString);
    errors.push(extIssue('baseline-geometry-failed',
      `基线实例几何/连接器无效（${bad.slice(0, 6).join(', ')}），fail closed`));
    return finish();
  }
  const baselineStructure = analyzeBaselineStructure(model, catalog);

  // —— evidence gate (same as legacy) ——
  const evidenceForMode = (kinds.has('add') && hintsResult.anchors.length > 0)
    || (kinds.has('remove') && hintsResult.removeIds.length > 0)
    || (kinds.has('rebuild') && hintsResult.groups.length > 0);
  const domainUsed = (kinds.has('add') || kinds.has('rebuild')) && evidenceForMode;

  // —— evidence-driven design domain ——
  const domainResult = resolveExtendedDomain({
    model,
    catalog,
    hints: hintsResult,
    baselineStructure,
    kinds,
    domainUsed,
    partNumbers: options.partNumbers,
    limits,
  });
  if (!domainResult.ok) {
    for (const e of domainResult.errors) errors.push(e);
    return finish();
  }
  const domainForStats = { ...domainResult.domain };
  if (!domainUsed) {
    for (const key of Object.keys(domainForStats)) {
      if (/^omittedBy/.test(key) && Number.isInteger(domainForStats[key])) domainForStats[key] = 0;
    }
    domainForStats.omittedByScope = 0;
    domainForStats.omittedByCap = 0;
    domainForStats.exhaustive = false;
    domainForStats.used = false;
  } else {
    domainForStats.used = true;
  }
  stats.domain = domainForStats;
  if (domainUsed) for (const d of domainResult.diagnostics) block(d);

  const selectionSummary = (() => {
    const s = isObj(domainResult.selection) ? domainResult.selection : {};
    return {
      source: typeof s.source === 'string' ? s.source : (domainForStats.source || null),
      explicit: s.explicit === true,
      skipped: s.skipped === true,
      exhaustive: domainForStats.exhaustive === true,
      candidateDesigns: domainForStats.count,
      catalogPartCount: domainForStats.catalogPartCount,
      supportedGeometryCount: domainForStats.supportedGeometryCount ?? null,
      sizeFitCount: domainForStats.sizeFitCount ?? null,
      interfaceCompatibleCount: domainForStats.interfaceCompatibleCount ?? null,
      outsideLegacyFamily: Number.isInteger(s.outsideLegacyFamily) ? s.outsideLegacyFamily : null,
      inLegacyFamily: Number.isInteger(s.inLegacyFamily) ? s.inLegacyFamily : null,
      maxAutoPartNumbers: Number.isInteger(s.maxAutoPartNumbers) ? s.maxAutoPartNumbers : null,
      perFootprintBucket: Number.isInteger(s.perFootprintBucket) ? s.perFootprintBucket : null,
      buckets: Number.isInteger(s.buckets) ? s.buckets : null,
      bucketsUsed: Number.isInteger(s.bucketsUsed) ? s.bucketsUsed : null,
      repeatedPartCount: Number.isInteger(s.repeatedPartCount) ? s.repeatedPartCount : null,
      removedFootprintCount: Number.isInteger(s.removedFootprintCount) ? s.removedFootprintCount : null,
      regionHintCount: Number.isInteger(s.regionHintCount) ? s.regionHintCount : null,
      regionKeys: Array.isArray(s.regionKeys) ? s.regionKeys.slice(0, 8) : [],
    };
  })();

  const zeroExtTrials = {
    selected: 0,
    coverage: { total: 0, kinds: { add: 0, remove: 0, rebuild: 0 }, modes: {}, distinctGroups: 0, distinctDesigns: 0, distinctSites: 0, distinctRotations: 0 },
    evaluatedCoverage: { total: 0, kinds: { add: 0, remove: 0, rebuild: 0 }, modes: {}, distinctGroups: 0, distinctDesigns: 0, distinctSites: 0, distinctRotations: 0 },
  };

  const finishWithExtended = (enumExt, trialExt) => {
    const ev = trialExt && trialExt.evaluatedCoverage ? trialExt.evaluatedCoverage : zeroExtTrials.evaluatedCoverage;
    const metrics = {
      legacyAutoFamilyCount: AUTO_PART_FAMILY.length,
      extendedDomainCount: domainForStats.count,
      outsideLegacyFamily: Number.isInteger(selectionSummary.outsideLegacyFamily) ? selectionSummary.outsideLegacyFamily : 0,
      generatedAttempts: enumExt ? enumExt.dedupe.generatedAttempts : 0,
      physicalDuplicatesRemoved: enumExt ? enumExt.dedupe.physicalDuplicatesRemoved : 0,
      noOpPrefiltered: enumExt ? (enumExt.prefilter.noOp || 0) : 0,
      localBoxSkips: enumExt ? (enumExt.localBoxSkips || 0) : 0,
      keptCandidates: isObj(stats.enumeration) && Number.isInteger(stats.enumeration.kept) ? stats.enumeration.kept : 0,
      trialsEvaluated: stats.trials.evaluated,
      feasibleHypotheses: stats.trials.feasible,
      rejectedTrials: stats.trials.rejected,
      modesEvaluated: Object.keys(ev.modes || {}).length,
      groupsEvaluated: ev.distinctGroups,
      designsEvaluated: ev.distinctDesigns,
      rotationsEvaluated: ev.distinctRotations,
    };
    stats.extended = {
      enabled: true,
      version: 1,
      registeredContexts: contextsCount,
      domainCount: domainForStats.count,
      domainExhaustive: domainForStats.exhaustive === true,
      outsideLegacyFamily: metrics.outsideLegacyFamily,
      modesEvaluated: metrics.modesEvaluated,
      groupsEvaluated: metrics.groupsEvaluated,
      physicalDuplicatesRemoved: metrics.physicalDuplicatesRemoved,
      noOpPrefiltered: metrics.noOpPrefiltered,
      domain: selectionSummary,
      enumeration: enumExt,
      trials: trialExt,
      scope: {
        maxAutoPartNumbers: limits.maxAutoPartNumbers,
        perFootprintBucket: limits.maxPerFootprintBucket,
        pairCombosLimit: limits.maxPairCombos,
        maxCandidatesLimit: limits.maxCandidatesLimit,
        maxPosesPerDesign: limits.maxPosesPerDesign,
        maxPosesForDouble: limits.maxPosesForDouble,
        maxFallbackPoseProbes: limits.maxFallbackPoseProbes,
        probeFactor: limits.probeFactor,
      },
      metrics,
    };
  };

  const zeroExtEnum = {
    streams: { add: 0, remove: 0, rebuild: 0, rebuildSingle: 0, rebuildChain: 0, rebuildSibling: 0, pruned: 0 },
    pairScope: { limit: limits.maxPairCombos, considered: 0, kept: 0, omitted: 0 },
    dedupe: { physicalDuplicatesRemoved: 0, uniqueKept: 0, generatedAttempts: 0 },
    prefilter: { geometry: 0, collision: 0, collisionCheckFailed: 0, lockedParent: 0, occupied: 0, dangling: 0, noOp: 0 },
    attemptRejects: 0,
    siteRejects: 0,
    localBoxSkips: 0,
    coverage: { kinds: 0, modes: 0, groups: 0, designs: 0, rotations: 0 },
    capOmission: {
      capReached: false, confirmedOmitted: false, omittedLowerBound: 0,
      unknown: false, confirmationProbes: 0, confirmationExhausted: false,
    },
  };

  if (!evidenceForMode) {
    reasons.push('no-evidence');
    if (guidedEnabled) stats.guidance = { ...stats.guidance, engaged: false, reason: 'no-evidence' };
    stats.enumeration = emptyEnumeration(enumerationCap, probeLimit, limits);
    finishWithExtended(zeroExtEnum, zeroExtTrials);
    if (modeRaw !== 'auto') reasons.push('no-evidence-for-mode');
    return finish();
  }

  // —— bounded extended enumeration ——
  const enumResult = enumerateExtendedCandidates({
    model,
    catalog,
    baselineContext,
    baselineStructure,
    hints: hintsResult,
    domain: domainResult.domain,
    locks,
    kinds,
    limits: {
      ...limits,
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
    attemptRejects: enumResult.counts.attemptRejects,
    siteRejects: enumResult.counts.siteRejects,
    kept: enumResult.counts.kept,
    byKind: enumResult.counts.byKind,
    strata: enumResult.counts.strata,
    prefiltered: enumResult.counts.prefiltered,
    pose: enumResult.counts.pose,
    scope: enumResult.counts.scope,
    capOmission: enumResult.counts.capOmission,
    truncated: enumResult.truncated,
  };
  if (enumResult.truncated) {
    stats.truncated = true;
    for (const r of enumResult.reasons) reasons.push(r);
  }
  if (domainUsed) {
    const domainTruncation = domainOmissionReasons(domainForStats);
    for (const r of domainTruncation) reasons.push(r);
    if (domainTruncation.length) stats.truncated = true;
  }

  const candidates = enumResult.candidates;
  if (!candidates.length) {
    reasons.push('no-feasible-candidates');
    if (guidedEnabled) {
      stats.guidance = { ...stats.guidance, engaged: false, reason: 'no-candidates', order: { changed: false, orderChanges: 0, fallback: true } };
    }
    finishWithExtended(enumResult.counts.extended, zeroExtTrials);
    return finish();
  }

  // —— photo-driven guidance (Phase 47 A): only when guided:true + contexts ——
  let trialCandidates;
  if (guidedEnabled) {
    let gmodel = null;
    try {
      gmodel = buildStructureGuidance({ model, catalog, contexts: options.contexts });
    } catch {
      gmodel = null;
    }
    const gs = gmodel && gmodel.stats ? gmodel.stats : null;
    const gi = (k) => (gs && Number.isInteger(gs[k]) ? gs[k] : 0);
    const viewTruncated = gs && gs.viewBudgetTruncated === true;
    if (!gmodel || gmodel.engaged !== true) {
      stats.guidance = {
        ...stats.guidance,
        engaged: false,
        reason: (gmodel && gmodel.reason) || 'guidance-build-failed',
        contexts: gs && Number.isInteger(gs.contexts) ? gs.contexts : stats.guidance.contexts,
        usableViews: gs && Number.isInteger(gs.usableViews) ? gs.usableViews : 0,
        independentGroups: gs && Number.isInteger(gs.independentGroups) ? gs.independentGroups : 0,
        stats: {
          residualViews: gi('residualViews'),
          riskyViews: gi('riskyViews'),
          unusableViews: gi('unusableViews'),
          groupsAvailable: gi('groupsAvailable'),
          groupsUsed: gi('groupsUsed'),
          groupsOmitted: gi('groupsOmitted'),
          viewsAvailable: gi('viewsAvailable'),
          viewsUsed: gi('viewsUsed'),
          viewsOmitted: gi('viewsOmitted'),
          truncated: viewTruncated,
          missingPixels: gi('missingPixels'),
          surplusPixels: gi('surplusPixels'),
        },
        order: { changed: false, orderChanges: 0, fallback: true },
        budget: {
          ...stats.guidance.budget,
          rastersUsed: gi('rastersUsed'),
          rastersRemaining: Math.max(0, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters - gi('rastersUsed')),
          rasterBudgetHit: gs ? gs.rasterBudgetHit === true : false,
        },
      };
      reasons.push('guidance-abstained');
      warnings.push(extIssue('guidance-abstained', `照片驱动排序弃权（${stats.guidance.reason}）：退回原扩展试算次序，不改变任何硬规则`));
      if (viewTruncated) {
        warnings.push(extIssue('guidance-view-budget', `照片驱动排序只使用 ${gi('groupsUsed')}/${gi('groupsAvailable')} 个独立组、${gi('viewsUsed')}/${gi('viewsAvailable')} 个可用视角（超出上限 ${STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups} 组 / ${STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews} 视角），已明确省略并有界披露`));
      }
      trialCandidates = selectExtendedTrialCandidates(candidates, Math.max(0, maxTrials));
    } else {
      const gstats = gmodel.stats;
      // Score each candidate once. The guidance helper owns its own budget
      // counters (`scoredRequested`/`scoredCandidates`/`omittedScores`), so the
      // disclosed counts come straight from the real scorer and cannot diverge
      // from what it actually did.
      const scoreCache = new Map();
      const scoreOf = (cand) => {
        if (scoreCache.has(cand)) return scoreCache.get(cand);
        const res = scoreGuidanceCandidate(gmodel, cand, { catalog, model, baselineContext });
        scoreCache.set(cand, res);
        return res;
      };
      const guided = { engaged: true, scoreOf };
      const ordered = orderCandidatesByGuidance(candidates, guided);
      const baselineOrder = selectExtendedTrialCandidates(candidates, Math.max(0, maxTrials));
      const guidedSelection = ordered.slice(0, Math.max(0, maxTrials));
      // Count real position changes: every index where the guided order differs
      // from the original extended order (a pure permutation still counts).
      let orderChanges = 0;
      const len = Math.max(baselineOrder.length, guidedSelection.length);
      for (let i = 0; i < len; i += 1) {
        if (baselineOrder[i] !== guidedSelection[i]) orderChanges += 1;
      }
      const changed = orderChanges > 0;
      trialCandidates = guidedSelection;
      const scores = [...scoreCache.values()].filter((r) => r.scored).map((r) => r.score);
      const scoredCount = Number.isInteger(gstats.scoredCandidates) ? gstats.scoredCandidates : 0;
      const omittedCount = Number.isInteger(gstats.omittedScores) ? gstats.omittedScores : 0;
      const partialCount = Number.isInteger(gstats.partialScores) ? gstats.partialScores : 0;
      const viewTruncated = gstats.viewBudgetTruncated === true;
      const scoringTruncated = omittedCount > 0 || partialCount > 0 || gstats.rasterBudgetHit === true || gstats.candidateBudgetHit === true;
      stats.guidance = {
        ...stats.guidance,
        engaged: true,
        reason: gmodel.reason,
        contexts: gstats.contexts,
        usableViews: gstats.usableViews,
        independentGroups: gstats.independentGroups,
        stats: {
          residualViews: gstats.residualViews,
          riskyViews: gstats.riskyViews,
          unusableViews: gstats.unusableViews,
          groupsAvailable: gstats.groupsAvailable,
          groupsUsed: gstats.groupsUsed,
          groupsOmitted: gstats.groupsOmitted,
          viewsAvailable: gstats.viewsAvailable,
          viewsUsed: gstats.viewsUsed,
          viewsOmitted: gstats.viewsOmitted,
          truncated: viewTruncated,
          missingPixels: gstats.missingPixels,
          surplusPixels: gstats.surplusPixels,
        },
        scoring: {
          scoredCandidates: scoredCount,
          omittedScores: omittedCount,
          scoredRequested: Number.isInteger(gstats.scoredRequested) ? gstats.scoredRequested : 0,
          candidateBudgetHit: gstats.candidateBudgetHit === true,
          maxScore: scores.length ? Math.max(...scores) : 0,
          minScore: scores.length ? Math.min(...scores) : 0,
        },
        order: { changed, orderChanges, fallback: !changed },
        budget: {
          maxGuidanceViews: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews,
          maxGuidanceGroups: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups,
          maxScoredCandidates: STRUCTURE_GUIDANCE_LIMITS.maxScoredCandidates,
          maxGuidanceRasters: STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters,
          rastersUsed: gstats.rastersUsed,
          rastersRemaining: Math.max(0, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters - gstats.rastersUsed),
          rasterBudgetHit: gstats.rasterBudgetHit,
        },
      };
      if (!changed) {
        reasons.push('guidance-no-order-change');
      } else {
        reasons.push('guidance-reordered');
      }
      if (viewTruncated) {
        stats.truncated = true;
        reasons.push('guidance-view-budget');
        warnings.push(extIssue('guidance-view-budget', `照片驱动排序只使用 ${gstats.groupsUsed}/${gstats.groupsAvailable} 个独立组、${gstats.viewsUsed}/${gstats.viewsAvailable} 个可用视角（上限 ${STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups} 组 / ${STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews} 视角），已明确省略并有界披露`));
      }
      if (scoringTruncated) {
        stats.truncated = true;
        reasons.push('guidance-scoring-budget');
        warnings.push(extIssue('guidance-partial', `照片驱动排序仅完整打分 ${scoredCount} 个候选（请求 ${stats.guidance.scoring.scoredRequested}，省略 ${omittedCount}），栅格 ${gstats.rastersUsed}/${STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters}，候选上限 ${STRUCTURE_GUIDANCE_LIMITS.maxScoredCandidates}；未打分候选按原层次排在已打分候选之后，已打分候选均为完整组评分（无前缀分）`));
      }
    }
  } else {
    trialCandidates = selectExtendedTrialCandidates(candidates, Math.max(0, maxTrials));
  }
  const selectionCoverage = summarizeCoverage(trialCandidates);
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
      block(extIssue(verdict.code, verdict.msg, { partId: verdict.partId }));
    }
  }
  feasibleCandidates.sort((a, b) => compareStructureCandidates(a.cand, b.cand));
  for (let i = 0; i < feasibleCandidates.length; i += 1) {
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
    block(extIssue(code,
      maxTrials === 0
        ? `maxTrials=0：${remaining} 个已枚举候选未做完整试算`
        : `试算预算 maxTrials=${maxTrials} 已用尽，${remaining} 个已枚举候选未做完整试算`,
      { omitted: remaining }));
  }
  if (feasible === 0 && evaluated > 0) reasons.push('no-feasible-candidates');

  const enumExt = enumResult.counts.extended;
  const trialExt = {
    selected: trialCandidates.length,
    coverage: selectionCoverage,
    evaluatedCoverage: summarizeCoverage(trialCandidates.slice(0, evaluated)),
  };
  finishWithExtended(enumExt, trialExt);
  return finish();
}

export default solveStructureExtended;
