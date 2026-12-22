/**
 * Phase 45 A: bounded structural candidate enumeration around real multi-view
 * hints. Pure, synchronous, deterministic and read-only.
 *
 * Three atomic hypothesis kinds are generated (never just single-part
 * replacement loops):
 *   - `add`      add exactly one new part snapped onto a hinted parent stud
 *                (in place) or onto an adjacent free stud / adjacent parent
 *                (neighbouring part) — real `snapPart` clutch only;
 *   - `remove`   remove a detachable redundant instance (dependency-closed,
 *                1..2 parts, never a strictly locked part);
 *   - `rebuild`  remove a hinted adjacent region of 1..2 instances and
 *                re-assemble 1..2 new parts: 1→1, 1→2, 2→1 and 2→2, using
 *                freed in-place parent studs, hinted re-assembly anchors,
 *                adjacent/neighbour free studs and **new parent-child chains**
 *                between the freshly added parts.
 *
 * Every candidate is prefiltered with the same hard rules the strict evaluator
 * applies (rigid catalogue geometry, valid coordinates, no collision, locked /
 * occupied anchor reuse never allowed) so the separate trial budget is not
 * wasted on impossible branches. The enumeration itself is bounded by a
 * separate `maxCandidates` cap, a probe cap and explicit per-dimension limits;
 * every omitted branch is counted and disclosed. Candidate ordering mixes
 * round-robin strata (anchor × design, group × composition × design pair) so
 * the kept set stays diverse instead of exhausting one design or one anchor;
 * the final list is evidence-sorted.
 *
 * Colour of an added part is only an ESTIMATE (removed part / parent colour);
 * nothing is ever marked confirmed and identity is never inferred.
 */
import { partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import { partConnectors, snapPart } from '../connectors/matching.js';
import {
  boxesSignature,
  byString,
  connectorsSignature,
  getDef,
  isCenterTubeReceptor,
  isObj,
  validPlacedCoords,
} from './group-geometry.js';
import { r6 } from '../geom/transforms.js';
import { hypothesisGeometrySupported } from './part-hypotheses-candidates.js';
import { isPureSnapDependencyLock } from './part-hypotheses-locks.js';

export const STRUCTURE_SEARCH_FORMAT = 'brickkit-structure-search/1';

/**
 * Bounded "common brick / plate" family used by the automatic part-number
 * domain. It is deliberately small, ordered small-and-common first, and is
 * NEVER claimed to be the whole catalogue: `stats.domain.omittedByScope`
 * discloses every catalogue part outside it. A caller that needs another
 * domain must pass explicit `partNumbers`.
 */
export const AUTO_PART_FAMILY = Object.freeze([
  '3024', '3005', '3023', '3004', '3022', '3003', '3623', '3622', '3021', '3002',
  '3710', '3010', '3020', '3001', '3666', '3009', '3460', '3008', '3031', '3032',
  '3034', '3035', '2456', '3007',
]);

/** Preferred companion designs for new parent-child / sibling pairs. */
const PREFERRED_COMPANIONS = Object.freeze(['3024', '3005', '3023', '3004', '3022', '3003']);

export const STRUCTURE_SEARCH_LIMITS = Object.freeze({
  maxAnchors: 12,
  maxRemoveIds: 8,
  maxGroups: 8,
  maxScanEntries: 128,
  maxExplicitPartNumbers: 48,
  maxAutoPartNumbers: 24,
  maxAdjacentSites: 2,
  maxNeighborSites: 2,
  // Distinct WORLD-physical poses per (design, parent stud) — rotations/receptors
  // that give identical world boxes+connectors are deduped first, so a symmetric
  // 1x1 part counts once (no fake truncation) while a 1x2 brick counts its 4
  // distinct positions. Exceeding the cap is disclosed structurally.
  maxPosesPerDesign: 8,
  maxPosesForDouble: 8,
  // Probe cap for the non-analytic connector families (ball/socket, bar/clip,
  // pin/hole, minifig…); hitting it is disclosed as pose truncation.
  maxFallbackPoseProbes: 48,
  maxCandidatesDefault: 96,
  maxCandidatesLimit: 240,
  probeFactor: 8,
  maxRemovedParts: 2,
  maxAddedParts: 2,
});

const ROTATIONS = Object.freeze([0, 90, 180, 270]);

const probePart = (partNo) => ({ id: '_probe', part: partNo, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, color: 1, step: 1 });
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function numIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  if (typeof extra.part === 'string' && extra.part) out.part = extra.part;
  return out;
}

/**
 * Resolve the bounded added-part design domain.
 *  - `partNumbers === undefined`: bounded auto family (bricks/plates), honest
 *    truncation disclosed (`exhaustive:false`, `omittedByScope` counted);
 *  - explicit `partNumbers`: exactly the requested (supported) part numbers,
 *    in request order, capped and disclosed.
 */
export function resolveStructureDomain(catalog, partNumbers, rawLimits = null) {
  const limits = { ...STRUCTURE_SEARCH_LIMITS, ...(isObj(rawLimits) ? rawLimits : {}) };
  const errors = [];
  const diagnostics = [];
  const catalogPartCount = isObj(catalog?.parts) ? Object.keys(catalog.parts).length : 0;
  const probe = (pno) => {
    const def = getDef(catalog, pno);
    if (!def) return null;
    try {
      return hypothesisGeometrySupported(probePart(pno), def) ? def : null;
    } catch {
      return null;
    }
  };
  if (partNumbers === undefined) {
    const list = [];
    for (const pno of AUTO_PART_FAMILY) {
      if (list.length >= limits.maxAutoPartNumbers) break;
      if (probe(pno)) list.push(pno);
    }
    const domain = {
      source: 'auto',
      family: 'bricks-plates-bounded',
      partNumbers: list,
      count: list.length,
      catalogPartCount,
      omittedByScope: Math.max(0, catalogPartCount - list.length),
      omittedByCap: 0,
      exhaustive: false,
    };
    if (domain.omittedByScope > 0) {
      diagnostics.push(numIssue('auto-domain-bounded',
        `自动件号域是有界常用砖/板族（${list.length} 个件号），目录另有 ${domain.omittedByScope} 个件号未纳入，不声称全目录`,
        { omitted: domain.omittedByScope }));
    }
    return { ok: true, errors, diagnostics, domain };
  }
  if (!Array.isArray(partNumbers) || partNumbers.length === 0) {
    errors.push(numIssue('invalid-part-numbers', 'options.partNumbers 必须是非空的件号字符串数组'));
    return { ok: false, errors, diagnostics, domain: null };
  }
  const ordered = [];
  const seen = new Set();
  for (const raw of partNumbers) {
    if (typeof raw !== 'string' || !raw.trim()) {
      errors.push(numIssue('invalid-part-numbers', 'options.partNumbers 的每一项都必须是非空件号字符串'));
      return { ok: false, errors, diagnostics, domain: null };
    }
    const pno = raw.trim();
    if (seen.has(pno)) continue;
    seen.add(pno);
    ordered.push(pno);
  }
  let candidateList = ordered;
  let omittedByCap = 0;
  if (candidateList.length > limits.maxExplicitPartNumbers) {
    omittedByCap = candidateList.length - limits.maxExplicitPartNumbers;
    candidateList = candidateList.slice(0, limits.maxExplicitPartNumbers);
    diagnostics.push(numIssue('part-numbers-truncated',
      `options.partNumbers 超过 ${limits.maxExplicitPartNumbers} 个上限，${omittedByCap} 个件号未使用`,
      { omitted: omittedByCap }));
  }
  const valid = [];
  const unknown = [];
  const unsupported = [];
  for (const pno of candidateList) {
    if (!getDef(catalog, pno)) { unknown.push(pno); continue; }
    if (!probe(pno)) { unsupported.push(pno); continue; }
    valid.push(pno);
  }
  if (unknown.length) {
    diagnostics.push(numIssue('part-number-unknown', `options.partNumbers 中 ${unknown.length} 个件号不在目录，已忽略`, { omitted: unknown.length }));
  }
  if (unsupported.length) {
    diagnostics.push(numIssue('part-number-unsupported', `options.partNumbers 中 ${unsupported.length} 个件号不是可求解的刚性几何，已忽略`, { omitted: unsupported.length }));
  }
  if (!valid.length) {
    errors.push(numIssue('invalid-part-numbers', 'options.partNumbers 中没有可用的目录件号'));
    return { ok: false, errors, diagnostics, domain: null };
  }
  // Dropped explicit part numbers (unknown to the catalogue or not rigidly
  // supported) are a REAL omission inside the requested explicit domain:
  // they must never leave `exhaustive:true` behind.
  const omittedByUnknown = unknown.length;
  const omittedByUnsupported = unsupported.length;
  const dropped = omittedByUnknown + omittedByUnsupported;
  const domain = {
    source: 'explicit',
    family: null,
    partNumbers: valid,
    count: valid.length,
    requested: ordered.length,
    unknown,
    unsupported,
    catalogPartCount,
    omittedByScope: 0,
    omittedByCap,
    omittedByUnknown,
    omittedByUnsupported,
    omittedByDropped: dropped,
    exhaustive: omittedByCap === 0 && dropped === 0,
  };
  return { ok: true, errors, diagnostics, domain };
}

