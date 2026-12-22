/**
 * Phase 44D v2: gated multi-direction silhouette (shape) evidence driven
 * cross-footprint candidate expansion for the auto adaptive disambiguate path.
 *
 * Scope (narrowed in v2):
 *   The module only *triggers* for a target when the original same-footprint
 *   catalog domain is already provably truncated by the real solver's own
 *   `candidatePartNumbers` + the largest round returned by `adaptiveRounds(
 *   maxTrials)` under the solver's real (default) budget.  When the same-
 *   footprint family can be exhausted, no cross-footprint scan is started and
 *   the original auto-domain scope/results stay exactly as before (no full-
 *   catalog completeness is claimed).  Manual / explicit / non-adaptive /
 *   zero-budget callers never receive these designs and their stats stay clean.
 *
 * When triggered, the module is an explicit extra bounded source (never folded
 * into `alternatives`, never counted into the same-footprint auto coverage):
 *   1. approximate hull screening over eligible cross-footprint catalog defs
 *      (one representative per independent view group, SHA/20° merged; bounded
 *      recall only) -> deterministic shortlist;
 *   2. exact silhouette attribution on all usable views of every independent
 *      group via the shared fixed-camera `evaluateTargetOnView` (unchanged
 *      thresholds, clipping/occlusion guards, regression veto);
 *   3. up to 6 disclosed proposals with full bounded-omission accounting.
 *
 * Independent-group policy: valid contexts are capped at 64 by the shared
 * `prepareContexts`; all independent groups (up to that cap) are evaluated.  If
 * more than 32 independent groups exist a disclosure warning/reason is emitted
 * and no group is silently sliced away (so an extra regressing view cannot be
 * hidden to pretend "no conflict").  `truncated`/omission disclosures are never
 * suppressed and no identity/writeback/unique-claim is made.
 */

import { partBoxes } from '../core.js';
import { PLATE } from '../geom/transforms.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  evaluateTargetOnView,
  prepareContexts,
  resolveCatalogPartsMap,
} from './correction-evidence.js';
import {
  autoFamilySupported,
  candidatePartNumbers,
  hypothesisGeometrySupported,
} from './part-hypotheses-candidates.js';
import { adaptiveRounds } from './adaptive-part-search.js';
import { byString, getDef, isObj } from './group-geometry.js';

export const SHAPE_EVIDENCE_FORMAT = 'brickkit-shape-evidence-candidates/1';
export const SHAPE_EVIDENCE_VERSION = '1.1';
/** Internal authenticity marker: only the raw module result carries it. */
export const SHAPE_EVIDENCE_INTERNAL = Symbol('brickkit.shape-evidence.internal');

const DEFAULT_AUTO_TRIALS = 24; // mirrors the solver's auto default budget
export const SHAPE_EVIDENCE_THRESHOLDS = Object.freeze({
  ...CORRECTION_EVIDENCE_THRESHOLDS,
  minSupportGroups: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  maxEligibleDefs: 4096,
  maxShortlist: 64,
  maxCandidates: 6,
  maxBoxesPerCandidate: 32,
  sampleStride: 4,
  /** Shared prepareContexts already rejects >64 contexts; never slice below it. */
  maxGroups: CORRECTION_EVIDENCE_THRESHOLDS.maxContexts,
  /** Disclosure threshold only: >32 groups are all evaluated and disclosed. */
  discloseGroupsOver: 32,
});

export const SHAPE_EVIDENCE_LIMITATIONS = Object.freeze([
  '形状证据跨底面候选扩展仅在 --auto-targets --adaptive --disambiguate、预算>0、目标合法且原同底面候选域被真实 candidatePartNumbers+adaptiveRounds 最大轮次证明已截断时触发；同底面可穷尽时不启动跨底面扫描，保持原范围，不假称完整目录。',
  '触发时只返回额外的跨底面候选件号（source=shape-evidence），不替代原同底面自动域、不注入 alternatives、不把未枚举候选标为完整；所有有界省略均披露，不产生唯一建议。',
  '近似方盒凸包预筛仅为有界召回（代表视角、stride 抽样）；最终支持/回退来自共享固定基准相机二值轮廓归属评估，不是实拍识别。',
  '重复 SHA 与球面 ≤20° 同向视角归并为同一独立组，不重复加权；>32 独立组时全部（≤共享 64 上下文上限）纳入评估并披露，不裁剪回退视角；任一组回退即一票否决。',
  '不求解位姿、不检查锁、不确认真值、不写回（identityAccepted:false、applied:0）；候选仍必须经过求解器真实扣合、严格物理与锁检查。',
  '真实照片若由细三角面渲染而评估使用保守方盒近似，边界残差可能使正确的跨底面件被记为回退；此时如实不扩展，不降低阈值。',
]);

