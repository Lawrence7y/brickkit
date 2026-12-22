/**
 * Phase 51 C: bounded joint solver over global pose + connection evidence.
 *
 * `solveGlobalAssembly(model, catalog, contexts, options)` is the only final
 * selection stage of Phase 51: it consumes the fixed-camera position evidence
 * of Phase 51 A (`enumerateGlobalPositionCandidates`) and the real connector
 * graph of Phase 51 B (`evaluateGlobalConnections`), then ranks the bounded
 * candidate set with a deterministic beam / branch-and-bound joint score.
 *
 * Joint semantics (contract .tmp/orca51/contract.md):
 *   - position/outline evidence dominates the score; the connection graph is
 *     an independent hard constraint plus a separate scoring term. Colour is
 *     never scored, so it can never mask a position misalignment.
 *   - hard gates from B: `physicalValid:false`, model splitting (more
 *     connected components than baseline) and newly floating parts eliminate
 *     a candidate outright — they are never converted into low scores.
 *   - a unique recommendation (`decision:'review-candidate'` + `bestId`)
 *     requires at least two independent registered view groups supporting the
 *     winner, no evidence fallback / refit marker, no budget truncation on a
 *     still-competitive candidate, and a clear total + position margin over
 *     the runner-up. Otherwise: 'ambiguous' (tied / unsupported) or
 *     'insufficient' (no usable evidence) or 'keep' (nothing beats baseline).
 *   - `mode:'bom'|'photo'` only discloses the candidate design domain. 'bom'
 *     may carry explicit `partNumbers` (enforced as a hard filter on part
 *     changes); 'photo' keeps A's bounded catalogue family. It is never
 *     derived from truth and never injects answers.
 *
 * Production wiring: A and B are loaded synchronously via `createRequire`
 * (the solver is sync by contract); when a module is missing or malformed the
 * solver fails closed with `module-unavailable` and never fabricates output.
 * `options.deps` exists only for deterministic test doubles (both functions
 * must be provided together), mirroring the Phase 50 C pattern.
 *
 * Every candidate is materialized by this module into a full model and
 * re-verified through the production pipeline (`recompute`, `validate(...,
 * STRICT_OPTS)` via B, real partBoxes / connector collision) plus lock
 * invariants and input-freeze checks here. The solver is read-only:
 * `identityAccepted:false`, `applied:0`, inputs never mutated, output never
 * contains paths, raw frames, TypedArrays, masks, rgba or truth.
 */
import { createRequire } from 'node:module';
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { STRICT_OPTS, extras } from '../convert/trial-substitutions.js';
import { byString, clone, getDef, isObj } from './group-geometry.js';
import { collectHypothesisLocks, stableValueKey } from './part-hypotheses-candidates.js';

export const GLOBAL_ASSEMBLY_FORMAT = 'brickkit.phase51c.global-assembly/1';

/** Hard, disclosed bounds. Defaults mirror the contract (A: 64 candidates / 3 changes). */
export const GLOBAL_ASSEMBLY_LIMITS = Object.freeze({
  maxCandidates: 64,
  maxCandidatesCap: 240,
  maxTrials: 24,
  maxTrialsCap: 100,
  maxChanges: 3,
  comboBudget: 16,
  maxPartNumbers: 64,
  maxRows: 64,
  maxHypotheses: 16,
  maxBlocked: 64,
  maxReasons: 24,
  maxGroupsPerRow: 8,
  maxEdgeSamples: 8,
  maxDiagnostics: 8,
  text: 240,
  depth: 12,
});

/** Scoring / decision thresholds (position dominates; connection is independent). */
export const GLOBAL_ASSEMBLY_THRESHOLDS = Object.freeze({
  wPosition: 0.75,
  wConnection: 0.25,
  minSupportViews: 2,        // independent registered view groups backing the winner
  totalMarginMin: 0.05,      // winner total must clear the runner-up by this much
  positionMarginMin: 0.02,   // and never win on connection alone (colour/margin guard)
  tierBase: Object.freeze({
    supported: 0.85,
    'single-group': 0.55,
    none: 0.3,
    conflict: 0.05,
    missing: 0.3,
  }),
});

/** Fields a Phase 51 candidate may rewrite on an existing instance. */
const ALLOWED_CHANGE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt', 'color']);
const POSE_KEY_FIELDS = ['part', 'at', 'rot', 'up', 'snot', 'snap'];
const MODES = new Set(['bom', 'photo']);
const PART_NO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
const DECISIONS = Object.freeze(['review-candidate', 'ambiguous', 'insufficient', 'keep']);

const LIMITATIONS = Object.freeze([
  '本求解器只做只读联合排序并给出供人工复核的全局位姿/连接候选，不写回模型、不确认零件身份；identityAccepted 恒为 false、applied 恒为 0。',
  '位置轮廓证据占主导（权重 0.75），连接图是独立硬约束与 0.25 权重评分项；颜色永不参与评分，不能掩盖位置错位。',
  '候选被 B（global-connection-evidence）判为物理失败、把模型拆成更多连通分量或让原本连接的零件悬空时直接淘汰，绝不降级为低分成功。',
  '只有当唯一领先候选获得至少 2 个独立注册视角组支持、无证据回退/重拟合标记、无预算截断且对第二名同时保有总分与位置安全优势时才给出唯一建议；否则 ambiguous / insufficient / keep。',
  'mode bom/photo 只披露候选设计域：bom 只接受显式 partNumbers 并对其做硬过滤，photo 沿用 A 的有界目录族；两者都不从真值推导、不注入答案。',
  '求解器同步运行，通过 createRequire 加载 Phase 51 A/B 生产模块；模块缺失或畸形时显式 module-unavailable 失败关闭，绝不伪造结果。',
  '候选由本模块物化为完整模型后交 B 走生产 recompute + validate(STRICT_OPTS) + 真实碰撞/连接器核验；锁定实例、预算截断与输入冻结在本模块独立复核。',
  '开启照片证据时（有已测候选且 rasterCap 已声明），凡存在完全未测量的准入候选即视为证据覆盖不完整（evidence-coverage-truncated）：A 的栅格预算恰好打满边界时不会泄露任何截断标记，本模块从自身持有的候选行诚实推导并弃权。',
  '证据不完整（某视角测量失败、某独立组只测到部分视角、或类内预算被截）时，候选行带 incomplete 标记，证据集合被判定为不完整：即使领先候选分数明确也不给出唯一建议（evidence-incomplete）。',
]);

const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const FORBIDDEN_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'frame', 'frames', 'registration',
  'context', 'contexts', 'tmp', 'temp', 'timestamp', 'time', 'date',
  'startedAt', 'finishedAt', 'durationMs', 'truth', 'groundTruth',
]);
const FALLBACK_CODE = /refit|fallback/i;

const r6 = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function issue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  return out;
}

/* ───────────────────────── module resolution (sync, fail-closed) ───────────────────────── */

/**
 * Load Phase 51 A/B synchronously. `require(esm)` keeps the contract's sync
 * signature while still failing closed (module-unavailable) when a parallel
 * component is absent or malformed — the solver never stubs production modules.
 */