/** Evidence score of a candidate; final hypotheses are ordered by it. */
export function structureCandidateScore(candidate) {
  const support = Number.isFinite(candidate?.support) ? candidate.support : 0;
  const siteRank = Number.isFinite(candidate?.siteRank) ? candidate.siteRank : 0;
  const kindRank = candidate?.kind === 'rebuild' ? 3 : candidate?.kind === 'add' ? 2 : 1;
  return support * 1000 + siteRank * 100 + kindRank * 10;
}

function candidateOrderKey(candidate) {
  const adds = (candidate.addParts || [])
    .map((a) => `${a.part}|${Array.isArray(a.at) ? a.at.join(',') : ''}|${a.rot ?? 0}|${a.up || '+y'}|${a.snap?.on || ''}`)
    .sort(byString)
    .join(';');
  return `${(candidate.removeIds || []).slice().sort(byString).join(',')}|${adds}`;
}

const kindRankOf = (kind) => (kind === 'rebuild' ? 3 : kind === 'add' ? 2 : 1);

export function compareStructureCandidates(a, b) {
  return structureCandidateScore(b) - structureCandidateScore(a)
    || (b.support ?? 0) - (a.support ?? 0)
    || (b.siteRank ?? 0) - (a.siteRank ?? 0)
    || kindRankOf(b.kind) - kindRankOf(a.kind)
    || (a.designRank ?? 999) - (b.designRank ?? 999)
    || (a.poseRank ?? 0) - (b.poseRank ?? 0)
    || byString(candidateOrderKey(a), candidateOrderKey(b));
}

function studReceptorCompatible(stud, rec) {
  if (!stud || !rec) return false;
  if ((stud.kind === 'top' || stud.kind === 'side') && rec.kind === 'antistud') return stud.dir === rec.dir;
  if (stud.kind === 'ball' && rec.kind === 'socket') return true;
  if (stud.kind === 'bar' && rec.kind === 'clip') return true;
  if (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle')) return true;
  if (stud.kind === 'minifig' && rec.kind === 'minifig') return stud.role === 'peg' && rec.role === 'socket';
  if (stud.kind === 'top' && rec.kind === 'minifig') return rec.role === 'socket' && stud.dir === rec.dir;
  return false;
}

/**
 * Declared local-neighbourhood scope of the structural search (a design bound,
 * NOT a hidden cut). It is disclosed verbatim in `stats.enumeration.scope`;
 * anything missed *inside* this scope (poses, companions, chain anchors, sites)
 * is separately flagged/counted as truncation.
 */
export function structureEnumerationScope(rawLimits = null) {
  const limits = { ...STRUCTURE_SEARCH_LIMITS, ...(isObj(rawLimits) ? rawLimits : {}) };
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
    companionDesigns: 'all-supported-domain-designs',
    chainAnchors: 'all-top-studs-of-first-added-part',
    doubleAddSites: 'all-rebuild-sites',
    dedupe: 'world-boxes+connectors+part',
  };
}

/**
 * Bounded structural candidate enumeration.
 *
 * @param {object} ctx
 * @param {object} ctx.model read-only baseline model
 * @param {object} ctx.catalog merged catalog
 * @param {object} ctx.baselineContext result of collectBaselineContext
 * @param {object} ctx.baselineStructure result of analyzeBaselineStructure
 * @param {object} ctx.hints normalized hints from normalizeStructureHints
 * @param {object} ctx.domain resolved domain from resolveStructureDomain
 * @param {Map} ctx.locks baseline locks Map (with structured provenance)
 * @param {Set<string>} ctx.kinds allowed kinds subset of add/remove/rebuild
 * @param {object} [ctx.limits] limit overrides (maxCandidates / probeLimit / ...)
 * @returns {{candidates:object[], counts:object, diagnostics:object[],
 *   truncated:boolean, reasons:string[]}}
 */
