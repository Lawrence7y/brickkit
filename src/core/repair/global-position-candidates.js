/**
 * Phase 51A: bounded global position candidate generation over EXISTING
 * instances of a model. Pure, synchronous, deterministic, read-only.
 *
 * What a candidate is
 *   A bounded change set of 1..maxChanges existing instance ids to complete
 *   replacement part objects (the `changes` shape `evaluateHypothesis`
 *   consumes). Only pose fields and the existing `snap` declaration may
 *   change: `part`, `at`, `rot`, `up`, `snot`, `snap`, `rootAt`. No new
 *   metadata, no lock/confirmed/identity/colour edits, no added or removed
 *   instances. Every candidate is replayed through the production evaluator
 *   (collision, real connector pairing, snapIndexCheck,
 *   `validate(..., STRICT_OPTS)`, recompute fixed point) with fail-closed
 *   comparisons against the strict baseline report.
 *
 * Candidate families (minimal, explicit, all derived from real connectors)
 *   - translate  world-grid shift of one instance (±1..3 cells/plates) that
 *                keeps a real connector contact with the assembly; the snap
 *                declaration is re-bound to the anchor it now occupies;
 *   - rotate     in-place re-orientation of one instance over the 24 discrete
 *                cube orientations (rot ∈ 0..270, up ∈ 6 dirs), keeping the
 *                declared anchor pair — "same position, different posture"
 *                over the real connector grid;
 *   - resnap     re-clutch over the discrete orientation domain: `snapPart`
 *                over the parent's real studs/receptors (under and over),
 *                same-footprint/same-kind family alternatives (wrong part
 *                re-clutched, enumeration via `candidatePartNumbers`), and
 *                near-gap snaps for the non-stud connector families
 *                (ball/socket, bar/clip, pin/hole/axle) that have no grid.
 *
 * Evidence, hard blocks and budgets
 *   - `contexts` (registered fixed-camera views) are validated the same way
 *     the photo-residual modules do (`prepareContexts`); the baseline camera
 *     is never refitted. Registered views give audit metadata, never a
 *     verdict. When `options.photoEvidence !== false` the outline residual of
 *     each candidate is measured on the fixed baseline frame with the
 *     production box rasterizer and the deterministic tier of (independent
 *     group support, conflict) is recorded in `positionEvidence`.
 *   - Locks (structured `collectHypothesisLocks`, no auto exception: a lock on
 *     the instance or its snap parent blocks), collisions, lost connectivity,
 *     snap-index breakage, no physical change and no candidate-involved real
 *     contact are hard blocks (disclosed in `blocked`), never merely low
 *     scores.
 *   - Bounded by default: `maxCandidates` 64, `maxChanges` 3,
 *     `maxInstances` 24, `maxProbes` 4000. A budget that actually stopped the
 *     enumeration always sets `truncated:true` with a reason and omission
 *     count.
 *
 * Output shell (see .tmp/orca51/contract.md)
 *   {format, ok, errors, warnings, truncated, decision:
 *    'review-candidate'|'ambiguous'|'insufficient'|'keep', bestId: null|string,
 *    hypotheses:[...], rows:[], stats, limitations, identityAccepted:false,
 *    applied:0}. `bestId` is always null: this module never picks a unique
 *    choice. No paths, frames, raw pixels, masks, TypedArrays or truth.
 */
import { validate } from '../core.js';
import { partConnectors, partsConnected, snapPart } from '../connectors/matching.js';
import { PLATE, ROTS, UPS, r6 } from '../geom/transforms.js';
import { STRICT_OPTS } from '../convert/trial-substitutions.js';
import { CORRECTION_EVIDENCE_THRESHOLDS, createIssueSink, prepareContexts, resolveCatalogPartsMap } from './correction-evidence.js';
import { createFieldGuard } from './field-guard.js';
import { byString, clone, getDef, isObj, normalizeSnapRecord } from './group-geometry.js';
import { partBoxes } from '../collision/boxes.js';
import {
  candidatePartNumbers,
  collectHypothesisLocks,
  hypothesisGeometrySupported,
  physicalPoseStateKey,
  stableValueKey,
} from './part-hypotheses-candidates.js';
import { collectBaselineContext, evaluateHypothesis } from './part-hypotheses-evaluate.js';
import { projectVisibleOwnersWithFrame } from './visibility.js';

export const GLOBAL_POSITION_CANDIDATES_FORMAT = 'brickkit-global-position-candidates/1';

/** Hard, disclosed bounds. `maxCandidates`/`maxChanges` mirror the contract defaults. */
/**
 * Evidence policies (opt-in, additive to the Phase 51 contract):
 *   - 'default'  — Phase 51 behaviour, unchanged: every feasible candidate
 *                  measured in generation order, 2 rasters per (candidate, view),
 *                  tier = number of measured groups (sign ignored).
 *   - 'complete' — same hard raster cap and same probes, but measurement is
 *                  deduplicated and ordered: one cached baseline raster per
 *                  (instance, view), one class raster per distinct world box
 *                  signature, candidates measured nearest-move first, and a
 *                  class stops measuring further views once an independent
 *                  group is negative (conflict is already established). Tier
 *                  counts only positive-gain groups. A class whose world box
 *                  set is EXACTLY the baseline instance's is resolved
 *                  analytically from the validated baseline owner raster
 *                  (identical silhouette ⇒ identical ownership ⇒ the row is
 *                  derived, not fabricated, and marked `analytic`). Failed or
 *                  partial measurements mark the class incomplete, which
 *                  blocks a unique recommendation. No threshold or budget is
 *                  relaxed.
 */
export const EVIDENCE_POLICIES = Object.freeze(['default', 'complete']);

export const GLOBAL_POSITION_LIMITS = Object.freeze({
  maxCandidates: 64,
  maxChanges: 3,
  maxInstances: 24,
  maxProbes: 4000,
  maxTranslationsPerAxis: 3,
  maxResnapParents: 4,
  maxResnapOrientationsPerAnchor: 24,
  maxFamilyAlternatives: 3,
  maxNearGapPairs: 8,
  maxContexts: CORRECTION_EVIDENCE_THRESHOLDS.maxContexts,
  maxPhotoRasters: 96,
  maxBlocked: 96,
  maxReasons: 24,
});

const ALLOWED_CHANGE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt']);
const STUD_KINDS = new Set(['top', 'side']);
const AXIAL_KINDS = new Set(['pin', 'hole', 'axle']);

const LIMITATIONS = Object.freeze([
  '本模块只生成供人工复核的全局位置候选草稿，不自动写回模型、不确认零件身份、不改变锁或照片清单；identityAccepted 恒为 false，applied 恒为 0。',
  '候选只改已有实例的位姿与既有 snap 声明（part/at/rot/up/snot/snap/rootAt），不新增/删除实例，不携带锁、确认、身份或颜色诊断字段。',
  '每个候选都经真实连接器、碰撞、snapIndexCheck、严格 validate(STRICT_OPTS)、recompute 定点与锁/连通性不变量复验；锁件、穿模、断连、无物理变化和无候选参与真实接触的候选一律阻断。',
  'evidence 中独立视角按 sha256 与球面方向 ≤20° 去重，重复方向不加票；固定基准相机不重新拟合，注册视角只作默认披露，证据不足或单方向支持不能形成唯一建议。',
  '照片轮廓残差只是固定相机下的盒投影几何差异（positionEvidence），不读取照片颜色、不代表实拍或验收；bestId 始终为 null，最终选择不在此模块作出。',
  '默认预算 maxCandidates=64、maxChanges=3、maxInstances=24、maxProbes=4000；任一侧截断都会如实置 truncated 并给出原因与省略计数。',
]);

const issue = (code, msg, extra = {}) => {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  return out;
};

/* ───────────────────────── context / evidence preparation ───────────────────────── */

/**
 * Validate registered contexts with the same fail-closed provenance rules the
 * photo-residual modules use (SHA-256, fixed baseline camera, registration
 * bit-for-bit owners replay, independent groups by sha + unit-sphere ≤20°).
 * The camera is never refit here. A non-array `contexts` is an input error;
 * an empty array is simply an absence of photo evidence.
 */
