/**
 * Phase 47 A: photo-driven design/pose guidance for the extended structure
 * search (`solveStructure(..., { extended: true, guided: true, contexts })`).
 *
 * Instead of treating the registered contexts as a bare count, this module
 * reads the *actual registered frames* relative to the baseline model and
 * turns the residual (photo-only "missing" foreground and model-only
 * "surplus" foreground) into a per-independent-group score for concrete
 * enumerated candidates at their concrete pose, before any strict trial.
 *
 * It reuses production pieces rather than re-deriving them:
 *   · `correction-evidence.prepareContexts` — provenance validation, the fixed
 *     baseline per view (`baselineFrame`, `warpStep`, baseline `owners` /
 *     `mask`) and SHA + unit-spherical-direction independence grouping;
 *   · the very same warp convention `fine-part-raster.warpFineRaster` uses
 *     (`warpStep`), and the same per-pixel owner raster sematics
 *     (`rasterizeFineView(boxTriangles, baselineFrame, { allowExpand: true })`)
 *     to project a candidate's added boxes into the view;
 *   · `collision/boxes.partBoxes` for the world boxes of a part at a pose.
 *
 * No new full-catalogue × full-pose fine projection is ever created: guidance
 * rasterizes only the handful of candidate add-parts that the bounded
 * enumeration already produced, one view at a time, inside a small budget.
 *
 * Design rules encoded here (all disclosed in `stats.guidance`):
 *   · one vote per independent group (duplicate SHA / near direction never
 *     adds weight; a group's views are merged with max, not sum);
 *   · a view that is clipped / touches the frame edge / is heavily tied
 *     (occlusion) has its weight reduced, and if too many usable views are
 *     risky the whole module abstains (fallback to the original order);
 *   · the candidate's added-part silhouette is compared, per usable view, to
 *     the *visible* residual: pixels the candidate covers must be photo-only
 *     missing pixels (not just any missing pixel); pixels it covers that are
 *     photo-background or baseline-correct cost support (conflict penalty);
 *     mirror metrics reward pixels it stops drawing on model-only surplus
 *     pixels (removed instance) without hiding what the photo needs;
 *   · single-view or conflicted evidence stays weak so it cannot promote a
 *     candidate on one tilted view alone;
 *   · the group cap (8) is applied by a deterministic *geometry* rule — group
 *     identity is the sorted set of member directions/shas (never traversal
 *     order, group id or photoId), first pick is reliability, then greedy
 *     farthest-direction coverage; views inside a group are also sorted by
 *     geometry. Available/used/omitted group & view counts are disclosed
 *     (`groupsAvailable/groupsUsed/groupsOmitted`, `viewsAvailable/
 *     viewsUsed/viewsOmitted`, `viewBudgetTruncated`) so forward/reversed or
 *     shuffled contexts pick the same set;
 *   · candidate-budget (`maxScoredCandidates`) and raster budget
 *     (`maxGuidanceRasters`) are candidate-atomic: a candidate is either fully
 *     scored across all chosen groups/views or left unscored with
 *     `omittedScores` + `partial:false` (never a prefix score);
 *     `scoredRequested = scoredCandidates + omittedScores` is conserved;
 *   · every count / boolean / bounded number is exposed; missing inputs make
 *     the module abstain with an explicit reason code instead of guessing.
 *
 * Pure, synchronous, deterministic, read-only. Returns plain JSON-safe summary
 * only (no paths, frames, masks, owners, pixels, ids or timestamps).
 */
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink as createCorrectionIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
} from '../repair/correction-evidence.js';
import { partBoxes } from '../collision/boxes.js';
import { getDef, isObj } from '../repair/group-geometry.js';
import { rasterizeFineView, warpFineRaster } from './fine-part-raster.js';
import { PLATE } from '../core.js';

export const STRUCTURE_GUIDANCE_FORMAT = 'brickkit-structure-guidance/1';
export const STRUCTURE_GUIDANCE_VERSION = 1;

/**
 * Fixed, disclosed guidance budgets (never relaxed by callers).
 * All numeric bounds are hard: excess candidates are counted as omitted and
 * the caller falls back to the original candidate order where needed.
 */
export const STRUCTURE_GUIDANCE_LIMITS = Object.freeze({
  /** Registered contexts read at all (over this → abstain). */
  maxGuidanceViews: 16,
  /** Independent groups used (extra groups are counted, unused). */
  maxGuidanceGroups: 8,
  /** Minimum residual component pixels to form a region. */
  minRegionPixels: 6,
  /** A view with at least this many photo foreground pixels on the frame edge is risky. */
  borderTouchPixels: 4,
  /** Share of usable views flagged risky above which guidance abstains. */
  maxRiskyViewRatio: 0.5,
  /** Candidate guidance score budget per solve (excess → counted omission, not scored). */
  maxScoredCandidates: 512,
  /** Hard cap on rasterization passes (candidate × view) in one solve. */
  maxGuidanceRasters: 1024,
  /** A view whose residual is smaller than this share of its photo foreground is treated as noise. */
  minResidualRatio: 0.0005,
  /** Per-view support weight: how much the missing/surplus pixel region is trusted. */
  strongSupport: 0.12,
});

const LIMITS = STRUCTURE_GUIDANCE_LIMITS;
const round4 = (v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : 0);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/* ───────────────────────── input-order-independent geometry keys ───────────────────────── */

