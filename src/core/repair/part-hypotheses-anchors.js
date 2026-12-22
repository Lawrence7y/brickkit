/**
 * Phase 44 A: geometry-driven frozen-anchor compatibility helpers.
 *
 * A locked parent freezes its own connector endpoints and its declared snap
 * anchor. Usually the legacy strict rule applies: the full real matched-pair
 * list must stay identical. The only exception is narrowly proven:
 *   - the lock provenance is purely automatic snap dependency (structured
 *     source, no manual/confirmed/observation/module/mechanism/support/mount/
 *     subassembly/explicit/unknown/field lock),
 *   - the locked neighbour is the target's direct declared snap parent,
 *   - parent pose/part and declared snap anchor are unchanged,
 *   - every baseline parent-side endpoint is still matched by a real connector,
 *   - the candidate has a different footprint and adds real parent contacts.
 * Every such extra contact must still pass the real physical gates elsewhere.
 *
 * Pure, synchronous, deterministic; uses only the production connector solver.
 */
import { connectorPairMatches, partConnectors } from '../connectors/matching.js';
import { byString, normalizeSnapRecord } from './group-geometry.js';
import { isPureSnapDependencyLock } from './part-hypotheses-locks.js';

function connectorsOf(part, def) {
  if (!part || !def) return null;
  try {
    return partConnectors(part, def);
  } catch {
    return null;
  }
}

function stableKey(value) {
  if (value === undefined) return 'u';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'x';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort(byString)
    .map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`).join(',')}}`;
}

/**
 * One connector-solver pass yielding the exact legacy matched-pair list,
 * parent-side endpoint keys and the legacy full-pair signature.
 * @returns {{pairs:object[], evidence:{anchors:string[], signature:string}}|null}
 */
export function connectorPairEvidence(target, targetDef, parent, parentDef) {
  const connA = connectorsOf(target, targetDef);
  const connB = connectorsOf(parent, parentDef);
  if (!connA || !connB) return null;
  const anchors = new Set();
  const pairStrings = [];
  const pairs = [];
  const seen = new Set();
  const add = (direction, stud, rec) => {
    if (!stud || !rec || !connectorPairMatches(stud, rec)) return;
    pairStrings.push(`${direction}:${stud.index}/${rec.index}:${stud.kind}→${rec.kind}`);
    anchors.add(direction === 'ab'
      ? JSON.stringify(['ab', rec.index, rec.kind ?? null, rec.dir ?? null])
      : JSON.stringify(['ba', stud.index, stud.kind ?? null, stud.dir ?? null]));
    const key = JSON.stringify([direction, stud.index, rec.index, stud.kind, rec.kind]);
    if (seen.has(key)) return;
    seen.add(key);
    pairs.push({ direction, stud: stud.index, receptor: rec.index, kinds: `${stud.kind}→${rec.kind}` });
  };
  for (const stud of connA.studs || []) for (const rec of connB.receptors || []) add('ab', stud, rec);
  for (const stud of connB.studs || []) for (const rec of connA.receptors || []) add('ba', stud, rec);
  pairs.sort((x, y) => byString(x.direction, y.direction)
    || x.stud - y.stud || x.receptor - y.receptor || byString(x.kinds, y.kinds));
  pairStrings.sort(byString);
  return {
    pairs,
    evidence: { anchors: [...anchors].sort(byString), signature: JSON.stringify(pairStrings) },
  };
}

/**
 * One connector-solver pass yielding both:
 *   - anchors: parent-side matched endpoint keys (index/kind/direction; the
 *     child's receptor index is the candidate's own business), and
 *   - signature: the legacy exact full pair list (includes child receptor).
 * @returns {{anchors:string[], signature:string}|null}
 */
export function anchorPairEvidence(target, targetDef, parent, parentDef) {
  const data = connectorPairEvidence(target, targetDef, parent, parentDef);
  return data ? data.evidence : null;
}

/**
 * Parent-side connector endpoints actually matched by real connector pairs.
 * The child receptor/stud index is deliberately excluded: the child is the
 * candidate being tried, while the neighbour's endpoint identity is its own
 * direction, index, kind and orientation.
 *
 * @returns {string[]|null} sorted stable keys, or null when unverifiable
 */
