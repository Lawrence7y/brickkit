/**
 * Phase 46 A: bounded, evidence-ranked structural candidate enumeration for the
 * extended solver (`solveStructure(..., { extended: true })`).
 *
 * Same physical contract as Phase 45's enumerator (add one / remove a
 * detachable redundant instance / rebuild a 1–2 instance adjacent region with
 * 1–2 new parts, real `snapPart` poses, strict prefilter rules), with these
 * targeted extensions:
 *
 *   - deterministic physical dedupe: candidates are deduped by world-space
 *     boxes + connectors + part number + removal set (never by outer box or
 *     by part alias), and provably no-op rebuilds (re-adding the physically
 *     identical removed multiset) are rejected by a local constraint prefilter
 *     instead of consuming a strict trial;
 *   - local constraint prefilter: geometry/lock/occupancy/dangling + an exact
 *     AABB-locality precheck before full `partsCollide` (far baseline parts
 *     are provably collision-free and skipped, counted);
 *   - group & mode fairness: candidates are pulled round-robin across anchors,
 *     groups and rebuild modes (single / new parent-child chain / sibling),
 *     and within each stream distinct rotations are offered before repeated
 *     poses, so no single anchor/group/mode/rotation starves the enumeration;
 *   - evidence priority: streams inside each family are ordered by design
 *     evidence rank (and companion pairs by evidence-ranked pair score), and
 *     the final candidate list stays evidence-sorted (compareStructureCandidates).
 *
 * Everything is pure, synchronous, deterministic and read-only. Every cap
 * (maxCandidates, probeLimit, pose caps, companion-pair scope) is disclosed and
 * never silently widened.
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
import { compareStructureCandidates, STRUCTURE_SEARCH_LIMITS } from './structure-search-candidates.js';
import {
  EXTENDED_SEARCH_LIMITS,
  describeCatalogDef,
  receptorCompatibleWithStuds,
} from './structure-search-extended-domain.js';

const ROTATIONS = Object.freeze([0, 90, 180, 270]);
const ROT_KEYS = Object.freeze(['0', '90', '180', '270', 'other']);
const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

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

const rotKeyOf = (rot) => (ROTATIONS.includes(rot) ? String(rot) : 'other');

/** Round-robin reorder of placements across distinct rotations (rot 0 first). */
function roundRobinByRot(placements) {
  if (!Array.isArray(placements) || placements.length <= 1) return Array.isArray(placements) ? placements.slice() : [];
  const buckets = new Map();
  for (const pl of placements) {
    const key = rotKeyOf(pl.rot);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(pl);
  }
  const keys = ROT_KEYS.filter((k) => buckets.has(k));
  const out = [];
  for (let i = 0; ; i += 1) {
    let any = false;
    for (const key of keys) {
      const list = buckets.get(key);
      if (i < list.length) { out.push(list[i]); any = true; }
    }
    if (!any) break;
  }
  return out;
}

function unionBoxOf(boxes) {
  if (!Array.isArray(boxes) || !boxes.length) return null;
  let out = null;
  for (const b of boxes) {
    if (!isObj(b) || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) continue;
    if (!out) { out = { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, z0: b.z0, z1: b.z1 }; continue; }
    if (b.x0 < out.x0) out.x0 = b.x0;
    if (b.x1 > out.x1) out.x1 = b.x1;
    if (b.y0 < out.y0) out.y0 = b.y0;
    if (b.y1 > out.y1) out.y1 = b.y1;
    if (b.z0 < out.z0) out.z0 = b.z0;
    if (b.z1 > out.z1) out.z1 = b.z1;
  }
  return out;
}

/** Conservative AABB intersection: false provably means "no 3D overlap". */
function boxesMayOverlap(a, b) {
  if (!a || !b) return true;
  const eps = 1e-6;
  return a.x0 <= b.x1 + eps && b.x0 <= a.x1 + eps
    && a.y0 <= b.y1 + eps && b.y0 <= a.y1 + eps
    && a.z0 <= b.z1 + eps && b.z0 <= a.z1 + eps;
}

function candidateModeKey(candidate) {
  if (candidate.kind === 'remove') return 'remove';
  if (candidate.kind === 'add') return 'add';
  const adds = Array.isArray(candidate.addParts) ? candidate.addParts : [];
  const removes = Array.isArray(candidate.removeIds) ? candidate.removeIds : [];
  const chain = adds.length === 2 && adds[1]?.snap?.on === adds[0]?.id;
  const structure = adds.length <= 1 ? 'single' : (chain ? 'chain' : 'sibling');
  return `rebuild:${removes.length}->${adds.length}:${structure}`;
}

/**
 * Extended bounded structural candidate enumeration.
 *
 * @param {object} ctx
 * @returns {{candidates:object[], counts:object, diagnostics:object[],
 *   truncated:boolean, reasons:string[]}}
 */