const WIDE_LIMITS = Object.freeze({
  maxPartNumbers: Number.MAX_SAFE_INTEGER,
  maxOptionsPerTarget: Number.MAX_SAFE_INTEGER,
  maxParentAnchors: Number.MAX_SAFE_INTEGER,
  maxPosesPerDesign: Number.MAX_SAFE_INTEGER,
  perKindCap: Number.MAX_SAFE_INTEGER,
});
const STRIDE = SHAPE_EVIDENCE_THRESHOLDS.sampleStride;
const MAX_SHORTLIST = SHAPE_EVIDENCE_THRESHOLDS.maxShortlist;
const MAX_CANDIDATES = SHAPE_EVIDENCE_THRESHOLDS.maxCandidates;
const MAX_BOXES = SHAPE_EVIDENCE_THRESHOLDS.maxBoxesPerCandidate;
const MAX_ELIGIBLE = SHAPE_EVIDENCE_THRESHOLDS.maxEligibleDefs;
const MAX_GROUPS = SHAPE_EVIDENCE_THRESHOLDS.maxGroups;
const MIN_SUPPORT = SHAPE_EVIDENCE_THRESHOLDS.minSupportGroups;
const GROUPS_OVER = SHAPE_EVIDENCE_THRESHOLDS.discloseGroupsOver;
const round6 = (v) => {
  const r = Math.round(v * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
};

/* ─────────────────────── trigger proof (real catalog + real rounds) ────────── */

function resolveMaxTrials(options) {
  if (options === undefined) return DEFAULT_AUTO_TRIALS;
  if (!isObj(options)) return null;
  if (options.maxTrials === undefined) return DEFAULT_AUTO_TRIALS;
  if (!Number.isInteger(options.maxTrials) || options.maxTrials < 0 || options.maxTrials > 100) return null;
  return options.maxTrials;
}

/**
 * Prove whether the original same-footprint auto domain is necessarily
 * truncated under the real solver budget.  Pure/cheap: it only calls the real
 * `candidatePartNumbers` twice (wide domain vs largest `adaptiveRounds` round)
 * and never runs the solver or grows the budget.
 */
export function sameFootprintDomainState(catalog, target, baseDef, maxTrials) {
  if (!isObj(catalog) || !isObj(catalog.parts) || !isObj(target) || typeof target.part !== 'string' || !target.part
    || !isObj(baseDef) || !Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
    return { ok: false, truncated: false, reason: 'invalid-input' };
  }
  if (maxTrials <= 0) return { ok: true, truncated: false, reason: 'zero-budget', full: 0, covered: 0, omitted: 0, round: null, maxTrials };
  let rounds;
  try { rounds = adaptiveRounds(maxTrials); } catch { return { ok: false, truncated: false, reason: 'rounds-failed' }; }
  const maxRound = Array.isArray(rounds) && rounds.length ? rounds[rounds.length - 1] : null;
  if (!isObj(maxRound)) return { ok: false, truncated: false, reason: 'no-round' };
  let full;
  let covered;
  try {
    full = candidatePartNumbers(catalog, target, baseDef, undefined, null, WIDE_LIMITS)
      .filter((d) => isObj(d) && d.source !== 'baseline' && typeof d.part === 'string');
    covered = candidatePartNumbers(catalog, target, baseDef, undefined, null, maxRound)
      .filter((d) => isObj(d) && d.source !== 'baseline' && typeof d.part === 'string');
  } catch {
    return { ok: false, truncated: false, reason: 'enumeration-failed' };
  }
  const fullCount = full.length;
  const coveredCount = covered.length;
  return {
    ok: true,
    truncated: fullCount > coveredCount,
    reason: null,
    full: fullCount,
    covered: coveredCount,
    omitted: Math.max(0, fullCount - coveredCount),
    round: String(maxRound.name || ''),
    maxTrials,
  };
}

/**
 * Review-facing gate: returns per-target trigger status as an array (not an
 * id-keyed object, so special instance ids cannot pollute lookups).
 */
export function shapeEvidenceNeeded(model, catalog, targetIds, maxTrials) {
  const errors = [];
  if (!isObj(model) || !Array.isArray(model.parts)) errors.push('model-invalid');
  if (!isObj(catalog) || !isObj(catalog.parts)) errors.push('catalog-invalid');
  if (!Array.isArray(targetIds) || targetIds.length < 1 || targetIds.length > 3
    || targetIds.some((id) => typeof id !== 'string' || !id)) errors.push('targets-invalid');
  const trials = maxTrials === undefined ? DEFAULT_AUTO_TRIALS : maxTrials;
  if (!Number.isInteger(trials) || trials < 0 || trials > 100) errors.push('max-trials-invalid');
  if (errors.length) return { ok: false, needed: false, errors, maxTrials: Number.isInteger(trials) ? trials : null, targets: [] };
  const rows = [];
  for (const partId of targetIds) {
    const target = model.parts.find((p) => isObj(p) && p.id === partId) || null;
    const baseDef = target ? getDef(catalog, target.part) : null;
    if (!isObj(target) || !isObj(baseDef) || !hypothesisGeometrySupported(target, baseDef)) {
      rows.push({ partId, status: 'invalid-target', reason: 'target-missing-or-unsupported', full: 0, covered: 0, omitted: 0, round: null, maxTrials: trials });
      continue;
    }
    const proof = sameFootprintDomainState(catalog, target, baseDef, trials);
    if (proof.ok !== true) {
      rows.push({ partId, status: 'unverifiable-same-footprint-domain', reason: proof.reason || 'proof-failed', full: 0, covered: 0, omitted: 0, round: null, maxTrials: trials });
      continue;
    }
    if (proof.reason === 'zero-budget') {
      rows.push({ partId, status: 'zero-budget', reason: 'zero-budget', full: 0, covered: 0, omitted: 0, round: null, maxTrials: 0 });
      continue;
    }
    rows.push({
      partId,
      status: proof.truncated ? 'triggered' : 'same-footprint-domain-exhaustive',
      reason: proof.truncated ? 'same-footprint-domain-truncated' : 'same-footprint-domain-exhaustive',
      full: proof.full,
      covered: proof.covered,
      omitted: proof.omitted,
      round: proof.round,
      maxTrials: trials,
    });
  }
  return { ok: true, needed: rows.some((r) => r.status === 'triggered'), errors: [], maxTrials: trials, targets: rows };
}

/* ─────────────────────── 2-D hull sampling helpers ─────────────────────────── */

function convexHull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const uniq = [];
  for (const q of pts) {
    const last = uniq[uniq.length - 1];
    if (!last || Math.abs(q[0] - last[0]) > 1e-9 || Math.abs(q[1] - last[1]) > 1e-9) uniq.push(q);
  }
  if (uniq.length <= 2) return uniq;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i -= 1) {
    const q = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function pointInHull(hull, x, y) {
  if (hull.length < 3) return false;
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const cr = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (cr > 1e-9) pos += 1;
    else if (cr < -1e-9) neg += 1;
    if (pos && neg) return false;
  }
  return true;
}