export function enumerateStructureCandidates(ctx) {
  const {
    model, catalog, baselineContext, baselineStructure, hints, domain, locks, kinds,
  } = ctx;
  const limits = { ...STRUCTURE_SEARCH_LIMITS, ...(isObj(ctx.limits) ? ctx.limits : {}) };
  const maxCandidates = Math.max(1, Math.min(limits.maxCandidatesLimit, limits.maxCandidates ?? limits.maxCandidatesDefault));
  const probeLimit = Math.max(1, limits.probeLimit ?? maxCandidates * limits.probeFactor);

  const baselineGraph = baselineStructure.graph;
  const byId = baselineContext.byId;
  const indexById = baselineContext.indexById;
  const designs = domain.partNumbers.slice();
  const designDefs = new Map();
  for (const pno of designs) designDefs.set(pno, getDef(catalog, pno));
  const designIndex = new Map(designs.map((pno, i) => [pno, i]));
  const designSet = new Set(designs);
  const prefiltered = {
    geometry: 0, collision: 0, collisionCheckFailed: 0, lockedParent: 0, occupied: 0, dangling: 0,
  };
  const counts = {
    probes: 0, probeLimit, generated: 0, deduped: 0, kept: 0,
    prefiltered,
    byKind: { add: 0, remove: 0, rebuild: 0 },
    strata: { add: 0, remove: 0, rebuild: 0 },
  };
  const diagnostics = [];
  const state = {
    stop: false,
    probeLimitHit: false,
    probes: 0,
    generated: 0,
    deduped: 0,
    seen: new Set(),
    candidates: [],
    pose: {
      truncated: false,
      truncatedKeys: 0,
      omittedDistinctLowerBound: 0,
      omittedCombos: 0,
      mismatches: 0,
      modes: {},
    },
    poseKeys: new Set(),
  };

  let maxStep = 1;
  for (const p of model.parts) {
    if (isObj(p) && Number.isInteger(p.step) && p.step > maxStep) maxStep = p.step;
  }
  const addedStep = maxStep + 1;
  const usedIds = new Set(baselineStructure.ids);
  const freshIds = [];
  for (let i = 1; freshIds.length < 4; i++) {
    const id = `s${i}`;
    if (!usedIds.has(id)) freshIds.push(id);
  }

  const lockState = (id) => {
    if (!locks || typeof locks.has !== 'function' || !locks.has(id)) return 'none';
    return isPureSnapDependencyLock(locks, id) ? 'auto' : 'strict';
  };

  const placementCache = new Map();
  const geomCache = new Map();
  const neighborCache = new Map();

  const geomOf = (part) => {
    const key = `${part.part}|${Array.isArray(part.at) ? part.at.join(',') : ''}|${part.rot ?? 0}|${part.up || '+y'}|${part.snot ?? 0}`;
    if (geomCache.has(key)) return geomCache.get(key);
    let row = null;
    const def = designDefs.get(part.part) || getDef(catalog, part.part);
    if (def) {
      try {
        const boxes = partBoxes(part, def);
        const conn = partConnectors(part, def);
        row = { def, boxes, conn, boxSig: boxesSignature(boxes), connSig: connectorsSignature(conn) };
      } catch {
        row = null;
      }
    }
    geomCache.set(key, row);
    return row;
  };

  const estimateColor = (preferredParts) => {
    for (const p of preferredParts) {
      if (isObj(p) && Number.isInteger(p.color) && p.color >= 0) return p.color;
    }
    return 1;
  };

  const neighborIdsOf = (id) => {
    if (neighborCache.has(id)) return neighborCache.get(id);
    const out = [];
    for (const other of baselineStructure.ids) {
      if (other === id) continue;
      if (baselineGraph.pairsOf(id, other).length) out.push(other);
    }
    neighborCache.set(id, out);
    return out;
  };

  const centerOfPart = (id) => {
    const boxes = baselineGraph.boxOf(id);
    if (!Array.isArray(boxes) || !boxes.length) return null;
    let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity; let z0 = Infinity; let z1 = -Infinity;
    for (const b of boxes) {
      if (!isObj(b)) continue;
      if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) continue;
      x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
      y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
      z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1);
    }
    if (!Number.isFinite(x0)) return null;
    return [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
  };

  // —— world-physical pose enumeration (complete for small domains) ——
  // Local geometry key of one design at a given up/rotation (part origin at 0):
  // two placements have identical world boxes+connectors iff their local shape
  // key is equal and their world `at` is equal. Equivalent rotations of a
  // symmetric part (e.g. 1x1 brick rot 0/90/180/270) therefore collapse into
  // ONE distinct world pose before any cap, so they never cause fake truncation.
  const poseGeomCache = new Map();
  const poseGeometryOf = (partNo, up, rot, partDef) => {
    const key = `${partNo}|${up}|${rot}`;
    if (poseGeomCache.has(key)) return poseGeomCache.get(key);
    let row = null;
    if (partDef) {
      try {
        const probe = { id: '_pose', part: partNo, at: [0, 0, 0], rot, up, snot: 0 };
        const conn = partConnectors(probe, partDef);
        row = {
          conn,
          localKey: `${boxesSignature(partBoxes(probe, partDef))}#${connectorsSignature(conn)}`,
        };
      } catch {
        row = null;
      }
    }
    poseGeomCache.set(key, row);
    return row;
  };

  const notePlacementResult = (cacheKey, res) => {
    if (res.complete || state.poseKeys.has(cacheKey)) return;
    state.poseKeys.add(cacheKey);
    state.pose.truncated = true;
    state.pose.truncatedKeys += 1;
    state.pose.omittedDistinctLowerBound += Math.max(0, res.omittedDistinctLowerBound || 0);
    state.pose.omittedCombos += Math.max(0, res.omittedCombos || 0);
    state.pose.modes[res.mode] = (state.pose.modes[res.mode] || 0) + 1;
  };

  /**
   * Distinct world-physical placements of one design onto one parent stud.
   *
   *  - Plain stud↔antistud interfaces (`top`/`side` parent stud with only
   *    `antistud` child receptors): the real `snapPart` translation formula is
   *    reproduced analytically for EVERY compatible (rotation, receptor) pair,
   *    deduped by world geometry (local shape key + `at`), and every distinct
   *    pose is returned up to `maxPoses`. Anything beyond the cap is reported
   *    with an exact omitted count (`complete:false`, `omittedDistinctLowerBound`).
   *  - Other connector families (pin/hole, bar/clip, ball/socket, minifig…)
   *    are enumerated through real `snapPart` calls up to
   *    `limits.maxFallbackPoseProbes` probes and deduped by real placed geometry;
   *    hitting the probe or pose cap marks the result incomplete with a lower
   *    bound of omitted poses / untried compatible pairs.
   *  - `complete:true` means every world-distinct pose of this (design, anchor)
   *    inside the declared enumeration was produced (no local truncation).
   */
  const placementsOnParent = ({
    parentKey, parentPart, parentDef, parentConn, studIndex, partNo, partDef, maxPoses,
  }) => {
    const cacheKey = `${parentKey}|${studIndex}|${partNo}|${maxPoses}`;
    if (placementCache.has(cacheKey)) return placementCache.get(cacheKey);
    const result = {
      placements: [],
      complete: true,
      mode: 'analytic',
      totalCombos: 0,
      triedCombos: 0,
      distinctTotal: 0,
      omittedDistinctLowerBound: 0,
      omittedCombos: 0,
    };
    const anchor = parentConn?.studs?.[studIndex];
    if (!anchor || !parentPart || !parentDef || !partDef) {
      placementCache.set(cacheKey, result);
      return result;
    }
    const combos = [];
    for (const rot of ROTATIONS) {
      const geom = poseGeometryOf(partNo, anchor.dir, rot, partDef);
      if (!geom) continue;
      for (const rec of geom.conn.receptors || []) {
        if (isCenterTubeReceptor(rec)) continue; // center-tube sockets are not auto-used (same rule as part-hypotheses anchors; they place on a half-stud off-grid)
        if (!studReceptorCompatible(anchor, rec)) continue;
        combos.push({ rot, rec, geom });
      }
    }
    result.totalCombos = combos.length;
    if (!combos.length) {
      placementCache.set(cacheKey, result);
      return result;
    }
    const exact = (anchor.kind === 'top' || anchor.kind === 'side')
      && combos.every((c) => c.rec.kind === 'antistud');
    const seen = new Set();
    const distinct = [];
    if (exact) {
      for (const c of combos) {
        const at = [
          r6(anchor.pos[0] - c.rec.pos[0]),
          r6(anchor.pos[1] - c.rec.pos[1]),
          r6(anchor.pos[2] - c.rec.pos[2]),
        ];
        const worldKey = `${c.geom.localKey}|${at.join(',')}`;
        if (seen.has(worldKey)) continue;
        seen.add(worldKey);
        distinct.push({
          at, rot: c.rot, up: anchor.dir, snot: 0, receptor: c.rec.index, stud: studIndex,
        });
      }
      result.triedCombos = combos.length;
      result.distinctTotal = distinct.length;
      if (distinct.length > maxPoses) {
        result.placements = distinct.slice(0, maxPoses);
        result.complete = false;
        result.omittedDistinctLowerBound = distinct.length - maxPoses; // exact count
      } else {
        result.placements = distinct;
      }
      notePlacementResult(cacheKey, result);
      placementCache.set(cacheKey, result);
      return result;
    }
    // fallback: real snapPart enumeration in deterministic rotation / receptor order
    result.mode = 'snappart';
    const fallbackCap = Math.max(1, limits.maxFallbackPoseProbes);
    for (const c of combos) {
      if (result.triedCombos >= fallbackCap) break;
      result.triedCombos += 1;
      let snapped;
      try {
        snapped = snapPart(parentPart, parentDef, studIndex, { id: '_child', part: partNo, rot: c.rot }, partDef, c.rec.index, { under: false });
      } catch {
        continue;
      }
      if (!Array.isArray(snapped.at) || !validPlacedCoords(snapped, partDef)) continue;
      let worldKey;
      try {
        worldKey = `${boxesSignature(partBoxes(snapped, partDef))}#${connectorsSignature(partConnectors(snapped, partDef))}`;
      } catch {
        continue;
      }
      if (seen.has(worldKey)) continue;
      seen.add(worldKey);
      distinct.push({
        at: snapped.at.slice(), rot: snapped.rot, up: snapped.up, snot: snapped.snot ?? 0,
        receptor: c.rec.index, stud: studIndex,
      });
      if (distinct.length > maxPoses) break; // proved ≥1 distinct pose is omitted
    }
    result.distinctTotal = distinct.length;
    if (result.triedCombos >= combos.length) {
      result.placements = distinct.slice(0, maxPoses);
      if (distinct.length > maxPoses) {
        result.complete = false;
        result.omittedDistinctLowerBound = distinct.length - maxPoses;
      }
    } else {
      result.complete = false;
      result.placements = distinct.slice(0, maxPoses);
      result.omittedCombos = combos.length - result.triedCombos;
      result.omittedDistinctLowerBound = distinct.length > maxPoses ? distinct.length - maxPoses : 0;
    }
    notePlacementResult(cacheKey, result);
    placementCache.set(cacheKey, result);
    return result;
  };

  // Real `snapPart` verification of one enumerated placement (cached). For the
  // analytic stud↔antistud path the result is provably identical; any
  // analytic/reality mismatch is skipped and disclosed as pose truncation.
  const placementVerifyCache = new Map();
  const verifyPlacement = ({
    parentKey, parentPart, parentDef, partNo, partDef, placement,
  }) => {
    const key = `${parentKey}|${placement.stud}|${partNo}|${placement.at.join(',')}|${placement.rot}|${placement.up}|${placement.receptor}`;
    if (placementVerifyCache.has(key)) return placementVerifyCache.get(key);
    let placed = null;
    try {
      const snapped = snapPart(parentPart, parentDef, placement.stud,
        { id: '_child', part: partNo, rot: placement.rot }, partDef, placement.receptor, { under: false });
      if (Array.isArray(snapped.at) && validPlacedCoords(snapped, partDef)) {
        placed = {
          at: snapped.at.slice(),
          rot: snapped.rot,
          up: snapped.up,
          snot: snapped.snot ?? 0,
          receptor: placement.receptor,
          stud: placement.stud,
        };
      }
    } catch {
      placed = null;
    }
    if (placed === null) state.pose.mismatches += 1;
    placementVerifyCache.set(key, placed);
    return placed;
  };

  const buildAddedPart = ({ id, partNo, color, step, parentId, placement }) => ({
    id,
    part: partNo,
    color,
    at: placement.at.slice(),
    rot: placement.rot,
    up: placement.up,
    snot: placement.snot ?? 0,
    snap: { on: parentId, stud: placement.stud, receptor: placement.receptor },
    step,
  });

  const prefilterCandidate = (spec) => {
    const removedSet = new Set(spec.removeIds);
    const addParts = spec.addParts;
    const geoms = [];
    for (const a of addParts) {
      const g = geomOf(a);
      if (!g) return { ok: false, reason: 'geometry' };
      if (!hypothesisGeometrySupported(a, g.def) || !validPlacedCoords(a, g.def)) return { ok: false, reason: 'geometry' };
      geoms.push(g);
    }
    for (let i = 0; i < addParts.length; i++) {
      const a = addParts[i];
      const parentId = a.snap.on;
      if (!baselineStructure.idSet.has(parentId)) {
        if (removedSet.has(parentId) || !addParts.some((x) => x.id === parentId)) return { ok: false, reason: 'dangling' };
        continue;
      }
      if (removedSet.has(parentId)) return { ok: false, reason: 'dangling' };
      const lstate = lockState(parentId);
      if (lstate === 'strict') return { ok: false, reason: 'lockedParent' };
      if (lstate === 'auto') {
        const owner = baselineStructure.occupiedStuds.get(parentId)?.get(a.snap.stud);
        if (owner && !removedSet.has(owner)) return { ok: false, reason: 'occupied' };
      }
    }
    for (let i = 0; i < addParts.length; i++) {
      const a = addParts[i];
      const ga = geoms[i];
      for (const pid of baselineStructure.ids) {
        if (removedSet.has(pid)) continue;
        const oDef = baselineGraph.defOf(pid);
        const oBox = baselineGraph.boxOf(pid);
        const oConn = baselineGraph.connOf(pid);
        if (!oDef || !oBox || !oConn) return { ok: false, reason: 'geometry' };
        let hit;
        try {
          hit = partsCollide(a, ga.def, ga.boxes, byId.get(pid), oDef, oBox, { connA: ga.conn, connB: oConn });
        } catch {
          return { ok: false, reason: 'collisionCheckFailed' };
        }
        if (hit) return { ok: false, reason: 'collision' };
      }
      for (let j = 0; j < addParts.length; j++) {
        if (j === i) continue;
        const b = addParts[j];
        const gb = geoms[j];
        let hit;
        try {
          hit = partsCollide(a, ga.def, ga.boxes, b, gb.def, gb.boxes, { connA: ga.conn, connB: gb.conn });
        } catch {
          return { ok: false, reason: 'collisionCheckFailed' };
        }
        if (hit) return { ok: false, reason: 'collision' };
      }
    }
    return { ok: true };
  };

  // Physical dedupe signature: world-space boxes + connectors + part number.
  // Rotation / snap notation / absolute `at` are NOT part of the key because
  // two candidates with identical world geometry are the same physical change.
  const candidateSignature = (spec) => {
    const rows = [];
    for (const a of spec.addParts) {
      const g = geomOf(a);
      if (!g) return null;
      rows.push(`${a.part}|${g.boxSig}|${g.connSig}`);
    }
    rows.sort(byString);
    return `${spec.removeIds.slice().sort(byString).join(',')}\u0001${rows.join('\u0002')}`;
  };

  const attemptCandidate = (spec) => {
    if (state.stop) return null;
    state.probes += 1;
    if (state.probes > probeLimit) {
      state.stop = true;
      state.probeLimitHit = true;
      return null;
    }
    state.generated += 1;
    const pre = prefilterCandidate(spec);
    if (!pre.ok) {
      prefiltered[pre.reason] = (prefiltered[pre.reason] || 0) + 1;
      return null;
    }
    const sig = candidateSignature(spec);
    if (sig === null) {
      prefiltered.geometry += 1;
      return null;
    }
    if (state.seen.has(sig)) {
      state.deduped += 1;
      return null;
    }
    state.seen.add(sig);
    state.candidates.push({ ...spec, signature: sig });
    counts.byKind[spec.kind] = (counts.byKind[spec.kind] || 0) + 1;
    return spec;
  };

  // Every supported design in the resolved domain is a valid companion: no
  // hidden companion cap (the global enumeration cap / probe budget bound the
  // work and disclose any truncation).
  const companionDesigns = (partNoA) => {
    const out = [partNoA];
    for (const p of PREFERRED_COMPANIONS) {
      if (p !== partNoA && designSet.has(p)) out.push(p);
    }
    for (const p of designs) {
      if (!out.includes(p)) out.push(p);
    }
    return out;
  };

  const removalClosure = (ids) => {
    const closed = new Set();
    for (const id of ids) if (baselineStructure.idSet.has(id)) closed.add(id);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of model.parts) {
        if (!isObj(p) || typeof p.id !== 'string' || closed.has(p.id)) continue;
        const refs = [];
        if (isObj(p.snap) && typeof p.snap.on === 'string') refs.push(p.snap.on);
        if (typeof p.mount === 'string') refs.push(p.mount);
        if (typeof p.subassemblyAnchor === 'string') refs.push(p.subassemblyAnchor);
        if (refs.some((r) => closed.has(r))) {
          closed.add(p.id);
          grew = true;
        }
      }
    }
    return [...closed].sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
  };

  const findRemovedRef = (removedSet) => {
    const seen = new Set();
    const walk = (value, path, depth) => {
      if (depth > 8 || value === null || value === undefined) return null;
      if (typeof value === 'string') return removedSet.has(value) ? path : null;
      if (typeof value !== 'object' || seen.has(value)) return null;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          const hit = walk(value[i], `${path}[${i}]`, depth + 1);
          if (hit) return hit;
        }
        return null;
      }
      for (const key of Object.keys(value).sort(byString)) {
        const hit = walk(value[key], `${path}.${key}`, depth + 1);
        if (hit) return hit;
      }
      return null;
    };
    for (const key of Object.keys(model).sort(byString)) {
      if (key === 'parts') continue;
      const hit = walk(model[key], key, 1);
      if (hit) return hit;
    }
    return null;
  };

  // —— sites ——

  // Site-level hard prefilter (identical to the strict evaluator's lock rule):
  // a strictly locked parent can never receive a new child, and an occupied
  // parent stud is never free (for a pure snap-parent auto-protected parent
  // only an *unoccupied* endpoint may be clutched).
  const siteAllowed = (parentId, stud, removedSet) => {
    const state = lockState(parentId);
    if (state === 'strict') {
      prefiltered.lockedParent += 1;
      return false;
    }
    const owner = baselineStructure.occupiedStuds.get(parentId)?.get(stud);
    if (owner && !(removedSet && removedSet.has(owner))) {
      prefiltered.occupied += 1;
      return false;
    }
    return true;
  };

  const sitesForAddAnchor = (anchor) => {
    const parentConn = baselineGraph.connOf(anchor.parentId);
    const anchorStud = parentConn?.studs?.[anchor.stud];
    const occ = baselineStructure.occupiedStuds.get(anchor.parentId) || new Map();
    const sites = [];
    const seen = new Set();
    const addSite = (parentId, stud, siteRank, support) => {
      const key = `${parentId}\u0000${stud}`;
      if (seen.has(key)) return;
      if (!siteAllowed(parentId, stud, null)) return;
      seen.add(key);
      sites.push({ parentId, stud, siteRank, support });
    };
    if (!anchorStud) return sites;
    if (!occ.has(anchor.stud)) addSite(anchor.parentId, anchor.stud, 2, anchor.support);
    else siteAllowed(anchor.parentId, anchor.stud, null);
    const free = [];
    for (const st of parentConn?.studs || []) {
      if (occ.has(st.index)) continue;
      if (st.index === anchor.stud) continue;
      free.push({ index: st.index, d: dist3(st.pos, anchorStud.pos) });
    }
    free.sort((a, b) => a.d - b.d || a.index - b.index);
    let sameParentTaken = 0;
    for (let i = 0; i < free.length && sameParentTaken < limits.maxAdjacentSites; i++) {
      const before = sites.length;
      addSite(anchor.parentId, free[i].index, 1, anchor.support);
      if (sites.length > before) sameParentTaken += 1;
    }
    let taken = 0;
    for (const nid of neighborIdsOf(anchor.parentId)) {
      if (taken >= limits.maxNeighborSites) break;
      const nConn = baselineGraph.connOf(nid);
      if (!nConn || !nConn.studs?.length) continue;
      const nOcc = baselineStructure.occupiedStuds.get(nid) || new Map();
      const cands = [];
      for (const st of nConn.studs) {
        if (nOcc.has(st.index)) continue;
        cands.push({ index: st.index, d: dist3(st.pos, anchorStud.pos) });
      }
      cands.sort((a, b) => a.d - b.d || a.index - b.index);
      if (cands.length) {
        addSite(nid, cands[0].index, 0, anchor.support);
        taken += 1;
      }
    }
    return sites;
  };

  const sitesForGroup = (removeIds, removedSet) => {
    const sites = [];
    const byKey = new Map();
    const addSite = (parentId, stud, siteRank, support) => {
      const key = `${parentId}\u0000${stud}`;
      const prior = byKey.get(key);
      if (!prior) {
        if (!siteAllowed(parentId, stud, removedSet)) return;
        const row = { parentId, stud, siteRank, support };
        byKey.set(key, row);
        sites.push(row);
        return;
      }
      if (siteRank > prior.siteRank) prior.siteRank = siteRank;
      if (support > prior.support) prior.support = support;
    };
    const centers = removeIds.map(centerOfPart).filter(Boolean);
    // 1) freed in-place parent studs (occupied in baseline by a removed part)
    for (const pid of baselineStructure.ids) {
      if (removedSet.has(pid)) continue;
      const occ = baselineStructure.occupiedStuds.get(pid);
      if (!occ || !occ.size) continue;
      for (const [stud, owner] of [...occ.entries()].sort((a, b) => a[0] - b[0])) {
        if (removedSet.has(owner)) addSite(pid, stud, 2, 0);
      }
    }
    // 2) hinted re-assembly anchors that are free after removal
    for (const a of hints.anchors) {
      if (removedSet.has(a.parentId)) continue;
      addSite(a.parentId, a.stud, 2, a.support);
    }
    // 3) adjacent free studs on the same parents next to primary sites
    const primary = sites.slice();
    let adjTaken = 0;
    const adjCap = limits.maxAdjacentSites * 2;
    for (const site of primary) {
      if (adjTaken >= adjCap) break;
      const pConn = baselineGraph.connOf(site.parentId);
      const anchorStud = pConn?.studs?.[site.stud];
      if (!anchorStud) continue;
      const occ = baselineStructure.occupiedStuds.get(site.parentId) || new Map();
      const free = [];
      for (const st of pConn.studs || []) {
        const owner = occ.get(st.index);
        if (owner && !removedSet.has(owner)) continue;
        if (byKey.has(`${site.parentId}\u0000${st.index}`)) continue;
        free.push({ index: st.index, d: dist3(st.pos, anchorStud.pos) });
      }
      free.sort((a, b) => a.d - b.d || a.index - b.index);
      for (let i = 0; i < free.length && i < limits.maxAdjacentSites; i++) {
        addSite(site.parentId, free[i].index, 1, 0);
        adjTaken += 1;
      }
    }
    // 4) remaining neighbours of the removed region: nearest free stud
    let neighTaken = 0;
    const seenNeighbor = new Set();
    for (const rid of removeIds) {
      if (neighTaken >= limits.maxNeighborSites) break;
      for (const nid of neighborIdsOf(rid)) {
        if (neighTaken >= limits.maxNeighborSites) break;
        if (removedSet.has(nid) || seenNeighbor.has(nid)) continue;
        seenNeighbor.add(nid);
        const nConn = baselineGraph.connOf(nid);
        const nOcc = baselineStructure.occupiedStuds.get(nid) || new Map();
        const cands = [];
        for (const st of nConn?.studs || []) {
          const owner = nOcc.get(st.index);
          if (owner && !removedSet.has(owner)) continue;
          if (byKey.has(`${nid}\u0000${st.index}`)) continue;
          const d = centers.length ? Math.min(...centers.map((c) => dist3(st.pos, c))) : 0;
          cands.push({ index: st.index, d });
        }
        cands.sort((a, b) => a.d - b.d || a.index - b.index);
        if (cands.length) {
          addSite(nid, cands[0].index, 0, 0);
          neighTaken += 1;
        }
      }
    }
    return sites.sort((a, b) => b.siteRank - a.siteRank || b.support - a.support
      || (indexById.get(a.parentId) ?? 0) - (indexById.get(b.parentId) ?? 0)
      || a.stud - b.stud);
  };

  // —— generators ——

  const wrap = (kind, iterator) => ({
    kind,
    done: false,
    next: () => {
      if (state.stop) return null;
      const r = iterator.next();
      if (r.done) return null;
      return r.value;
    },
  });

  function* addStratum(anchor, sites, partNo) {
    const partDef = designDefs.get(partNo);
    if (!partDef) return;
    // Site-major order (the declared site order, then distinct world poses per
    // site) — the historical add-path order: the anchor's in-place site is
    // enumerated first and its distinct world placements keep their own snap
    // notation before equivalent placements on neighbouring studs.
    for (const site of sites) {
      if (state.stop) return;
      const parentPart = byId.get(site.parentId);
      const parentDef = baselineGraph.defOf(site.parentId);
      const parentConn = baselineGraph.connOf(site.parentId);
      const plRes = placementsOnParent({
        parentKey: site.parentId, parentPart, parentDef, parentConn,
        studIndex: site.stud, partNo, partDef, maxPoses: limits.maxPosesPerDesign,
      });
      for (let pi = 0; pi < plRes.placements.length; pi++) {
        if (state.stop) return;
        const pl = verifyPlacement({
          parentKey: site.parentId, parentPart, parentDef, partNo, partDef, placement: plRes.placements[pi],
        });
        if (!pl) continue;
        const color = estimateColor([parentPart]);
        const addPart = buildAddedPart({
          id: freshIds[0], partNo, color, step: addedStep, parentId: site.parentId, placement: pl,
        });
        const cand = attemptCandidate({
          kind: 'add', removeIds: [], addParts: [addPart],
          support: anchor.support, siteRank: site.siteRank,
          designRank: designIndex.get(partNo) ?? 999, poseRank: pi,
          evidence: [`anchor:${anchor.parentId}:${anchor.stud}`],
        });
        if (cand) yield cand;
      }
    }
  }

  function* removeStratum(removeIds) {
    if (state.stop) return;
    const cand = attemptCandidate({
      kind: 'remove', removeIds, addParts: [],
      support: 1, siteRank: 2, designRank: -1, poseRank: 0,
      evidence: removeIds.map((id) => `remove:${id}`),
    });
    if (cand) yield cand;
  }

  function* rebuildSingleStratum(removeIds, removedSet, sites, partNo) {
    const partDef = designDefs.get(partNo);
    if (!partDef) return;
    const removedPart = byId.get(removeIds[0]);
    // Site-major order: declared sites (freed in-place / hint anchors /
    // adjacent / neighbour) in evidence order, then distinct world poses per
    // site. Trial stratification provides the site/pose diversity across shapes.
    for (const site of sites) {
      if (state.stop) return;
      const parentPart = byId.get(site.parentId);
      const parentDef = baselineGraph.defOf(site.parentId);
      const parentConn = baselineGraph.connOf(site.parentId);
      const plRes = placementsOnParent({
        parentKey: site.parentId, parentPart, parentDef, parentConn,
        studIndex: site.stud, partNo, partDef, maxPoses: limits.maxPosesPerDesign,
      });
      for (let pi = 0; pi < plRes.placements.length; pi++) {
        if (state.stop) return;
        const pl = verifyPlacement({
          parentKey: site.parentId, parentPart, parentDef, partNo, partDef, placement: plRes.placements[pi],
        });
        if (!pl) continue;
        const color = estimateColor([removedPart, parentPart]);
        const addPart = buildAddedPart({
          id: freshIds[0], partNo, color, step: addedStep, parentId: site.parentId, placement: pl,
        });
        const evidence = [`group:${removeIds.join('+')}`];
        if (site.support > 0) evidence.push(`anchor:${site.parentId}:${site.stud}`);
        const cand = attemptCandidate({
          kind: 'rebuild', removeIds, addParts: [addPart],
          support: 1 + (site.support || 0), siteRank: site.siteRank,
          designRank: designIndex.get(partNo) ?? 999, poseRank: pi,
          evidence,
        });
        if (cand) yield cand;
      }
    }
  }

  function* rebuildChainStratum(removeIds, removedSet, sites, partNoA, partNoB) {
    const defA = designDefs.get(partNoA);
    const defB = designDefs.get(partNoB);
    if (!defA || !defB) return;
    const removedPart = byId.get(removeIds[0]);
    const rows = [];
    let maxA = 0;
    let maxN = 0;
    for (const site of sites) {
      const parentPart = byId.get(site.parentId);
      const parentDef = baselineGraph.defOf(site.parentId);
      const parentConn = baselineGraph.connOf(site.parentId);
      const anchor = parentConn?.studs?.[site.stud];
      if (!anchor) continue;
      const plResA = placementsOnParent({
        parentKey: site.parentId, parentPart, parentDef, parentConn,
        studIndex: site.stud, partNo: partNoA, partDef: defA, maxPoses: limits.maxPosesForDouble,
      });
      if (!plResA.placements.length) continue;
      const probeGeom = poseGeometryOf(partNoA, anchor.dir, 0, defA);
      const nAnchors = probeGeom ? (probeGeom.conn.studs || []).filter((st) => st.kind === 'top').length : 0;
      if (!nAnchors) continue;
      maxA = Math.max(maxA, plResA.placements.length);
      maxN = Math.max(maxN, nAnchors);
      rows.push({ site, parentPart, parentDef, plResA, nAnchors });
    }
    if (!rows.length) return;
    // Fair axis order inside the stratum: top-stud anchor (fastest) → declared
    // site → first-part pose → second-part pose (slowest). Every declared site
    // and every top-stud anchor of the first added part therefore gets offered
    // before deeper pose combinations, so no single stud/pose fills the stratum.
    const maxB = limits.maxPosesForDouble;
    const prepared = new Map();
    const prepareA = (rowIdx, piA) => {
      const key = `${rowIdx}|${piA}`;
      if (prepared.has(key)) return prepared.get(key);
      const row = rows[rowIdx];
      const rawA = row.plResA.placements[piA];
      let entry = null;
      if (rawA) {
        const plA = verifyPlacement({
          parentKey: row.site.parentId, parentPart: row.parentPart, parentDef: row.parentDef,
          partNo: partNoA, partDef: defA, placement: rawA,
        });
        if (plA) {
          const colorA = estimateColor([removedPart, row.parentPart]);
          const partA = buildAddedPart({
            id: freshIds[0], partNo: partNoA, color: colorA, step: addedStep, parentId: row.site.parentId, placement: plA,
          });
          const geomA = geomOf(partA);
          if (geomA) {
            const anchorStuds = (geomA.conn?.studs || []).filter((st) => st.kind === 'top')
              .sort((x, y) => x.index - y.index);
            entry = {
              colorA, partA, geomA, anchorStuds,
              parentKeyA: `@${partA.id}|${partA.part}|${partA.at.join(',')}|${partA.rot}|${partA.up}`,
            };
          }
        }
      }
      prepared.set(key, entry);
      return entry;
    };
    for (let piB = 0; piB < maxB; piB++) {
      for (let piA = 0; piA < maxA; piA++) {
        for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
          if (state.stop) return;
          const row = rows[rowIdx];
          if (piA >= row.plResA.placements.length) continue;
          const prep = prepareA(rowIdx, piA);
          if (!prep) continue;
          const { site, parentDef } = row;
          const { colorA, partA, geomA, anchorStuds, parentKeyA } = prep;
          const evidenceBase = [`group:${removeIds.join('+')}`];
          if (site.support > 0) evidenceBase.push(`anchor:${site.parentId}:${site.stud}`);
          for (let anchorIdx = 0; anchorIdx < anchorStuds.length; anchorIdx++) {
            if (state.stop) return;
            const studAnchor = anchorStuds[anchorIdx];
            if (!studAnchor) continue;
            const plResB = placementsOnParent({
              parentKey: parentKeyA, parentPart: partA, parentDef: defA, parentConn: geomA.conn,
              studIndex: studAnchor.index, partNo: partNoB, partDef: defB, maxPoses: limits.maxPosesForDouble,
            });
            if (piB >= plResB.placements.length) continue;
            const plB = verifyPlacement({
              parentKey: parentKeyA, parentPart: partA, parentDef: defA,
              partNo: partNoB, partDef: defB, placement: plResB.placements[piB],
            });
            if (!plB) continue;
            const partB = buildAddedPart({
              id: freshIds[1], partNo: partNoB, color: colorA, step: addedStep, parentId: partA.id, placement: plB,
            });
            const cand = attemptCandidate({
              kind: 'rebuild', removeIds, addParts: [partA, partB],
              support: 1 + (site.support || 0), siteRank: site.siteRank,
              designRank: designIndex.get(partNoA) ?? 999, poseRank: piA * 100 + piB,
              evidence: [...evidenceBase, `new-parent-child:${partA.id}>${partB.id}`],
            });
            if (cand) yield cand;
          }
        }
      }
    }
  }

  function* rebuildSiblingStratum(removeIds, removedSet, sites, partNoA, partNoB) {
    const defA = designDefs.get(partNoA);
    const defB = designDefs.get(partNoB);
    if (!defA || !defB) return;
    const removedPart = byId.get(removeIds[0]);
    // Site pairs are ordered by combined anchor evidence first (strong + weak
    // anchors and freed + anchor sites mix instead of every pair being anchored
    // on the first site), then by combined site rank, then by declared order.
    const pairs = [];
    for (let i = 0; i < sites.length; i++) {
      for (let j = i + 1; j < sites.length; j++) {
        const a = sites[i];
        const b = sites[j];
        pairs.push({
          a, b, sup: (a.support || 0) + (b.support || 0), rank: (a.siteRank || 0) + (b.siteRank || 0), i, j,
        });
      }
    }
    pairs.sort((x, y) => y.sup - x.sup || y.rank - x.rank || x.i - y.i || x.j - y.j);
    const rows = [];
    let maxA = 0;
    for (const pair of pairs) {
      const siteA = pair.a;
      const siteB = pair.b;
      const parentPartA = byId.get(siteA.parentId);
      const parentDefA = baselineGraph.defOf(siteA.parentId);
      const parentConnA = baselineGraph.connOf(siteA.parentId);
      const parentPartB = byId.get(siteB.parentId);
      const parentDefB = baselineGraph.defOf(siteB.parentId);
      const parentConnB = baselineGraph.connOf(siteB.parentId);
      if (!parentPartA || !parentPartB || !parentDefA || !parentDefB || !parentConnA || !parentConnB) continue;
      const plResA = placementsOnParent({
        parentKey: siteA.parentId, parentPart: parentPartA, parentDef: parentDefA, parentConn: parentConnA,
        studIndex: siteA.stud, partNo: partNoA, partDef: defA, maxPoses: limits.maxPosesForDouble,
      });
      if (!plResA.placements.length) continue;
      const plResB = placementsOnParent({
        parentKey: siteB.parentId, parentPart: parentPartB, parentDef: parentDefB, parentConn: parentConnB,
        studIndex: siteB.stud, partNo: partNoB, partDef: defB, maxPoses: limits.maxPosesForDouble,
      });
      if (!plResB.placements.length) continue;
      maxA = Math.max(maxA, plResA.placements.length);
      rows.push({
        siteA, siteB, parentPartA, parentDefA, parentPartB, parentDefB, plResA, plResB,
      });
    }
    if (!rows.length) return;
    // Fair axis order inside the stratum: site pair (fastest) → first-part pose
    // → second-part pose (slowest). Every declared pair is offered at its first
    // distinct pose before any pair gets a second pose.
    const maxB = limits.maxPosesForDouble;
    for (let piB = 0; piB < maxB; piB++) {
      for (let piA = 0; piA < maxA; piA++) {
        for (const row of rows) {
          if (state.stop) return;
          const {
            siteA, siteB, parentPartA, parentDefA, parentPartB, parentDefB, plResA, plResB,
          } = row;
          if (piA >= plResA.placements.length || piB >= plResB.placements.length) continue;
          const plA = verifyPlacement({
            parentKey: siteA.parentId, parentPart: parentPartA, parentDef: parentDefA,
            partNo: partNoA, partDef: defA, placement: plResA.placements[piA],
          });
          if (!plA) continue;
          const plB = verifyPlacement({
            parentKey: siteB.parentId, parentPart: parentPartB, parentDef: parentDefB,
            partNo: partNoB, partDef: defB, placement: plResB.placements[piB],
          });
          if (!plB) continue;
          const colorA = estimateColor([removedPart, parentPartA]);
          const colorB = estimateColor([removedPart, parentPartB]);
          const partA = buildAddedPart({
            id: freshIds[0], partNo: partNoA, color: colorA, step: addedStep, parentId: siteA.parentId, placement: plA,
          });
          const partB = buildAddedPart({
            id: freshIds[1], partNo: partNoB, color: colorB, step: addedStep, parentId: siteB.parentId, placement: plB,
          });
          const evidence = [`group:${removeIds.join('+')}`];
          if (siteA.support > 0) evidence.push(`anchor:${siteA.parentId}:${siteA.stud}`);
          if (siteB.support > 0) evidence.push(`anchor:${siteB.parentId}:${siteB.stud}`);
          const cand = attemptCandidate({
            kind: 'rebuild', removeIds, addParts: [partA, partB],
            support: 1 + (siteA.support || 0) + (siteB.support || 0),
            siteRank: Math.min(siteA.siteRank, siteB.siteRank),
            designRank: designIndex.get(partNoA) ?? 999, poseRank: piA * 100 + piB,
            evidence,
          });
          if (cand) yield cand;
        }
      }
    }
  }

  // —— build strata per kind ——

  const strata = { add: [], remove: [], rebuild: [] };

  if (kinds.has('remove')) {
    for (const rid of hints.removeIds) {
      const closure = removalClosure([rid]);
      if (!closure.length) continue;
      if (closure.length > limits.maxRemovedParts) {
        diagnostics.push(numIssue('remove-scope-exceeded',
          `removeIds 中的 ${rid} 依赖闭包超过 ${limits.maxRemovedParts} 件，不可作为小区域移除`, { partId: rid, omitted: 1 }));
        continue;
      }
      const locked = closure.find((id) => lockState(id) === 'strict');
      if (locked) {
        diagnostics.push(numIssue('locked-target',
          `${locked} 被显式/确认/无法核验的锁保护，不生成移除候选`, { partId: locked, omitted: 1 }));
        continue;
      }
      const removedSet = new Set(closure);
      const ref = findRemovedRef(removedSet);
      if (ref) {
        diagnostics.push(numIssue('dangling-reference',
          `移除 ${closure.join('+')} 会留下模型字段 ${ref} 的悬空引用，不生成候选`, { omitted: 1 }));
        continue;
      }
      strata.remove.push(wrap('remove', removeStratum(closure)));
    }
  }

  if (kinds.has('add')) {
    for (const anchor of hints.anchors) {
      if (!byId.has(anchor.parentId)) continue;
      const sites = sitesForAddAnchor(anchor);
      if (!sites.length) {
        diagnostics.push(numIssue('anchor-no-free-site',
          `hints 锚点 ${anchor.parentId}#${anchor.stud} 附近没有可扣合的未占用父件凸点`, { partId: anchor.parentId, omitted: 1 }));
        continue;
      }
      for (const partNo of designs) {
        strata.add.push(wrap('add', addStratum(anchor, sites, partNo)));
      }
    }
  }

  if (kinds.has('rebuild')) {
    // Evidence-driven group order: groups covering more of hints.removeIds (the
    // joint adjacent suspicion group) first, then larger groups, then the
    // declared order. Round-robin strata keep single groups available too.
    const removeIdSet = new Set(hints.removeIds);
    const orderedGroups = hints.groups
      .map((group, idx) => ({
        group,
        idx,
        covered: group.filter((id) => removeIdSet.has(id)).length,
      }))
      .sort((a, b) => b.covered - a.covered || b.group.length - a.group.length || a.idx - b.idx)
      .map((row) => row.group);
    for (const group of orderedGroups) {
      const closure = removalClosure(group);
      if (!closure.length) continue;
      if (closure.length > limits.maxRemovedParts) {
        diagnostics.push(numIssue('rebuild-remove-scope-exceeded',
          `hints.groups 中的 ${group.join('+')} 依赖闭包超过 ${limits.maxRemovedParts} 件，不可作为小区域重拼`, { omitted: 1 }));
        continue;
      }
      const locked = closure.find((id) => lockState(id) === 'strict');
      if (locked) {
        diagnostics.push(numIssue('locked-target',
          `${locked} 被显式/确认/无法核验的锁保护，不生成重拼候选`, { partId: locked, omitted: 1 }));
        continue;
      }
      const removedSet = new Set(closure);
      const ref = findRemovedRef(removedSet);
      if (ref) {
        diagnostics.push(numIssue('dangling-reference',
          `移除 ${closure.join('+')} 会留下模型字段 ${ref} 的悬空引用，不生成重拼候选`, { omitted: 1 }));
        continue;
      }
      const sites = sitesForGroup(closure, removedSet);
      if (!sites.length) {
        diagnostics.push(numIssue('rebuild-no-site',
          `重拼区域 ${closure.join('+')} 附近没有可扣合的剩余父件凸点`, { omitted: 1 }));
        continue;
      }
      const canSibling = sites.length >= 2;
      const companionsByDesign = new Map(designs.map((p) => [p, companionDesigns(p)]));
      let maxCompanions = 0;
      for (const list of companionsByDesign.values()) maxCompanions = Math.max(maxCompanions, list.length);
      // single-add strata for every design first …
      for (const partNo of designs) {
        strata.rebuild.push(wrap('rebuild', rebuildSingleStratum(closure, removedSet, sites, partNo)));
      }
      // … then one chain + one sibling stratum per (designA, companionB),
      // interleaved by companion rank so every design/companion pairing gets a
      // round-robin turn instead of deep companions being starved.
      for (let k = 0; k < maxCompanions; k++) {
        for (const partNo of designs) {
          const partNoB = companionsByDesign.get(partNo)[k];
          if (!partNoB) continue;
          strata.rebuild.push(wrap('rebuild', rebuildChainStratum(closure, removedSet, sites, partNo, partNoB)));
          if (canSibling) {
            strata.rebuild.push(wrap('rebuild', rebuildSiblingStratum(closure, removedSet, sites, partNo, partNoB)));
          }
        }
      }
    }
  }

  counts.strata.add = strata.add.length;
  counts.strata.remove = strata.remove.length;
  counts.strata.rebuild = strata.rebuild.length;

  // —— bounded round-robin selection with per-kind quotas ——
  const available = ['remove', 'add', 'rebuild'].filter((k) => strata[k].length > 0);
  const fractions = { remove: 0.15, add: 0.40, rebuild: 0.45 };
  const quota = { remove: 0, add: 0, rebuild: 0 };
  const totalFraction = available.reduce((sum, k) => sum + fractions[k], 0);
  let quotaBudgetLeft = maxCandidates;
  for (const k of available) {
    const want = Math.max(1, Math.floor(maxCandidates * fractions[k] / totalFraction));
    quota[k] = Math.min(want, Math.max(0, quotaBudgetLeft));
    quotaBudgetLeft -= quota[k];
  }

  const pull = (list, cap) => {
    let produced = 0;
    if (cap <= 0 || !list.length) return 0;
    while (produced < cap && state.candidates.length < maxCandidates && !state.stop) {
      let progressed = false;
      for (const stratum of list) {
        if (produced >= cap || state.candidates.length >= maxCandidates || state.stop) break;
        if (stratum.done) continue;
        const got = stratum.next();
        if (got === null || got === undefined) {
          stratum.done = true;
          continue;
        }
        produced += 1;
        progressed = true;
      }
      if (!progressed) break;
    }
    return produced;
  };

  for (const k of available) pull(strata[k], quota[k]);
  if (state.candidates.length < maxCandidates && !state.stop) {
    const all = [...strata.remove, ...strata.add, ...strata.rebuild];
    pull(all, maxCandidates - state.candidates.length);
  }

  const capReached = state.candidates.length >= maxCandidates;
  const anyStratumOpen = [...strata.remove, ...strata.add, ...strata.rebuild]
    .some((s) => !s.done);
  const reasons = [];
  if (state.probeLimitHit) reasons.push('enumeration-probe-budget');
  if (capReached && anyStratumOpen) reasons.push('enumeration-cap');
  const capTruncated = state.probeLimitHit || (capReached && anyStratumOpen);
  if (capTruncated) {
    diagnostics.push(numIssue('candidate-enumeration-truncated',
      `结构候选枚举达到上限（保留 ${state.candidates.length} 个，探测 ${state.probes} / ${probeLimit}），其余分层分支未搜索`,
      { omitted: Math.max(1, state.probes) }));
  }

  // —— structural disclosure of pose-enumeration truncation ——
  const pose = {
    capPerDesignSite: limits.maxPosesPerDesign,
    doubleCapPerDesignSite: limits.maxPosesForDouble,
    fallbackProbeCap: limits.maxFallbackPoseProbes,
    truncated: state.pose.truncated,
    truncatedKeys: state.pose.truncatedKeys,
    omittedDistinctLowerBound: state.pose.omittedDistinctLowerBound,
    omittedCombos: state.pose.omittedCombos,
    mismatches: state.pose.mismatches,
    modes: { ...state.pose.modes },
  };
  if (pose.truncated) {
    reasons.push('pose-enumeration-truncated');
    diagnostics.push(numIssue('pose-enumeration-truncated',
      `姿态枚举有 ${pose.truncatedKeys} 个 (设计,锚点) 超过每点互异世界姿态上限（${limits.maxPosesPerDesign} / ${limits.maxPosesForDouble}）或探测上限：至少漏掉 ${pose.omittedDistinctLowerBound} 个互异姿态、${pose.omittedCombos} 个未尝试的相容配对`,
      { omitted: Math.max(1, pose.omittedDistinctLowerBound, pose.omittedCombos) }));
  }
  if (pose.mismatches > 0) {
    reasons.push('pose-analytic-mismatch');
    diagnostics.push(numIssue('pose-analytic-mismatch',
      `有 ${pose.mismatches} 个解析姿态未能通过真实 snapPart 复核，已跳过并标记截断`,
      { omitted: pose.mismatches }));
  }
  const truncated = capTruncated || pose.truncated || pose.mismatches > 0;

  // Declared local neighbourhood scope (a design bound, NOT a hidden cut):
  // the task distinguishes these documented site bounds from real missed
  // search inside the scope (poses / companions / chain anchors / sites).
  const scope = structureEnumerationScope(limits);

  const candidates = state.candidates.slice().sort(compareStructureCandidates);

  counts.probes = state.probes;
  counts.generated = state.generated;
  counts.deduped = state.deduped;
  counts.kept = candidates.length;
  counts.pose = pose;
  counts.scope = scope;
  return { candidates, counts, diagnostics, truncated, reasons };
}