export function enumerateExtendedCandidates(ctx) {
  const {
    model, catalog, baselineContext, baselineStructure, hints, domain, locks, kinds,
  } = ctx;
  const limits = {
    ...STRUCTURE_SEARCH_LIMITS,
    ...EXTENDED_SEARCH_LIMITS,
    ...(isObj(ctx.limits) ? ctx.limits : {}),
  };
  const maxCandidates = Math.max(1, Math.min(limits.maxCandidatesLimit, limits.maxCandidates ?? limits.maxCandidatesDefault));
  const probeLimit = Math.max(1, limits.probeLimit ?? maxCandidates * limits.probeFactor);

  const baselineGraph = baselineStructure.graph;
  const byId = baselineContext.byId;
  const indexById = baselineContext.indexById;
  const designs = domain.partNumbers.slice();
  const designDefs = new Map();
  const designDescs = new Map();
  for (const pno of designs) {
    const def = getDef(catalog, pno);
    designDefs.set(pno, def);
    designDescs.set(pno, describeCatalogDef(def));
  }
  const designIndex = new Map(designs.map((pno, i) => [pno, i]));

  const prefiltered = {
    geometry: 0, collision: 0, collisionCheckFailed: 0, lockedParent: 0, occupied: 0, dangling: 0, noOp: 0,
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
    confirming: false,
    confirmFound: false,
    probes: 0,
    generated: 0,
    deduped: 0,
    attemptRejects: 0,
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
    localBoxSkips: 0,
  };
  const streamStats = {
    add: { anchors: 0, designs: 0, streams: 0, pruned: 0 },
    rebuild: { groups: 0, single: 0, chain: 0, sibling: 0, streams: 0, pruned: 0 },
    remove: { streams: 0 },
  };

  let maxStep = 1;
  for (const p of model.parts) {
    if (isObj(p) && Number.isInteger(p.step) && p.step > maxStep) maxStep = p.step;
  }
  const addedStep = maxStep + 1;
  const usedIds = new Set(baselineStructure.ids);
  const freshIds = [];
  for (let i = 1; freshIds.length < 4; i += 1) {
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
  const baselineBoxUnion = new Map();
  const unionOfId = (id) => {
    if (baselineBoxUnion.has(id)) return baselineBoxUnion.get(id);
    const u = unionBoxOf(baselineGraph.boxOf(id));
    baselineBoxUnion.set(id, u);
    return u;
  };

  const geomOf = (part) => {
    const key = `${part.part}|${Array.isArray(part.at) ? part.at.join(',') : ''}|${part.rot ?? 0}|${part.up || '+y'}|${part.snot ?? 0}`;
    if (geomCache.has(key)) return geomCache.get(key);
    let row = null;
    const def = designDefs.get(part.part) || getDef(catalog, part.part);
    if (def) {
      try {
        const boxes = partBoxes(part, def);
        const conn = partConnectors(part, def);
        row = {
          def, boxes, conn, boxSig: boxesSignature(boxes), connSig: connectorsSignature(conn),
          union: unionBoxOf(boxes),
        };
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

  // —— world-physical pose enumeration (identical contract to Phase 45 A) ——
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

  const placementsOnParent = ({
    parentKey, parentPart, parentDef, parentConn, studIndex, partNo, partDef, maxPoses,
  }) => {
    const cacheKey = `${parentKey}|${studIndex}|${partNo}|${maxPoses}`;
    if (placementCache.has(cacheKey)) return placementCache.get(cacheKey);
    const result = {
      placements: [], complete: true, mode: 'analytic',
      totalCombos: 0, triedCombos: 0, distinctTotal: 0,
      omittedDistinctLowerBound: 0, omittedCombos: 0,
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
        if (isCenterTubeReceptor(rec)) continue;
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
        distinct.push({ at, rot: c.rot, up: anchor.dir, snot: 0, receptor: c.rec.index, stud: studIndex });
      }
      result.triedCombos = combos.length;
      result.distinctTotal = distinct.length;
      if (distinct.length > maxPoses) {
        result.placements = distinct.slice(0, maxPoses);
        result.complete = false;
        result.omittedDistinctLowerBound = distinct.length - maxPoses;
      } else {
        result.placements = distinct;
      }
      notePlacementResult(cacheKey, result);
      placementCache.set(cacheKey, result);
      return result;
    }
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
      if (distinct.length > maxPoses) break;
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

  // —— deterministic no-op signature over a removal multiset (cached) ——
  const removedSigCache = new Map();
  const removedSignatureOf = (removeIds) => {
    const key = removeIds.join('\u0000');
    if (removedSigCache.has(key)) return removedSigCache.get(key);
    const rows = [];
    let valid = true;
    for (const id of removeIds) {
      const p = byId.get(id);
      const bs = baselineGraph.boxSigOf(id);
      const cs = baselineGraph.connSigOf(id);
      if (!p || bs === null || cs === null) { valid = false; break; }
      rows.push(`${p.part}|${bs}|${cs}`);
    }
    const sig = valid ? rows.sort(byString).join('\u0002') : null;
    removedSigCache.set(key, sig);
    return sig;
  };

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
    // deterministic physical no-op prefilter: the added world multiset is
    // provably identical to the removed world multiset (rebuild re-adding the
    // same physical parts, only fresh ids / notation)
    if (spec.removeIds.length) {
      const removedSig = removedSignatureOf(spec.removeIds);
      if (removedSig !== null) {
        const addRows = addParts
          .map((a, i) => `${a.part}|${geoms[i].boxSig}|${geoms[i].connSig}`)
          .sort(byString)
          .join('\u0002');
        if (addRows === removedSig) return { ok: false, reason: 'noOp' };
      }
    }
    for (let i = 0; i < addParts.length; i += 1) {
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
    for (let i = 0; i < addParts.length; i += 1) {
      const a = addParts[i];
      const ga = geoms[i];
      for (const pid of baselineStructure.ids) {
        if (removedSet.has(pid)) continue;
        // local AABB precheck: a far baseline part cannot collide in 3D
        if (!boxesMayOverlap(ga.union, unionOfId(pid))) {
          state.localBoxSkips += 1;
          continue;
        }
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
      for (let j = 0; j < addParts.length; j += 1) {
        if (j === i) continue;
        const b = addParts[j];
        const gb = geoms[j];
        if (!boxesMayOverlap(ga.union, gb.union)) {
          state.localBoxSkips += 1;
          continue;
        }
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

  // Physical dedupe signature: world-space boxes + connectors + part number +
  // removal set. Order-insensitive across added parts; never merges different
  // part numbers or different connector world geometry.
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
      state.attemptRejects += 1;
      return null;
    }
    const sig = candidateSignature(spec);
    if (sig === null) {
      prefiltered.geometry += 1;
      state.attemptRejects += 1;
      return null;
    }
    if (state.seen.has(sig)) {
      state.deduped += 1;
      return null;
    }
    if (state.confirming) {
      // cap confirmation phase: prove at least one more non-retained, unique,
      // prefilter-legal candidate exists without adding it to the kept list
      state.confirmFound = true;
      state.stop = true;
      return null;
    }
    state.seen.add(sig);
    state.candidates.push({ ...spec, signature: sig });
    counts.byKind[spec.kind] = (counts.byKind[spec.kind] || 0) + 1;
    return spec;
  };

  /* ───────────────────────── sites ───────────────────────── */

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
        if (refs.some((r) => closed.has(r))) { closed.add(p.id); grew = true; }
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
        for (let i = 0; i < value.length; i += 1) {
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

  const siteAllowed = (parentId, stud, removedSet) => {
    const lstate = lockState(parentId);
    if (lstate === 'strict') { prefiltered.lockedParent += 1; return false; }
    const owner = baselineStructure.occupiedStuds.get(parentId)?.get(stud);
    if (owner && !(removedSet && removedSet.has(owner))) { prefiltered.occupied += 1; return false; }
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
    for (let i = 0; i < free.length && sameParentTaken < limits.maxAdjacentSites; i += 1) {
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
    for (const pid of baselineStructure.ids) {
      if (removedSet.has(pid)) continue;
      const occ = baselineStructure.occupiedStuds.get(pid);
      if (!occ || !occ.size) continue;
      for (const [stud, owner] of [...occ.entries()].sort((a, b) => a[0] - b[0])) {
        if (removedSet.has(owner)) addSite(pid, stud, 2, 0);
      }
    }
    for (const a of hints.anchors) {
      if (removedSet.has(a.parentId)) continue;
      addSite(a.parentId, a.stud, 2, a.support);
    }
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
      for (let i = 0; i < free.length && i < limits.maxAdjacentSites; i += 1) {
        addSite(site.parentId, free[i].index, 1, 0);
        adjTaken += 1;
      }
    }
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

  /* ───────────────────────── streams ───────────────────────── */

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

  const fairSitePlacements = (siteRows) => {
    const buckets = new Map();
    for (const row of siteRows) {
      for (const pl of row.placements) {
        const key = rotKeyOf(pl.rot);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push({ row, pl });
      }
    }
    const keys = ROT_KEYS.filter((k) => buckets.has(k));
    const out = [];
    for (let i = 0; ; i += 1) {
      let any = false;
      for (const key of keys) {
        const list = buckets.get(key);
        if (i < list.length) { out.push(list[i]); any = true; }
      }
      if (!any) break;
    }
    return out;
  };

  function* addStream(anchor, sites, partNo) {
    const partDef = designDefs.get(partNo);
    if (!partDef) return;
    const siteRows = [];
    for (const site of sites) {
      if (state.stop) return;
      const parentPart = byId.get(site.parentId);
      const parentDef = baselineGraph.defOf(site.parentId);
      const parentConn = baselineGraph.connOf(site.parentId);
      const plRes = placementsOnParent({
        parentKey: site.parentId, parentPart, parentDef, parentConn,
        studIndex: site.stud, partNo, partDef, maxPoses: limits.maxPosesPerDesign,
      });
      if (!plRes.placements.length) continue;
      siteRows.push({ site, parentPart, parentDef, parentConn, placements: plRes.placements });
    }
    if (!siteRows.length) return;
    const ordered = fairSitePlacements(siteRows);
    for (let poseIdx = 0; poseIdx < ordered.length; poseIdx += 1) {
      const { row, pl } = ordered[poseIdx];
      if (state.stop) return;
      const site = row.site;
      const plv = verifyPlacement({
        parentKey: site.parentId, parentPart: row.parentPart, parentDef: row.parentDef,
        partNo, partDef, placement: pl,
      });
      if (!plv) continue;
      const color = estimateColor([row.parentPart]);
      const addPart = buildAddedPart({
        id: freshIds[0], partNo, color, step: addedStep, parentId: site.parentId, placement: plv,
      });
      const cand = attemptCandidate({
        kind: 'add', removeIds: [], addParts: [addPart],
        support: anchor.support, siteRank: site.siteRank,
        designRank: designIndex.get(partNo) ?? 999, poseRank: poseIdx,
        evidence: [`anchor:${anchor.parentId}:${anchor.stud}`],
      });
      if (cand) yield cand;
    }
  }

  function* removeStream(closure) {
    if (state.stop) return;
    const cand = attemptCandidate({
      kind: 'remove', removeIds: closure, addParts: [],
      support: 1, siteRank: 2, designRank: -1, poseRank: 0,
      evidence: closure.map((id) => `remove:${id}`),
    });
    if (cand) yield cand;
  }

  function* rebuildSingleStream(closure, sites, partNo) {
    const partDef = designDefs.get(partNo);
    if (!partDef) return;
    const removedPart = byId.get(closure[0]);
    const siteRows = [];
    for (const site of sites) {
      if (state.stop) return;
      const parentPart = byId.get(site.parentId);
      const parentDef = baselineGraph.defOf(site.parentId);
      const parentConn = baselineGraph.connOf(site.parentId);
      const plRes = placementsOnParent({
        parentKey: site.parentId, parentPart, parentDef, parentConn,
        studIndex: site.stud, partNo, partDef, maxPoses: limits.maxPosesPerDesign,
      });
      if (!plRes.placements.length) continue;
      siteRows.push({ site, parentPart, parentDef, placements: plRes.placements });
    }
    if (!siteRows.length) return;
    const ordered = fairSitePlacements(siteRows);
    for (const { row, pl } of ordered) {
      if (state.stop) return;
      const site = row.site;
      const plv = verifyPlacement({
        parentKey: site.parentId, parentPart: row.parentPart, parentDef: row.parentDef,
        partNo, partDef, placement: pl,
      });
      if (!plv) continue;
      const color = estimateColor([removedPart, row.parentPart]);
      const addPart = buildAddedPart({
        id: freshIds[0], partNo, color, step: addedStep, parentId: site.parentId, placement: plv,
      });
      const evidence = [`group:${closure.join('+')}`];
      if (site.support > 0) evidence.push(`anchor:${site.parentId}:${site.stud}`);
      const cand = attemptCandidate({
        kind: 'rebuild', removeIds: closure, addParts: [addPart],
        support: 1 + (site.support || 0), siteRank: site.siteRank,
        designRank: designIndex.get(partNo) ?? 999, poseRank: 0,
        evidence,
      });
      if (cand) yield cand;
    }
  }

  function* rebuildChainStream(closure, sites, partNoA, partNoB) {
    const defA = designDefs.get(partNoA);
    const defB = designDefs.get(partNoB);
    if (!defA || !defB) return;
    const removedPart = byId.get(closure[0]);
    const rows = [];
    let maxA = 0;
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
      const placementsA = roundRobinByRot(plResA.placements);
      maxA = Math.max(maxA, placementsA.length);
      rows.push({ site, parentPart, parentDef, placementsA });
    }
    if (!rows.length) return;
    const maxB = limits.maxPosesForDouble;
    const prepared = new Map();
    const prepareA = (rowIdx, piA) => {
      const key = `${rowIdx}|${piA}`;
      if (prepared.has(key)) return prepared.get(key);
      const row = rows[rowIdx];
      let entry = null;
      const rawA = row.placementsA[piA];
      if (rawA) {
        const plA = verifyPlacement({
          parentKey: row.site.parentId, parentPart: row.parentPart, parentDef: row.parentDef,
          partNo: partNoA, partDef: defA, placement: rawA,
        });
        if (plA) {
          const colorA = estimateColor([removedPart, row.parentPart]);
          const partA = buildAddedPart({
            id: freshIds[0], partNo: partNoA, color: colorA, step: addedStep,
            parentId: row.site.parentId, placement: plA,
          });
          const geomA = geomOf(partA);
          if (geomA) {
            const anchorStuds = (geomA.conn?.studs || []).filter((st) => st.kind === 'top')
              .sort((x, y) => x.index - y.index);
            if (anchorStuds.length) {
              entry = {
                colorA, partA, geomA, anchorStuds,
                parentKeyA: `@${partA.id}|${partA.part}|${partA.at.join(',')}|${partA.rot}|${partA.up}`,
              };
            }
          }
        }
      }
      prepared.set(key, entry);
      return entry;
    };
    for (let piB = 0; piB < maxB; piB += 1) {
      for (let piA = 0; piA < maxA; piA += 1) {
        for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
          if (state.stop) return;
          const row = rows[rowIdx];
          if (piA >= row.placementsA.length) continue;
          const prep = prepareA(rowIdx, piA);
          if (!prep) continue;
          const { site } = row;
          const { colorA, partA, geomA, anchorStuds, parentKeyA } = prep;
          const evidenceBase = [`group:${closure.join('+')}`];
          if (site.support > 0) evidenceBase.push(`anchor:${site.parentId}:${site.stud}`);
          for (let anchorIdx = 0; anchorIdx < anchorStuds.length; anchorIdx += 1) {
            if (state.stop) return;
            const studAnchor = anchorStuds[anchorIdx];
            const plResB = placementsOnParent({
              parentKey: parentKeyA, parentPart: partA, parentDef: defA, parentConn: geomA.conn,
              studIndex: studAnchor.index, partNo: partNoB, partDef: defB, maxPoses: limits.maxPosesForDouble,
            });
            const orderedB = roundRobinByRot(plResB.placements);
            if (piB >= orderedB.length) continue;
            const plB = verifyPlacement({
              parentKey: parentKeyA, parentPart: partA, parentDef: defA,
              partNo: partNoB, partDef: defB, placement: orderedB[piB],
            });
            if (!plB) continue;
            const partB = buildAddedPart({
              id: freshIds[1], partNo: partNoB, color: colorA, step: addedStep,
              parentId: partA.id, placement: plB,
            });
            const cand = attemptCandidate({
              kind: 'rebuild', removeIds: closure, addParts: [partA, partB],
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

  function* rebuildSiblingStream(closure, sites, partNoA, partNoB) {
    const defA = designDefs.get(partNoA);
    const defB = designDefs.get(partNoB);
    if (!defA || !defB) return;
    const removedPart = byId.get(closure[0]);
    const pairs = [];
    for (let i = 0; i < sites.length; i += 1) {
      for (let j = i + 1; j < sites.length; j += 1) {
        const a = sites[i];
        const b = sites[j];
        pairs.push({
          a, b, sup: (a.support || 0) + (b.support || 0),
          rank: (a.siteRank || 0) + (b.siteRank || 0), i, j,
        });
      }
    }
    pairs.sort((x, y) => y.sup - x.sup || y.rank - x.rank || x.i - y.i || x.j - y.j);
    const rows = [];
    let maxA = 0;
    let maxB = 0;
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
      const placementsA = roundRobinByRot(plResA.placements);
      const placementsB = roundRobinByRot(plResB.placements);
      maxA = Math.max(maxA, placementsA.length);
      maxB = Math.max(maxB, placementsB.length);
      rows.push({
        siteA, siteB, parentPartA, parentDefA, parentPartB, parentDefB, placementsA, placementsB,
      });
    }
    if (!rows.length) return;
    for (let piB = 0; piB < maxB; piB += 1) {
      for (let piA = 0; piA < maxA; piA += 1) {
        for (const row of rows) {
          if (state.stop) return;
          const {
            siteA, siteB, parentPartA, parentDefA, parentPartB, parentDefB, placementsA, placementsB,
          } = row;
          if (piA >= placementsA.length || piB >= placementsB.length) continue;
          const plA = verifyPlacement({
            parentKey: siteA.parentId, parentPart: parentPartA, parentDef: parentDefA,
            partNo: partNoA, partDef: defA, placement: placementsA[piA],
          });
          if (!plA) continue;
          const plB = verifyPlacement({
            parentKey: siteB.parentId, parentPart: parentPartB, parentDef: parentDefB,
            partNo: partNoB, partDef: defB, placement: placementsB[piB],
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
          const evidence = [`group:${closure.join('+')}`];
          if (siteA.support > 0) evidence.push(`anchor:${siteA.parentId}:${siteA.stud}`);
          if (siteB.support > 0) evidence.push(`anchor:${siteB.parentId}:${siteB.stud}`);
          const cand = attemptCandidate({
            kind: 'rebuild', removeIds: closure, addParts: [partA, partB],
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

  /* ───────────────────────── rebuild companion pair selection ───────────────────────── */

  const modelPartCounts = new Map();
  for (const p of model.parts) {
    if (isObj(p) && typeof p.part === 'string') modelPartCounts.set(p.part, (modelPartCounts.get(p.part) || 0) + 1);
  }
  const pairScoreOf = (a, b) => {
    const rankA = designIndex.get(a) ?? 999;
    const rankB = designIndex.get(b) ?? 999;
    let score = 2000 - rankA * 10 - rankB * 10;
    const descA = designDescs.get(a);
    const descB = designDescs.get(b);
    if (a === b) score += 30;
    if (descA && descB) {
      if (descA.kind === descB.kind) score += 12;
      const areaA = descA.footprint ? descA.footprint.area : 0;
      const areaB = descB.footprint ? descB.footprint.area : 0;
      const areaSum = areaA + areaB;
      if (descA.footprint && descB.footprint) {
        if (descA.footprint.key === descB.footprint.key) score += 16;
        if (areaSum <= 8) score += 6;
      } else if (areaSum > 0 && areaSum <= 12) score += 3;
      if ((descA.kind === 'brick' && descB.kind === 'plate') || (descA.kind === 'plate' && descB.kind === 'brick')) score += 8;
      if (descA.curated) score += 3;
      if (descB.curated) score += 3;
    }
    if (modelPartCounts.has(a)) score += 10;
    if (modelPartCounts.has(b)) score += 10;
    return score;
  };

  const selectPairList = (designList) => {
    const all = [];
    for (const a of designList) {
      for (const b of designList) {
        all.push({ a, b, score: pairScoreOf(a, b) });
      }
    }
    all.sort((x, y) => y.score - x.score || byString(x.a, y.a) || byString(x.b, y.b));
    const limit = Math.max(1, limits.maxPairCombos);
    let kept = all;
    let omitted = 0;
    if (all.length > limit) {
      const n = designList.length;
      const quota = Math.max(1, Math.floor(limit / n));
      const perA = new Map();
      const seen = new Set();
      kept = [];
      for (const pair of all) {
        if (kept.length >= limit) break;
        const used = perA.get(pair.a) || 0;
        if (used >= quota) continue;
        perA.set(pair.a, used + 1);
        seen.add(`${pair.a}\u0000${pair.b}`);
        kept.push(pair);
      }
      for (const pair of all) {
        if (kept.length >= limit) break;
        const key = `${pair.a}\u0000${pair.b}`;
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(pair);
      }
      omitted = all.length - kept.length;
    }
    return {
      pairs: kept,
      considered: all.length,
      kept: kept.length,
      omitted,
      limit,
    };
  };

  /* ───────────────────────── build fair families ───────────────────────── */

  const families = { add: [], remove: [], rebuild: [] };
  let pairScope = { considered: 0, kept: 0, omitted: 0, limit: limits.maxPairCombos };

  if (kinds.has('remove')) {
    const streams = [];
    for (const rid of hints.removeIds) {
      const closure = removalClosure([rid]);
      if (!closure.length) continue;
      if (closure.length > limits.maxRemovedParts) {
        diagnostics.push({
          code: 'remove-scope-exceeded',
          msg: `removeIds 中的 ${rid} 依赖闭包超过 ${limits.maxRemovedParts} 件，不可作为小区域移除`,
          partId: rid, omitted: 1,
        });
        continue;
      }
      const locked = closure.find((id) => lockState(id) === 'strict');
      if (locked) {
        diagnostics.push({
          code: 'locked-target',
          msg: `${locked} 被显式/确认/无法核验的锁保护，不生成移除候选`,
          partId: locked, omitted: 1,
        });
        continue;
      }
      const removedSet = new Set(closure);
      const ref = findRemovedRef(removedSet);
      if (ref) {
        diagnostics.push({
          code: 'dangling-reference',
          msg: `移除 ${closure.join('+')} 会留下模型字段 ${ref} 的悬空引用，不生成候选`,
          omitted: 1,
        });
        continue;
      }
      streams.push(wrap('remove', removeStream(closure)));
    }
    if (streams.length) {
      streamStats.remove.streams = streams.length;
      families.remove.push({ streams, cursor: 0, exhausted: false });
    }
  }

  if (kinds.has('add')) {
    for (const anchor of hints.anchors) {
      if (!byId.has(anchor.parentId)) continue;
      const sites = sitesForAddAnchor(anchor);
      if (!sites.length) {
        diagnostics.push({
          code: 'anchor-no-free-site',
          msg: `hints 锚点 ${anchor.parentId}#${anchor.stud} 附近没有可扣合的未占用父件凸点`,
          partId: anchor.parentId, omitted: 1,
        });
        continue;
      }
      const streams = [];
      for (const partNo of designs) {
        streams.push(wrap('add', addStream(anchor, sites, partNo)));
      }
      if (streams.length) {
        streamStats.add.anchors += 1;
        streamStats.add.designs = designs.length;
        streamStats.add.streams += streams.length;
        families.add.push({ streams, cursor: 0, exhausted: false });
      }
    }
  }

  if (kinds.has('rebuild')) {
    const removeIdSet = new Set(hints.removeIds);
    const orderedGroups = hints.groups
      .map((group, idx) => ({
        group, idx,
        covered: group.filter((id) => removeIdSet.has(id)).length,
      }))
      .sort((a, b) => b.covered - a.covered || b.group.length - a.group.length || a.idx - b.idx)
      .map((row) => row.group);
    let pairList = null;
    let pairGroups = 0;
    for (const group of orderedGroups) {
      const closure = removalClosure(group);
      if (!closure.length) continue;
      if (closure.length > limits.maxRemovedParts) {
        diagnostics.push({
          code: 'rebuild-remove-scope-exceeded',
          msg: `hints.groups 中的 ${group.join('+')} 依赖闭包超过 ${limits.maxRemovedParts} 件，不可作为小区域重拼`,
          omitted: 1,
        });
        continue;
      }
      const locked = closure.find((id) => lockState(id) === 'strict');
      if (locked) {
        diagnostics.push({
          code: 'locked-target',
          msg: `${locked} 被显式/确认/无法核验的锁保护，不生成重拼候选`,
          partId: locked, omitted: 1,
        });
        continue;
      }
      const removedSet = new Set(closure);
      const ref = findRemovedRef(removedSet);
      if (ref) {
        diagnostics.push({
          code: 'dangling-reference',
          msg: `移除 ${closure.join('+')} 会留下模型字段 ${ref} 的悬空引用，不生成重拼候选`,
          omitted: 1,
        });
        continue;
      }
      const sites = sitesForGroup(closure, removedSet);
      if (!sites.length) {
        diagnostics.push({
          code: 'rebuild-no-site',
          msg: `重拼区域 ${closure.join('+')} 附近没有可扣合的剩余父件凸点`,
          omitted: 1,
        });
        continue;
      }
      const siteStudKinds = [];
      for (const site of sites) {
        const conn = baselineGraph.connOf(site.parentId);
        const st = conn?.studs?.[site.stud];
        if (st) siteStudKinds.push(st);
      }
      if (pairList === null) pairList = selectPairList(designs);
      pairGroups += 1;
      pairScope = {
        considered: pairList.considered * pairGroups, kept: pairList.kept * pairGroups,
        omitted: pairList.omitted * pairGroups, limit: pairList.limit * pairGroups,
      };
      streamStats.rebuild.groups += 1;
      const canSibling = sites.length >= 2;
      // single-add mode family for this group
      const singleStreams = [];
      for (const partNo of designs) singleStreams.push(wrap('rebuild', rebuildSingleStream(closure, sites, partNo)));
      if (singleStreams.length) {
        streamStats.rebuild.single += singleStreams.length;
        streamStats.rebuild.streams += singleStreams.length;
        families.rebuild.push({ streams: singleStreams, cursor: 0, exhausted: false });
      }
      // pair modes: chain + sibling, streams ordered by evidence-ranked pairs
      const chainStreams = [];
      const siblingStreams = [];
      for (const pair of pairList.pairs) {
        const descA = designDescs.get(pair.a);
        const descB = designDescs.get(pair.b);
        const chainOk = descA && descA.topStuds > 0 && descB
          && (descB.interfaceKinds.includes('antistud') || descB.interfaceRoles.includes('minifig:socket'));
        if (chainOk) chainStreams.push(wrap('rebuild', rebuildChainStream(closure, sites, pair.a, pair.b)));
        else streamStats.rebuild.pruned += 1;
        if (canSibling) {
          const compatA = descA && receptorCompatibleWithStuds(descA, siteStudKinds);
          const compatB = descB && receptorCompatibleWithStuds(descB, siteStudKinds);
          if (compatA && compatB) siblingStreams.push(wrap('rebuild', rebuildSiblingStream(closure, sites, pair.a, pair.b)));
          else streamStats.rebuild.pruned += 1;
        }
      }
      if (chainStreams.length) {
        streamStats.rebuild.chain += chainStreams.length;
        streamStats.rebuild.streams += chainStreams.length;
        families.rebuild.push({ streams: chainStreams, cursor: 0, exhausted: false });
      }
      if (siblingStreams.length) {
        streamStats.rebuild.sibling += siblingStreams.length;
        streamStats.rebuild.streams += siblingStreams.length;
        families.rebuild.push({ streams: siblingStreams, cursor: 0, exhausted: false });
      }
    }
  }

  counts.strata.add = streamStats.add.streams;
  counts.strata.remove = streamStats.remove.streams;
  counts.strata.rebuild = streamStats.rebuild.streams;

  /* ───────────────────────── fair round-robin pulling ───────────────────────── */

  const nextFromFamily = (fam) => {
    const n = fam.streams.length;
    if (!n) { fam.exhausted = true; return null; }
    for (let tried = 0; tried < n; tried += 1) {
      const idx = (fam.cursor + tried) % n;
      const stream = fam.streams[idx];
      if (stream.done) continue;
      const got = stream.next();
      if (got === null || got === undefined) { stream.done = true; continue; }
      fam.cursor = (idx + 1) % n;
      return got;
    }
    fam.exhausted = true;
    return null;
  };

  const pullFamilies = (familyList, cap) => {
    let produced = 0;
    if (cap <= 0 || !familyList.length) return 0;
    while (produced < cap && state.candidates.length < maxCandidates && !state.stop) {
      let progressed = false;
      for (const fam of familyList) {
        if (fam.exhausted) continue;
        if (produced >= cap || state.candidates.length >= maxCandidates || state.stop) break;
        const got = nextFromFamily(fam);
        if (got) { produced += 1; progressed = true; }
      }
      if (!progressed) break;
    }
    return produced;
  };

  // per-kind quotas (same fraction family as Phase 45, over available kinds)
  const available = ['remove', 'add', 'rebuild'].filter((k) => families[k].some((f) => f.streams.length > 0));
  const fractions = { remove: 0.15, add: 0.40, rebuild: 0.45 };
  const quota = { remove: 0, add: 0, rebuild: 0 };
  const totalFraction = available.reduce((sum, k) => sum + fractions[k], 0);
  let quotaBudgetLeft = maxCandidates;
  for (const k of available) {
    const want = Math.max(1, Math.floor(maxCandidates * fractions[k] / totalFraction));
    quota[k] = Math.min(want, Math.max(0, quotaBudgetLeft));
    quotaBudgetLeft -= quota[k];
  }
  for (const k of available) pullFamilies(families[k], quota[k]);
  if (state.candidates.length < maxCandidates && !state.stop) {
    const rest = [...families.remove, ...families.add, ...families.rebuild];
    pullFamilies(rest, maxCandidates - state.candidates.length);
  }

  const allFamilies = [...families.remove, ...families.add, ...families.rebuild];
  const capReached = state.candidates.length >= maxCandidates;
  const capOmission = {
    capReached,
    confirmedOmitted: false,
    omittedLowerBound: 0,
    unknown: false,
    confirmationProbes: 0,
    confirmationExhausted: false,
  };
  if (capReached && !state.stop) {
    // Limited confirmation inside the original hard probe budget: look for ONE
    // more non-retained, non-duplicate, prefilter-legal candidate, or prove all
    // streams are exhausted. The kept list/order and strict-trial budget are
    // never touched; only enumeration probes are spent.
    const probesBefore = state.probes;
    state.confirming = true;
    for (const fam of allFamilies) {
      if (state.confirmFound || state.stop) break;
      if (fam.exhausted) continue;
      nextFromFamily(fam);
    }
    state.confirming = false;
    capOmission.confirmationProbes = state.probes - probesBefore;
    if (state.confirmFound) {
      capOmission.confirmedOmitted = true;
      capOmission.omittedLowerBound = 1;
    } else if (state.probeLimitHit) {
      capOmission.unknown = true;
    } else if (allFamilies.every((fam) => fam.exhausted)) {
      capOmission.confirmationExhausted = true;
    } else {
      // defensive: a family stayed open without confirming or exhausting → be conservative
      capOmission.unknown = true;
    }
  } else if (capReached && state.stop) {
    capOmission.unknown = true;
  } else if (!capReached && state.probeLimitHit) {
    capOmission.unknown = true;
  }
  const reasons = [];
  if (state.probeLimitHit) reasons.push('enumeration-probe-budget');
  if (capReached && (capOmission.confirmedOmitted || capOmission.unknown)) reasons.push('enumeration-cap');
  if (pairScope.omitted > 0) reasons.push('extended-pair-scope-bounded');
  const capTruncated = state.probeLimitHit
    || (capReached && (capOmission.confirmedOmitted || capOmission.unknown));
  if (capTruncated) {
    const detail = `保留 ${state.candidates.length} / 上限 ${maxCandidates}，探测 ${state.probes} / ${probeLimit}`;
    if (capOmission.confirmedOmitted) {
      diagnostics.push({
        code: 'candidate-enumeration-truncated',
        msg: `结构候选枚举达上限（${detail}）：硬探测预算内已再确认至少 ${capOmission.omittedLowerBound} 个未保留的非重复合法候选（已证实下界，不以探测次数代替遗漏）`,
        omitted: capOmission.omittedLowerBound,
      });
    } else {
      diagnostics.push({
        code: 'candidate-enumeration-truncated',
        msg: `结构候选枚举达到上限/探测预算（${detail}）：预算内未能证明全部流已耗尽，遗漏数量未知（不以探测次数代替遗漏）`,
        unknown: true,
      });
    }
  }
  if (pairScope.omitted > 0) {
    diagnostics.push({
      code: 'extended-pair-scope-bounded',
      msg: `重拼组合对共 ${pairScope.considered} 个，按证据保留 ${pairScope.kept} 个（上限 ${pairScope.limit}），${pairScope.omitted} 个组合对未枚举`,
      omitted: pairScope.omitted,
    });
  }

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
    diagnostics.push({
      code: 'pose-enumeration-truncated',
      msg: `姿态枚举有 ${pose.truncatedKeys} 个 (设计,锚点) 超过每点互异世界姿态上限（${limits.maxPosesPerDesign} / ${limits.maxPosesForDouble}）或探测上限：至少漏掉 ${pose.omittedDistinctLowerBound} 个互异姿态、${pose.omittedCombos} 个未尝试的相容配对`,
      omitted: Math.max(1, pose.omittedDistinctLowerBound, pose.omittedCombos),
    });
  }
  if (pose.mismatches > 0) {
    reasons.push('pose-analytic-mismatch');
    diagnostics.push({
      code: 'pose-analytic-mismatch',
      msg: `有 ${pose.mismatches} 个解析姿态未能通过真实 snapPart 复核，已跳过并标记截断`,
      omitted: pose.mismatches,
    });
  }
  const truncated = capTruncated || pose.truncated || pose.mismatches > 0 || pairScope.omitted > 0;

  const scope = {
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

  const candidates = state.candidates.slice().sort(compareStructureCandidates);

  const prefilteredSum = Object.values(prefiltered)
    .reduce((sum, value) => sum + (Number.isInteger(value) ? value : 0), 0);
  counts.probes = state.probes;
  counts.generated = state.generated;
  counts.deduped = state.deduped;
  counts.attemptRejects = state.attemptRejects;
  counts.siteRejects = Math.max(0, prefilteredSum - state.attemptRejects);
  counts.kept = candidates.length;
  counts.pose = pose;
  counts.scope = scope;
  counts.capOmission = { ...capOmission };

  // extended diagnostics / metrics (safe primitives only; no frames, paths, ids)
  const coverage = {
    kinds: [...new Set(candidates.map((c) => c.kind))].length,
    modes: new Set(candidates.map(candidateModeKey)).size,
    groups: new Set(candidates.map((c) => (c.removeIds.length ? c.removeIds.slice().sort(byString).join('+') : '-'))).size,
    designs: new Set(candidates.map((c) => [...new Set(c.addParts.map((a) => a.part))].sort(byString).join('+') || '-')).size,
    rotations: new Set(candidates.flatMap((c) => c.addParts.map((a) => a.rot ?? 0))).size,
  };
  counts.extended = {
    streams: {
      add: streamStats.add.streams,
      remove: streamStats.remove.streams,
      rebuild: streamStats.rebuild.streams,
      rebuildSingle: streamStats.rebuild.single,
      rebuildChain: streamStats.rebuild.chain,
      rebuildSibling: streamStats.rebuild.sibling,
      pruned: streamStats.rebuild.pruned,
    },
    pairScope: {
      limit: pairScope.limit, considered: pairScope.considered,
      kept: pairScope.kept, omitted: pairScope.omitted,
    },
    dedupe: {
      physicalDuplicatesRemoved: state.deduped,
      uniqueKept: candidates.length,
      generatedAttempts: state.generated,
    },
    prefilter: { ...prefiltered },
    attemptRejects: state.attemptRejects,
    siteRejects: Math.max(0, prefilteredSum - state.attemptRejects),
    localBoxSkips: state.localBoxSkips,
    coverage,
    capOmission: { ...capOmission },
  };

  return { candidates, counts, diagnostics, truncated, reasons };
}

export { candidateModeKey };