/**
 * Unit spherical direction of one prepared context (from its registered pose).
 * Falls back to a deterministic zero vector if the direction is unavailable.
 */
function unitDirectionOf(ctx) {
  const d = ctx && Array.isArray(ctx.direction) && ctx.direction.length === 3
    ? ctx.direction.filter((v) => Number.isFinite(v))
    : null;
  if (d && d.length === 3) return d.slice();
  const pose = ctx && isObj(ctx.pose) ? ctx.pose : null;
  if (pose && Number.isFinite(pose.az) && Number.isFinite(pose.el)) {
    const a = (pose.az * Math.PI) / 180;
    const e = (pose.el * Math.PI) / 180;
    return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
  }
  return [0, 0, 0];
}

/** Stable string key for a direction vector (quantized; independent of traversal). */
function directionKey(vec) {
  return vec.map((v) => (Math.round(v * 1e6) / 1e6).toFixed(6)).join(',');
}

function angularDeg(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const clamped = Math.max(-1, Math.min(1, dot));
  return (Math.acos(clamped) * 180) / Math.PI;
}

function normalizeVec(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!(len > 1e-9)) return [0, 0, 0];
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Deterministic geometry descriptor for one independent group: the canonical
 * direction (normalized mean of its member directions), the sorted set of its
 * member direction keys (so a group is identified by geometry, never by its
 * traversal-assigned id or photoId), and its reliability (best view weight and
 * residual mass).
 */
function describeGroup(views, geoms) {
  const dirs = views.map((v) => geoms.get(v).direction);
  let sx = 0, sy = 0, sz = 0;
  for (const d of dirs) { sx += d[0]; sy += d[1]; sz += d[2]; }
  const mean = normalizeVec([sx, sy, sz]);
  const canonical = Math.hypot(mean[0], mean[1], mean[2]) > 1e-9 ? mean : (dirs[0] || [0, 0, 0]);
  const memberKeys = views.map((v) => geoms.get(v).directionKey).sort();
  const memberShas = views.map((v) => geoms.get(v).sha).sort();
  let maxWeight = 0;
  let missing = 0;
  let surplus = 0;
  for (const v of views) {
    if (v.weight > maxWeight) maxWeight = v.weight;
    if (v.missingPixels > missing) missing = v.missingPixels;
    if (v.surplusPixels > surplus) surplus = v.surplusPixels;
  }
  const residual = missing + surplus;
  return {
    views: views.slice().sort((a, b) => compareViewsByGeometry(a, b, geoms)),
    direction: canonical,
    directionKey: directionKey(canonical),
    memberKeys,
    memberShas,
    key: `${memberKeys.join('|')}#${memberShas.join('|')}`,
    maxWeight,
    residual,
  };
}

/** Group- and input-order-independent view comparator (geometry first). */
function compareViewsByGeometry(a, b, geoms) {
  const ga = geoms.get(a);
  const gb = geoms.get(b);
  if (ga.directionKey !== gb.directionKey) return ga.directionKey < gb.directionKey ? -1 : 1;
  if (ga.sha !== gb.sha) return ga.sha < gb.sha ? -1 : 1;
  // last-resort deterministic ties (should not happen for distinct usable views)
  return 0;
}

/**
 * Pick at most `limit` groups by a deterministic geometric rule that never
 * depends on traversal order, group id or photoId:
 *
 *   1. first group: highest reliability (`maxWeight`, then residual mass), ties
 *      by canonical direction key;
 *   2. then greedily add the group with the largest angular distance to the
 *      already chosen canonical directions (direction coverage), ties by
 *      reliability then direction key.
 *
 * This prefers direction coverage + reliability without ever letting input
 * order (forward vs reversed contexts, relabeled group ids) change the set.
 */
function selectGroupsByCoverage(groups, limit) {
  const remaining = groups.slice();
  const chosen = [];
  const rel = (g) => g.maxWeight * 1000 + (g.residual > 0 ? 1 : 0) * 100 + Math.min(99, Math.log2(1 + g.residual));
  const first = remaining.reduce((best, g) => {
    if (!best) return g;
    const dr = rel(g) - rel(best);
    if (dr !== 0) return dr > 0 ? g : best;
    return g.directionKey < best.directionKey ? g : best;
  }, null);
  if (!first) return chosen;
  chosen.push(first);
  remaining.splice(remaining.indexOf(first), 1);
  while (chosen.length < limit && remaining.length) {
    let best = null;
    let bestCov = -Infinity;
    for (const g of remaining) {
      let minAng = Infinity;
      for (const c of chosen) minAng = Math.min(minAng, angularDeg(g.direction, c.direction));
      if (!(minAng > -Infinity)) minAng = 0;
      if (best === null || minAng > bestCov + 1e-9
        || (Math.abs(minAng - bestCov) <= 1e-9 && (rel(g) > rel(best) + 1e-9
          || (Math.abs(rel(g) - rel(best)) <= 1e-9 && g.directionKey < best.directionKey)))) {
        best = g;
        bestCov = minAng;
      }
    }
    if (!best) break;
    chosen.push(best);
    remaining.splice(remaining.indexOf(best), 1);
  }
  return chosen;
}

/* ───────────────────────── connected components ───────────────────────── */

/**
 * 4-neighbour connected components of a 1-bit mask, sorted by area then
 * position (deterministic). Self-contained so guidance has no dependency on
 * private helpers in `structure-evidence`.
 */