function prepareViewContexts(model, catalog, contexts) {
  const out = { provided: false, prepared: [], usable: [], groups: 0, errors: [] };
  if (contexts === undefined || contexts === null) return out;
  if (!Array.isArray(contexts)) {
    out.errors.push(issue('invalid-contexts', 'contexts 必须是已登记上下文数组（{ frame, registration }）或省略'));
    return out;
  }
  out.provided = true;
  if (contexts.length === 0) return out;
  const map = resolveCatalogPartsMap(catalog);
  if (!map) {
    out.errors.push(issue('invalid-catalog', 'catalog 缺少可用的 parts 表，无法校验 contexts'));
    return out;
  }
  if (contexts.length > GLOBAL_POSITION_LIMITS.maxContexts) {
    out.errors.push(issue('contexts-budget-exceeded',
      `contexts 数量超出上限 ${GLOBAL_POSITION_LIMITS.maxContexts}（收到 ${contexts.length}），fail closed`));
    return out;
  }
  const sink = createIssueSink();
  let prep;
  try {
    prep = prepareContexts(model, catalog, map, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  } catch {
    out.errors.push(issue('context-provenance-failed', 'contexts 固定相机/配准来源校验异常，fail closed'));
    return out;
  }
  if (sink.errors.length) {
    for (const e of sink.errors.slice(0, 8)) {
      out.errors.push(issue(e.code || 'context-provenance-failed', e.msg || 'contexts 来源校验失败', e.partId ? { partId: e.partId } : {}));
    }
    return out;
  }
  out.prepared = prep.prepared;
  out.usable = prep.prepared.filter((c) => c.usable === true && c.baselineFrame && c.baseRaster && c.warpStep);
  out.groups = Number.isInteger(prep.independentViewGroups) ? prep.independentViewGroups : 0;
  return out;
}

/* ───────────────────────── candidate pose constructors ───────────────────────── */

/** World-space integer-grid shift of one instance. Geometry only: the evaluator proves contact. */
function translateAfter(part, delta) {
  const after = clone(part);
  after.at = [r6(part.at[0] + delta[0]), r6(part.at[1] + delta[1]), r6(part.at[2] + delta[2])];
  if (Array.isArray(part.rootAt)) after.rootAt = after.at.slice();
  return after;
}

/**
 * Snap declaration for a re-clutched anchor. rot/up/along hints are carried
 * over only when the child posture is unchanged; under any re-orientation the
 * declaration must not resurrect stale hints (recompute would then solve the
 * child back to the old posture).
 *
 * @param {object} baselineSnap existing snap declaration of the instance
 * @param {object} beforePose { rot, up } of the untouched baseline instance
 * @param {object} afterPose { rot, up } of the candidate
 */
function snapDeclaration(parentId, studIdx, recIdx, under, afterPose, baselineSnap, beforePose) {
  const out = { on: parentId, stud: studIdx, receptor: recIdx };
  if (under) out.under = true;
  const postureUnchanged = Boolean(beforePose)
    && (beforePose.rot ?? 0) === (afterPose?.rot ?? 0)
    && (beforePose.up || '+y') === (afterPose?.up || '+y');
  const sameAnchor = isObj(baselineSnap) && baselineSnap.on === parentId
    && baselineSnap.stud === studIdx && baselineSnap.receptor === recIdx
    && Boolean(baselineSnap.under) === under;
  if (isObj(baselineSnap) && postureUnchanged) {
    if (Object.hasOwn(baselineSnap, 'along') && sameAnchor) out.along = baselineSnap.along;
    if (Object.hasOwn(baselineSnap, 'rot')) out.rot = baselineSnap.rot;
    if (Object.hasOwn(baselineSnap, 'up')) out.up = baselineSnap.up;
  }
  return normalizeSnapRecord(out);
}

/**
 * Re-bind a moved instance's snap declaration to the anchor it now physically
 * occupies. A translation or rotation changes which parent endpoint is
 * opposite the child receptor (or which child receptor is opposite the parent
 * stud) at the new pose; the declaration must name the real anchor, never a
 * stale index. The returned pose is only a candidate: strict evaluation still
 * proves the anchor index and the real clutch with `partsConnected`.
 */
function rebindSnapDeclaration(after, parent, parentDef, pConn, candDef) {
  if (!candDef || !Array.isArray(after.at)) return null;
  let cConn;
  try { cConn = partConnectors(after, candDef); } catch { return null; }
  const snap = normalizeSnapRecord(after.snap);
  const under = snap?.under === true;
  const parentAnchors = (under ? pConn.receptors : pConn.studs) || [];
  const childAnchors = (under ? cConn.studs : cConn.receptors) || [];
  let best = null;
  for (const pa of parentAnchors) {
    for (const ca of childAnchors) {
      const hit = anchorProximity(pa, ca, under);
      if (!hit) continue;
      if (!best || hit.distance < best.distance
        || (hit.distance === best.distance && (pa.index < best.parent.index
          || (pa.index === best.parent.index && ca.index < best.child.index)))) {
        best = { parent: pa, child: ca, distance: hit.distance };
      }
    }
  }
  if (!best) return null;
  const out = clone(after);
  out.snap = snapDeclaration(parent.id, best.parent.index, best.child.index, under,
    { rot: out.rot, up: out.up }, isObj(after.snap) ? after.snap : undefined,
    { rot: after.rot ?? 0, up: after.up || '+y' });
  return out;
}

/**
 * Real-connector proximity check for one anchor pair: the pair kinds must
 * match and the metric offset must be inside the connector tolerance. This
 * ONLY prunes which declaration to write; the evaluator proves the clutch.
 */
function anchorProximity(parentAnchor, childAnchor, under) {
  if (!parentAnchor || !childAnchor) return null;
  const stud = under ? childAnchor : parentAnchor;
  const rec = under ? parentAnchor : childAnchor;
  if (!pairKindAllowed(stud, rec)) return null;
  const dx = parentAnchor.pos[0] - childAnchor.pos[0];
  const dy = parentAnchor.pos[1] - childAnchor.pos[1];
  const dz = parentAnchor.pos[2] - childAnchor.pos[2];
  if (Math.abs(dx) > 0.08 + 1e-9 || Math.abs(dy) > 0.20 + 1e-9 || Math.abs(dz) > 0.08 + 1e-9) return null;
  return { distance: Math.hypot(dx, dy * PLATE, dz) };
}

/* ───────────────────────── tiny geometry helpers ───────────────────────── */

/**
 * Kind-family gate: which connector pairs may be attempted at all. This only
 * prunes probes; the physical verdict is always `snapPart` +
 * `connectorPairMatches` + the strict evaluator, never this table.
 */
function pairKindAllowed(stud, rec) {
  const s = stud?.kind || '';
  const r = rec?.kind || '';
  if (STUD_KINDS.has(s) && r === 'antistud') return true;
  if (s === 'ball' && r === 'socket') return true;
  if (s === 'bar' && r === 'clip') return true;
  if (s === 'pin' && (r === 'hole' || r === 'axle')) return true;
  if (s === 'minifig' && r === 'minifig') return true;
  if (s === 'top' && r === 'minifig') return true;
  if (s === 'rim' && r === 'tyre') return true;
  return false;
}

const isAxialKind = (r) => Boolean(r && AXIAL_KINDS.has(r.kind));

/**
 * Same-footprint family alternative: the bounded design family that
 * `candidatePartNumbers` already enumerates (brick↔plate, flat↔slope,
 * same-size variants). Never an arbitrary design — a wrong part that can be
 * re-clutched at the same footprint is exactly the family the enumerator
 * considers, and physical evaluation still proves every candidate.
 */
function isFamilyAlternative(catalog, beforePart, afterPart, afterDef) {
  if (beforePart === afterPart) return true;
  const beforeDef = getDef(catalog, beforePart);
  if (!beforeDef || !afterDef) return false;
  const bs = Array.isArray(beforeDef.size) ? beforeDef.size : null;
  const as = Array.isArray(afterDef.size) ? afterDef.size : null;
  if (!bs || !as || bs.length !== 2 || as.length !== 2) return false;
  if (bs[0] !== as[0] || bs[1] !== as[1]) return false;
  // Same footprint is required; the kind class may differ only within the
  // flat family (brick/plate/tile/slope variants) that candidatePartNumbers
  // enumerates as a geometric family. Never a hinge/wheel/door/technic jump.
  return familyClass(beforeDef.kind) === familyClass(afterDef.kind);
}

const FLAT_FAMILY = new Set(['brick', 'plate', 'tile', 'corner', 'round', 'cheese', 'ridge', 'jumper']);
const SLOPE_FAMILY = new Set(['slope', 'cslope', 'islope', 'wedge', 'arch', 'dish', 'cone', 'dome']);
function familyClass(kind) {
  if (FLAT_FAMILY.has(kind)) return 'flat';
  if (SLOPE_FAMILY.has(kind)) return 'slope';
  if (kind === 'snot' || kind === 'bracket') return 'snot';
  return kind || '?';
}

/* ───────────────────────── main entry point ───────────────────────── */

/**
 * Enumerate bounded, deterministic global position candidates.
 *
 * @param {object} model read-only model (never mutated)
 * @param {object} catalog merged catalog `{ parts, colors }`
 * @param {Array|undefined} contexts registered fixed-camera contexts or omitted
 * @param {object} [options]
 *   - maxCandidates?   integer 1..240 (default 64)
 *   - maxChanges?      integer 1..3   (default 3)
 *   - maxInstances?    integer 1..64  (default 24)
 *   - maxProbes?       integer 1..20000 (default 4000)
 *   - photoEvidence?   boolean (default true) — measure fixed-camera outline residual
 *   - evidencePolicy?  'default' | 'complete' (default 'default') — opt-in evidence
 *                      planning; see EVIDENCE_POLICIES. 'default' is the Phase 51
 *                      behaviour unchanged.
 *   - fieldConstraints? passed through to the field guard; active constraints are refused
 * @returns {object} deterministic report shell
 */
export function enumerateGlobalPositionCandidates(model, catalog, contexts, options = {}) {
  const errors = [];
  const warnings = [];
  const reasons = [];
  const blocked = [];
  const blockedSeen = new Set();
  const budget = {
    maxCandidates: GLOBAL_POSITION_LIMITS.maxCandidates,
    maxChanges: GLOBAL_POSITION_LIMITS.maxChanges,
    maxInstances: GLOBAL_POSITION_LIMITS.maxInstances,
    maxProbes: GLOBAL_POSITION_LIMITS.maxProbes,
    maxPhotoRasters: GLOBAL_POSITION_LIMITS.maxPhotoRasters,
  };
  const stats = {
    format: GLOBAL_POSITION_CANDIDATES_FORMAT,
    budget,
    instances: { total: 0, eligible: 0, locked: 0, skipped: 0 },
    probes: {
      generated: 0, limit: 0,
      prefiltered: {
        deduped: 0, unchanged: 0, unsupported: 0, collision: 0, disconnected: 0,
        locked: 0, noPhysicalChange: 0, invalidCoords: 0, probeBudget: 0,
      },
    },
    trials: { evaluated: 0, feasible: 0, rejected: 0, rejectedByCode: {} },
    views: { registered: 0, usable: 0, rasters: 0, rasterCap: GLOBAL_POSITION_LIMITS.maxPhotoRasters, truncated: false },
    evidence: { fromViews: false, groups: 0, supportedGroups: 0, policy: 'default', incomplete: false },
    byKind: { translate: 0, rotate: 0, resnap: 0 },
    reasons,
    truncated: false,
  };
  const block = (entry) => {
    if (!isObj(entry) || typeof entry.code !== 'string') return;
    const key = JSON.stringify([entry.code, entry.partId || '', entry.msg || '', entry.omitted ?? null]);
    if (blockedSeen.has(key)) return;
    blockedSeen.add(key);
    if (blocked.length < GLOBAL_POSITION_LIMITS.maxBlocked) blocked.push(entry);
  };
  const finish = (hypotheses = [], decision = 'insufficient') => {
    stats.reasons = [...new Set(reasons)].sort(byString).slice(0, GLOBAL_POSITION_LIMITS.maxReasons);
    stats.byKind = { translate: 0, rotate: 0, resnap: 0 };
    for (const h of hypotheses) if (stats.byKind[h.kind] !== undefined) stats.byKind[h.kind] += 1;
    // `rows` exposes the conservative blocks (locks / collisions / disconnects /
    // snap-evidence gaps / truncation) as compact disclosure rows, never a
    // verdict and never raw geometry.
    const rows = blocked.slice().sort((x, y) => byString(x.code, y.code)
      || byString(x.partId || '', y.partId || '') || byString(x.msg || '', y.msg || ''));
    return {
      format: GLOBAL_POSITION_CANDIDATES_FORMAT,
      ok: errors.length === 0,
      errors,
      warnings,
      truncated: stats.truncated === true,
      decision,
      bestId: null,
      hypotheses,
      rows,
      stats,
      limitations: LIMITATIONS,
      identityAccepted: false,
      applied: 0,
    };
  };

  /* ── input protocol (fail-closed) ── */
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(issue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('invalid-catalog', 'catalog 必须是含合并 parts 表的对象'));
    return finish();
  }
  if (!isObj(options)) {
    errors.push(issue('invalid-options', 'options 必须是对象或省略'));
    return finish();
  }
  const intOpt = (name, fallback, min, max) => {
    if (options[name] === undefined) return fallback;
    if (!Number.isInteger(options[name]) || options[name] < min || options[name] > max) {
      errors.push(issue(`invalid-${name.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`,
        `options.${name} 必须是 ${min}..${max} 的整数；fail closed`));
      return null;
    }
    return options[name];
  };
  budget.maxCandidates = intOpt('maxCandidates', GLOBAL_POSITION_LIMITS.maxCandidates, 1, 240);
  budget.maxChanges = intOpt('maxChanges', GLOBAL_POSITION_LIMITS.maxChanges, 1, 3);
  budget.maxInstances = intOpt('maxInstances', GLOBAL_POSITION_LIMITS.maxInstances, 1, 64);
  budget.maxProbes = intOpt('maxProbes', GLOBAL_POSITION_LIMITS.maxProbes, 1, 20000);
  if (errors.length) return finish();
  const photoEvidence = options.photoEvidence === undefined ? true : options.photoEvidence;
  if (typeof photoEvidence !== 'boolean') {
    errors.push(issue('invalid-photo-evidence', 'options.photoEvidence 必须是布尔值'));
    return finish();
  }
  const evidencePolicy = options.evidencePolicy === undefined ? 'default' : options.evidencePolicy;
  if (typeof evidencePolicy !== 'string' || !EVIDENCE_POLICIES.includes(evidencePolicy)) {
    errors.push(issue('invalid-evidence-policy',
      `options.evidencePolicy 只能是 ${EVIDENCE_POLICIES.join(' / ')}；fail closed`));
    return finish();
  }
  stats.evidence.policy = evidencePolicy;
  const maxChanges = budget.maxChanges;
  stats.probes.limit = budget.maxProbes;

  /* ── contexts: validate provenance, never refit ── */
  const ctx = prepareViewContexts(model, catalog, contexts);
  for (const e of ctx.errors) errors.push(e);
  if (errors.length) return finish();
  stats.views.registered = ctx.prepared.length;

  /* ── field guard: active constraints cannot be verified for pose edits ── */
  const guardOptions = {};
  for (const key of ['fieldConstraints', 'observations', 'modelSha256']) {
    if (Object.prototype.hasOwnProperty.call(options, key)) guardOptions[key] = options[key];
  }
  const fieldGuard = createFieldGuard(model, catalog, guardOptions);
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings || []) warnings.push(w);
    if (!fieldGuard.ok || fieldGuard.bailed) {
      for (const e of fieldGuard.errors || []) errors.push(e);
      if (!errors.length) errors.push(issue('field-constraints-invalid', '字段约束声明无效，fail closed'));
      return finish();
    }
    errors.push(issue('field-constraints-unsupported',
      'global-position-candidates 不接受 options.fieldConstraints：位置候选无法由字段增量守卫独立核验，fail closed'));
    return finish();
  }

  /* ── structured locks: strict for this engine (no auto exception) ── */
  const lockResult = collectHypothesisLocks(model, undefined, options.observations);
  if (!lockResult.ok) {
    for (const e of lockResult.errors) errors.push(e);
    return finish();
  }
  const locks = lockResult.locked;

  /* ── baseline strict validation + context ── */
  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(issue('baseline-validation-failed', `基线严格校验异常：${e?.message || String(e)}`));
    return finish();
  }
  if (!baselineReport.ok) {
    const codes = [...new Set((baselineReport.errors || []).map((x) => x.code))].sort(byString);
    errors.push(issue('baseline-invalid', `基线模型未通过严格校验（${codes.slice(0, 6).join(', ')}），fail closed`));
    reasons.push('baseline-invalid');
    return finish();
  }
  const baselineContext = collectBaselineContext(model, catalog);
  if (baselineContext.recompError) {
    errors.push(issue('baseline-recompute-failed', `基线装配重算失败：${baselineContext.recompError}`));
    return finish();
  }
  if (baselineContext.failures.size > 0) {
    const bad = [...baselineContext.failures.keys()].sort(byString);
    errors.push(issue('baseline-geometry-failed', `基线实例几何/连接器无效（${bad.slice(0, 6).join(', ')}），fail closed`));
    return finish();
  }

  const parts = model.parts.filter((p) => isObj(p) && typeof p.id === 'string' && p.id && getDef(catalog, p.part));
  const byId = new Map(parts.map((p) => [p.id, p]));
  stats.instances.total = parts.length;

  /* ── instance eligibility: existing, rigid geometry, unlocked ── */
  const eligible = [];
  for (const p of parts) {
    const def = getDef(catalog, p.part);
    if (!def || !hypothesisGeometrySupported(p, def)) { stats.instances.skipped += 1; continue; }
    if (locks.has(p.id)) {
      stats.instances.locked += 1;
      block(issue('locked-instance', `${p.id} 被锁定（${locks.get(p.id) || 'lock'}），不生成位置候选`, { partId: p.id }));
      continue;
    }
    if (!isObj(p.snap) || typeof p.snap.on !== 'string' || !p.snap.on) {
      block(issue('no-snap-evidence', `${p.id} 没有现有 snap 声明，无法在保持真实扣合的前提下重挂，跳过`, { partId: p.id }));
      stats.instances.skipped += 1;
      continue;
    }
    const parent = byId.get(p.snap.on);
    if (!parent) {
      block(issue('snap-parent-missing', `${p.id} 的 snap 父件 ${p.snap.on} 不存在或在模型中无可用几何`, { partId: p.id }));
      stats.instances.skipped += 1;
      continue;
    }
    if (locks.has(parent.id)) {
      block(issue('frozen-parent', `${p.id} 的 snap 父件 ${parent.id} 被锁定（${locks.get(parent.id)}），子件端点变化会改变其接触，跳过`, { partId: p.id }));
      stats.instances.skipped += 1;
      continue;
    }
    if (Array.isArray(p.rootAt) && Array.isArray(p.at) && p.rootAt.some((v, i) => v !== p.at[i])) {
      block(issue('root-offset-frozen', `${p.id} 的 rootAt 与 at 不一致（固定根偏移），视为锁定`, { partId: p.id }));
      stats.instances.skipped += 1;
      continue;
    }
    if (p.subassembly || p.mount || p.subassemblyAnchor) {
      block(issue('instance-not-free', `${p.id} 是子组件/挂装实例，位置候选不适用`, { partId: p.id }));
      stats.instances.skipped += 1;
      continue;
    }
    eligible.push(p);
  }
  eligible.sort((a, b) => byString(a.id, b.id));
  if (eligible.length > budget.maxInstances) {
    const omitted = eligible.length - budget.maxInstances;
    stats.truncated = true;
    reasons.push('instances-truncated');
    block(issue('instances-truncated', `可枚举实例 ${eligible.length} 超过 maxInstances=${budget.maxInstances}，${omitted} 个实例未参与`, { omitted }));
  }
  const instanceSlice = eligible.slice(0, budget.maxInstances);
  stats.instances.eligible = eligible.length;
  if (instanceSlice.length === 0) {
    reasons.push('no-eligible-instances');
    return finish();
  }

  /* ── probe budget + raw candidate staging ── */
  let probesUsed = 0;
  let probeLimitHit = false;
  const rawSeen = new Set();
  const rawCandidates = [];
  /**
   * Validate one generated pose against the hard preconditions the evaluator
   * enforces anyway (field hygiene, geometry support, physical non-no-op,
   * dedupe, probe budget) and stage it for strict evaluation.
   */
  const probe = (kind, partId, after, subkind) => {
    if (probesUsed >= budget.maxProbes) {
      probeLimitHit = true;
      stats.probes.prefiltered.probeBudget += 1;
      return false;
    }
    probesUsed += 1;
    stats.probes.generated += 1;
    const before = byId.get(partId);
    if (!before || !isObj(after)) { stats.probes.prefiltered.unsupported += 1; return false; }
    let changedPart = false;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (stableValueKey(before[key]) === stableValueKey(after[key])) continue;
      if (!ALLOWED_CHANGE_KEYS.has(key)) { stats.probes.prefiltered.unsupported += 1; return false; }
      if (key === 'part') changedPart = true;
    }
    const afterDef = getDef(catalog, after.part);
    if (!afterDef || !hypothesisGeometrySupported(after, afterDef)) { stats.probes.prefiltered.unsupported += 1; return false; }
    if (changedPart) {
      if (!isFamilyAlternative(catalog, before.part, after.part, afterDef)) { stats.probes.prefiltered.unsupported += 1; return false; }
      let cand;
      try { cand = partConnectors(after, afterDef); } catch { cand = null; }
      if (!cand) { stats.probes.prefiltered.unsupported += 1; return false; }
    }
    if (!Array.isArray(after.at) || after.at.length !== 3 || !after.at.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      stats.probes.prefiltered.invalidCoords += 1;
      return false;
    }
    if (physicalPoseStateKey(before, catalog, model) === physicalPoseStateKey(after, catalog, model)) {
      stats.probes.prefiltered.noPhysicalChange += 1;
      return false;
    }
    const key = `${partId}|${stableValueKey(after)}`;
    if (rawSeen.has(key)) { stats.probes.prefiltered.deduped += 1; return false; }
    rawSeen.add(key);
    rawCandidates.push({ partId, after: clone(after), kind, subkind: subkind || null });
    return true;
  };

  /* ── per-instance candidate generation ── */
  const connCache = new Map();
  const defConn = (partNo, def) => {
    if (connCache.has(partNo)) return connCache.get(partNo);
    let conn;
    try { conn = partConnectors({ id: '_probe', part: partNo, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, def); } catch { conn = { studs: [], receptors: [] }; }
    connCache.set(partNo, conn);
    return conn;
  };

  for (const p of instanceSlice) {
    const def = getDef(catalog, p.part);
    const parent = byId.get(p.snap.on);
    const parentDef = getDef(catalog, parent.part);
    if (!def || !parentDef) continue;
    let pConn;
    try { pConn = partConnectors(parent, parentDef); } catch { pConn = null; }
    if (!pConn) {
      block(issue('parent-connector-failed', `${p.id} 的父件 ${parent.id} 连接器构造失败，跳过`, { partId: p.id }));
      continue;
    }
    const baselineSnap = normalizeSnapRecord(p.snap);
    const under = baselineSnap?.under === true;
    const childBaseConn = defConn(p.part, def);

    // (1) in-place rotation: snap the re-oriented instance back onto its real
    //     parent anchor (same anchor pair, new posture) — "same position,
    //     different posture" over the real connector grid.
    for (const up of UPS) {
      for (const rot of ROTS) {
        if ((p.rot ?? 0) === rot && (p.up || '+y') === up) continue;
        const rotated = clone(p);
        rotated.rot = rot;
        rotated.up = up;
        const rebound = rebindSnapDeclaration(rotated, parent, parentDef, pConn, def);
        if (rebound) probe('rotate', p.id, rebound, `orientation:${up}/${rot}`);
      }
    }

    // (2) world-grid translation ±1..3 (stud grid; quarter-plate layer steps)
    const span = GLOBAL_POSITION_LIMITS.maxTranslationsPerAxis;
    for (let d = 1; d <= span; d += 1) {
      for (const axis of [0, 1, 2]) {
        const step = axis === 1 ? PLATE : 1;
        for (const sign of [-1, 1]) {
          const delta = [0, 0, 0];
          delta[axis] = sign * d * step;
          // A shifted instance must re-declare the anchor it still occupies;
          // the evaluator then proves that anchor index is a real clutch.
          const shifted = translateAfter(p, delta);
          const rebound = rebindSnapDeclaration(shifted, parent, parentDef, pConn, def);
          if (rebound) probe('translate', p.id, rebound, `shift:${axis === 0 ? 'x' : axis === 1 ? 'y' : 'z'}${sign > 0 ? '+' : '-'}${d}`);
        }
      }
    }

    // (3) resnap over real connectors: same part number and bounded family
    const designs = candidatePartNumbers(catalog, p, def, null, null, {
      maxPartNumbers: GLOBAL_POSITION_LIMITS.maxFamilyAlternatives + 1,
      maxOptionsPerTarget: 0, maxParentAnchors: 0, maxPosesPerDesign: 0, perKindCap: 99,
    });
    const familyParts = [p.part];
    for (const d of designs) {
      if (d.part === p.part) continue;
      if (familyParts.length > GLOBAL_POSITION_LIMITS.maxFamilyAlternatives) break;
      familyParts.push(d.part);
    }

    let snapProbes = 0;
    for (const candPart of familyParts) {
      const candDef = getDef(catalog, candPart);
      if (!candDef || !hypothesisGeometrySupported({ ...p, part: candPart }, candDef)) continue;
      const changedPart = candPart !== p.part;
      if (changedPart && !isFamilyAlternative(catalog, p.part, candPart, candDef)) continue;
      const parentAnchors = (under ? pConn.receptors : pConn.studs) || [];
      const childConnHere = candPart === p.part ? childBaseConn : defConn(candPart, candDef);
      const childAnchors = (under ? childConnHere.studs : childConnHere.receptors) || [];
      // Bounded, deterministic anchor budget: declared anchor first, then index order.
      const orderedParent = parentAnchors
        .map((a) => ({ a, rank: (isObj(p.snap) && p.snap.stud === a.index) ? -1 : a.index }))
        .sort((x, y) => x.rank - y.rank || x.a.index - y.a.index)
        .slice(0, GLOBAL_POSITION_LIMITS.maxResnapParents);
      for (const entry of orderedParent) {
        const pAnchor = entry.a;
        for (const cAnchor of childAnchors) {
          if (!pairKindAllowed(under ? cAnchor : pAnchor, under ? pAnchor : cAnchor)) continue;
          const orientation = resolveSnapOrientation(p, candPart, candDef, pAnchor, cAnchor, under);
          if (!orientation) continue;
          let snapped;
          try {
            snapped = snapPart(
              parent, parentDef, pAnchor.index,
              { id: p.id, part: candPart, rot: orientation.rot, up: orientation.up, ...(p.connectorFrame !== undefined ? { connectorFrame: p.connectorFrame } : {}) },
              candDef, cAnchor.index, { under }
            );
          } catch { continue; }
          snapProbes += 1;
          if (snapProbes > GLOBAL_POSITION_LIMITS.maxResnapParents * GLOBAL_POSITION_LIMITS.maxResnapOrientationsPerAnchor) break;
          if (!Array.isArray(snapped?.at)) continue;
          const after = clone(p);
          after.part = candPart;
          after.at = snapped.at.map(r6);
          after.rot = snapped.rot;
          after.up = snapped.up;
          if (Number.isInteger(snapped.snot)) after.snot = snapped.snot;
          const dec = snapDeclaration(parent.id, pAnchor.index, cAnchor.index, under,
            { rot: snapped.rot, up: snapped.up }, isObj(p.snap) ? p.snap : undefined,
            { rot: p.rot ?? 0, up: p.up || '+y' });
          if (dec) after.snap = dec;
          if (Array.isArray(p.rootAt)) after.rootAt = after.at.slice();
          probe('resnap', p.id, after, `${under ? 'under' : 'over'}:${changedPart ? 'alternative-part' : 'same-part'}`);
        }
      }
    }

    // (4) near-gap snaps for the non-stud connector families (ball/socket,
    //     bar/clip, pin/hole/axle): real partConnectors positions, no grid.
    const nonGrid = [];
    for (const s of (under ? pConn.receptors : pConn.studs) || []) {
      for (const r of (under ? childBaseConn.studs : childBaseConn.receptors) || []) {
        if (!pairKindAllowed(under ? r : s, under ? s : r)) continue;
        // A stud-grid pair is already covered by the real snapPart enumeration.
        if (s.kind === 'antistud' && STUD_KINDS.has(r.kind)) continue;
        if (!isAxialKind(r) && !isAxialKind(s) && r.kind !== 'clip' && s.kind !== 'clip') continue;
        nonGrid.push({ s, r });
      }
    }
    if (nonGrid.length) {
      const gaps = collectNearGaps(p, def, under, nonGrid);
      for (const gap of gaps.slice(0, GLOBAL_POSITION_LIMITS.maxNearGapPairs)) {
        const after = clone(p);
        after.at = gap.at.map(r6);
        after.rot = gap.rot;
        after.up = gap.up;
        after.snap = normalizeSnapRecord({
          on: parent.id, stud: gap.parentAnchor, receptor: gap.childAnchor, ...(gap.under ? { under: true } : {}),
        });
        if (Array.isArray(p.rootAt)) after.rootAt = after.at.slice();
        probe('resnap', p.id, after, `near-gap:${gap.under ? 'under' : 'over'}`);
      }
    }
  }

  if (probeLimitHit) {
    stats.truncated = true;
    reasons.push('probe-budget-exhausted');
    block(issue('probe-budget-exhausted', `枚举探测预算 maxProbes=${budget.maxProbes} 已用尽，其余位置候选未生成`));
  }
  if (!rawCandidates.length) {
    reasons.push('no-feasible-candidates');
    return finish();
  }

  /* ── fixed-camera outline residual (optional, deterministic, bounded) ── */
  const views = photoEvidence ? prepareResidualViews(ctx) : [];
  stats.views.usable = views.length;
  stats.evidence.fromViews = views.length > 0;
  const rasterCap = budget.maxPhotoRasters;
  let rastersUsed = 0;

  /* ── strict evaluation + hard invariants (residual measured below) ── */
  const feasible = [];
  const rejectedByCode = {};
  for (const cand of rawCandidates) {
    const changes = [{ partId: cand.partId, after: cand.after }];
    if (changes.length > maxChanges) continue; // 1..maxChanges is honoured structurally
    let verdict;
    try {
      verdict = evaluateHypothesis({
        model, catalog, baselineReport, baselineContext, changes, locks, fieldGuard,
      });
    } catch (e) {
      verdict = { ok: false, code: 'candidate-evaluation-failed', msg: `候选评估异常：${e?.message || String(e)}`, partId: cand.partId };
    }
    stats.trials.evaluated += 1;
    if (verdict.ok !== true) {
      stats.trials.rejected += 1;
      const code = typeof verdict.code === 'string' && verdict.code ? verdict.code : 'candidate-rejected';
      rejectedByCode[code] = (rejectedByCode[code] || 0) + 1;
      block(issue(code, typeof verdict.msg === 'string' && verdict.msg ? verdict.msg : `候选 ${cand.partId} 未通过严格物理评估`,
        { partId: verdict.partId || cand.partId }));
      continue;
    }
    // The evaluator already enforced no-op, collision, endpoint stability,
    // strict report deltas and recompute fixed point. Confirm one real contact.
    const witness = candidateContactWitness(model, catalog, cand.partId, cand.after);
    if (!witness.ok) {
      stats.trials.rejected += 1;
      rejectedByCode[witness.code] = (rejectedByCode[witness.code] || 0) + 1;
      block(issue(witness.code, witness.msg, { partId: cand.partId }));
      continue;
    }
    feasible.push({
      partId: cand.partId,
      before: byId.get(cand.partId),
      after: cand.after,
      kind: cand.kind,
      subkind: cand.subkind,
      connectionWitness: witness.summary,
    });
  }
  stats.trials.rejectedByCode = Object.fromEntries(Object.entries(rejectedByCode).sort(([a], [b]) => byString(a, b)));
  stats.trials.feasible = feasible.length;
  if (feasible.length === 0) {
    reasons.push('no-feasible-candidates');
    return finish();
  }

  /* ── fixed-camera outline residual: default (Phase 51) or opt-in complete ── */
  const EMPTY_RESIDUAL = Object.freeze({ used: false, groups: [], byGroup: {}, conflict: false, omittedViews: 0, capped: false, rasters: 0, strength: 0 });
  const evaluated = [];
  if (evidencePolicy === 'complete') {
    for (const entry of measureCompleteEvidence(feasible, {
      model, catalog, views, rasterCap,
      stats, reasons,
    })) evaluated.push(entry);
  } else {
    for (const entry of feasible) {
      const residual = (views.length && rastersUsed < rasterCap)
        ? measureOutlineResidual(model, catalog, entry.partId, entry.after, views, rastersUsed, rasterCap)
        : EMPTY_RESIDUAL;
      if (residual.used) rastersUsed += residual.rasters || 0;
      if (residual.capped) stats.views.truncated = true;
      const tier = residualTier(residual.groups.length, residual);
      evaluated.push({ ...entry, residual, tier, score: candidateScore(entry.kind, tier, residual) });
    }
    stats.views.rasters = rastersUsed;
  }

  /* ── deterministic ordering + bounded, fair selection ── */
  const ordered = evaluated.slice().sort(compareEvaluated);
  const selected = selectCandidates(ordered, budget.maxCandidates);
  if (ordered.length > selected.length) {
    stats.truncated = true;
    reasons.push('candidate-budget-exhausted');
    block(issue('candidate-budget-exhausted',
      `maxCandidates=${budget.maxCandidates} 已用尽，${ordered.length - selected.length} 个通过严格评估的候选未输出`,
      { omitted: ordered.length - selected.length }));
  }
  if (stats.views.truncated) reasons.push('photo-raster-budget-exhausted');

  /* ── assemble hypotheses (full shell requirements) ── */
  const hypotheses = [];
  const seenPhysical = new Set();
  for (const entry of selected) {
    const partId = entry.partId;
    const after = entry.after;
    const physicalKey = stableValueKey({ id: partId, after });
    if (seenPhysical.has(physicalKey)) continue;
    seenPhysical.add(physicalKey);
    const before = byId.get(partId);
    const positionDelta = computePositionDelta(before, after);
    const connectionEdges = buildConnectionEdges(model, catalog, partId, after);
    hypotheses.push({
      id: hypothesisIdentity(partId, after),
      kind: entry.kind,
      subkind: entry.subkind,
      changes: [{ partId, after }],
      changedParts: [partId],
      connectionEdges,
      positionDelta,
      positionEvidence: {
        kind: entry.kind,
        subkind: entry.subkind,
        tier: entry.tier,
        score: entry.score,
        views: entry.residual,
      },
      connectorEvidence: {
        contactWitness: entry.connectionWitness,
        connectionEdges,
        hasRealContact: true,
      },
      valid: true,
      replayable: true,
      source: 'existing-instance',
    });
  }
  stats.byKind = { translate: 0, rotate: 0, resnap: 0 };
  for (const h of hypotheses) stats.byKind[h.kind] += 1;

  if (!hypotheses.length) {
    reasons.push('no-feasible-candidates');
    return finish();
  }
  const decision = decideOutcome(hypotheses, ctx, reasons, stats);
  return finish(hypotheses, decision);
}