function loadProductionModules() {
  const req = createRequire(import.meta.url);
  const specs = [
    ['positionCandidates', './global-position-candidates.js', 'enumerateGlobalPositionCandidates'],
    ['connectionEvidence', './global-connection-evidence.js', 'evaluateGlobalConnections'],
  ];
  const loaded = {};
  for (const [name, file, exportName] of specs) {
    try {
      if (!req.resolve(file)) throw new Error('unresolvable');
    } catch {
      return { ok: false, name, code: 'module-unavailable', msg: `Phase 51 ${name} 组件不可用：${file}（待集成）` };
    }
    let mod;
    try {
      mod = req(file);
    } catch (e) {
      return { ok: false, name, code: 'module-unavailable', msg: `Phase 51 ${name} 组件加载失败：${e?.message || String(e)}` };
    }
    if (typeof mod?.[exportName] !== 'function') {
      return { ok: false, name, code: 'module-missing-export', msg: `Phase 51 ${file} 未导出 ${exportName}` };
    }
    loaded[name] = mod[exportName];
  }
  return { ok: true, ...loaded };
}

function resolveModules(deps) {
  if (deps === undefined || deps === null) {
    const prod = loadProductionModules();
    return prod.ok ? { ok: true, modules: prod, source: 'module' } : { ok: false, errors: [issue(prod.code, prod.msg)] };
  }
  if (!isObj(deps)) return { ok: false, errors: [issue('invalid-deps', 'options.deps 必须是对象或省略')] };
  const keys = Object.keys(deps);
  const allowed = ['positionCandidates', 'connectionEvidence'];
  if (keys.some((k) => !allowed.includes(k))) {
    return { ok: false, errors: [issue('invalid-deps', 'options.deps 只接受 positionCandidates 与 connectionEvidence 两个注入点')] };
  }
  for (const key of allowed) {
    if (typeof deps[key] !== 'function') {
      return { ok: false, errors: [issue('invalid-deps', `options.deps.${key} 必须与 options.deps.connectionEvidence/positionCandidates 一并提供且为函数`)] };
    }
  }
  return { ok: true, modules: { positionCandidates: deps.positionCandidates, connectionEvidence: deps.connectionEvidence }, source: 'injected' };
}

/* ───────────────────────── evidence reading (whitelist) ───────────────────────── */

/**
 * Whitelist-extract the position evidence of one A hypothesis. Unknown or
 * hostile payload shapes degrade to zero evidence instead of leaking into the
 * report; sanitization of everything copied here happens again on the way out.
 */
function readPositionEvidence(hyp) {
  const ev = isObj(hyp) && isObj(hyp.positionEvidence) ? hyp.positionEvidence : null;
  const views = ev && isObj(ev.views) ? ev.views : null;
  const groups = Array.isArray(views?.groups)
    ? views.groups.filter((g) => typeof g === 'string' && g).slice(0, GLOBAL_ASSEMBLY_LIMITS.maxGroupsPerRow * 4)
    : [];
  const byGroup = views && isObj(views.byGroup) ? views.byGroup : {};
  const positiveGroups = [];
  let strengthSum = 0;
  let positiveStrengthSum = 0;
  for (const g of groups) {
    const row = isObj(byGroup[g]) ? byGroup[g] : null;
    const s = row ? finiteNum(row.strength) : null;
    if (s === null) continue;
    strengthSum += s;
    if (s > 0) {
      positiveGroups.push(g);
      positiveStrengthSum += s;
    }
  }
  const tier = typeof ev?.tier === 'string' ? ev.tier : 'missing';
  const capped = views?.capped === true;
  const used = views?.used === true;
  const conflict = views?.conflict === true || tier === 'conflict';
  const rawScore = finiteNum(ev?.score);
  // Partial / failed measurements are disclosed, never silently treated as a
  // clean zero: `incomplete` blocks a unique recommendation downstream.
  const incomplete = views?.incomplete === true;
  const failedViews = Number.isInteger(views?.failedViews) ? views.failedViews : 0;
  const partialGroups = Number.isInteger(views?.partialGroups) ? views.partialGroups : 0;
  const evidenceMethod = typeof views?.evidenceMethod === 'string' ? views.evidenceMethod : 'measured';
  return {
    tier,
    rawScore,
    strength: r6(strengthSum),
    positiveStrength: r6(positiveStrengthSum),
    groups,
    supportGroups: positiveGroups,
    conflict,
    capped,
    used,
    incomplete,
    failedViews,
    partialGroups,
    evidenceMethod,
  };
}

/** Whitelist-extract the compact position delta of one A hypothesis (or rebuild it). */
function readPositionDelta(hyp, changes, byId) {
  const src = isObj(hyp) && isObj(hyp.positionDelta) ? hyp.positionDelta : null;
  if (src && isObj(src.at) && Array.isArray(src.at.after)) {
    return {
      at: {
        before: src.at.before,
        after: src.at.after,
        delta: Array.isArray(src.at.delta) ? src.at.delta : undefined,
        distanceStuds: finiteNum(src.at.distanceStuds) ?? undefined,
      },
      rot: isObj(src.rot) ? { before: src.rot.before, after: src.rot.after } : undefined,
      up: typeof src.up === 'object' && src.up !== null ? { before: src.up.before, after: src.up.after } : undefined,
      part: isObj(src.part) ? { before: src.part.before, after: src.part.after } : undefined,
      identityPreserving: src.identityPreserving === true,
    };
  }
  // Defensive rebuild from the change itself (bounded, primitives only).
  const change = changes[0];
  const before = change ? byId.get(change.partId) : null;
  const after = change ? change.after : null;
  const at = (p) => (Array.isArray(p?.at) && p.at.every(finiteNum) ? p.at.map((v) => r6(v)) : null);
  const bAt = at(before);
  const aAt = at(after);
  const delta = bAt && aAt ? aAt.map((v, i) => r6(v - bAt[i])) : undefined;
  return {
    ...(bAt && aAt ? { at: { before: bAt, after: aAt, delta } } : {}),
    rot: { before: before?.rot ?? 0, after: after?.rot ?? 0 },
    up: { before: before?.up || '+y', after: after?.up || '+y' },
    part: { before: before?.part ?? null, after: after?.part ?? null },
    identityPreserving: Boolean(before && after && before.part === after.part),
  };
}

/* ───────────────────────── materialization & replay ───────────────────────── */

/**
 * Apply a validated hypothesis to a fresh clone of the baseline (complete
 * instance objects replace the baseline objects at their index) and run the
 * production `recompute`. Throws with a Chinese message when the hypothesis
 * no longer matches the model — replay must be exact, never approximate.
 */
export function replayGlobalAssemblyHypothesis(model, hypothesis, catalog) {
  if (!isObj(model) || !Array.isArray(model.parts)) throw new Error('replayGlobalAssemblyHypothesis：model 必须是含 parts 数组的对象');
  if (!isObj(hypothesis) || !Array.isArray(hypothesis.changes) || !hypothesis.changes.length) {
    throw new Error('replayGlobalAssemblyHypothesis：hypothesis 必须含非空 changes 数组');
  }
  const replayed = clone(model);
  const indexById = new Map();
  replayed.parts.forEach((p, i) => {
    if (isObj(p) && typeof p.id === 'string' && !indexById.has(p.id)) indexById.set(p.id, i);
  });
  for (const change of hypothesis.changes) {
    if (!isObj(change) || typeof change.partId !== 'string' || !isObj(change.after)) {
      throw new Error('replayGlobalAssemblyHypothesis：changes 每项必须是 {partId, after} 完整实例对象');
    }
    const idx = indexById.get(change.partId);
    if (idx === undefined) throw new Error(`replayGlobalAssemblyHypothesis：候选实例 ${change.partId} 不存在于模型`);
    replayed.parts[idx] = clone(change.after);
  }
  return recompute(replayed, catalog);
}