function maskComponents(mask, w, h, minSize) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const components = [];
  let smallComponents = 0;
  let smallPixels = 0;
  for (let start = 0; start < n; start += 1) {
    if (!mask[start] || seen[start]) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    const pixels = [];
    let minPx = w, maxPx = 0, minPy = h, maxPy = 0;
    while (sp > 0) {
      const idx = stack[--sp];
      pixels.push(idx);
      const x = idx % w;
      const y = (idx - x) / w;
      if (x < minPx) minPx = x;
      if (x > maxPx) maxPx = x;
      if (y < minPy) minPy = y;
      if (y > maxPy) maxPy = y;
      if (x > 0 && mask[idx - 1] && !seen[idx - 1]) { seen[idx - 1] = 1; stack[sp++] = idx - 1; }
      if (x + 1 < w && mask[idx + 1] && !seen[idx + 1]) { seen[idx + 1] = 1; stack[sp++] = idx + 1; }
      if (y > 0 && mask[idx - w] && !seen[idx - w]) { seen[idx - w] = 1; stack[sp++] = idx - w; }
      if (y + 1 < h && mask[idx + w] && !seen[idx + w]) { seen[idx + w] = 1; stack[sp++] = idx + w; }
    }
    if (pixels.length < minSize) { smallComponents += 1; smallPixels += pixels.length; continue; }
    components.push({
      pixels,
      area: pixels.length,
      minPx, maxPx, minPy, maxPy,
      widthPx: maxPx - minPx + 1,
      heightPx: maxPy - minPy + 1,
    });
  }
  components.sort((a, b) => b.area - a.area || a.minPy - b.minPy || a.minPx - b.minPx);
  return { components, smallComponents, smallPixels };
}

/* ───────────────────────── per-view residual extraction ───────────────────────── */

/**
 * Extract the residual of one usable prepared context against the baseline.
 *
 * @returns {object|null}
 */
function extractView(ctx, limits) {
  const w = ctx.w;
  const h = ctx.h;
  const n = w * h;
  const photoMask = ctx.photoMask;
  const baseMask = ctx.baseMask;
  const baseOwners = ctx.baseOwners;
  if (!photoMask || !baseMask || !baseOwners || photoMask.length !== n) return null;

  const missing = new Uint8Array(n);
  const surplus = new Uint8Array(n);
  let missingPixels = 0;
  let surplusPixels = 0;
  for (let p = 0; p < n; p += 1) {
    const pm = photoMask[p] === 1;
    const bm = baseMask[p] === 1;
    if (pm && !bm) { missing[p] = 1; missingPixels += 1; }
    else if (!pm && bm) { surplus[p] = 1; surplusPixels += 1; }
  }

  // Border touch: how many photo foreground pixels lie on the frame edge.
  let borderTouch = 0;
  for (let x = 0; x < w; x += 1) {
    if (photoMask[x]) borderTouch += 1;
    if (photoMask[(h - 1) * w + x]) borderTouch += 1;
  }
  for (let y = 0; y < h; y += 1) {
    if (photoMask[y * w]) borderTouch += 1;
    if (photoMask[y * w + (w - 1)]) borderTouch += 1;
  }

  // Tie pixels in the baseline: occlusion ambiguity proxy.
  let tiePixels = 0;
  for (let p = 0; p < n; p += 1) if (baseOwners[p] === -2) tiePixels += 1;

  // Missing-residual first moments (projected area, centroid, bbox) used for
  // shape/aspect/anchor-position coherence of a candidate silhouette.
  let mSumX = 0, mSumY = 0;
  let mMinX = w, mMaxX = -1, mMinY = h, mMaxY = -1;
  for (let p = 0; p < n; p += 1) {
    if (!missing[p]) continue;
    const x = p % w;
    const y = (p - x) / w;
    mSumX += x; mSumY += y;
    if (x < mMinX) mMinX = x;
    if (x > mMaxX) mMaxX = x;
    if (y < mMinY) mMinY = y;
    if (y > mMaxY) mMaxY = y;
  }
  const missingStats = missingPixels > 0 ? {
    area: missingPixels,
    cx: mSumX / missingPixels,
    cy: mSumY / missingPixels,
    bboxW: Math.max(1, mMaxX - mMinX + 1),
    bboxH: Math.max(1, mMaxY - mMinY + 1),
  } : null;

  const missingComp = maskComponents(missing, w, h, limits.minRegionPixels);
  const surplusComp = maskComponents(surplus, w, h, limits.minRegionPixels);

  const photoFg = Number.isInteger(ctx.photoFgPixels) ? ctx.photoFgPixels : 0;
  const residualPixels = missingPixels + surplusPixels;
  const noiseFloor = Math.ceil(photoFg * limits.minResidualRatio) || 1;

  // Clipping risk: the *baseline* already loses foreground off the frame
  // (`baseOffCanvasPhoto > 0`) — that is a real framing loss, not a benign
  // silhouette edge that happens to touch the border. Border touches alone
  // only *reduce* trust, they do not make the view unusable.
  const clipped = ctx.baseOffCanvasPhoto > 0;
  const borderRisk = borderTouch >= limits.borderTouchPixels;
  const tieRisk = tiePixels > 0;
  const noise = residualPixels < noiseFloor;
  const risky = clipped || noise;
  // Trust weight in (0,1]: a clean view counts full; risky ones reduced.
  let weight = 1;
  if (clipped) weight *= 0.25;
  if (borderRisk) weight *= 0.5;
  if (tieRisk) weight *= 0.6;
  if (noise) weight = 0;

  return {
    ctx,
    w, h, n,
    photoMask, baseMask, baseOwners,
    missing, surplus,
    missingPixels, surplusPixels,
    missingStats,
    missingRegions: missingComp.components,
    surplusRegions: surplusComp.components,
    missingNoisePixels: missingComp.smallPixels,
    surplusNoisePixels: surplusComp.smallPixels,
    borderTouch,
    tiePixels,
    clipped,
    borderRisk,
    tieRisk,
    noise,
    risky,
    weight: round4(weight),
    group: ctx.independenceGroup,
  };
}