/* ───────────────────────── connector helpers ───────────────────────── */

/**
 * Orientation search for one (parent anchor, child anchor, part) triple. The
 * candidate orientation must let the real `snapPart` prove the clutch; try
 * the baseline orientation first, then the discrete cube.
 */
function resolveSnapOrientation(baseline, candPart, candDef, pAnchor, cAnchor, under) {
  const baseUp = baseline.up || '+y';
  const baseRot = baseline.rot || 0;
  const ups = [...new Set([baseUp, ...(pAnchor.dir ? [pAnchor.dir] : []), ...UPS])].filter((u) => UPS.includes(u));
  const rots = [...new Set([baseRot, 0, 90, 180, 270])].filter((r) => ROTS.includes(r));
  const dir = under ? cAnchor.dir : pAnchor.dir;
  for (const up of ups) {
    for (const rot of rots) {
      let conn;
      try {
        conn = partConnectors({ id: baseline.id, part: candPart, at: [0, 0, 0], rot, up, snot: 0, ...(baseline.connectorFrame !== undefined ? { connectorFrame: baseline.connectorFrame } : {}) }, candDef);
      } catch { continue; }
      const c = under ? conn.studs[cAnchor.index] : conn.receptors[cAnchor.index];
      if (!c) continue;
      if (!pairKindAllowed(under ? c : pAnchor, under ? pAnchor : c)) continue;
      if ((STUD_KINDS.has(c.kind) || c.kind === 'antistud') && c.dir !== dir) continue;
      return { rot, up };
    }
  }
  return null;
}