function groupSampling(ctx, targetIdx) {
  const { ux, vx, uy, vy, sxBase, syBase } = ctx.warpStep;
  const det = ux * vy - vx * uy;
  const inv = det !== 0 ? { a: vy / det, b: -vx / det, c: -uy / det, d: ux / det } : null;
  const totals = { extra: 0 };
  for (let y = 0; y < ctx.h; y += STRIDE) {
    for (let x = 0; x < ctx.w; x += STRIDE) {
      const sx = Math.floor(sxBase + x * ux + y * vx);
      const sy = Math.floor(syBase + x * uy + y * vy);
      if (sx < 0 || sx >= ctx.w || sy < 0 || sy >= ctx.h) continue;
      const idx = y * ctx.w + x;
      if (ctx.photoMask[idx] === 1 && ctx.baseMask[idx] === 0) totals.extra += 1;
    }
  }
  return { ctx, inv, sxBase, syBase, totals, idx: targetIdx };
}

function hullsInPhoto(boxes, project, inv, sxBase, syBase) {
  const hulls = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    const pts = [];
    for (const x of [b.x0, b.x1]) {
      for (const y of [b.y0, b.y1]) {
        for (const z of [b.z0, b.z1]) {
          const [rx, ry] = project(x, y * PLATE, z);
          const dx = rx - sxBase;
          const dy = ry - syBase;
          const qx = inv.a * dx + inv.b * dy;
          const qy = inv.c * dx + inv.d * dy;
          pts.push([qx, qy]);
          if (qx < minX) minX = qx;
          if (qx > maxX) maxX = qx;
          if (qy < minY) minY = qy;
          if (qy > maxY) maxY = qy;
        }
      }
    }
    hulls.push(convexHull(pts));
  }
  return { hulls, bbox: [minX, maxX, minY, maxY] };
}