/** Materialize one admitted candidate into a full model tagged with its id (B input shape). */
function materializeCandidate(model, cand) {
  const out = clone(model);
  const indexById = new Map();
  out.parts.forEach((p, i) => {
    if (isObj(p) && typeof p.id === 'string' && !indexById.has(p.id)) indexById.set(p.id, i);
  });
  for (const change of cand.changes) {
    const idx = indexById.get(change.partId);
    if (idx === undefined) throw new Error(`候选 ${cand.id} 指向未知实例 ${change.partId}`);
    out.parts[idx] = clone(change.after);
  }
  out.id = cand.id;
  return out;
}

/* ───────────────────────── output sanitization ───────────────────────── */

/**
 * Recursive sanitizer backstop: strips forbidden keys, scrubs path-like
 * strings, bounds depth/width, neutralizes non-finite numbers and non-JSON
 * values. Every loss is counted into `stats.sanitized`.
 */
function sanitizeValue(value, counters, depth = 0) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? value : (counters.nonFinite += 1, null);
  if (t === 'boolean') return value;
  if (t === 'string') {
    let s = value;
    if (s.length > GLOBAL_ASSEMBLY_LIMITS.text) { s = s.slice(0, GLOBAL_ASSEMBLY_LIMITS.text); counters.truncatedStrings += 1; }
    const scrubbed = s.replace(ABS_PATH, '<path>');
    if (scrubbed !== s) counters.paths += 1;
    return scrubbed;
  }
  if (depth >= GLOBAL_ASSEMBLY_LIMITS.depth) { counters.depth += 1; return null; }
  if (Array.isArray(value)) {
    let arr = value;
    if (arr.length > 512) { arr = arr.slice(0, 512); counters.truncatedArrays += 1; }
    return arr.map((v) => sanitizeValue(v, counters, depth + 1));
  }
  if (t !== 'object') { counters.nonJson += 1; return null; }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) { counters.forbiddenKeys += 1; continue; }
    if (item === undefined) continue;
    out[key] = sanitizeValue(item, counters, depth + 1);
  }
  return out;
}

/* ───────────────────────── main entry ───────────────────────── */

/**
 * Joint bounded solver over Phase 51 A position candidates and Phase 51 B
 * connection evidence.
 *
 * @param {object} model baseline draft (read-only, strictly valid)
 * @param {object} catalog merged catalog `{ parts, colors }` (read-only)
 * @param {Array|undefined} contexts registered fixed-camera contexts (A consumed them too)
 * @param {object} [options]
 *   - maxTrials?       integer 0..100 (default 24) — beam / B&B evaluation budget
 *   - maxCandidates?   integer 1..240 (default 64) — A enumeration cap relay
 *   - maxChanges?      integer 1..3 (default 3) — A change-depth relay; ≥2 enables bounded pairs
 *   - mode?            'bom' | 'photo' — candidate design domain disclosure only
 *   - partNumbers?     string[] — explicit bounded domain, only valid with mode 'bom'
 *   - photoEvidence?   boolean — relayed to A (default true)
 *   - evidencePolicy?  'default' | 'complete' — opt-in Phase 56 evidence planning
 *                      relayed to A; see A's EVIDENCE_POLICIES. 'default' keeps the
 *                      Phase 51 contract behaviour unchanged.
 *   - observations?    object — structured user-confirmed locks
 *   - review?          object — fresh part review (validated lock provenance)
 *   - deps?            { positionCandidates, connectionEvidence } — test doubles only
 * @returns {object} deterministic shell
 *   {format, ok, errors, warnings, truncated, decision, bestId, hypotheses,
 *    rows, stats, limitations, identityAccepted:false, applied:0}
 */