export function parentAnchorKeys(target, targetDef, parent, parentDef) {
  const evidence = anchorPairEvidence(target, targetDef, parent, parentDef);
  return evidence ? evidence.anchors : null;
}

/** Legacy exact full-pair signature (includes the child's receptor index). */
export function matchedPairSignature(target, targetDef, parent, parentDef) {
  const evidence = anchorPairEvidence(target, targetDef, parent, parentDef);
  return evidence ? evidence.signature : null;
}

/**
 * Frozen declared anchor fields on the parent side. Mirrors the strict
 * evaluator's frozen snap declaration check so candidate generation does not
 * spend trial budget on options that physical evaluation must reject.
 *
 * @returns {object|null} normalized declaration subset, or null when absent
 */
export function snapAnchorFields(snap) {
  const rec = normalizeSnapRecord(snap);
  if (!rec) return null;
  const out = { on: rec.on };
  for (const key of ['stud', 'receptor', 'under', 'along']) {
    if (Object.hasOwn(rec, key)) out[key] = rec[key];
  }
  return out;
}

/** Normalized horizontal footprint. Same footprint never gets the exception. */
export function footprintSignature(def) {
  if (!def || !Array.isArray(def.size) || def.size.length < 2) return null;
  const [sx, sz] = def.size;
  if (!Number.isFinite(sx) || !Number.isFinite(sz)) return null;
  return `${Math.min(sx, sz)}x${Math.max(sx, sz)}`;
}

/**
 * True when every baseline parent-side endpoint is still matched by a real
 * connector pair on the candidate.
 *
 * @returns {boolean|null} null when either side cannot be verified
 */
export function frozenAnchorsPreserved(baselineKeys, candidateKeys) {
  if (!Array.isArray(baselineKeys) || !Array.isArray(candidateKeys)) return null;
  const have = new Set(candidateKeys);
  return baselineKeys.every((key) => have.has(key));
}

/**
 * Decide whether a locked-neighbour candidate is compatible with the frozen
 * parent. Legacy exact full-pair equality is always accepted. Otherwise only
 * the narrow pure snap-dependency footprint-addition exception is accepted;
 * everything else (manual/confirmed/observation/module/mechanism/support/
 * mount/subassembly/explicit/unknown/field locks, non-parent, changed parent
 * or declared anchor, lost old endpoint, same footprint, or no extra real
 * contact) falls back to the original strict exact equality requirement.
 */
export function frozenAnchorCompatible({
  locks,
  parentId,
  baselineTarget,
  baselineTargetDef,
  candidateTarget,
  candidateTargetDef,
  baselineParent,
  candidateParent,
  baselineEvidence,
  candidateEvidence,
  allowException = true,
}) {
  if (!baselineEvidence || !candidateEvidence) return false;
  if (baselineEvidence.signature === null || candidateEvidence.signature === null) return false;
  if (baselineEvidence.signature === candidateEvidence.signature) return true;
  if (allowException !== true) return false;
  if (!isPureSnapDependencyLock(locks, parentId)) return false;
  if (!baselineTarget || typeof baselineTarget.snap?.on !== 'string'
    || baselineTarget.snap.on !== parentId) return false;
  if (stableKey(snapAnchorFields(candidateTarget?.snap)) !== stableKey(snapAnchorFields(baselineTarget.snap))) {
    return false;
  }
  if (stableKey(baselineParent) !== stableKey(candidateParent)) return false;
  const baseFootprint = footprintSignature(baselineTargetDef);
  const candFootprint = footprintSignature(candidateTargetDef);
  if (baseFootprint === null || candFootprint === null || baseFootprint === candFootprint) return false;
  const baseAnchors = baselineEvidence.anchors;
  const candAnchors = candidateEvidence.anchors;
  if (!Array.isArray(baseAnchors) || !Array.isArray(candAnchors) || baseAnchors.length === 0) return false;
  if (!frozenAnchorsPreserved(baseAnchors, candAnchors)) return false;
  const baselineSet = new Set(baseAnchors);
  return candAnchors.some((key) => !baselineSet.has(key));
}