/** Bounded approximate silhouette residual score across independent groups. */
function approximateScore(boxes, groups) {
  let coverExtra = 0;
  let overBackground = 0;
  let removedTarget = 0;
  let totalExtra = 0;
  let positiveGroups = 0;
  for (const g of groups) {
    const { ctx, inv, sxBase, syBase, totals, idx: targetIdx } = g;
    totalExtra += totals.extra;
    if (!inv) continue;
    const { hulls, bbox } = hullsInPhoto(boxes, ctx.baselineFrame.frame.project, inv, sxBase, syBase);
    const x0 = Math.max(0, Math.ceil(Math.max(0, Math.min(ctx.w - 1, bbox[0])) / STRIDE) * STRIDE);
    const y0 = Math.max(0, Math.ceil(Math.max(0, Math.min(ctx.h - 1, bbox[2])) / STRIDE) * STRIDE);
    const x1 = Math.min(ctx.w - 1, Math.ceil(bbox[1]));
    const y1 = Math.min(ctx.h - 1, Math.ceil(bbox[3]));
    let ce = 0;
    let oz = 0;
    let rt = 0;
    for (let y = y0; y <= y1; y += STRIDE) {
      for (let x = x0; x <= x1; x += STRIDE) {
        let inside = false;
        for (const hull of hulls) {
          if (pointInHull(hull, x, y)) { inside = true; break; }
        }
        if (!inside) continue;
        const idx = y * ctx.w + x;
        const pm = ctx.photoMask[idx];
        const bm = ctx.baseMask[idx];
        if (pm === 1 && bm === 0) ce += 1;
        else if (pm === 0 && bm === 0) oz += 1;
        else if (pm === 0 && bm === 1 && targetIdx >= 0 && ctx.baseOwners[idx] === targetIdx) rt += 1;
      }
    }
    coverExtra += ce;
    overBackground += oz;
    removedTarget += rt;
    if (ce - oz - rt > 0) positiveGroups += 1;
  }
  return {
    score: coverExtra - overBackground - removedTarget - 2 * Math.max(0, totalExtra - coverExtra),
    positiveGroups,
  };
}

/* ────────────────────── exact silhouette attribution ───────────────────────── */