/* ───────────────────────── guidance model ───────────────────────── */

/**
 * Build a guidance model from the real registered contexts.
 *
 * @param {object} args { model, catalog, contexts }
 * @returns {object} guidance object (internal, not JSON-safe)
 */
export function buildStructureGuidance({ model, catalog, contexts, limits: overrideLimits = null } = {}) {
  const limits = { ...LIMITS, ...(isObj(overrideLimits) ? overrideLimits : {}) };
  const sink = createCorrectionIssueSink();
  const stats = {
    format: STRUCTURE_GUIDANCE_FORMAT,
    version: STRUCTURE_GUIDANCE_VERSION,
    engaged: false,
    reason: null,
    contexts: 0,
    prepared: 0,
    usableViews: 0,
    unusableViews: 0,
    independentGroups: 0,
    duplicateShaViews: 0,
    groupsAvailable: 0,
    groupsUsed: 0,
    groupsOmitted: 0,
    viewsAvailable: 0,
    viewsUsed: 0,
    viewsOmitted: 0,
    viewBudgetTruncated: false,
    residualViews: 0,
    riskyViews: 0,
    clippedViews: 0,
    borderTouchViews: 0,
    tieViews: 0,
    missingPixels: 0,
    surplusPixels: 0,
    missingRegions: 0,
    surplusRegions: 0,
    residualByGroup: [],
    budget: {
      maxGuidanceViews: limits.maxGuidanceViews,
      maxGuidanceGroups: limits.maxGuidanceGroups,
      maxScoredCandidates: limits.maxScoredCandidates,
      maxGuidanceRasters: limits.maxGuidanceRasters,
      minRegionPixels: limits.minRegionPixels,
      borderTouchPixels: limits.borderTouchPixels,
      maxRiskyViewRatio: limits.maxRiskyViewRatio,
    },
    scoredCandidates: 0,
    scoredRequested: 0,
    omittedScores: 0,
    partialScores: 0,
    candidateBudgetHit: false,
    scoringTruncated: false,
    rastersUsed: 0,
    rasterBudgetHit: false,
    orderChanged: false,
    scoreOrderChanges: 0,
    reranked: 0,
    maxScore: 0,
    minScore: 0,
  };

  const views = [];
  const abstain = (reason) => {
    stats.engaged = false;
    stats.reason = reason;
    return { engaged: false, reason, stats, views: [], groups: [], limits };
  };

  if (!Array.isArray(contexts) || contexts.length === 0) return abstain('no-contexts');
  stats.contexts = contexts.length;
  if (contexts.length > limits.maxGuidanceViews) return abstain('contexts-over-guidance-limit');

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) return abstain('invalid-catalog');

  let prep;
  try {
    prep = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  } catch {
    return abstain('prepare-contexts-failed');
  }
  stats.prepared = Array.isArray(prep.prepared) ? prep.prepared.length : 0;
  stats.independentGroups = Number.isInteger(prep.independentViewGroups) ? prep.independentViewGroups : 0;
  stats.duplicateShaViews = Number.isInteger(prep.duplicateShaViews) ? prep.duplicateShaViews : 0;
  if (sink.errors.length > 0) return abstain('context-provenance-failed');

  const usable = prep.prepared.filter((c) => c.usable === true);
  stats.usableViews = usable.length;
  stats.unusableViews = prep.prepared.length - usable.length;
  if (usable.length === 0) return abstain('no-usable-views');

  for (const ctx of usable) {
    let row;
    try {
      row = extractView(ctx, limits);
    } catch {
      row = null;
    }
    if (row) views.push(row);
  }
  if (!views.length) return abstain('residual-extraction-failed');

  // Group-level aggregation: one vote per independent group. Group membership
  // comes from `prepareContexts` (SHA-256 + unit-sphere <= 20 deg, polarity and
  // wrap handled there); here we re-key every group by *geometry* (sorted
  // member directions/shas) so nothing below depends on traversal order,
  // group number or photoId.
  const geoms = new Map();
  for (const view of views) {
    const ctx = view.ctx;
    const direction = unitDirectionOf(ctx);
    const sha = typeof ctx?.sha256 === 'string' ? ctx.sha256 : '';
    geoms.set(view, { direction, directionKey: directionKey(direction), sha });
  }
  const groupMap = new Map();
  for (const view of views) {
    const g = Number.isInteger(view.group) ? view.group : null;
    if (g === null) continue;
    if (!groupMap.has(g)) groupMap.set(g, []);
    groupMap.get(g).push(view);
  }
  const allGroups = [...groupMap.entries()].map(([id, list]) => {
    const desc = describeGroup(list, geoms);
    return {
      id,
      key: desc.key,
      direction: desc.direction,
      directionKey: desc.directionKey,
      memberKeys: desc.memberKeys,
      memberShas: desc.memberShas,
      maxWeight: desc.maxWeight,
      residual: desc.residual,
      views: desc.views,
      // aggregate stats for disclosure only
      viewCount: desc.views.length,
      residualViews: desc.views.filter((v) => v.missingPixels > 0 || v.surplusPixels > 0).length,
      riskyViews: desc.views.filter((v) => v.risky).length,
      missingPixels: desc.views.reduce((m, v) => Math.max(m, v.missingPixels), 0),
      surplusPixels: desc.views.reduce((m, v) => Math.max(m, v.surplusPixels), 0),
      missingRegions: desc.views.reduce((m, v) => Math.max(m, v.missingRegions.length), 0),
      surplusRegions: desc.views.reduce((m, v) => Math.max(m, v.surplusRegions.length), 0),
    };
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const groupsAvailable = allGroups.length;
  const viewsAvailable = views.length;
  const chosenGroups = selectGroupsByCoverage(allGroups, limits.maxGuidanceGroups);
  // Deterministic order of chosen groups: by canonical geometry key (not by
  // traversal/group id) so downstream iteration order is input-order free.
  const chosenSorted = chosenGroups.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const usedViews = [];
  for (const g of chosenSorted) {
    for (const v of g.views) usedViews.push(v);
  }

  stats.groupsAvailable = groupsAvailable;
  stats.groupsUsed = chosenSorted.length;
  stats.groupsOmitted = Math.max(0, groupsAvailable - chosenSorted.length);
  stats.viewsAvailable = viewsAvailable;
  stats.viewsUsed = usedViews.length;
  stats.viewsOmitted = Math.max(0, viewsAvailable - usedViews.length);
  stats.viewBudgetTruncated = stats.groupsOmitted > 0 || stats.viewsOmitted > 0;

  let missingTotal = 0;
  let surplusTotal = 0;
  let missingRegTotal = 0;
  let surplusRegTotal = 0;
  let riskyCount = 0;
  let clippedCount = 0;
  let borderCount = 0;
  let tieCount = 0;
  const byGroup = [];
  for (const g of chosenSorted) {
    byGroup.push({
      group: g.id,
      views: g.viewCount,
      residualViews: g.residualViews,
      maxWeight: round4(g.maxWeight),
      missingPixels: g.missingPixels,
      surplusPixels: g.surplusPixels,
      missingRegions: g.missingRegions,
      surplusRegions: g.surplusRegions,
      directionKey: g.directionKey,
    });
  }
  for (const view of usedViews) {
    missingTotal += view.missingPixels;
    surplusTotal += view.surplusPixels;
    missingRegTotal += view.missingRegions.length;
    surplusRegTotal += view.surplusRegions.length;
    if (view.risky) riskyCount += 1;
    if (view.clipped) clippedCount += 1;
    if (view.borderRisk) borderCount += 1;
    if (view.tieRisk) tieCount += 1;
  }
  stats.residualViews = usedViews.filter((v) => !v.noise && (v.missingPixels > 0 || v.surplusPixels > 0)).length;
  stats.riskyViews = riskyCount;
  stats.clippedViews = clippedCount;
  stats.borderTouchViews = borderCount;
  stats.tieViews = tieCount;
  stats.missingPixels = missingTotal;
  stats.surplusPixels = surplusTotal;
  stats.missingRegions = missingRegTotal;
  stats.surplusRegions = surplusRegTotal;
  stats.residualByGroup = byGroup;

  if (missingTotal + surplusTotal === 0) return abstain('no-residual');
  if (riskyCount / Math.max(1, usedViews.length) > limits.maxRiskyViewRatio) {
    return abstain('too-many-risky-views');
  }
  if (groupsAvailable === 0) return abstain('no-independent-groups');
  if (stats.residualViews === 0) return abstain('residual-below-noise');
  if (!usedViews.length) return abstain('no-independent-groups');

  stats.engaged = true;
  stats.reason = 'residual-guidance';
  return {
    engaged: true,
    reason: 'residual-guidance',
    stats,
    views: usedViews,
    groups: chosenSorted,
    groupsAvailable: allGroups,
    limits,
  };
}

/* ───────────────────────── candidate pose projection ───────────────────────── */

/**
 * Project one candidate's body (its added parts, or its removed instances) into
 * a view's fixed frame as a per-part fine box raster. Uses the exact production
 * rasterizer (`rasterizeFineView`) on triangles built from the part's world
 * boxes — the same axis-aligned boxes `partBoxes` gives — so there is no new
 * fine LDraw pass. We only ever rasterize the *candidate's own* affected parts
 * (boxes), not the full model, and only inside the raster budget.
 * @returns {object|null} raster or null when geometry is unavailable.
 */
function buildBoxTriangles(parts, catalog) {
  const items = [];
  for (const part of parts) {
    const def = getDef(catalog, part?.part);
    if (!def) return null;
    let boxes;
    try { boxes = partBoxes(part, def); } catch { return null; }
    if (!Array.isArray(boxes) || !boxes.length) return null;
    const tris = [];
    for (const b of boxes) {
      if (!b || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) continue;
      const x0 = b.x0, x1 = b.x1;
      const y0 = b.y0 * PLATE, y1 = b.y1 * PLATE;
      const z0 = b.z0, z1 = b.z1;
      const v = [
        [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1],
        [x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1],
      ];
      // 6 faces × 2 triangles.
      const faces = [
        [0, 3, 2, 1], // bottom (-y)
        [4, 5, 6, 7], // top (+y)
        [0, 1, 5, 4], // -z
        [2, 3, 7, 6], // +z
        [0, 4, 7, 3], // -x
        [1, 2, 6, 5], // +x
      ];
      for (const [a, b1, c, d] of faces) {
        tris.push(...v[a], ...v[b1], ...v[c]);
        tris.push(...v[a], ...v[c], ...v[d]);
      }
    }
    if (!tris.length) continue;
    items.push({ id: `${part.id ?? '_p'}`, triangles: Float64Array.from(tris) });
  }
  return items.length ? items : null;
}

/**
 * Warp a candidate's box raster into the view's photo pixel grid with the same
 * `warpStep` convention as `warpFineRaster`.
 */
function warpCandidateRaster(raster, ctx) {
  const warped = warpFineRaster(raster, ctx.warpStep, ctx.w, ctx.h);
  const off = (() => {
    // Forward map the in-mask pixels to count what lands off the photo grid.
    const { offX, offY, rw, rh, mask } = raster;
    const { cx, cy, cosR, sinR, scale, dx, dy } = ctx.warpStep;
    let offPhoto = 0;
    for (let ly = 0; ly < rh; ly += 1) {
      const sy = offY + ly;
      const dmy = sy + 0.5 - cy;
      const basePx = cx - sinR * dmy;
      const basePy = cy + cosR * dmy;
      const row = ly * rw;
      for (let lx = 0; lx < rw; lx += 1) {
        if (!mask[row + lx]) continue;
        const dmx = offX + lx + 0.5 - cx;
        const px = (basePx + cosR * dmx) * scale + dx;
        const py = (basePy + sinR * dmx) * scale + dy;
        if (px < 0 || px >= ctx.w || py < 0 || py >= ctx.h) offPhoto += 1;
      }
    }
    return offPhoto;
  })();
  return { mask: warped.mask, owners: warped.owners, inFrameFg: warped.inFrameFg, offPhoto: off };
}

/**
 * Project a world point (x/z studs, y plates) into photo pixel space using the
 * view's fixed baseline frame and its registration warp step. Returns [px, py]
 * or null when the frame cannot project.
 */
function projectWorldToPhoto(ctx, at) {
  const frame = ctx.baselineFrame;
  const project = frame && frame.frame && typeof frame.frame.project === 'function' ? frame.frame.project : null;
  if (!project || !Array.isArray(at) || at.length < 3) return null;
  let p;
  try {
    p = project(at[0], at[1] * PLATE, at[2]);
  } catch {
    return null;
  }
  if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null;
  const w = ctx.warpStep;
  if (!w) return [p[0], p[1]];
  // Invert the inverse-warp: warpFineRaster maps photo -> raster lattice via
  // sx = cx + cosR*invS*(x...), so here map raster screen -> photo pixel as
  // px = (cx + cosR*(dmx) - sinR*(dmy)) * scale + dx with dmx = p[0]-cx etc.
  const dmx = p[0] - w.cx;
  const dmy = p[1] - w.cy;
  const px = (w.cx + w.cosR * dmx - w.sinR * dmy) * w.scale + w.dx;
  const py = (w.cy + w.sinR * dmx + w.cosR * dmy) * w.scale + w.dy;
  return [px, py];
}

/**
 * Measure how well a candidate's added-part silhouette explains the photo
 * residual in one view.
 *
 * Signals (all bounded to [0,1], all from real pixels + shared projection):
 *   - silhouette overlap: fraction of the candidate's newly covered pixels
 *     that were photo-only *missing* pixels (visible contour + projected
 *     area);
 *   - conflict: fraction of the candidate silhouette sitting on model-only
 *     surplus pixels (it would draw where the photo shows background);
 *   - shape coherence: projected bounding-box area match and aspect ratio
 *     match against the missing residual (width/height vs height);
 *   - anchor alignment: distance between the candidate's snap anchor point
 *     projection and the missing-region centroid.
 */
function scoreAddedInView(guidanceView, items, ctx, anchorPoint) {
  let raster;
  try {
    raster = rasterizeFineView(items, ctx.baselineFrame, { allowExpand: true });
  } catch {
    return null;
  }
  if (!raster || raster.degenerate === true) return null;
  const warped = warpCandidateRaster(raster, ctx);
  const { w, h, n } = guidanceView;
  const { mask: candMask } = warped;
  if (!candMask || candMask.length !== n) return null;

  let covered = 0;
  let onMissing = 0;
  let onPhoto = 0;
  let onSurplus = 0;
  let cMinX = w, cMaxX = -1, cMinY = h, cMaxY = -1;
  let cSumX = 0, cSumY = 0;
  for (let p = 0; p < n; p += 1) {
    if (!candMask[p]) continue;
    covered += 1;
    const x = p % w;
    const y = (p - x) / w;
    if (x < cMinX) cMinX = x;
    if (x > cMaxX) cMaxX = x;
    if (y < cMinY) cMinY = y;
    if (y > cMaxY) cMaxY = y;
    cSumX += x; cSumY += y;
    if (guidanceView.photoMask[p] === 1) onPhoto += 1;
    if (guidanceView.missing[p]) onMissing += 1;
    if (guidanceView.surplus[p]) onSurplus += 1;
  }
  if (covered === 0) {
    return { support: 0, conflict: 0, shape: 0, anchorAlign: 0, covered: 0, offPhoto: warped.offPhoto };
  }
  const precision = clamp01(onMissing / covered);
  // Recall: how much of the view's missing residual the candidate explains (projected area).
  const recall = guidanceView.missingPixels > 0 ? clamp01(onMissing / guidanceView.missingPixels) : 0;
  const support = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  // Covering surplus pixels is a conflict for an *added* part (it would draw
  // where the photo shows background); covering neither is neutral.
  const conflict = clamp01(onSurplus / covered);

  // Shape coherence against the *whole* missing residual (projected area,
  // width/height ratio). Missing-pixel statistics are cheap first moments.
  const mp = guidanceView.missingStats;
  let shape = 0;
  let anchorAlign = 0;
  if (mp && mp.area > 0) {
    // bbox from candidate pixels
    const cW = Math.max(1, cMaxX - cMinX + 1);
    const cH = Math.max(1, cMaxY - cMinY + 1);
    const cArea = covered;
    const aScore = clamp01(Math.min(cArea, mp.area) / Math.max(cArea, mp.area));
    const cAspect = cW / cH;
    const mAspect = mp.bboxW / Math.max(1, mp.bboxH);
    const r = Math.max(cAspect, mAspect) / Math.max(1e-6, Math.min(cAspect, mAspect));
    // aspect similarity: 1 when equal, decays to ~0 at 4x mismatch
    const rScore = clamp01(1 - Math.log(r) / Math.log(4));
    shape = clamp01(0.5 * aScore + 0.5 * rScore);
    const ccx = cSumX / covered;
    const ccy = cSumY / covered;
    const diag = Math.hypot(w, h);
    const d = Math.hypot(ccx - mp.cx, ccy - mp.cy) / diag;
    anchorAlign = clamp01(1 - d);
    if (anchorPoint) {
      const dAnchor = Math.hypot(anchorPoint[0] - mp.cx, anchorPoint[1] - mp.cy) / diag;
      anchorAlign = clamp01(0.5 * anchorAlign + 0.5 * clamp01(1 - dAnchor));
    }
  }
  return {
    support: round4(support),
    conflict: round4(conflict),
    shape: round4(shape),
    anchorAlign: round4(anchorAlign),
    covered,
    onMissing,
    onPhoto,
    onSurplus,
    offPhoto: warped.offPhoto,
  };
}

/**
 * Measure how much of a removed instance's baseline silhouette into photo
 * background (surplus) the removal explains, and how much photo-needed
 * (missing) foreground it hides (conflict for a removal).
 */
function scoreRemovedInView(guidanceView, removedIds) {
  const removedSet = new Set(removedIds);
  const { n, baseOwners, ctx } = guidanceView;
  const ownerIndex = new Map();
  for (let o = 0; o < ctx.baseIds.length; o += 1) {
    if (removedSet.has(ctx.baseIds[o])) ownerIndex.set(o, ctx.baseIds[o]);
  }
  if (!ownerIndex.size) return null;
  let own = 0;
  let onSurplus = 0;
  let onMissing = 0;
  for (let p = 0; p < n; p += 1) {
    const o = baseOwners[p];
    if (o >= 0 && ownerIndex.has(o)) {
      own += 1;
      if (guidanceView.surplus[p]) onSurplus += 1;
      if (guidanceView.missing[p]) onMissing += 1;
    }
  }
  if (own === 0) return { support: 0, conflict: 0, own: 0 };
  const support = clamp01(onSurplus / own);
  const conflict = clamp01(onMissing / own);
  return { support: round4(support), conflict: round4(conflict), own, onSurplus, onMissing };
}

/* ───────────────────────── candidate scoring ───────────────────────── */

/**
 * Score an enumerated candidate against the guidance model.
 *
 * Multi-view aggregation: per independent group we take the *best* (max)
 * support across that group's usable views (never sum), subtract the group's
 * conflict, weight by the view's trust (`weight`), and then average the
 * per-group contributions (each group contributes at most one vote). This
 * makes duplicate / same-direction views unable to inflate support and keeps
 * single-view or conflicted evidence weak.
 *
 * Budget semantics (candidate-atomic, never a favourable prefix):
 *   - the candidate-budget (`maxScoredCandidates`) and the raster budget
 *     (`maxGuidanceRasters`) are checked *whole* before any work; if a
 *     candidate cannot be scored completely across all of its chosen groups'
 *     usable views, it is left unscored (`scored:false`, reason
 *     `raster-budget-exhausted` / `score-budget-exhausted`) and counted in
 *     `stats.omittedScores`; no partial prefix score is ever returned as a
 *     scored candidate.
 *   - `stats.scoredRequested` counts every admissible request,
 *     `stats.scoredCandidates` counts fully scored ones and
 *     `stats.omittedScores` the unscored ones (so requested = scored + omitted),
 *     so the helper budget is real and self-consistent.
 *
 * @returns {{ scored:boolean, score:number, supportGroups:number,
 *   groups:number[], perGroup:object[], conflict:boolean,
 *   abstainReason:string|null, partial:boolean }}
 */
export function scoreGuidanceCandidate(guidance, cand, deps) {
  const out = {
    scored: false,
    score: 0,
    supportGroups: 0,
    groups: [],
    perGroup: [],
    conflict: false,
    abstainReason: null,
    partial: false,
  };
  if (!guidance || guidance.engaged !== true) { out.abstainReason = 'not-engaged'; return out; }
  const stats = guidance.stats;
  if (!cand || !Array.isArray(cand.addParts) || !Array.isArray(cand.removeIds)) {
    out.abstainReason = 'invalid-candidate';
    return out;
  }
  const { catalog } = deps || {};
  if (!catalog) { out.abstainReason = 'no-catalog'; return out; }

  stats.scoredRequested = (Number.isInteger(stats.scoredRequested) ? stats.scoredRequested : 0) + 1;
  const treasury = (reason) => {
    out.abstainReason = reason;
    out.partial = false;
    stats.omittedScores = (Number.isInteger(stats.omittedScores) ? stats.omittedScores : 0) + 1;
    return out;
  };
  if (stats.scoredCandidates >= guidance.limits.maxScoredCandidates) {
    stats.candidateBudgetHit = true;
    return treasury('score-budget-exhausted');
  }

  const added = cand.addParts;
  const removed = cand.removeIds;
  let items = null;
  let anchorAt = null;
  if (added.length) {
    try { items = buildBoxTriangles(added, catalog); } catch { items = null; }
    if (!items) { out.abstainReason = 'candidate-geometry-unavailable'; return out; }
    // The candidate's anchor position: the world `at` of the added part.
    const a0 = added[0];
    if (a0 && Array.isArray(a0.at)) anchorAt = a0.at;
  }

  // Candidate-atomic raster budget: an added candidate needs one raster per
  // chosen usable view (order is deterministic from geometry); refuse it
  // whole rather than scoring an arbitrary / favourable prefix.
  const usableViews = guidance.views.filter((view) => view.weight > 0);
  const neededRasters = added.length && items ? usableViews.length : 0;
  const rastersRemaining = Math.max(0, guidance.limits.maxGuidanceRasters - stats.rastersUsed);
  if (neededRasters > 0 && neededRasters > rastersRemaining) {
    stats.rasterBudgetHit = true;
    return treasury('raster-budget-exhausted');
  }

  // Per-group best view contribution (groups iterated in their deterministic
  // geometry-key order; views inside each group in deterministic order).
  const groupBest = new Map();
  const viewGroupKey = new Map();
  if (Array.isArray(guidance.groups) && guidance.groups.length) {
    for (const g of guidance.groups) {
      for (const v of g.views) viewGroupKey.set(v, g.key);
    }
  }
  for (const view of usableViews) {
    const group = viewGroupKey.has(view) ? viewGroupKey.get(view) : `g:${view.group}`;
    let support = 0;
    let conflict = 0;
    let shape = 0;
    let anchorAlign = 0;
    let measured = false;

    if (added.length && items) {
      stats.rastersUsed += 1;
      const anchorPhoto = anchorAt ? projectWorldToPhoto(view.ctx, anchorAt) : null;
      const row = scoreAddedInView(view, items, view.ctx, anchorPhoto);
      if (row) {
        measured = true;
        support = row.support;
        conflict = row.conflict;
        shape = row.shape || 0;
        anchorAlign = row.anchorAlign || 0;
      }
    }
    if (removed.length) {
      const row = scoreRemovedInView(view, removed);
      if (row) {
        measured = true;
        support = Math.max(support, row.support);
        conflict = Math.max(conflict, row.conflict);
      }
    }
    if (!measured) continue;

    // Shape / anchor coherence is a mild tie-breaker (not a replacement for
    // pixel overlap): 90% silhouette overlap (F1 against the missing residual),
    // 10% shape/aspect/anchor alignment.
    const coherence = 0.5 * shape + 0.5 * anchorAlign;
    const supportTerm = 0.9 * support + 0.1 * coherence;
    const weightedSupport = supportTerm * view.weight;
    const weightedConflict = conflict * view.weight;
    const contribution = weightedSupport - weightedConflict;
    const prev = groupBest.get(group);
    if (!prev || contribution > prev.contribution) {
      groupBest.set(group, {
        group,
        viewWeight: view.weight,
        support: round4(support),
        conflict: round4(conflict),
        shape: round4(shape),
        anchorAlign: round4(anchorAlign),
        contribution: round4(contribution),
        weightedSupport: round4(weightedSupport),
      });
    }
  }

  // Group-key order is deterministic (geometry key); within a group order is
  // fixed by construction, so sort only by the geometry-derived key.
  const entries = [...groupBest.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : b[1].contribution - a[1].contribution));
  if (!entries.length) {
    out.abstainReason = 'no-view-measured';
    stats.omittedScores = (Number.isInteger(stats.omittedScores) ? stats.omittedScores : 0) + 1;
    return out;
  }

  out.scored = true;
  out.groups = entries.map(([, v]) => v.group);
  out.perGroup = entries.map(([, v]) => v);
  // Average over groups so a duplicated view cannot add weight.
  const total = entries.reduce((sum, [, v]) => sum + v.contribution, 0);
  out.score = round4(total / entries.length);
  out.supportGroups = entries.filter(([, v]) => v.contribution > 0).length;
  out.conflict = entries.some(([, v]) => v.conflict > v.support && v.conflict > 0);
  stats.scoredCandidates += 1;
  return out;
}

export default {
  buildStructureGuidance,
  scoreGuidanceCandidate,
  STRUCTURE_GUIDANCE_FORMAT,
  STRUCTURE_GUIDANCE_VERSION,
  STRUCTURE_GUIDANCE_LIMITS,
};