export function solveGlobalAssembly(model, catalog, contexts, options = {}) {
  const errors = [];
  const warnings = [];
  const blocked = [];
  const rows = [];
  const hypotheses = [];
  const decisionReasons = [];
  const blockedSeen = new Set();
  const counters = { forbiddenKeys: 0, nonFinite: 0, nonJson: 0, paths: 0, depth: 0, truncatedStrings: 0, truncatedArrays: 0 };
  const stats = {
    format: GLOBAL_ASSEMBLY_FORMAT,
    budgets: null,
    modules: {},
    views: { registered: null, independentGroups: 0, unionGroups: 0, unmeasured: 0 },
    candidates: { emitted: 0, admitted: 0, blocked: 0, evaluated: 0, feasible: 0 },
    pruning: { boundPruned: 0, budgetPruned: 0, combosEvaluated: 0, combosOmitted: 0 },
    baseline: null,
    scoring: { ...GLOBAL_ASSEMBLY_THRESHOLDS, tierBase: { ...GLOBAL_ASSEMBLY_THRESHOLDS.tierBase } },
    domain: { mode: null, explicitPartNumbers: null, filtered: 0 },
    blocked: [],
    decision: null,
    truncated: false,
    sanitized: counters,
  };

  const block = (entry) => {
    if (!isObj(entry) || typeof entry.code !== 'string') return;
    const key = JSON.stringify([entry.code, entry.partId || '', entry.msg || '', entry.omitted ?? null]);
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    if (blocked.length < GLOBAL_ASSEMBLY_LIMITS.maxBlocked) blocked.push(entry);
  };
  const pushReason = (code) => {
    if (!decisionReasons.includes(code) && decisionReasons.length < GLOBAL_ASSEMBLY_LIMITS.maxReasons) decisionReasons.push(code);
  };

  const finish = (decision, bestId = null) => {
    stats.decision = decision;
    stats.truncated = stats.truncated === true;
    stats.decisionReasons = decisionReasons.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxReasons);
    stats.blocked = blocked.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxBlocked);
    // Deterministic output order everywhere.
    rows.sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || byString(a.id, b.id));
    const sanitized = {
      format: GLOBAL_ASSEMBLY_FORMAT,
      ok: errors.length === 0,
      errors: sanitizeValue(errors, counters),
      warnings: sanitizeValue(warnings, counters),
      truncated: stats.truncated,
      decision,
      bestId,
      hypotheses: sanitizeValue(hypotheses, counters),
      rows: sanitizeValue(rows.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxRows), counters),
      stats: sanitizeValue(stats, counters),
      limitations: LIMITATIONS,
      identityAccepted: false,
      applied: 0,
    };
    return sanitized;
  };

  /* ── input protocol (fail-closed) + input freeze snapshots ── */
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(issue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish('insufficient');
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('invalid-catalog', 'catalog 必须是含合并 parts 表的对象'));
    return finish('insufficient');
  }
  if (!isObj(options)) {
    errors.push(issue('invalid-options', 'options 必须是对象或省略'));
    return finish('insufficient');
  }
  if (contexts !== undefined && contexts !== null && !Array.isArray(contexts)) {
    errors.push(issue('invalid-contexts', 'contexts 必须是已登记上下文数组或省略'));
    return finish('insufficient');
  }
  let freezeModel;
  let freezeCatalog;
  let freezeContexts;
  try {
    freezeModel = JSON.stringify(model);
    freezeCatalog = JSON.stringify(catalog);
    freezeContexts = JSON.stringify(contexts ?? null);
  } catch (e) {
    errors.push(issue('input-not-json', `输入必须可 JSON 序列化（禁止循环/二进制结构）：${e?.message || String(e)}`));
    return finish('insufficient');
  }
  const verifyFreeze = () => {
    try {
      if (JSON.stringify(model) !== freezeModel) errors.push(issue('input-mutated', 'model 在求解过程中被改动，fail closed'));
      if (JSON.stringify(catalog) !== freezeCatalog) errors.push(issue('input-mutated', 'catalog 在求解过程中被改动，fail closed'));
      if (JSON.stringify(contexts ?? null) !== freezeContexts) errors.push(issue('input-mutated', 'contexts 在求解过程中被改动，fail closed'));
    } catch (e) {
      errors.push(issue('input-freeze-check-failed', `输入冻结校验异常：${e?.message || String(e)}`));
    }
  };

  /* ── options ── */
  const intOpt = (name, fallback, min, max) => {
    const raw = options[name];
    if (raw === undefined) return fallback;
    if (!Number.isInteger(raw) || raw < min || raw > max) {
      errors.push(issue(`invalid-${name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`,
        `options.${name} 必须是 ${min}..${max} 的整数；fail closed`));
      return null;
    }
    return raw;
  };
  const maxTrials = intOpt('maxTrials', GLOBAL_ASSEMBLY_LIMITS.maxTrials, 0, GLOBAL_ASSEMBLY_LIMITS.maxTrialsCap);
  const maxCandidates = intOpt('maxCandidates', GLOBAL_ASSEMBLY_LIMITS.maxCandidates, 1, GLOBAL_ASSEMBLY_LIMITS.maxCandidatesCap);
  const maxChanges = intOpt('maxChanges', GLOBAL_ASSEMBLY_LIMITS.maxChanges, 1, GLOBAL_ASSEMBLY_LIMITS.maxChanges);
  const photoEvidence = options.photoEvidence === undefined ? true : options.photoEvidence;
  if (typeof photoEvidence !== 'boolean') {
    errors.push(issue('invalid-photo-evidence', 'options.photoEvidence 必须是布尔值'));
  }
  const evidencePolicy = options.evidencePolicy === undefined ? 'default' : options.evidencePolicy;
  if (evidencePolicy !== 'default' && evidencePolicy !== 'complete') {
    errors.push(issue('invalid-evidence-policy', "options.evidencePolicy 只能是 'default' 或 'complete'；fail closed"));
  }
  if (options.observations !== undefined && !isObj(options.observations)) {
    errors.push(issue('invalid-observations', 'options.observations 必须是对象或省略'));
  }
  if (options.review !== undefined && !isObj(options.review)) {
    errors.push(issue('invalid-review', 'options.review 必须是对象或省略'));
  }
  let mode = null;
  if (options.mode !== undefined) {
    if (typeof options.mode !== 'string' || !MODES.has(options.mode)) {
      errors.push(issue('invalid-mode', "mode 只能是 'bom' 或 'photo'（候选域披露用）；fail closed"));
    } else {
      mode = options.mode;
      stats.domain.mode = mode;
    }
  }
  let partNumbers = null;
  if (options.partNumbers !== undefined) {
    if (!Array.isArray(options.partNumbers) || options.partNumbers.length === 0
      || options.partNumbers.length > GLOBAL_ASSEMBLY_LIMITS.maxPartNumbers
      || options.partNumbers.some((p) => typeof p !== 'string' || !PART_NO_PATTERN.test(p))) {
      errors.push(issue('invalid-part-numbers',
        `partNumbers 必须是 1..${GLOBAL_ASSEMBLY_LIMITS.maxPartNumbers} 个形如 ${PART_NO_PATTERN.source} 的字符串`));
    } else if (mode !== 'bom') {
      errors.push(issue('part-numbers-require-bom', "partNumbers 只能在 mode:'bom' 下提供（候选域披露语义），fail closed"));
    } else {
      partNumbers = [...new Set(options.partNumbers)].sort(byString);
      const unknown = partNumbers.filter((p) => !getDef(catalog, p));
      if (unknown.length) {
        errors.push(issue('part-number-unknown', `partNumbers 含目录中不存在的零件号：${unknown.slice(0, 6).join(', ')}`));
      } else {
        stats.domain.explicitPartNumbers = partNumbers.length;
      }
    }
  }
  stats.budgets = { maxTrials, maxCandidates, maxChanges, comboBudget: GLOBAL_ASSEMBLY_LIMITS.comboBudget, evidencePolicy };
  if (errors.length) { verifyFreeze(); return finish('insufficient'); }
  if (maxTrials === 0) {
    warnings.push(issue('trial-budget-zero', 'maxTrials=0：只做输入/锁/模块校验，不执行任何联合评估'));
    pushReason('trial-budget-zero');
    verifyFreeze();
    return finish('insufficient');
  }

  /* ── module resolution (production or deterministic test doubles) ── */
  const resolved = resolveModules(options.deps);
  if (!resolved.ok) {
    for (const e of resolved.errors) errors.push(e);
    pushReason('module-unavailable');
    verifyFreeze();
    return finish('insufficient');
  }
  const enumeratePositions = resolved.modules.positionCandidates;
  const evaluateConnections = resolved.modules.connectionEvidence;
  stats.modules = {
    positionCandidates: resolved.source,
    connectionEvidence: resolved.source,
  };

  /* ── baseline strict validation (A refuses invalid baselines; C agrees) ── */
  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(issue('baseline-validation-failed', `基线严格校验异常：${e?.message || String(e)}`));
    verifyFreeze();
    return finish('insufficient');
  }
  if (!baselineReport.ok) {
    const codes = [...new Set((baselineReport.errors || []).map((x) => x.code))].sort(byString);
    errors.push(issue('baseline-invalid', `基线模型未通过严格校验（${codes.slice(0, 6).join(', ')}），fail closed：不生成候选`));
    pushReason('baseline-invalid');
    verifyFreeze();
    return finish('insufficient');
  }

  /* ── locks: structured model/observation/review locks, independent of A ── */
  // review is passed through verbatim: collectHypothesisLocks distinguishes
  // undefined (no review locks) from a provided review (which it validates).
  const lockResult = collectHypothesisLocks(model, options.review, options.observations ?? null);
  if (!lockResult.ok) {
    for (const e of lockResult.errors) errors.push(e);
    verifyFreeze();
    return finish('insufficient');
  }
  const locks = lockResult.locked;

  /* ── Phase 51 A: bounded position candidates (fixed-camera evidence) ── */
  let aShell;
  try {
    aShell = enumeratePositions(model, catalog, contexts, {
      maxCandidates,
      maxChanges,
      photoEvidence,
      ...(evidencePolicy !== 'default' ? { evidencePolicy } : {}),
      ...(options.observations !== undefined ? { observations: options.observations } : {}),
    });
  } catch (e) {
    errors.push(issue('position-candidates-failed', `Phase 51 A 执行异常：${e?.message || String(e)}`));
    verifyFreeze();
    return finish('insufficient');
  }
  if (!isObj(aShell) || !Array.isArray(aShell.hypotheses)) {
    errors.push(issue('position-candidates-malformed', 'Phase 51 A 未返回合法外壳（缺 hypotheses 数组），fail closed'));
    verifyFreeze();
    return finish('insufficient');
  }
  for (const e of (aShell.errors || []).slice(0, GLOBAL_ASSEMBLY_LIMITS.maxDiagnostics)) {
    errors.push(isObj(e) && typeof e.code === 'string'
      ? issue(`position-candidates:${e.code}`, String(e.msg ?? '').slice(0, GLOBAL_ASSEMBLY_LIMITS.text))
      : issue('position-candidates-error', 'Phase 51 A 返回畸形诊断'));
  }
  for (const w of (aShell.warnings || []).slice(0, GLOBAL_ASSEMBLY_LIMITS.maxDiagnostics)) {
    warnings.push(isObj(w) && typeof w.code === 'string'
      ? issue(`position-candidates:${w.code}`, String(w.msg ?? '').slice(0, GLOBAL_ASSEMBLY_LIMITS.text))
      : issue('position-candidates-warning', 'Phase 51 A 返回畸形警告'));
  }
  if (errors.length) { verifyFreeze(); return finish('insufficient'); }
  const aTruncated = aShell.truncated === true
    || aShell.stats?.views?.truncated === true;   // A's raster budget does not propagate to its top-level flag
  if (aTruncated) {
    stats.truncated = true;
    pushReason(aShell.truncated === true ? 'position-candidates-truncated' : 'photo-raster-budget-exhausted');
  }
  const aFallbackWarning = (aShell.warnings || []).some((w) => isObj(w) && FALLBACK_CODE.test(String(w.code || '')));
  if (aFallbackWarning) {
    stats.truncated = true;
    pushReason('evidence-fallback');
  }

  const byId = new Map();
  model.parts.forEach((p) => {
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) byId.set(p.id, p);
  });

  stats.candidates.emitted = aShell.hypotheses.length;
  if (!aShell.hypotheses.length) {
    pushReason('position-candidates-empty');
    const relayed = aShell.decision === 'insufficient' ? 'insufficient' : 'keep';
    if (relayed === 'insufficient') pushReason('no-photo-evidence');
    verifyFreeze();
    return finish(relayed);
  }

  /* ── admission: shape / locks / domain / no-op / dedupe (fail-closed per candidate) ── */
  const admitted = [];
  const poseKeysSeen = new Map();
  const idsSeen = new Set();
  for (const raw of aShell.hypotheses) {
    if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id || raw.id.length > 96) {
      block(issue('invalid-candidate-id', '候选缺少合法 id（≤96 字符非空字符串）'));
      continue;
    }
    if (idsSeen.has(raw.id)) {
      block(issue('duplicate-candidate-id', `候选 id 重复：${raw.id}`));
      continue;
    }
    if (!Array.isArray(raw.changes) || raw.changes.length === 0 || raw.changes.length > maxChanges) {
      block(issue('invalid-candidate', `候选 ${raw.id} 的 changes 必须是 1..${maxChanges} 项`, ));
      continue;
    }
    let ok = true;
    const poseKeyParts = [];
    for (const change of raw.changes) {
      if (!isObj(change) || typeof change.partId !== 'string' || !isObj(change.after)) {
        block(issue('invalid-candidate', `候选 ${raw.id} 的 change 缺少 partId/after`));
        ok = false;
        break;
      }
      const before = byId.get(change.partId);
      if (!before) {
        block(issue('unknown-target', `候选 ${raw.id} 指向未知实例 ${change.partId}`, { partId: change.partId }));
        ok = false;
        break;
      }
      // `after` is a complete instance object: identity/step metadata must be
      // untouched; only pose/part/colour fields may differ from the baseline.
      if (change.after.id !== undefined && change.after.id !== change.partId) {
        block(issue('identity-mismatch', `候选 ${raw.id} 的 after.id 与 partId 不一致`, { partId: change.partId }));
        ok = false;
        break;
      }
      if (change.after.step !== undefined && before.step !== undefined && change.after.step !== before.step) {
        block(issue('step-field-change', `候选 ${raw.id} 试图改动 ${change.partId} 的装配步骤`, { partId: change.partId }));
        ok = false;
        break;
      }
      const changedKeys = Object.keys(change.after)
        .filter((k) => stableValueKey(before[k]) !== stableValueKey(change.after[k]));
      const badKeys = changedKeys.filter((k) => !ALLOWED_CHANGE_KEYS.has(k));
      if (badKeys.length) {
        block(issue('forbidden-field-change', `候选 ${raw.id} 试图改动非位姿/件号/颜色字段：${badKeys.slice(0, 4).join(', ')}`, { partId: change.partId }));
        ok = false;
        break;
      }
      const changedPart = change.after.part;
      if (changedPart !== undefined) {
        if (typeof changedPart !== 'string' || !getDef(catalog, changedPart)) {
          block(issue('candidate-part-unknown', `候选 ${raw.id} 的件号 ${String(changedPart)} 不在目录`, { partId: change.partId }));
          ok = false;
          break;
        }
        if (partNumbers && changedPart !== before.part && !partNumbers.includes(changedPart)) {
          stats.domain.filtered += 1;
          block(issue('candidate-outside-domain', `候选 ${raw.id} 的件号 ${changedPart} 超出显式 partNumbers 域`, { partId: change.partId }));
          ok = false;
          break;
        }
      }
      if (Array.isArray(change.after.at)
        && !change.after.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        block(issue('invalid-placed-coords', `候选 ${raw.id} 的 at 含非有限数`, { partId: change.partId }));
        ok = false;
        break;
      }
      if (locks.has(change.partId)) {
        block(issue('locked-target', `候选 ${raw.id} 改动锁定实例 ${change.partId}：${locks.get(change.partId) || 'lock'}`, { partId: change.partId }));
        ok = false;
        break;
      }
      poseKeyParts.push(change.partId + '|' + stableValueKey(
        Object.fromEntries(POSE_KEY_FIELDS.filter((f) => change.after[f] !== undefined).map((f) => [f, change.after[f]]))
      ));
    }
    if (!ok) continue;
    const poseKey = poseKeyParts.sort(byString).join('||');
    const baselinePoseKey = raw.changes.map((c) =>
      c.partId + '|' + stableValueKey(
        Object.fromEntries(POSE_KEY_FIELDS.map((f) => [f, byId.get(c.partId)?.[f]]))
      )).sort(byString).join('||');
    if (poseKey === baselinePoseKey) {
      block(issue('no-op-change', `候选 ${raw.id} 与基线位姿/件号完全相同（颜色变化不构成修复）`));
      continue;
    }
    if (poseKeysSeen.has(poseKey)) {
      block(issue('duplicate-candidate', `候选 ${raw.id} 与 ${poseKeysSeen.get(poseKey)} 物理位姿重复（忽略颜色后）`));
      continue;
    }
    poseKeysSeen.set(poseKey, raw.id);
    idsSeen.add(raw.id);
    admitted.push({
      id: raw.id,
      changes: raw.changes.map((c) => ({ partId: c.partId, after: clone(c.after) })),
      evidence: readPositionEvidence(raw),
      positionDelta: readPositionDelta(raw, raw.changes, byId),
      kind: typeof raw.kind === 'string' ? raw.kind : null,
      subkind: typeof raw.subkind === 'string' ? raw.subkind : null,
      isCombo: false,
      supportCount: 0,
    });
  }
  for (const cand of admitted) cand.supportCount = cand.evidence.supportGroups.length;

  stats.candidates.admitted = admitted.length;
  stats.candidates.blocked = stats.candidates.emitted - admitted.length;
  if (stats.candidates.blocked > 0) pushReason('candidates-blocked');

  /* ── evidence-coverage gate (budget truncation C derives from A's own rows) ──
   * A spends a hard raster budget measuring outline residuals and, when the
   * budget lands exactly on a boundary, discloses neither a top-level
   * truncated flag nor per-candidate capped bits for the candidates it never
   * measured. If photo evidence ran (≥1 measured row, rasterCap declared)
   * while some admitted candidates carry no measurement at all, the evidence
   * set is provably incomplete → budget truncation, no unique recommendation. */
  const measuredAny = admitted.some((c) => c.evidence.used === true);
  const unmeasuredCount = admitted.filter((c) => c.evidence.used === false).length;
  stats.views.unmeasured = unmeasuredCount;
  if (photoEvidence === true && measuredAny && unmeasuredCount > 0
    && Number.isInteger(aShell.stats?.views?.rasterCap)) {
    stats.truncated = true;
    pushReason('evidence-coverage-truncated');
  }
  if (!admitted.length) {
    pushReason('no-admitted-candidates');
    verifyFreeze();
    return finish('keep');
  }

  /* ── position score + admissible optimistic bound (conn ≤ 1) ── */
  let strengthRef = 0;
  for (const cand of admitted) strengthRef = Math.max(strengthRef, Math.abs(cand.evidence.positiveStrength));
  strengthRef = strengthRef > 0 ? strengthRef : 1;
  for (const cand of admitted) {
    const tier = cand.evidence.tier in GLOBAL_ASSEMBLY_THRESHOLDS.tierBase ? cand.evidence.tier : 'missing';
    const base = GLOBAL_ASSEMBLY_THRESHOLDS.tierBase[tier];
    const bonus = 0.1 * clamp01(cand.evidence.positiveStrength / strengthRef);
    cand.posScore = r6(base + bonus);
    cand.bound = r6(GLOBAL_ASSEMBLY_THRESHOLDS.wPosition * cand.posScore + GLOBAL_ASSEMBLY_THRESHOLDS.wConnection);
  }
  admitted.sort((a, b) => b.bound - a.bound || byString(a.id, b.id));

  /** Weakest member wins under `complete`: a joint claim is only as well
   * supported (tier + position score) as its weaker member. The default
   * policy keeps the Phase 51 `max` semantics verbatim. */
  const combineEvidence = (a, b) => {
    const tierOf = (x) => (x.evidence.conflict ? 'conflict' : x.evidence.tier in GLOBAL_ASSEMBLY_THRESHOLDS.tierBase ? x.evidence.tier : 'missing');
    const ra = GLOBAL_ASSEMBLY_THRESHOLDS.tierBase[tierOf(a)];
    const rb = GLOBAL_ASSEMBLY_THRESHOLDS.tierBase[tierOf(b)];
    const weaker = ra <= rb ? a : b;
    const stronger = weaker === a ? b : a;
    const tier = [tierOf(a), tierOf(b)].includes('conflict')
      ? 'conflict'
      : tierOf(weaker);
    return {
      tier,
      rawScore: null,
      strength: r6(a.evidence.strength + b.evidence.strength),
      positiveStrength: r6(a.evidence.positiveStrength + b.evidence.positiveStrength),
      groups: [...new Set([...a.evidence.groups, ...b.evidence.groups])],
      supportGroups: [...new Set([...a.evidence.supportGroups, ...b.evidence.supportGroups])],
      conflict: a.evidence.conflict || b.evidence.conflict,
      capped: a.evidence.capped || b.evidence.capped,
      used: a.evidence.used || b.evidence.used,
    };
  };

  /* ── bounded beam + branch-and-bound pair composition ── */
  const beam = admitted.slice(0, maxTrials);
  const beyondBeam = admitted.slice(maxTrials);
  const combos = [];
  if (maxChanges >= 2 && beam.length >= 2) {
    const comboBudget = Math.min(GLOBAL_ASSEMBLY_LIMITS.comboBudget, maxTrials);
    for (let i = 0; i < beam.length && combos.length < comboBudget; i += 1) {
      for (let j = i + 1; j < beam.length && combos.length < comboBudget; j += 1) {
        const a = beam[i];
        const b = beam[j];
        const aIds = new Set(a.changes.map((c) => c.partId));
        if (b.changes.some((c) => aIds.has(c.partId))) continue;
        combos.push({
          id: `X51-${a.id}+${b.id}`,
          changes: [...a.changes, ...b.changes],
          evidence: {
            tier: [a.evidence.tier, b.evidence.tier].includes('supported') ? 'supported'
              : [a.evidence.tier, b.evidence.tier].includes('single-group') ? 'single-group'
                : [a.evidence.tier, b.evidence.tier].includes('conflict') ? 'conflict' : 'none',
            rawScore: null,
            strength: r6(a.evidence.strength + b.evidence.strength),
            positiveStrength: r6(a.evidence.positiveStrength + b.evidence.positiveStrength),
            groups: [...new Set([...a.evidence.groups, ...b.evidence.groups])],
            supportGroups: [...new Set([...a.evidence.supportGroups, ...b.evidence.supportGroups])],
            conflict: a.evidence.conflict || b.evidence.conflict,
            capped: a.evidence.capped || b.evidence.capped,
            used: a.evidence.used || b.evidence.used,
          },
          positionDelta: null,
          kind: 'combo',
          subkind: `${a.kind ?? '?'}+${b.kind ?? '?'}`,
          isCombo: true,
          members: [a.id, b.id],
        });
      }
    }
    combos.forEach((c) => {
      const memberA = beam.find((x) => x.id === c.members[0]);
      const memberB = beam.find((x) => x.id === c.members[1]);
      if (evidencePolicy === 'complete') {
        c.evidence = { ...c.evidence, ...combineEvidence(memberA, memberB) };
      }
      c.posScore = r6(evidencePolicy === 'complete'
        ? Math.min(memberA.posScore, memberB.posScore)
        : Math.max(memberA.posScore, memberB.posScore));
      // The joint claim is only as supported as its weakest member: a combo
      // must not inherit inflated support from the union of member groups.
      c.supportCount = Math.min(memberA.evidence.supportGroups.length, memberB.evidence.supportGroups.length);
      c.bound = r6(GLOBAL_ASSEMBLY_THRESHOLDS.wPosition * c.posScore + GLOBAL_ASSEMBLY_THRESHOLDS.wConnection);
    });
  }
  const evaluationList = [...beam, ...combos].sort((a, b) => b.bound - a.bound || byString(a.id, b.id));

  /* ── Phase 51 B: one bounded call over materialized candidate models ── */
  let materialized;
  try {
    materialized = evaluationList.map((cand) => materializeCandidate(model, cand));
  } catch (e) {
    errors.push(issue('candidate-materialize-failed', e?.message || String(e)));
    verifyFreeze();
    return finish('insufficient');
  }
  let bShell;
  try {
    bShell = evaluateConnections(model, catalog, materialized, { maxCandidates: evaluationList.length });
  } catch (e) {
    errors.push(issue('connection-evidence-failed', `Phase 51 B 执行异常：${e?.message || String(e)}`));
    verifyFreeze();
    return finish('insufficient');
  }
  if (!isObj(bShell) || !Array.isArray(bShell.candidates) || !isObj(bShell.baseline)) {
    errors.push(issue('connection-evidence-malformed', 'Phase 51 B 未返回合法外壳（缺 baseline/candidates），fail closed'));
    verifyFreeze();
    return finish('insufficient');
  }
  if (bShell.truncated === true) {
    stats.truncated = true;
    pushReason('connection-evidence-truncated');
  }
  const baselineComponents = Array.isArray(bShell.baseline.connectedComponents) ? bShell.baseline.connectedComponents : [];
  const baselineFloating = new Set(baselineComponents.filter((c) => Array.isArray(c) && c.length === 1).flat());
  stats.baseline = {
    components: baselineComponents.length,
    snapContacts: bShell.baseline.snapContactCount ?? 0,
    unsupportedContacts: Array.isArray(bShell.baseline.unsupportedContacts) ? bShell.baseline.unsupportedContacts.length : 0,
  };

  /* ── join evidence, hard gates, scoring ── */
  const bById = new Map(bShell.candidates.map((row) => [row.id, row]));
  const evaluated = [];
  for (const cand of evaluationList) {
    const bRow = bById.get(cand.id);
    if (!bRow) {
      // B dropped a candidate (beyond its own cap): treat as unverified, not as failure.
      stats.pruning.budgetPruned += 1;
      stats.truncated = true;
      pushReason('connection-evidence-truncated');
      rows.push({ id: cand.id, pruned: 'budget', posScore: cand.posScore, total: null });
      continue;
    }
    stats.candidates.evaluated += 1;
    if (cand.isCombo) stats.pruning.combosEvaluated += 1;
    const edges = Array.isArray(bRow.connectionEdges) ? bRow.connectionEdges : [];
    const components = Array.isArray(bRow.connectedComponents) ? bRow.connectedComponents : [];
    const unsupported = Array.isArray(bRow.unsupportedContacts) ? bRow.unsupportedContacts : [];
    const reasons = Array.isArray(bRow.reasons) ? bRow.reasons.filter((x) => typeof x === 'string') : [];

    const eliminate = (code) => {
      block(issue(code, `候选 ${cand.id} 被硬约束淘汰`, { partId: cand.changes[0]?.partId }));
      rows.push({
        id: cand.id,
        posScore: cand.posScore,
        total: null,
        eliminated: code,
        physicalValid: bRow.physicalValid === true,
        support: cand.evidence.supportGroups.length,
        tier: cand.evidence.tier,
      });
    };

    // Hard gate 1: production physics (recompute + validate STRICT_OPTS + collision) via B.
    if (bRow.physicalValid !== true) {
      eliminate('physical-invalid');
      cand.eliminated = 'physical-invalid';
      cand.reasons = reasons.slice(0, 6);
      continue;
    }
    // Hard gate 2: the candidate must not split the model into more components.
    if (components.length > baselineComponents.length) {
      eliminate('disconnects-model');
      cand.eliminated = 'disconnects-model';
      continue;
    }
    // Hard gate 3: parts connected in the baseline must not float in the candidate.
    const floating = new Set(components.filter((c) => Array.isArray(c) && c.length === 1).flat());
    const introducedFloating = [...floating].filter((id) => !baselineFloating.has(id)).sort(byString);
    if (introducedFloating.length) {
      eliminate('introduces-floating-part');
      cand.eliminated = 'introduces-floating-part';
      continue;
    }
    // Hard gate 4: every changed part must retain ≥1 real connection edge
    // (a "repair" that leaves its target dangling is not a repair; a pure
    // AABB face-touch has no edge and lands here too).
    const changedIds = new Set(cand.changes.map((c) => c.partId));
    const touched = new Set();
    for (const edge of edges) {
      if (changedIds.has(edge.a)) touched.add(edge.a);
      if (changedIds.has(edge.b)) touched.add(edge.b);
    }
    const dangling = [...changedIds].filter((id) => !touched.has(id)).sort(byString);
    if (dangling.length) {
      eliminate('changed-part-disconnected');
      cand.eliminated = 'changed-part-disconnected';
      continue;
    }

    // Independent connection score (rigid share + baseline face-touch repair).
    const baseUnsupported = stats.baseline.unsupportedContacts;
    const snapShare = bRow.snapContactCount > 0 || unsupported.length > 0
      ? bRow.snapContactCount / Math.max(1, bRow.snapContactCount + unsupported.length)
      : 0;
    const fixShare = baseUnsupported > 0
      ? clamp01((baseUnsupported - unsupported.length) / baseUnsupported)
      : (unsupported.length === 0 ? 1 : 0);
    const connScore = r6(0.6 * clamp01(snapShare) + 0.4 * fixShare);
    const total = r6(GLOBAL_ASSEMBLY_THRESHOLDS.wPosition * cand.posScore + GLOBAL_ASSEMBLY_THRESHOLDS.wConnection * connScore);
    cand.connScore = connScore;
    cand.total = total;
    cand.bRow = {
      components: components.length,
      snapContacts: bRow.snapContactCount ?? 0,
      unsupported: unsupported.length,
      edges,
    };
    evaluated.push(cand);
    rows.push({
      id: cand.id,
      posScore: cand.posScore,
      connScore,
      total,
      support: cand.supportCount ?? cand.evidence.supportGroups.length,
      tier: cand.evidence.tier,
      physicalValid: true,
      components: components.length,
      snapContacts: cand.bRow.snapContacts,
      unsupportedContacts: unsupported.length,
      eliminated: null,
    });
  }
  stats.candidates.feasible = evaluated.length;

  /* ── branch-and-bound classification of the unevaluated remainder ── */
  const bestTotal = evaluated.reduce((m, c) => Math.max(m, c.total ?? 0), 0);
  const classifyRemainder = (list, isComboPool) => {
    for (const cand of list) {
      if (cand.bound >= bestTotal) {
        // Still competitive under the admissible bound → the budget truly bit.
        stats.pruning.budgetPruned += 1;
        if (isComboPool) stats.pruning.combosOmitted += 1;
        stats.truncated = true;
        pushReason('evaluation-budget-exhausted');
        rows.push({ id: cand.id, pruned: 'budget', posScore: cand.posScore, total: null });
      } else {
        stats.pruning.boundPruned += 1;
        rows.push({ id: cand.id, pruned: 'bound', posScore: cand.posScore, total: null });
      }
    }
  };
  classifyRemainder(beyondBeam, false);

  /* ── replay verification of feasible hypotheses (production recompute) ── */
  const verified = [];
  for (const cand of evaluated) {
    const hypothesis = {
      id: cand.id,
      kind: cand.kind,
      subkind: cand.subkind,
      changes: cand.changes,
      changedParts: [...new Set(cand.changes.map((c) => c.partId))].sort(byString),
      isCombo: cand.isCombo,
      ...(cand.isCombo ? { members: cand.members.slice() } : {}),
    };
    try {
      const replayed = replayGlobalAssemblyHypothesis(model, hypothesis, catalog);
      if (!Array.isArray(replayed?.parts) || replayed.parts.length !== model.parts.length) {
        throw new Error('回放后实例数不一致');
      }
      // Post-replay, the winner additionally re-proves STRICT_OPTS here so the
      // recommendation never rests solely on B's verdict.
      const replayReport = validate(clone(replayed), catalog, STRICT_OPTS);
      const newErrors = extras(replayReport.errors, baselineReport.errors);
      if (newErrors.length) throw new Error(`回放引入结构错误：${[...new Set(newErrors.map((x) => x.code))].slice(0, 4).join(', ')}`);
      const newWarnings = extras(replayReport.warnings, baselineReport.warnings);
      if (newWarnings.length) throw new Error(`回放引入结构告警：${[...new Set(newWarnings.map((x) => x.code))].slice(0, 4).join(', ')}`);
    } catch (e) {
      cand.total = null;
      cand.eliminated = 'replay-failed';
      stats.candidates.feasible -= 1;
      block(issue('replay-failed', `候选 ${cand.id} 生产回放失败：${String(e?.message || e).slice(0, 160)}`));
      const row = rows.find((r) => r.id === cand.id);
      if (row) { row.eliminated = 'replay-failed'; row.total = null; }
      continue;
    }
    verified.push(cand);
  }
  verified.sort((a, b) => b.total - a.total || byString(a.id, b.id));

  if (!verified.length) {
    pushReason('no-feasible-candidate');
    verifyFreeze();
    return finish('keep');
  }

  /* ── payload assembly (bounded) ── */
  const unionGroups = new Set();
  for (const cand of admitted) for (const g of cand.evidence.groups) unionGroups.add(g);
  for (const cand of admitted) if (cand.supportCount === undefined) cand.supportCount = cand.evidence.supportGroups.length;
  stats.views.unionGroups = unionGroups.size;
  // A's authoritative independent-group count (tolerant across its stats shapes:
  // stats.evidence.groups → stats.contexts.independentGroups → union of hypothesis rows).
  const aGroups = [
    aShell.stats?.evidence?.groups,
    aShell.stats?.contexts?.independentGroups,
  ].find((v) => Number.isInteger(v)) ?? null;
  stats.views.independentGroups = aGroups !== null ? Math.max(aGroups, unionGroups.size) : unionGroups.size;
  const aRegistered = [
    aShell.stats?.views?.registered,
    aShell.stats?.contexts?.registered,
  ].find((v) => Number.isInteger(v)) ?? null;
  if (aRegistered !== null) stats.views.registered = aRegistered;

  for (const cand of verified.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxHypotheses)) {
    hypotheses.push({
      id: cand.id,
      kind: cand.kind,
      subkind: cand.subkind,
      changes: cand.changes,
      changedParts: [...new Set(cand.changes.map((c) => c.partId))].sort(byString),
      isCombo: cand.isCombo,
      ...(cand.isCombo ? { members: cand.members.slice() } : {}),
      positionDelta: cand.isCombo
        ? { combo: (cand.members ?? []).map((memberId) => {
            const member = admitted.find((x) => x.id === memberId);
            return member ? member.positionDelta : null;
          }) }
        : cand.positionDelta,
      positionEvidence: {
        tier: cand.evidence.tier,
        supportViews: cand.supportCount ?? cand.evidence.supportGroups.length,
        supportGroups: cand.evidence.supportGroups.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxGroupsPerRow),
        groups: cand.evidence.groups.slice(0, GLOBAL_ASSEMBLY_LIMITS.maxGroupsPerRow),
        strength: cand.evidence.strength,
        positiveStrength: cand.evidence.positiveStrength,
        conflict: cand.evidence.conflict,
        capped: cand.evidence.capped,
        incomplete: cand.evidence.incomplete === true,
        failedViews: cand.evidence.failedViews || 0,
        partialGroups: cand.evidence.partialGroups || 0,
        evidenceMethod: cand.evidence.evidenceMethod || 'measured',
      },
      connectionEdges: (cand.bRow?.edges ?? []).slice(0, GLOBAL_ASSEMBLY_LIMITS.maxEdgeSamples).map((e) => ({
        a: e.a,
        b: e.b,
        kind: e.kind ?? null,
        count: typeof e.count === 'number' ? e.count : 1,
      })),
      connection: {
        physicalValid: true,
        components: cand.bRow?.components ?? null,
        snapContacts: cand.bRow?.snapContacts ?? null,
        unsupportedContacts: cand.bRow?.unsupported ?? null,
      },
      scores: { position: cand.posScore, connection: cand.connScore, total: cand.total },
    });
  }

  /* ── decision ── */
  const winner = verified[0];
  const runnerUp = verified[1] ?? null;
  const winnerSupport = winner.supportCount ?? winner.evidence.supportGroups.length;
  const truncatedNow = stats.truncated === true;
  const fallbackInvolved = aFallbackWarning || verified.some((c) => c.evidence.capped);
  // A candidate whose evidence is incomplete (failed view, partial group or a
  // budget cut inside the class) makes the whole evidence set incomplete:
  // a competing candidate could have been better, so nothing is unique.
  const incompleteInvolved = verified.some((c) => c.evidence.incomplete === true);

  let decision;
  let bestId = null;
  if (stats.views.independentGroups === 0) {
    decision = 'insufficient';
    pushReason('no-photo-evidence');
  } else if (aFallbackWarning) {
    decision = 'ambiguous';
    pushReason('evidence-fallback');
  } else if (incompleteInvolved) {
    // Partial or failed measurements: the evidence set is provably not
    // complete, so no unique recommendation may be derived from it.
    decision = 'ambiguous';
    pushReason('evidence-incomplete');
    if (stats.truncated === true) pushReason('budget-truncated');
  } else if (fallbackInvolved) {
    decision = 'ambiguous';
    pushReason('evidence-fallback');
  } else if (truncatedNow) {
    decision = 'ambiguous';
    pushReason('budget-truncated');
  } else if (winner.evidence.conflict) {
    decision = 'ambiguous';
    pushReason('evidence-conflict');
  } else if (winnerSupport < GLOBAL_ASSEMBLY_THRESHOLDS.minSupportViews) {
    decision = 'ambiguous';
    pushReason(winnerSupport <= 0 ? 'no-position-support' : 'single-view-support');
  } else if (runnerUp) {
    const totalMargin = r6(winner.total - runnerUp.total);
    const positionMargin = r6(winner.posScore - runnerUp.posScore);
    if (totalMargin < GLOBAL_ASSEMBLY_THRESHOLDS.totalMarginMin || positionMargin < GLOBAL_ASSEMBLY_THRESHOLDS.positionMarginMin) {
      decision = 'ambiguous';
      pushReason('top-candidates-tied');
    } else {
      decision = 'review-candidate';
      bestId = winner.id;
      pushReason('unique-review-candidate');
    }
  } else {
    decision = 'review-candidate';
    bestId = winner.id;
    pushReason('unique-review-candidate');
  }

  verifyFreeze();
  if (errors.length) return finish('insufficient');
  return finish(decision, bestId);
}

export default solveGlobalAssembly;