function evaluateCandidateOnGroups(catalog, model, target, targetId, partNo, groupContexts, th) {
  const after = { ...target, part: partNo };
  const candModel = { ...model, parts: model.parts.map((p) => (p === target ? after : p)) };
  let supportGroups = 0;
  let regressGroups = 0;
  let neutralGroups = 0;
  let totalNet = 0;
  let totalGain = 0;
  let totalLost = 0;
  const groups = [];
  for (let gi = 0; gi < groupContexts.length; gi += 1) {
    const views = groupContexts[gi].views;
    let regressed = false;
    let allSupport = true;
    let minNet = Infinity;
    let minGain = Infinity;
    let minLost = Infinity;
    for (const ctx of views) {
      let row;
      try { row = evaluateTargetOnView(ctx, candModel, catalog, { partId: targetId }, th); } catch { return { failed: true }; }
      if (row.verdict === 'regression') regressed = true;
      if (row.verdict !== 'support') allSupport = false;
      minNet = Math.min(minNet, Number.isFinite(row.netPixels) ? row.netPixels : 0);
      minGain = Math.min(minGain, Number.isFinite(row.gainedPixels) ? row.gainedPixels : 0);
      minLost = Math.min(minLost, Number.isFinite(row.lostPixels) ? row.lostPixels : 0);
    }
    if (!Number.isFinite(minNet)) minNet = 0;
    if (!Number.isFinite(minGain)) minGain = 0;
    if (!Number.isFinite(minLost)) minLost = 0;
    if (regressed) regressGroups += 1;
    else if (allSupport) supportGroups += 1;
    else neutralGroups += 1;
    totalNet += minNet;
    totalGain += minGain;
    totalLost += minLost;
    if (regressed || allSupport) {
      groups.push({
        group: groupContexts[gi].group, views: views.length,
        verdict: regressed ? 'regression' : 'support',
        netPixels: minNet, gainedPixels: minGain, lostPixels: minLost,
      });
    }
    if (regressed) return { failed: false, qualified: false, supportGroups, regressGroups, neutralGroups, totalNet, totalGain, totalLost, groups };
    const remaining = groupContexts.length - gi - 1;
    if (supportGroups + remaining < MIN_SUPPORT) {
      return { failed: false, qualified: false, supportGroups, regressGroups, neutralGroups, totalNet, totalGain, totalLost, groups };
    }
  }
  return {
    failed: false,
    qualified: supportGroups >= MIN_SUPPORT && regressGroups === 0,
    supportGroups, regressGroups, neutralGroups, totalNet, totalGain, totalLost, groups,
  };
}

/* ───────────────────────────────── main entry ─────────────────────────────── */

function baseStats() {
  return {
    eligibleDefs: 0, scannedDefs: 0, shortlistedDefs: 0, exactEvaluatedDefs: 0,
    qualifiedDefs: 0, emittedDefs: 0,
    omittedUnscanned: 0, omittedNotShortlisted: 0, omittedQualifiedNotEmitted: 0,
    skippedBoxes: 0, skippedBoxErrors: 0, exactEvaluationErrors: 0,
    usableViews: 0, independentViewGroups: 0, duplicateShaViews: 0, groupsUsed: 0, groupsOver32: false,
  };
}

function targetResult(base, needRow, extra = {}) {
  return {
    partId: base.partId,
    basePart: base.basePart,
    baseSize: base.baseSize,
    status: needRow.status,
    candidates: [],
    reasons: [needRow.reason || needRow.status],
    truncated: false,
    trigger: {
      status: needRow.status,
      truncated: needRow.status === 'triggered',
      full: needRow.full,
      covered: needRow.covered,
      omitted: needRow.omitted,
      round: needRow.round,
      maxTrials: needRow.maxTrials,
    },
    stats: baseStats(),
    ...extra,
  };
}

/**
 * Produce bounded cross-footprint shape-evidence proposals only for targets
 * whose original same-footprint auto domain is provably truncated.
 */