/**
 * Collect real non-grid contact gaps (pin/hole/axle, bar/clip, ball/socket)
 * between parent and child, expressed as the child `at` that would align the
 * connector pair. Bounded and deterministic.
 */
function collectNearGaps(baseline, baselineDef, under, nonGrid) {
  const out = [];
  const baseRot = baseline.rot || 0;
  const baseUp = baseline.up || '+y';
  for (const { s, r } of nonGrid) {
    // A stud-grid pair is already covered by the real snapPart enumeration.
    if (STUD_KINDS.has(s.kind) && r.kind === 'antistud') continue;
    for (const up of [...new Set([baseUp, ...UPS])]) {
      for (const rot of [...new Set([baseRot, 0, 90, 180, 270])]) {
        let conn;
        try {
          conn = partConnectors({ id: baseline.id, part: baseline.part, at: [0, 0, 0], rot, up, snot: 0, ...(baseline.connectorFrame !== undefined ? { connectorFrame: baseline.connectorFrame } : {}) }, baselineDef);
        } catch { continue; }
        if (!conn) continue;
        const rNow = under ? conn.studs[r.index] : conn.receptors[r.index];
        if (!rNow) continue;
        if (isAxialKind(rNow) || isAxialKind(s)) {
          if (!rNow.axis || !s.axis || rNow.axis !== s.axis) continue;
        }
        if ((s.kind === 'clip' && rNow.kind === 'bar') || (s.kind === 'bar' && rNow.kind === 'clip')) {
          if (!s.axis || !rNow.axis || s.axis !== rNow.axis) continue;
        }
        const dx = s.pos[0] - rNow.pos[0];
        const dy = s.pos[1] - rNow.pos[1];
        const dz = s.pos[2] - rNow.pos[2];
        out.push({
          at: [baseline.at[0] + dx, baseline.at[1] + dy, baseline.at[2] + dz],
          rot, up,
          parentAnchor: s.index,
          childAnchor: r.index,
          under,
        });
      }
    }
  }
  out.sort((a, b) => byString(a.at.join(','), b.at.join(','))
    || a.rot - b.rot || byString(a.up, b.up)
    || a.parentAnchor - b.parentAnchor || a.childAnchor - b.childAnchor);
  const seen = new Set();
  const unique = [];
  for (const g of out) {
    const key = `${g.at.join(',')}|${g.rot}|${g.up}|${g.parentAnchor}|${g.childAnchor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(g);
  }
  return unique;
}

/**
 * Confirm the candidate instance still participates in at least one real
 * connector contact (not merely declared). Uses `partsConnected`, the same
 * predicate `snapIndexCheck` and the evaluator use.
 */
function candidateContactWitness(model, catalog, partId, after) {
  const def = getDef(catalog, after.part);
  let conn;
  try { conn = partConnectors(after, def); } catch { conn = null; }
  if (!conn) return { ok: false, code: 'candidate-connector-failed', msg: `${partId} 的候选连接器构造失败` };
  const contacts = [];
  for (const other of model.parts) {
    if (!isObj(other) || other.id === partId) continue;
    const oDef = getDef(catalog, other.part);
    if (!oDef) continue;
    let oConn;
    try { oConn = partConnectors(other, oDef); } catch { oConn = null; }
    if (!oConn) continue;
    let connected = false;
    try { connected = partsConnected(after, def, other, oDef, conn, oConn); } catch { connected = false; }
    if (connected) contacts.push(other.id);
  }
  contacts.sort(byString);
  if (!contacts.length) {
    return { ok: false, code: 'disconnected-candidate', msg: `${partId} 的候选与其余实例没有任何真实连接器接触（断连）` };
  }
  return { ok: true, summary: { contacts, count: contacts.length, connected: true } };
}

/** Compact connectionEdges summary for one candidate. */
function buildConnectionEdges(model, catalog, partId, after) {
  const def = getDef(catalog, after.part);
  let conn;
  try { conn = partConnectors(after, def); } catch { conn = null; }
  const edges = [];
  if (!conn) return edges;
  for (const other of model.parts) {
    if (!isObj(other) || other.id === partId) continue;
    const oDef = getDef(catalog, other.part);
    if (!oDef) continue;
    let oConn;
    try { oConn = partConnectors(other, oDef); } catch { oConn = null; }
    if (!oConn) continue;
    let connected = false;
    try { connected = partsConnected(after, def, other, oDef, conn, oConn); } catch { connected = false; }
    if (!connected) continue;
    edges.push({ a: partId, b: other.id, kind: 'connector', real: true });
  }
  edges.sort((x, y) => byString(x.a, y.a) || byString(x.b, y.b));
  return edges;
}

function computePositionDelta(before, after) {
  const a = Array.isArray(before?.at) ? before.at : [0, 0, 0];
  const b = Array.isArray(after?.at) ? after.at : [0, 0, 0];
  const dx = r6(b[0] - a[0]);
  const dy = r6(b[1] - a[1]);
  const dz = r6(b[2] - a[2]);
  const dist = Math.hypot(dx, dy * PLATE, dz);
  return {
    at: { before: [a[0], a[1], a[2]], after: [b[0], b[1], b[2]], delta: [dx, dy, dz], distanceStuds: r6(dist) },
    rot: { before: before?.rot ?? 0, after: after?.rot ?? 0 },
    up: { before: before?.up || '+y', after: after?.up || '+y' },
    part: { before: before?.part ?? null, after: after?.part ?? null },
    identityPreserving: before?.part === after?.part,
  };
}

/* ───────────────────────── residual evidence ───────────────────────── */

/**
 * Rebuild each usable view's residual classes from the already-validated
 * `prepareContexts` output. The baseline camera/frame is the registration's,
 * never refitted; the residual is photo-mask XOR baseline silhouette.
 */
function prepareResidualViews(ctx) {
  const out = [];
  for (const c of ctx.usable) {
    const { w, h } = c;
    const n = w * h;
    const photoMask = c.photoMask;
    const baseMask = c.baseMask;
    if (!photoMask || !baseMask || !c.baselineFrame || !c.warpStep) continue;
    const missing = new Uint8Array(n);
    const surplus = new Uint8Array(n);
    for (let p = 0; p < n; p += 1) {
      const pm = photoMask[p] === 1;
      const bm = baseMask[p] === 1;
      if (pm && !bm) missing[p] = 1;
      else if (!pm && bm) surplus[p] = 1;
    }
    out.push({
      ctx: c,
      w, h, n,
      missing, surplus,
      photoMask,
      baseOwners: c.baseOwners,
      baseMask,
      baseIds: c.baseIds,
      // The baseline projection left the fixed frame: a candidate raster would
      // then be EXPANDED and no longer share the baseline's photo-space
      // mapping, so the analytic owner-equivalence row would not be exact.
      baseRasterExceeded: c.baseRaster?.rasterBoundsExceeded === true,
      group: String(c.independenceGroup ?? 'none'),
      photoId: c.photoId,
      warpStep: c.warpStep,
      baselineFrame: c.baselineFrame,
    });
  }
  // Deterministic by geometry group, then photoId — never by traversal order.
  out.sort((a, b) => byString(a.group, b.group) || byString(a.photoId, b.photoId));
  return out;
}

/**
 * Fixed-camera outline residual of changing one instance's boxes. Rasterizes
 * the baseline without the instance and the candidate with it on the fixed
 * baseline frame, unprojects both into photo space via the registration warp,
 * and credits only pixels the candidate instance itself owns. Boxes only
 * (production `partBoxes` via `projectVisibleOwnersWithFrame`), never a refit.
 */
function measureOutlineResidual(model, catalog, partId, after, views, rastersUsed, rasterCap) {
  const result = { used: false, groups: [], byGroup: {}, conflict: false, omittedViews: 0, capped: false, rasters: 0, strength: 0 };
  let rasters = 0;
  const byGroup = new Map();
  for (const view of views) {
    if (rastersUsed + rasters + 2 > rasterCap) { result.capped = true; result.omittedViews += 1; continue; }
    try {
      const baseModel = stripInstance(model, partId);
      const candModel = clone(baseModel);
      candModel.parts.push(after);
      const baseRaster = projectVisibleOwnersWithFrame(baseModel, catalog, view.baselineFrame, { allowExpand: true });
      const candRaster = projectVisibleOwnersWithFrame(candModel, catalog, view.baselineFrame, { allowExpand: true });
      void baseRaster; // baseline projection kept for raster accounting parity with Phase 51
      rasters += 2;
      const row = residualViewRow(view, candRaster, partId, 2);
      const prev = byGroup.get(view.group);
      // One vote per independent group: max of its views, never a sum.
      if (!prev || row.strength > prev.strength) byGroup.set(view.group, row);
      result.used = true;
    } catch {
      // A view that cannot be rasterized simply does not contribute.
    }
  }
  result.rasters = rasters;
  const groups = [...byGroup.keys()].sort(byString);
  result.groups = groups;
  result.byGroup = Object.fromEntries(groups.map((g) => [g, byGroup.get(g)]));
  let conflict = false;
  let strength = 0;
  for (const g of groups) {
    const row = byGroup.get(g);
    strength += row.strength;
    if (row.strength < 0) conflict = true;
  }
  result.conflict = conflict;
  result.strength = r6(strength);
  return result;
}

/**
 * Credit only the pixels the candidate instance itself owns on one already
 * rasterized candidate projection (shared by both evidence policies).
 * `rawBase` (optional) is the already-validated baseline raster in PHOTO space
 * (`{ baseOwners, baseMask }` of the view's context) — the same raw pixels the
 * candidate projection is compared against. It lets a same-box class skip the
 * raster and compute the row analytically (see `analyticBoxIdenticalRow`).
 */
function residualViewRow(view, candRaster, partId, rasterCost = 2) {
  const w = view.w;
  const h = view.h;
  const n = view.n;
  const candMask = warpMaskOfRaster(candRaster, view.warpStep, w, h);
  const candOwners = warpOwnersOfRaster(candRaster, view.warpStep, w, h);
  const candIdx = candRaster.ids.indexOf(partId);
  let mine = 0;
  let sourceMissing = 0;
  let sourceSurplus = 0;
  let gainPixels = 0;
  for (let p = 0; p < n; p += 1) {
    const cm = candMask[p] === 1;
    const ownedByCand = candIdx >= 0 && candOwners[p] === candIdx;
    if (cm && ownedByCand) mine += 1;
    if (cm && ownedByCand && view.missing[p] === 1) { sourceMissing += 1; gainPixels += 1; }
    if (cm && ownedByCand && view.photoMask[p] === 0) { sourceSurplus += 1; gainPixels -= 1; }
  }
  const strength = n > 0 ? gainPixels / n : 0;
  return {
    view: view.photoId,
    group: view.group,
    mine,
    sourceMissing,
    sourceSurplus,
    gainPixels,
    strength: r6(strength),
    rasterCost,
  };
}

/**
 * Phase 56 opt-in `complete` evidence planning (see EVIDENCE_POLICIES).
 *
 * Same hard raster cap, same probes, same physics — only the *order* and the
 * *deduplication* of the fixed-camera residual measurements change:
 *   1. one candidate raster per (distinct world box signature, view): two
 *      poses that project to the identical box silhouette produce the
 *      identical residual row, so they share one measurement (and the dead
 *      baseline re-rasterization of the default path is not repeated);
 *   2. classes are measured nearest-move first (minimal-change prior), then
 *      deterministic id order — so the budget buys evidence on the most
 *      plausible repairs instead of on generation order;
 *   3. a class stops measuring further independent groups as soon as one
 *      group is negative: conflict is already established and can never be
 *      undone, so later groups cannot change the tier (`conflict`), the score
 *      or the decision;
 *   4. a class whose world box set is EXACTLY the baseline instance's own box
 *      set is resolved WITHOUT a raster: identical box set ⇒ identical
 *      fixed-camera silhouette AND identical per-pixel ownership ⇒ the
 *      candidate owns exactly the baseline instance's own pixels, which lie
 *      inside the baseline mask and can therefore only be "surplus", never
 *      "missing". The row is DERIVED from the validated baseline owner raster
 *      (`gain = −surplus`, `sourceMissing ≡ 0`), never fabricated as zeros,
 *      and it is marked `analytic:true, measured:false`. If any premise of
 *      that derivation fails (rounded/unequal boxes, a baseline projection
 *      that left the fixed frame, an instance that is not observable), the
 *      class falls back to the measured path.
 * Tier = independent groups with a POSITIVE residual gain (zero-gain groups
 * prove nothing and are not counted as support). Every omission is disclosed
 * (`capped:true`, `stats.views.truncated`, `photo-raster-budget-exhausted`),
 * and every failed or partial measurement is disclosed as `incomplete`.
 */
function measureCompleteEvidence(entries, { model, catalog, views, rasterCap, stats }) {
  const EMPTY_RESIDUAL = { used: false, groups: [], byGroup: {}, conflict: false, omittedViews: 0, capped: false, rasters: 0, strength: 0, evidenceMethod: 'none' };
  const baselineBoxSig = new Map();
  for (const p of model.parts) {
    if (!isObj(p) || typeof p.id !== 'string' || baselineBoxSig.has(p.id)) continue;
    try {
      baselineBoxSig.set(p.id, exactBoxesSignature(partBoxes(p, getDef(catalog, p.part))));
    } catch {
      baselineBoxSig.set(p.id, null);
    }
  }
  const classes = new Map();
  for (const entry of entries) {
    let sig;
    try {
      sig = exactBoxesSignature(partBoxes(entry.after, getDef(catalog, entry.after.part)));
    } catch {
      sig = null;
    }
    const key = sig === null
      ? `~${entry.partId}|${stableValueKey(entry.after)}`
      : `${entry.partId}|${sig}`;
    if (!classes.has(key)) {
      classes.set(key, {
        key, partId: entry.partId, entries: [], boxEqBaseline: sig !== null && baselineBoxSig.get(entry.partId) === sig,
      });
    }
    classes.get(key).entries.push(entry);
  }
  const ordered = [...classes.values()];
  for (const cls of ordered) {
    cls.priority = Math.min(...cls.entries.map((e) => displacementOf(e)));
  }
  ordered.sort((a, b) => a.priority - b.priority || byString(a.partId, b.partId) || byString(a.key, b.key));

  // The analytic owner-equivalence row is exact only while the baseline
  // projection stayed inside the fixed frame: an expanded candidate raster no
  // longer shares the baseline's photo-space mapping.
  const analyticUsable = views.length > 0 && views.every((v) => v.baseRasterExceeded !== true);

  let rastersUsed = 0;
  let measuredClasses = 0;
  let unmeasuredClasses = 0;
  let analyticClasses = 0;
  let incompleteClasses = 0;
  const evidenceByClass = new Map();
  for (const cls of ordered) {
    if (cls.boxEqBaseline && analyticUsable) {
      // Identical world box set ⇒ identical fixed-camera silhouette and
      // identical per-pixel ownership ⇒ the candidate owns exactly the
      // baseline instance's own pixels. Those pixels are inside the baseline
      // mask, so they can never be "missing"; they can only be "surplus".
      // The row is therefore derived exactly from the validated baseline
      // raster (no raster spent, no fabricated zeros) and is marked analytic so
      // it is never read as a raster measurement.
      const analytic = analyticClassResidual(views, cls.partId);
      if (analytic) {
        evidenceByClass.set(cls.key, {
          residual: analytic.residual, tier: residualTierPositive(analytic.residual), score: null,
        });
        measuredClasses += 1;
        analyticClasses += 1;
        if (analytic.residual.incomplete) incompleteClasses += 1;
        continue;
      }
      // Not derivable for this view set → fall through to the measured path.
      // The analytic shortcut never fabricates a row it cannot prove.
    }
    if (!views.length || rastersUsed >= rasterCap) {
      const capped = views.length > 0;
      if (capped) {
        stats.views.truncated = true;
        unmeasuredClasses += 1;
      }
      evidenceByClass.set(cls.key, { residual: { ...EMPTY_RESIDUAL, capped, omittedViews: views.length }, tier: 'none', score: null });
      continue;
    }
    const residual = measureClassResidual(model, catalog, cls.partId, cls.entries[0].after, views, rastersUsed, rasterCap);
    rastersUsed += residual.rasters;
    if (residual.capped) stats.views.truncated = true;
    const measured = residual.used === true;
    if (measured) measuredClasses += 1; else unmeasuredClasses += 1;
    if (residual.incomplete) incompleteClasses += 1;
    const tier = residualTierPositive(residual);
    evidenceByClass.set(cls.key, { residual, tier, score: null });
  }
  stats.views.classes = ordered.length;
  stats.views.measuredClasses = measuredClasses;
  stats.views.unmeasuredClasses = unmeasuredClasses;
  stats.views.analyticClasses = analyticClasses;
  stats.views.incompleteClasses = incompleteClasses;
  stats.views.rasters = rastersUsed;

  const decoded = [];
  for (const cls of ordered) {
    const ev = evidenceByClass.get(cls.key);
    for (const entry of cls.entries) {
      const score = candidateScore(entry.kind, ev.tier, ev.residual);
      decoded.push({ ...entry, residual: cloneResidual(ev.residual), tier: ev.tier, score });
    }
  }
  return decoded;
}

/**
 * Exact (unrounded) world-box signature. Two poses with the SAME box set
 * project to the SAME fixed-camera silhouette with the SAME per-pixel
 * ownership, which is the only premise the analytic residual row relies on.
 * The rounded `boxesSignature` is not sufficient for that claim, so the
 * `complete` policy keys its classes by this exact signature.
 */
function exactBoxesSignature(boxes) {
  return JSON.stringify(
    (boxes || [])
      .map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
  );
}

/**
 * Analytic residual row for a class whose world box set is EXACTLY the
 * baseline instance's box set (same silhouette, same ownership).
 *
 * The candidate then owns exactly the baseline instance's own pixels. Those
 * pixels lie inside the baseline mask, and "missing" is defined as
 * photo ∧ ¬baseline, so they can never be missing; they can only be surplus
 * (photo ∧ ¬photo-mask). Hence
 *     gain = −(pixels the baseline instance owns outside the photo) ≤ 0.
 *
 * The previously published "all zero" row was wrong whenever the instance's
 * own region contains surplus, and it silently hid a conflict. This row is
 * marked `analytic:true, measured:false` so it is never presented as a raster
 * measurement, and it can never add support (sourceMissing is structurally 0).
 *
 * Returns null when the row cannot be derived for this view (the instance is
 * not observable in the baseline raster) — the caller then measures it.
 */
function analyticOwnerEquivalenceRow(view, partId) {
  const idx = view.baseIds.indexOf(partId);
  if (idx < 0) return null;
  const n = view.w * view.h;
  let mine = 0;
  let sourceMissing = 0;
  let sourceSurplus = 0;
  let gainPixels = 0;
  for (let p = 0; p < n; p += 1) {
    if (view.baseMask[p] !== 1) continue;
    if (view.baseOwners[p] !== idx) continue;
    mine += 1;
    if (view.missing[p] === 1) { sourceMissing += 1; gainPixels += 1; }
    if (view.photoMask[p] === 0) { sourceSurplus += 1; gainPixels -= 1; }
  }
  return {
    view: view.photoId,
    group: view.group,
    mine,
    sourceMissing,
    sourceSurplus,
    gainPixels,
    strength: r6(n > 0 ? gainPixels / n : 0),
    rasterCost: 0,
    analytic: true,
    measured: false,
  };
}

/**
 * Analytic residual of a whole class (all independent groups, one vote per
 * group = max over the group's views), mirroring the measured path's group
 * vote and its "stop after a proven conflict" rule.
 */
function analyticClassResidual(views, partId) {
  const groupOrder = [...new Set(views.map((v) => v.group))].sort(byString);
  const byGroup = new Map();
  let stoppedEarly = false;
  for (const g of groupOrder) {
    let best = null;
    for (const view of views) {
      if (view.group !== g) continue;
      const row = analyticOwnerEquivalenceRow(view, partId);
      if (!row) return null;
      if (!best || row.strength > best.strength) best = row;
    }
    if (!best) return null;
    byGroup.set(g, best);
    if (best.strength < 0) {
      // Conflict is established and cannot be undone by later groups.
      stoppedEarly = true;
      break;
    }
  }
  const groups = [...byGroup.keys()].sort(byString);
  let conflict = false;
  let strength = 0;
  for (const g of groups) {
    strength += byGroup.get(g).strength;
    if (byGroup.get(g).strength < 0) conflict = true;
  }
  return {
    residual: {
      used: true,
      groups,
      byGroup: Object.fromEntries(groups.map((g) => [g, byGroup.get(g)])),
      conflict,
      omittedViews: 0,
      capped: false,
      rasters: 0,
      strength: r6(strength),
      stoppedEarly,
      incomplete: false,
      failedViews: 0,
      partialGroups: 0,
      measuredGroups: groups.length,
      evidenceMethod: 'analytic-owner-equivalence',
    },
  };
}

/** Structural copy of one residual record (plain JSON, no typed arrays). */
function cloneResidual(residual) {
  return {
    used: residual.used === true,
    groups: Array.isArray(residual.groups) ? residual.groups.slice() : [],
    byGroup: residual.byGroup && typeof residual.byGroup === 'object'
      ? Object.fromEntries(Object.entries(residual.byGroup).map(([g, row]) => [g, { ...row }]))
      : {},
    conflict: residual.conflict === true,
    omittedViews: residual.omittedViews || 0,
    capped: residual.capped === true,
    rasters: residual.rasters || 0,
    strength: residual.strength || 0,
    stoppedEarly: residual.stoppedEarly === true,
    incomplete: residual.incomplete === true,
    failedViews: residual.failedViews || 0,
    partialGroups: residual.partialGroups || 0,
    measuredGroups: residual.measuredGroups || 0,
    evidenceMethod: typeof residual.evidenceMethod === 'string' ? residual.evidenceMethod : 'measured',
  };
}

/**
 * Per-class residual with early stop once an independent group is negative.
 *
 * Failure honesty: a view that cannot be rasterized (exception) or that does
 * not observe the candidate instance at all is NOT a zero measurement — it is
 * a missing measurement. Such a view is counted in `failedViews`, the affected
 * group is counted in `partialGroups`, and the class is marked `incomplete`
 * so the solver can refuse to turn partial evidence into a unique advice.
 * A budget cut inside the class is truncation (`capped`) and also marks the
 * class incomplete. The early stop on an already-proven conflict is kept: a
 * conflict cannot be undone by later groups, so it is a final verdict, not a
 * partial measurement.
 */
function measureClassResidual(model, catalog, partId, after, views, rastersUsed, rasterCap) {
  const result = {
    used: false, groups: [], byGroup: {}, conflict: false, omittedViews: 0,
    capped: false, rasters: 0, strength: 0, stoppedEarly: false,
    incomplete: false, failedViews: 0, partialGroups: 0, measuredGroups: 0,
    evidenceMethod: 'measured',
  };
  const byGroup = new Map();
  const groupOrder = [...new Set(views.map((v) => v.group))].sort(byString);
  let rasters = 0;
  let baseModel = null;
  let candModel = null;
  try {
    baseModel = stripInstance(model, partId);
    candModel = clone(baseModel);
    candModel.parts.push(after);
  } catch {
    // The candidate model cannot even be built: no measurement at all.
    result.incomplete = true;
  }
  if (candModel) {
    for (const g of groupOrder) {
      let groupFailed = 0;
      for (const view of views) {
        if (view.group !== g) continue;
        if (rastersUsed + rasters + 1 > rasterCap) {
          result.capped = true;
          result.omittedViews += 1;
          result.incomplete = true;
          break;
        }
        let row = null;
        try {
          const candRaster = projectVisibleOwnersWithFrame(candModel, catalog, view.baselineFrame, { allowExpand: true });
          rasters += 1;
          if (!candRaster || !Array.isArray(candRaster.ids) || candRaster.ids.indexOf(partId) < 0) {
            // The candidate instance is not observable in this view: that is a
            // missing measurement, not a measured zero.
            result.failedViews += 1;
            groupFailed += 1;
            continue;
          }
          row = residualViewRow(view, candRaster, partId);
          row.rasterCost = 1;
          row.measured = true;
          row.analytic = false;
        } catch {
          result.failedViews += 1;
          groupFailed += 1;
          continue;
        }
        const prev = byGroup.get(g);
        if (!prev || row.strength > prev.strength) byGroup.set(g, row);
        result.used = true;
      }
      if (result.capped) break;
      if (groupFailed > 0) {
        result.partialGroups += 1;
        result.incomplete = true;
      }
      const row = byGroup.get(g);
      if (row && row.strength < 0) {
        // Conflict is established and cannot be undone: further groups cannot
        // change the tier or the decision. Stop spending rasters on this class.
        result.stoppedEarly = true;
        break;
      }
    }
  }
  result.rasters = rasters;
  const groups = [...byGroup.keys()].sort(byString);
  result.groups = groups;
  result.byGroup = Object.fromEntries(groups.map((g) => [g, byGroup.get(g)]));
  result.measuredGroups = groups.length;
  let conflict = false;
  let strength = 0;
  for (const g of groups) {
    strength += byGroup.get(g).strength;
    if (byGroup.get(g).strength < 0) conflict = true;
  }
  result.conflict = conflict;
  result.strength = r6(strength);
  return result;
}

/**
 * Tier under the `complete` policy: only independent groups with a POSITIVE
 * residual gain support a candidate; zero-gain groups prove nothing.
 */
function residualTierPositive(residual) {
  if (residual.conflict) return 'conflict';
  let positive = 0;
  for (const g of residual.groups) {
    const row = residual.byGroup[g];
    if (row && row.strength > 0) positive += 1;
  }
  if (positive >= CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews) return 'supported';
  if (positive === 1) return 'single-group';
  return 'none';
}

function stripInstance(model, partId) {
  const out = clone(model);
  out.parts = out.parts.filter((p) => !(isObj(p) && p.id === partId));
  return out;
}

function warpMaskOfRaster(raster, warpStep, w, h) {
  const out = new Uint8Array(w * h);
  const { ux, vx, uy, vy, sxBase, syBase } = warpStep;
  const { offX, offY, rw, rh, mask } = raster;
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - offX;
      const ly = sy - offY;
      if (lx >= 0 && lx < rw && ly >= 0 && ly < rh && mask[ly * rw + lx]) out[row + x] = 1;
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

function warpOwnersOfRaster(raster, warpStep, w, h) {
  const out = new Int32Array(w * h).fill(-1);
  const { ux, vx, uy, vy, sxBase, syBase } = warpStep;
  const { offX, offY, rw, rh, owners } = raster;
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - offX;
      const ly = sy - offY;
      if (lx >= 0 && lx < rw && ly >= 0 && ly < rh) out[row + x] = owners[ly * rw + lx];
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

/**
 * Evidence tier from independent-group support and conflict. A single group
 * never reaches the top tier (a duplicated direction never adds a vote).
 */
function residualTier(groupCount, residual) {
  if (residual.conflict) return 'conflict';
  if (groupCount >= CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews) return 'supported';
  if (groupCount === 1) return 'single-group';
  return 'none';
}

function candidateScore(kind, tier, residual) {
  const tierWeight = tier === 'supported' ? 3 : tier === 'single-group' ? 1 : tier === 'conflict' ? -1 : 0;
  const kindWeight = kind === 'resnap' ? 1 : kind === 'rotate' ? 0.75 : 0.5;
  return r6((residual.strength || 0) * 100 + tierWeight * 10 + kindWeight);
}

function compareEvaluated(a, b) {
  return b.score - a.score
    || displacementOf(a) - displacementOf(b)
    || byString(a.kind, b.kind)
    || byString(a.partId, b.partId)
    || byString(stableValueKey(a.after), stableValueKey(b.after));
}

/** Small deterministic displacement proxy for tie-breaking (nearest move first). */
function displacementOf(entry) {
  const after = entry.after;
  const before = entry.before;
  if (!isObj(after) || !isObj(before) || !Array.isArray(after.at) || !Array.isArray(before.at)) return 0;
  const dx = after.at[0] - before.at[0];
  const dy = after.at[1] - before.at[1];
  const dz = after.at[2] - before.at[2];
  const moved = dx * dx + dz * dz + (dy * PLATE) * (dy * PLATE);
  const rotated = (after.rot ?? 0) !== (before.rot ?? 0) || (after.up || '+y') !== (before.up || '+y');
  const partChanged = after.part !== before.part;
  return r6(moved + (rotated ? 1 : 0) + (partChanged ? 2 : 0));
}

/** Round-robin across instances so no single prolific part consumes the cap. */
function selectCandidates(ordered, cap) {
  if (ordered.length <= cap) return ordered.slice();
  const byPart = new Map();
  for (const c of ordered) {
    if (!byPart.has(c.partId)) byPart.set(c.partId, []);
    byPart.get(c.partId).push(c);
  }
  const lists = [...byPart.values()];
  const out = [];
  for (let i = 0; out.length < cap; i += 1) {
    let any = false;
    for (const list of lists) {
      if (i < list.length && out.length < cap) { out.push(list[i]); any = true; }
    }
    if (!any) break;
  }
  return out;
}

function hypothesisIdentity(partId, after) {
  const key = `${partId}|${after.part}|${after.at.join(',')}|${after.rot ?? 0}|${after.up || '+y'}|${after.snot ?? 0}|${after.snap ? JSON.stringify(after.snap) : ''}`;
  // Deterministic FNV-1a style 64-bit short hex (two 32-bit lanes).
  let h1 = 0x2325;
  let h2 = 0x5b1d;
  for (let i = 0; i < key.length; i += 1) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  const hex = (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
  return `P51-${partId.replace(/[^A-Za-z0-9_-]/g, '_')}-${hex}`;
}

/**
 * Decision shell. This module never picks a unique choice: with a single
 * distinct feasible hypothesis it reports 'review-candidate' only when at
 * least two independent registered view groups support it; otherwise it is
 * 'ambiguous' (several candidates), 'insufficient' (no/one-group views), or
 * 'keep' (no candidate at all).
 */
function decideOutcome(hypotheses, ctx, reasons, stats) {
  if (!hypotheses.length) return 'keep';
  if (ctx.usable.length === 0) {
    reasons.push('no-registered-views');
    return 'insufficient';
  }
  const groups = new Set();
  for (const h of hypotheses) {
    for (const g of h.positionEvidence?.views?.groups || []) groups.add(g);
  }
  stats.evidence.groups = groups.size;
  if (groups.size < CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews) {
    if (groups.size === 1) reasons.push('single-group-support');
    return 'insufficient';
  }
  stats.evidence.supportedGroups = groups.size;
  // Partial or failed measurements can never back a unique claim.
  const incomplete = hypotheses.some((h) => h.positionEvidence?.views?.incomplete === true);
  if (incomplete) {
    reasons.push('evidence-measurement-incomplete');
    stats.evidence.incomplete = true;
    return 'ambiguous';
  }
  if (hypotheses.length > 1) return 'ambiguous';
  return 'review-candidate';
}

export default enumerateGlobalPositionCandidates;