export function shapeEvidenceCandidates(model, catalog, contexts, targetIds, options = {}) {
  const errors = [];
  const warnings = [];
  const targets = {};
  const putTarget = (id, value) => {
    Object.defineProperty(targets, id, { value, enumerable: true, configurable: true, writable: true });
  };
  const globalStats = {
    targets: 0, triggeredTargets: 0, expandedTargets: 0, noSupportTargets: 0, insufficientTargets: 0,
    candidatesEmitted: 0, truncatedTargets: 0, usableViews: 0, independentViewGroups: 0,
    duplicateShaViews: 0, groupsUsed: 0, groupsOver32: false,
  };
  const fail = (code, msg) => {
    errors.push({ code, msg });
    return {
      format: SHAPE_EVIDENCE_FORMAT, version: SHAPE_EVIDENCE_VERSION, ok: false,
      errors, warnings, targets, stats: globalStats, limitations: [...SHAPE_EVIDENCE_LIMITATIONS],
      identityAccepted: false, applied: 0, [SHAPE_EVIDENCE_INTERNAL]: true,
    };
  };
  if (!isObj(model) || !Array.isArray(model.parts)) return fail('shape-evidence-model-invalid', 'model 必须是含 parts 数组的对象');
  if (!isObj(catalog) || !isObj(catalog.parts)) return fail('shape-evidence-catalog-invalid', 'catalog 必须含 parts 表');
  if (!Array.isArray(contexts)) return fail('shape-evidence-contexts-invalid', 'contexts 必须是已登记视角数组');
  const trials = resolveMaxTrials(options);
  if (trials === null) return fail('shape-evidence-options-invalid', 'options.maxTrials 必须是 0..100 的整数');
  const needs = shapeEvidenceNeeded(model, catalog, targetIds, trials);
  if (needs.ok !== true) return fail('shape-evidence-targets-invalid', `形状证据目标/触发参数非法：${needs.errors.join(',')}`);
  globalStats.targets = needs.targets.length;
  globalStats.triggeredTargets = needs.targets.filter((r) => r.status === 'triggered').length;
  if (globalStats.triggeredTargets === 0) {
    for (const needRow of needs.targets) {
      const target = model.parts.find((p) => isObj(p) && p.id === needRow.partId) || null;
      const baseDef = target ? getDef(catalog, target.part) : null;
      putTarget(needRow.partId, targetResult({
        partId: needRow.partId,
        basePart: isObj(target) ? String(target.part ?? '') : null,
        baseSize: isObj(baseDef) && Array.isArray(baseDef.size) ? baseDef.size.slice() : null,
      }, needRow));
    }
    return {
      format: SHAPE_EVIDENCE_FORMAT, version: SHAPE_EVIDENCE_VERSION, ok: true,
      errors, warnings, targets, stats: globalStats, limitations: [...SHAPE_EVIDENCE_LIMITATIONS],
      identityAccepted: false, applied: 0, [SHAPE_EVIDENCE_INTERNAL]: true,
    };
  }

  const th = SHAPE_EVIDENCE_THRESHOLDS;
  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) return fail('shape-evidence-catalog-invalid', 'catalog 缺少可用的 parts 表');
  const sink = createIssueSink();
  const prepared = prepareContexts(model, catalog, catalogMap, contexts, { ...CORRECTION_EVIDENCE_THRESHOLDS, ...th }, sink);
  if (sink.errors.length) {
    for (const e of sink.errors) errors.push({ code: e.code, msg: e.msg });
    return fail('shape-evidence-contexts-invalid', `已登记视角无法用于形状证据准备：${sink.errors[0].code}`);
  }
  const preparedContexts = prepared.prepared;
  const usableViews = preparedContexts.filter((c) => c.usable).length;
  globalStats.usableViews = usableViews;
  globalStats.independentViewGroups = prepared.independentViewGroups;
  globalStats.duplicateShaViews = prepared.duplicateShaViews;
  for (const w of sink.warnings) warnings.push({ code: w.code, msg: w.msg, ...(w.photoId ? { photoId: w.photoId } : {}) });

  const groupMap = new Map();
  for (const ctx of preparedContexts) {
    if (!ctx.usable) continue;
    if (!groupMap.has(ctx.independenceGroup)) groupMap.set(ctx.independenceGroup, []);
    groupMap.get(ctx.independenceGroup).push(ctx);
  }
  const groups = [...groupMap.entries()].sort((a, b) => a[0] - b[0]).map(([group, views]) => ({ group, views }));
  globalStats.groupsUsed = groups.length;
  const groupsOver32 = prepared.independentViewGroups > GROUPS_OVER;
  globalStats.groupsOver32 = groupsOver32;
  if (groups.length > MAX_GROUPS) {
    return fail('shape-evidence-too-many-groups', `独立视角组 ${groups.length} 超出共享上下文上限 ${MAX_GROUPS}`);
  }
  if (groupsOver32) {
    warnings.push({
      code: 'shape-evidence-many-independent-groups',
      msg: `独立视角组 ${prepared.independentViewGroups} 个超过 ${GROUPS_OVER}：全部 ${groups.length} 组纳入轮廓证据评估并披露，不裁剪额外回退视角`,
    });
  }

  for (const needRow of needs.targets) {
    const targetId = needRow.partId;
    const target = model.parts.find((p) => isObj(p) && p.id === targetId) || null;
    const baseDef = target ? getDef(catalog, target.part) : null;
    const base = {
      partId: targetId,
      basePart: isObj(target) ? String(target.part ?? '') : null,
      baseSize: isObj(baseDef) && Array.isArray(baseDef.size) ? baseDef.size.slice() : null,
    };
    if (needRow.status !== 'triggered') {
      putTarget(targetId, targetResult(base, needRow));
      continue;
    }
    if (!isObj(target) || !isObj(baseDef) || !Array.isArray(baseDef.size)) {
      putTarget(targetId, targetResult(base, { ...needRow, status: 'invalid-target', reason: 'target-missing-or-unsupported' }));
      continue;
    }
    const stats = baseStats();
    stats.usableViews = usableViews;
    stats.independentViewGroups = prepared.independentViewGroups;
    stats.duplicateShaViews = prepared.duplicateShaViews;
    stats.groupsUsed = groups.length;
    stats.groupsOver32 = groupsOver32;
    const baseSize = baseDef.size.slice();

    // Full eligible cross-footprint family in deterministic part-number order.
    const eligibleParts = [];
    let eligibleTotal = 0;
    for (const partNo of Object.keys(catalog.parts).sort(byString)) {
      if (partNo === target.part) continue;
      const def = catalog.parts[partNo];
      if (!isObj(def) || !autoFamilySupported(baseDef, def)) continue;
      if (Array.isArray(def.size) && def.size.length === 2 && def.size[0] === baseSize[0] && def.size[1] === baseSize[1]) continue;
      if (!hypothesisGeometrySupported({ ...target, part: partNo }, def)) continue;
      eligibleTotal += 1;
      if (eligibleParts.length < MAX_ELIGIBLE) eligibleParts.push(partNo);
    }
    stats.eligibleDefs = eligibleTotal;
    stats.omittedUnscanned = eligibleTotal - eligibleParts.length;

    if (groups.length < MIN_SUPPORT || prepared.independentViewGroups < MIN_SUPPORT) {
      stats.groupsUsed = groups.length;
      putTarget(targetId, targetResult(base, needRow, {
        status: 'insufficient-independent-views',
        reasons: ['insufficient-independent-views', `independent-view-groups:${prepared.independentViewGroups}`, `required:${MIN_SUPPORT}`],
        stats,
      }));
      globalStats.insufficientTargets += 1;
      continue;
    }
    if (!eligibleParts.length) {
      putTarget(targetId, targetResult(base, needRow, {
        status: 'no-cross-footprint-catalog-family',
        reasons: ['no-cross-footprint-catalog-family'],
        stats,
        truncated: stats.omittedUnscanned > 0,
      }));
      continue;
    }

    const samplingGroups = groups.map((g) => {
      const ctx = g.views[0];
      return { ...groupSampling(ctx, ctx.baseIds.indexOf(targetId)), group: g.group, views: g.views.length };
    });

    const screened = [];
    for (const partNo of eligibleParts) {
      const def = catalog.parts[partNo];
      const cand = { ...target, part: partNo };
      let boxes;
      try { boxes = partBoxes(cand, def); } catch { stats.skippedBoxErrors += 1; continue; }
      if (!Array.isArray(boxes) || !boxes.length) { stats.skippedBoxErrors += 1; continue; }
      if (boxes.length > MAX_BOXES) { stats.skippedBoxes += 1; continue; }
      let approx;
      try { approx = approximateScore(boxes, samplingGroups); } catch { stats.skippedBoxErrors += 1; continue; }
      screened.push({ partNo, kind: String(def.kind ?? ''), size: Array.isArray(def.size) ? def.size.slice() : null, approx });
    }
    stats.scannedDefs = eligibleParts.length;
    stats.omittedNotShortlisted = Math.max(0, screened.length - MAX_SHORTLIST);
    screened.sort((a, b) => (b.approx.score - a.approx.score) || (b.approx.positiveGroups - a.approx.positiveGroups) || byString(a.partNo, b.partNo));
    const shortlist = screened.slice(0, MAX_SHORTLIST);
    stats.shortlistedDefs = shortlist.length;

    const exactRows = [];
    let evaluated = 0;
    let evalErrors = 0;
    for (const entry of shortlist) {
      evaluated += 1;
      const exact = evaluateCandidateOnGroups(catalog, model, target, targetId, entry.partNo, groups, th);
      if (exact.failed) { evalErrors += 1; continue; }
      if (!exact.qualified) continue;
      exactRows.push({
        part: entry.partNo,
        kind: entry.kind || String(getDef(catalog, entry.partNo)?.kind ?? ''),
        size: entry.size,
        supportGroups: exact.supportGroups,
        regressGroups: exact.regressGroups,
        neutralGroups: exact.neutralGroups,
        totalNetPixels: exact.totalNet,
        totalGainedPixels: exact.totalGain,
        totalLostPixels: exact.totalLost,
        groups: exact.groups,
        approxScore: round6(entry.approx.score),
      });
    }
    stats.exactEvaluatedDefs = evaluated;
    stats.exactEvaluationErrors = evalErrors;
    stats.qualifiedDefs = exactRows.length;
    exactRows.sort((a, b) => (b.supportGroups - a.supportGroups)
      || (b.totalNetPixels - a.totalNetPixels)
      || (b.totalGainedPixels - a.totalGainedPixels)
      || byString(a.part, b.part));
    const emitted = exactRows.slice(0, MAX_CANDIDATES).map((row) => ({
      ...row,
      reasons: [
        'multi-direction-shape-evidence',
        `distinct-footprint:${row.size ? row.size.join('x') : '?'}!=${baseSize.join('x')}`,
        `support-groups:${row.supportGroups}`,
        `regress-groups:${row.regressGroups}`,
        `net-pixels:${row.totalNetPixels}`,
      ],
    }));
    stats.emittedDefs = emitted.length;
    stats.omittedQualifiedNotEmitted = exactRows.length - emitted.length;
    const truncated = stats.omittedUnscanned > 0 || stats.omittedNotShortlisted > 0
      || stats.omittedQualifiedNotEmitted > 0 || stats.skippedBoxes > 0
      || stats.skippedBoxErrors > 0 || stats.exactEvaluationErrors > 0;
    const reasons = emitted.length
      ? ['shape-evidence-expanded', `emitted:${emitted.length}`, `qualified:${exactRows.length}`]
      : ['no-shape-supported-candidates', `scanned:${stats.scannedDefs}`, `shortlisted:${stats.shortlistedDefs}`];
    if (truncated) { reasons.push('bounded-expansion-truncated'); globalStats.truncatedTargets += 1; }
    if (groupsOver32) reasons.push('independent-view-groups-over-32');
    if (emitted.length) globalStats.expandedTargets += 1;
    else globalStats.noSupportTargets += 1;
    globalStats.candidatesEmitted += emitted.length;
    putTarget(targetId, targetResult(base, needRow, {
      status: emitted.length ? 'expanded' : 'no-shape-supported-candidates',
      candidates: emitted,
      reasons,
      stats,
      truncated,
    }));
  }

  return {
    format: SHAPE_EVIDENCE_FORMAT, version: SHAPE_EVIDENCE_VERSION, ok: errors.length === 0,
    errors, warnings, targets, stats: globalStats, limitations: [...SHAPE_EVIDENCE_LIMITATIONS],
    identityAccepted: false, applied: 0, [SHAPE_EVIDENCE_INTERNAL]: true,
  };
}

export default shapeEvidenceCandidates;
