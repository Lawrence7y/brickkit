/**
 * @fileoverview Phase 41 B: bounded part-family candidate enumeration for the
 * finite multi-instance hypotheses solver. Pure, synchronous and read-only.
 *
 * Candidates are derived from real catalog definitions and the real connector
 * solver. Identity is never inferred from color, review ranking or part numbers:
 * part numbers only enumerate bounded geometry families and provide stable order.
 */
import { connectorPairMatches, partConnectors, snapPart } from '../connectors/matching.js';
import { partBoxes } from '../collision/boxes.js';
import { PLATE, ROTS, UPS, r6, partCenter } from '../geom/transforms.js';
import {
  finiteDefinition,
} from '../convert/trial-substitutions.js';
import {
  anchorPairEvidence,
  frozenAnchorCompatible,
  matchedPairSignature,
  snapAnchorFields,
} from './part-hypotheses-anchors.js';
import {
  LOCK_SOURCE,
  recordLockSource,
} from './part-hypotheses-locks.js';
import {
  applySnotDepth,
  boxesSignature,
  byString,
  clone,
  connectorsSignature,
  distStuds,
  getDef,
  isObj,
  normalizeSnapRecord,
} from './group-geometry.js';

export const PART_HYPOTHESIS_CANDIDATES_FORMAT = 'brickkit-part-hypothesis-candidates/1';

const FINITE = (v) => typeof v === 'number' && Number.isFinite(v);
const MAX_AUTO_PART_NUMBERS = 8;
const MAX_OPTIONS_PER_TARGET = 12;
const MAX_PARENT_ANCHORS = 10;
const MAX_POSES_PER_DESIGN = 4;
const MAX_SHIFT_STUDS = 3.0;

/**
 * Bounded enumeration knobs. Phase 41 passes no limits and therefore uses
 * exactly the constants above; adaptive search supplies larger (still capped)
 * values per round. Nothing here bypasses geometry/snap/physical checks.
 */
export const CANDIDATE_LIMITS = Object.freeze({
  maxPartNumbers: MAX_AUTO_PART_NUMBERS,
  maxOptionsPerTarget: MAX_OPTIONS_PER_TARGET,
  maxParentAnchors: MAX_PARENT_ANCHORS,
  maxPosesPerDesign: MAX_POSES_PER_DESIGN,
  perKindCap: 2,
});
const FLAT_KINDS = new Set(['brick', 'plate', 'tile', 'corner', 'round', 'cheese', 'ridge', 'jumper']);
const SLOPE_KINDS = new Set(['slope', 'cslope', 'islope', 'wedge', 'arch', 'dish', 'cone', 'dome']);
const CORE_SLOPE_KINDS = new Set(['slope', 'cslope', 'islope', 'wedge']);
// Curated, geometry-verified family counterparts for the common ambiguities.
// This only orders catalog enumeration; physical validity is never inferred here.
const CANONICAL_FAMILY_PAIR = new Set([
  '3001|3020', '3020|3001',
  '3004|3023', '3023|3004',
  '3003|3022', '3022|3003',
  '3005|3024', '3024|3005',
  '3003|3039', '3039|3003',
]);
const SNOT_KINDS = new Set(['snot', 'bracket']);

export function candidateIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  return out;
}

/** Exact mirror of 41A effectivePoseState: defaults are not changes. */
export function effectivePoseState(part) {
  return {
    part: part?.part,
    at: Array.isArray(part?.at) ? part.at.slice() : null,
    rot: part?.rot ?? 0,
    up: part?.up ?? '+y',
    snot: part?.snot ?? 0,
    pose: part?.pose ?? null,
    rootAt: Array.isArray(part?.rootAt) ? part.rootAt.slice() : null,
    snap: part?.snap ?? null,
    mount: part?.mount ?? null,
  };
}

/** Physical pose key: ignores snap notation that resolves to the same real anchors. */
export function physicalPoseStateKey(part, catalog, model) {
  const snap = part && isObj(part.snap) ? part.snap : null;
  const parent = snap && typeof snap.on === 'string'
    ? (Array.isArray(model?.parts) ? model.parts.find((p) => p?.id === snap.on) : null)
    : null;
  const def = getDef(catalog, part?.part);
  const parentDef = parent && getDef(catalog, parent.part);
  const anchors = parent && def && parentDef
    ? matchedPairSignature(part, def, parent, parentDef)
    : null;
  return stableValueKey([
    part?.part,
    part?.at ?? null,
    part?.rot ?? 0,
    part?.up ?? '+y',
    part?.snot ?? 0,
    part?.pose ?? null,
    part?.rootAt ?? null,
    part?.mount ?? null,
    snap?.on ?? null,
    snap && snap.under === true,
    snap?.rot ?? part?.rot ?? 0,
    snap?.up ?? part?.up ?? '+y',
    snap?.along ?? null,
    anchors,
  ]);
}

export function stableValueKey(value) {
  if (value === undefined) return 'u';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'x';
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(',')}]`;
  return `{${Object.keys(value).sort(byString).map((k) => `${JSON.stringify(k)}:${stableValueKey(value[k])}`).join(',')}}`;
}

/** Geometry gate that permits real SNOT/bracket cores but rejects non-rigid or unverified designs. */
export function hypothesisGeometrySupported(part, def) {
  if (!isObj(part) || !isObj(def)) return false;
  if (!finiteDefinition(part, def)) return false;
  if (def.occupies === false || def.offGrid === true || def.allowFloat === true) return false;
  if (part.allowFloat === true || part.pose !== undefined || part.connectorFrame === 'ldraw') return false;
  if (part.mount || part.subassembly || part.subassemblyAnchor) return false;
  return !(
    def.boxesIncomplete === true || def.geomVerified === false || def.unverified === true
    || def.needsManualBoxes === true || def.wheel || def.hinge || def.mechanism || def.submodel
    || def.door || def.doorframe || def.knownIssue === true
  );
}

function placementPairOk(stud, rec) {
  if (!stud || !rec) return false;
  if ((stud.kind === 'top' || stud.kind === 'side') && rec.kind === 'antistud') return stud.dir === rec.dir;
  if (stud.kind === 'ball' && rec.kind === 'socket') return true;
  if (stud.kind === 'bar' && rec.kind === 'clip') return true;
  if (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle')) return true;
  if (stud.kind === 'minifig' && rec.kind === 'minifig') return stud.role === 'peg' && rec.role === 'socket';
  if (stud.kind === 'top' && rec.kind === 'minifig') return rec.role === 'socket' && stud.dir === rec.dir;
  return false;
}

function familyClass(kind) {
  if (FLAT_KINDS.has(kind)) return 'flat';
  if (SLOPE_KINDS.has(kind)) return 'slope';
  if (SNOT_KINDS.has(kind)) return 'snot';
  return kind || '?';
}

function sideFacesOf(def) {
  return [...new Set(Array.isArray(def?.sideFaces) ? def.sideFaces.filter((f) => typeof f === 'string') : [])].sort(byString);
}

function familyScore(baseDef, candDef, baseNo, candNo) {
  if (candNo === baseNo) return -100;
  const bk = baseDef.kind;
  const ck = candDef.kind;
  let score = 0;
  // Higher is better. Canonical brick↔plate and flat↔core-slope ambiguities
  // outrank cosmetic same-kind variants; SNOT remains available when supported.
  if (ck === bk) score -= 20;
  score -= Math.abs((candDef.h ?? 0) - (baseDef.h ?? 0)) * 2;
  const brickPlatePair = (bk === 'brick' && ck === 'plate') || (bk === 'plate' && ck === 'brick');
  if (CANONICAL_FAMILY_PAIR.has(`${baseNo}|${candNo}`)) score += 200;
  if (brickPlatePair) score += 80;
  else if (FLAT_KINDS.has(bk) && FLAT_KINDS.has(ck) && bk !== ck) score += 20;
  if (SLOPE_KINDS.has(bk) && SLOPE_KINDS.has(ck)) score += 8;
  if ((FLAT_KINDS.has(bk) && CORE_SLOPE_KINDS.has(ck))
    || (CORE_SLOPE_KINDS.has(bk) && FLAT_KINDS.has(ck))) score += 100;
  if (SNOT_KINDS.has(bk) && SNOT_KINDS.has(ck)) {
    const a = sideFacesOf(baseDef);
    const b = sideFacesOf(candDef);
    if (!a.length || a.some((face) => b.includes(face))) score += 20;
    else score -= 40;
  }
  if (ck === 'snot' && FLAT_KINDS.has(bk)
    && (candDef.size?.[0] ?? 99) <= 2 && (candDef.size?.[1] ?? 99) <= 2) score += 4;
  score += candNo.localeCompare(baseNo) * 0.001;
  return score;
}

/**
 * Footprint-family grammar shared by the auto domain enumerator and the Phase
 * 44D shape-evidence expansion.  It only says which catalog kinds may stand in
 * for `baseDef`; physical validity is never inferred here.
 */
export function autoFamilySupported(baseDef, def) {
  if (!isObj(baseDef) || !isObj(def) || !Array.isArray(def.size) || def.size.length !== 2) return false;
  return (FLAT_KINDS.has(baseDef.kind) && FLAT_KINDS.has(def.kind))
    || (SLOPE_KINDS.has(baseDef.kind) && SLOPE_KINDS.has(def.kind))
    || (CORE_SLOPE_KINDS.has(baseDef.kind) && FLAT_KINDS.has(def.kind))
    || (FLAT_KINDS.has(baseDef.kind) && CORE_SLOPE_KINDS.has(def.kind))
    || (SNOT_KINDS.has(baseDef.kind) && SNOT_KINDS.has(def.kind))
    || (def.kind === 'snot' && FLAT_KINDS.has(baseDef.kind) && def.size[0] <= 2 && def.size[1] <= 2);
}

/** Enumerate a bounded geometry family from the supplied catalog. */
export function candidatePartNumbers(catalog, target, baseDef, explicit, diagnostics = null, limits = CANDIDATE_LIMITS) {
  const baseNo = target.part;
  const designs = [{ part: baseNo, source: 'baseline', rank: 1000, score: -100 }];
  if (Array.isArray(explicit)) {
    let rank = 0;
    for (const raw of explicit) {
      if (typeof raw !== 'string' || !raw || raw === baseNo || designs.some((d) => d.part === raw)) continue;
      const def = getDef(catalog, raw);
      if (!def) continue; // main solver reports unknown explicit part numbers as a hard error
      designs.push({
        part: raw,
        source: 'explicit',
        rank: rank++,
        score: familyScore(baseDef, def, baseNo, raw),
      });
    }
    return designs.sort((a, b) => a.rank - b.rank);
  }
  const sameSize = (def) => Array.isArray(def?.size) && def.size.length === 2
    && def.size[0] === baseDef.size[0] && def.size[1] === baseDef.size[1];
  const family = [];
  for (const [partNo, def] of Object.entries(catalog.parts)) {
    if (partNo === baseNo || !isObj(def) || !sameSize(def)) continue;
    if (!autoFamilySupported(baseDef, def)) continue;
    family.push({
      part: partNo,
      source: 'catalog-family',
      kind: def.kind,
      score: familyScore(baseDef, def, baseNo, partNo),
    });
  }
  family.sort((a, b) => b.score - a.score || byString(a.part, b.part));
  // Keep different geometric families represented instead of letting one
  // prolific kind (e.g. every slope variant) consume the entire auto budget.
  const chosen = [];
  const kindCounts = new Map();
  const perKindCap = limits.perKindCap;
  for (const entry of family) {
    if (chosen.length >= limits.maxPartNumbers) break;
    const group = familyClass(entry.kind);
    if ((kindCounts.get(group) || 0) >= perKindCap) continue;
    chosen.push(entry);
    kindCounts.set(group, (kindCounts.get(group) || 0) + 1);
  }
  if (chosen.length < limits.maxPartNumbers) {
    const chosenParts = new Set(chosen.map((e) => e.part));
    for (const entry of family) {
      if (chosen.length >= limits.maxPartNumbers) break;
      if (chosenParts.has(entry.part)) continue;
      chosen.push(entry);
    }
  }
  for (let i = 0; i < chosen.length; i++) {
    designs.push({ ...chosen[i], rank: 100 + i });
  }
  if (family.length > chosen.length && diagnostics) {
    diagnostics.push({
      ...candidateIssue('candidate-families-truncated', `${target.id} 的同底面目录族共 ${family.length} 个件号，仅枚举前 ${chosen.length} 个代表`, { partId: target.id }),
      omitted: family.length - chosen.length,
    });
  }
  return designs.sort((a, b) => a.rank - b.rank);
}

function candScore(baseDef, def, baseNo, partNo) {
  return familyScore(baseDef, def, baseNo, partNo);
}

function buildAfterPose(target, candPart, pose, baselineSnap) {
  const after = clone(target);
  after.part = candPart;
  after.at = pose.at.map((v) => r6(v));
  after.rot = pose.rot;
  after.up = pose.up;
  if (pose.snot === undefined) delete after.snot;
  else after.snot = pose.snot;
  if (pose.snap === undefined) {
    if (baselineSnap !== undefined) after.snap = clone(baselineSnap);
    else delete after.snap;
  } else {
    after.snap = clone(pose.snap);
  }
  if (Array.isArray(target.rootAt)) after.rootAt = after.at.slice();
  return after;
}

function snapRecord(parentId, studIdx, recIdx, under, rot, up, baselineSnap, sameAnchor, baselineRot, baselineUp) {
  const rec = { on: parentId, stud: studIdx, receptor: recIdx };
  if (under) rec.under = true;
  if (!sameAnchor || (isObj(baselineSnap) && Object.hasOwn(baselineSnap, 'rot')) || rot !== baselineRot) rec.rot = rot;
  if (!sameAnchor || (isObj(baselineSnap) && Object.hasOwn(baselineSnap, 'up')) || up !== baselineUp) rec.up = up;
  if (sameAnchor && isObj(baselineSnap) && Object.hasOwn(baselineSnap, 'along')) rec.along = baselineSnap.along;
  return rec;
}

function anchorList(conn, under, target) {
  const list = under ? conn.receptors || [] : conn.studs || [];
  return list.filter((a) => {
    if (!a || !FINITE(a.pos?.[1])) return false;
    // Center-tube bottom sockets are a special interface; only accept them when
    // the baseline explicitly used that exact anchor.
    if (!under && a.kind === 'antistud' && a.i === -1 && a.k === -1) {
      return isObj(target?.snap) && target.snap.stud === a.index;
    }
    return true;
  });
}

function parentAnchorCandidates(parentConn, under, baseCenter, baselineSnap, target, limits = CANDIDATE_LIMITS) {
  const anchors = anchorList(parentConn, under, target);
  const scored = anchors.map((a) => ({
    anchor: a,
    score: (isObj(baselineSnap) && baselineSnap.stud === a.index ? -100 : 0)
      + distStuds(a.pos, baseCenter) + (a.label || '').localeCompare('') * 0,
  }));
  scored.sort((x, y) => x.score - y.score || x.anchor.index - y.anchor.index);
  return scored.slice(0, limits.maxParentAnchors).map((entry) => entry.anchor);
}

function childPoseCandidates(candDef, target, under, pAnchor, baseline, limits = CANDIDATE_LIMITS) {
  const baseRot = target.rot ?? 0;
  const baseUp = target.up || '+y';
  const ups = [...new Set([baseUp, pAnchor.dir, ...UPS])].filter((u) => UPS.includes(u));
  const rots = [...new Set([baseRot, 0, 90, 180, 270])].filter((r) => ROTS.includes(r));
  const out = [];
  for (const up of ups) {
    for (const rot of rots) {
      const probe = {
        id: '_probe',
        part: target.part,
        at: [0, 0, 0],
        rot,
        up,
        snot: 0,
      };
      let conn;
      try {
        conn = partConnectors(probe, candDef);
      } catch {
        continue;
      }
      const childAnchors = (under ? conn.studs : conn.receptors) || [];
      for (const cAnchor of childAnchors) {
        if (!under && cAnchor.kind === 'antistud' && cAnchor.i === -1 && cAnchor.k === -1) {
          if (!(isObj(target.snap) && target.snap.receptor === cAnchor.index)) continue;
        }
        if (!(under ? placementPairOk(cAnchor, pAnchor) : placementPairOk(pAnchor, cAnchor))) continue;
        out.push({ up, rot, receptor: cAnchor.index, score: (up === baseUp ? 0 : 4) + (rot === baseRot ? 0 : 2) + cAnchor.index });
      }
    }
  }
  out.sort((a, b) => a.score - b.score || a.receptor - b.receptor || byString(a.up, b.up) || a.rot - b.rot);
  return out.slice(0, limits.maxPosesPerDesign);
}

/** Build all bounded pose options for one part number and one concrete parent option. */
export function poseOptionsForDesign({
  model,
  catalog,
  target,
  candPart,
  candDef,
  parentPart,
  parentDef,
  parentOption,
  baselineCenter,
  limits = CANDIDATE_LIMITS,
}) {
  const baselineSnap = isObj(target.snap) ? normalizeSnapRecord(target.snap) : undefined;
  const baseRot = target.rot ?? 0;
  const baseUp = target.up || '+y';
  const baseSnot = Number.isInteger(target.snot) ? target.snot : 0;
  const options = [];
  const samePose = {
    at: target.at.slice(), rot: baseRot, up: baseUp, snot: target.snot, snap: baselineSnap,
    score: 0, poseRank: 0,
  };
  options.push(samePose);

  if (parentPart && parentDef) {
    let pConn;
    try {
      pConn = partConnectors(parentPart, parentDef);
    } catch {
      return options;
    }
    const underValues = [false, true];
    for (const under of underValues) {
      for (const pAnchor of parentAnchorCandidates(pConn, under, baselineCenter, baselineSnap, target, limits)) {
        for (const pose of childPoseCandidates(candDef, target, under, pAnchor, { baseRot, baseUp }, limits)) {
          let snapped;
          try {
            snapped = snapPart(
              parentPart,
              parentDef,
              pAnchor.index,
              {
                id: target.id,
                part: candPart,
                rot: pose.rot,
                up: pose.up,
                ...(target.connectorFrame !== undefined ? { connectorFrame: target.connectorFrame } : {}),
              },
              candDef,
              pose.receptor,
              { under }
            );
          } catch {
            continue;
          }
          if (baseSnot !== 0 && pose.up === baseUp) snapped = applySnotDepth(snapped, baseSnot, pose.up);
          else if (target.snot === undefined) delete snapped.snot;
          const sameAnchor = Boolean(
            isObj(target.snap)
            && target.snap.on === parentPart.id
            && target.snap.stud === pAnchor.index
            && target.snap.receptor === pose.receptor
            && Boolean(target.snap.under) === under
          );
          const rec = snapRecord(
            parentPart.id, pAnchor.index, pose.receptor, under, snapped.rot, snapped.up,
            isObj(target.snap) ? target.snap : undefined, sameAnchor, baseRot, baseUp
          );
          const poseRank = sameAnchor ? 1 : 2 + (pose.up === baseUp ? 0 : 2) + (pose.rot === baseRot ? 0 : 1);
          options.push({
            at: snapped.at,
            rot: snapped.rot,
            up: snapped.up,
            snot: snapped.snot,
            snap: rec,
            score: poseRank * 10 + (under ? 1 : 0),
            poseRank,
          });
        }
      }
    }
  }
  return options;
}

/** Generate deduplicated, bounded options for one target instance. */
export function generateTargetOptions({
  model,
  catalog,
  target,
  baseDef,
  explicitAlternatives,
  targetParentId,
  optionsByTarget,
  blocked,
  locks = new Map(),
  limits = CANDIDATE_LIMITS,
  collectPool = null,
  counts = null,
  evidenceDesigns = null,
}) {
  const parts = model.parts;
  const baseCenter = partCenter(target, baseDef);
  const baselineAfter = clone(target);
  const options = [{
    key: 'baseline',
    partNo: target.part,
    after: baselineAfter,
    dependsOn: null,
    source: 'baseline',
    rank: -1,
    score: -1000,
    partChanged: false,
    boxesSig: null,
    connSig: null,
  }];
  const designs = candidatePartNumbers(catalog, target, baseDef, explicitAlternatives, blocked, limits);
  // Phase 44D: shape-evidence designs are an explicitly bounded, disclosed
  // extra source (never folded into `alternatives`, never counted as auto
  // family coverage).  They lead the design order so the limited trial budget
  // considers them before unrelated same-footprint catalog entries.
  if (Array.isArray(evidenceDesigns) && evidenceDesigns.length) {
    const known = new Set(designs.map((d) => d.part));
    const extra = [];
    for (let i = 0; i < evidenceDesigns.length && extra.length < 8; i++) {
      const design = evidenceDesigns[i];
      const part = isObj(design) && typeof design.part === 'string' ? design.part : null;
      if (!part || known.has(part)) continue;
      known.add(part);
      extra.push({ part, source: 'shape-evidence', rank: i, score: 0 });
    }
    if (extra.length) designs.splice(1, 0, ...extra);
  }
  const parentOptions = targetParentId && optionsByTarget.has(targetParentId)
    ? optionsByTarget.get(targetParentId)
    : null;
  if (targetParentId && !parentOptions) {
    blocked.push(candidateIssue('target-parent-unavailable', `依赖的父目标 ${targetParentId} 无法生成候选，子件 ${target.id} 停止枚举`, { partId: target.id }));
    return options.slice(0, 1);
  }

  const baselineKey = stableValueKey(baselineAfter);
  const baselinePoseKey = physicalPoseStateKey(target, catalog, model);
  const seen = new Set([baselineKey]);
  const seenSemantic = new Set();
  const rawOptions = [];
  let frozenPrefiltered = 0;
  let noOpFiltered = 0;
  for (const design of designs) {
    const candDef = getDef(catalog, design.part);
    if (!candDef || !hypothesisGeometrySupported({ ...target, part: design.part }, candDef)) {
      if (design.source === 'explicit') {
        blocked.push(candidateIssue('candidate-geometry-unsupported', `候选 ${design.part} 缺少可用/刚性几何定义，弃权（${target.id}）`, { partId: target.id }));
      } else if (design.source === 'shape-evidence') {
        blocked.push(candidateIssue('shape-evidence-geometry-unsupported', `形状证据候选 ${design.part} 缺少可用/刚性几何定义，未纳入（${target.id}）`, { partId: target.id }));
      }
      continue;
    }
    const parentVariants = targetParentId
      ? parentOptions.filter((o) => o.partNo && getDef(catalog, o.partNo))
      : [null];
    for (const parentOption of parentVariants) {
      let parentPart = null;
      let parentDef = null;
      if (targetParentId) {
        parentPart = parentOption.after;
        parentDef = getDef(catalog, parentOption.partNo);
      } else if (typeof target.snap?.on === 'string') {
        const byId = new Map(parts.filter((p) => isObj(p) && typeof p.id === 'string').map((p) => [p.id, p]));
        const parent = byId.get(target.snap.on);
        parentPart = parent || null;
        parentDef = parent && getDef(catalog, parent.part);
      }
      let frozenBaselineEvidence = null;
      let frozenBaselineParent = null;
      let frozenBaselineParentDef = null;
      let frozenBaselineSnapAnchor = null;
      const lockedParentId = parentPart && typeof parentPart.id === 'string' && locks.has(parentPart.id)
        ? parentPart.id
        : null;
      if (lockedParentId) {
        frozenBaselineParent = parts.find((p) => p?.id === lockedParentId);
        frozenBaselineParentDef = frozenBaselineParent && getDef(catalog, frozenBaselineParent.part);
        frozenBaselineEvidence = anchorPairEvidence(target, baseDef, frozenBaselineParent, frozenBaselineParentDef);
        if (frozenBaselineEvidence === null) {
          blocked.push(candidateIssue('frozen-anchor-unverifiable', `冻结父件 ${lockedParentId} 的基线连接端点无法核验，${target.id} 停止候选枚举`, { partId: target.id }));
          continue;
        }
        frozenBaselineSnapAnchor = isObj(target.snap) && target.snap.on === lockedParentId
          ? snapAnchorFields(target.snap)
          : null;
      }
      const poses = poseOptionsForDesign({
        model, catalog, target, candPart: design.part, candDef,
        parentPart, parentDef, parentOption, baselineCenter: baseCenter,
        limits,
      });
      for (const pose of poses) {
        const after = buildAfterPose(target, design.part, pose, target.snap);
        const parentKey = targetParentId && parentOption ? parentOption.key : '-';
        const afterKey = stableValueKey(after);
        if (afterKey === baselineKey) continue;
        // Default-valued rot/up/snot and equivalent snap notation are not
        // physical changes: filter them before the candidate quota is applied.
        if (physicalPoseStateKey(after, catalog, model) === baselinePoseKey) {
          noOpFiltered += 1;
          continue;
        }
        const keyBody = `${parentKey}~${afterKey}`;
        if (seen.has(keyBody)) continue;
        let boxesSig;
        let connSig;
        try {
          boxesSig = boxesSignature(partBoxes(after, candDef));
          connSig = connectorsSignature(partConnectors(after, candDef));
        } catch {
          continue;
        }
        // Snap notation alone is not a distinct hypothesis: dedupe identical
        // geometry/interfaces under the same parent option before the cap.
        const semanticKey = JSON.stringify([
          parentKey, design.part, boxesSig, connSig,
          after.at, after.rot ?? 0, after.up || '+y', after.snot ?? 0,
        ]);
        if (seenSemantic.has(semanticKey)) continue;
        if (frozenBaselineEvidence !== null) {
          if (frozenBaselineSnapAnchor !== null
            && stableValueKey(snapAnchorFields(after.snap)) !== stableValueKey(frozenBaselineSnapAnchor)) {
            frozenPrefiltered += 1;
            continue;
          }
          const candidateEvidence = anchorPairEvidence(after, candDef, parentPart, parentDef);
          const compatible = frozenAnchorCompatible({
            locks,
            parentId: lockedParentId,
            baselineTarget: target,
            baselineTargetDef: baseDef,
            candidateTarget: after,
            candidateTargetDef: candDef,
            baselineParent: frozenBaselineParent,
            candidateParent: parentPart,
            baselineEvidence: frozenBaselineEvidence,
            candidateEvidence,
          });
          if (!compatible) {
            frozenPrefiltered += 1;
            continue;
          }
        }
        const shift = distStuds(partCenter(after, candDef), baseCenter);
        if (shift > MAX_SHIFT_STUDS + 1e-6) continue;
        const dependsOn = targetParentId && parentOption
          ? { [targetParentId]: parentOption.key }
          : null;
        seen.add(keyBody);
        seenSemantic.add(semanticKey);
        rawOptions.push({
          key: `opt-${options.length + rawOptions.length}`,
          partNo: design.part,
          after,
          dependsOn,
          source: design.source,
          designRank: design.rank ?? 1000,
          poseRank: pose.poseRank ?? 2,
          parentRank: targetParentId && parentOption ? (parentOption.key === 'baseline' ? -1 : (parentOption.rank ?? 0)) : 0,
          partChanged: design.part !== target.part,
          boxesSig,
          connSig,
          shift: r6(shift),
          score: (pose.score ?? 0) + shift * 0.1,
        });
      }
    }
  }

  // Fair bounded enumeration: each design keeps at least its same-pose /
  // same-anchor basic option before any design receives a second pose, then
  // supplement round-robin. A single prolific design can no longer consume the
  // whole quota with same-shape rotations or snap-notation variants.
  const grouped = new Map();
  for (const option of rawOptions) {
    const key = `${option.designRank}~${option.partNo}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(option);
  }
  const groups = [...grouped.entries()].sort(([a], [b]) => byString(a, b)).map(([, list]) => {
    list.sort((a, b) => a.poseRank - b.poseRank
      || a.parentRank - b.parentRank
      || a.score - b.score
      || stableValueKey(a.after).localeCompare(stableValueKey(b.after)));
    return list;
  });
  const selected = [];
  const selectedKeys = new Set();
  const limit = Math.max(0, limits.maxOptionsPerTarget - 1);
  const cursors = new Map(groups.map((list, index) => [index, 0]));
  while (selected.length < limit) {
    let progressed = false;
    for (let index = 0; index < groups.length && selected.length < limit; index++) {
      const list = groups[index];
      let cursor = cursors.get(index) || 0;
      while (cursor < list.length && selectedKeys.has(list[cursor].key)) cursor += 1;
      if (cursor >= list.length) continue;
      const option = list[cursor];
      cursors.set(index, cursor + 1);
      selectedKeys.add(option.key);
      selected.push(option);
      progressed = true;
    }
    if (!progressed) break;
  }
  if (collectPool) {
    // generateTargetOptions renumbers keys on selected options; snapshot the
    // raw pool before that mutation so adaptive prefixes keep unique keys.
    for (const option of rawOptions) collectPool.push(clone(option));
  }
  const kept = selected.sort((a, b) => a.designRank - b.designRank
    || a.poseRank - b.poseRank
    || a.parentRank - b.parentRank
    || a.score - b.score
    || byString(a.partNo, b.partNo)
    || stableValueKey(a.after).localeCompare(stableValueKey(b.after)));
  if (counts && typeof counts === 'object') {
    counts.noOp = (counts.noOp || 0) + noOpFiltered;
    counts.frozen = (counts.frozen || 0) + frozenPrefiltered;
    counts.rawOptions = (counts.rawOptions || 0) + rawOptions.length;
    counts.kept = (counts.kept || 0) + kept.length;
  }
  if (rawOptions.length > kept.length) {
    blocked.push({
      ...candidateIssue('candidate-options-truncated', `${target.id} 的姿态候选超过上限，${rawOptions.length - kept.length} 个分支未搜索`, { partId: target.id }),
      omitted: rawOptions.length - kept.length,
    });
  }
  if (noOpFiltered > 0) {
    blocked.push({
      ...candidateIssue('pose-no-op-prefiltered', `${target.id} 有 ${noOpFiltered} 个候选仅补默认位姿或等价 snap 记法，配额前按 no-op 筛除`, { partId: target.id }),
      omitted: 0,
    });
  }
  if (frozenPrefiltered > 0) {
    blocked.push({
      ...candidateIssue('frozen-anchor-prefiltered', `${target.id} 有 ${frozenPrefiltered} 个候选因冻结父件连接端点不符在配额前被硬约束筛除`, { partId: target.id }),
      omitted: 0,
    });
  }
  for (let i = 0; i < kept.length; i++) {
    kept[i].key = `opt-${i + 1}`;
    kept[i].rank = i;
    options.push(kept[i]);
  }
  options.length = Math.min(options.length, limits.maxOptionsPerTarget);
  return options;
}

/**
 * Validate review freshness and collect hard locks from model, review and
 * observations. Group facts use the same group token model as field-guard.
 */
export function collectHypothesisLocks(model, review, observations) {
  const locked = new Map();
  const add = (id, reason, source) => {
    if (typeof id !== 'string' || !id) return;
    if (!locked.has(id)) locked.set(id, reason);
    if (typeof source === 'string' && source) recordLockSource(locked, id, source);
  };
  const protectedModelFields = new Set(['protectedPartIds', 'protected', 'lockedPartIds']);
  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    const source = protectedModelFields.has(field) ? LOCK_SOURCE.EXPLICIT_PROTECTED : LOCK_SOURCE.MANUAL;
    for (const list of [model?.[field], model?.meta?.[field]]) {
      for (const id of Array.isArray(list) ? list : []) add(id, `模型级锁定字段 ${field}`, source);
    }
  }
  const moduleRows = new Map();
  const fieldModules = new Map();
  const fieldSubs = new Map();
  const snapChildren = new Map();
  const allIds = new Set();
  const modelPartsById = new Map();
  for (const mod of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(mod) || typeof mod.id !== 'string' || !mod.id) continue;
    const row = moduleRows.get(mod.id) || { id: mod.id, parent: mod.parent, sub: mod.subassembly === true, parts: new Set() };
    if (mod.parent) row.parent = mod.parent;
    if (mod.subassembly === true) row.sub = true;
    for (const id of Array.isArray(mod.parts) ? mod.parts : []) if (typeof id === 'string' && id) row.parts.add(id);
    moduleRows.set(mod.id, row);
  }
  for (const p of Array.isArray(model?.parts) ? model.parts : []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    allIds.add(p.id);
    modelPartsById.set(p.id, p);
    if (typeof p.module === 'string' && p.module) {
      if (!fieldModules.has(p.module)) fieldModules.set(p.module, new Set());
      fieldModules.get(p.module).add(p.id);
    }
    if (typeof p.subassembly === 'string' && p.subassembly) {
      if (!fieldSubs.has(p.subassembly)) fieldSubs.set(p.subassembly, new Set());
      fieldSubs.get(p.subassembly).add(p.id);
    }
    if (isObj(p.snap) && typeof p.snap.on === 'string' && p.snap.on) {
      if (!snapChildren.has(p.snap.on)) snapChildren.set(p.snap.on, []);
      snapChildren.get(p.snap.on).push(p.id);
    }
  }
  const children = new Map();
  for (const row of moduleRows.values()) {
    if (!row.parent || row.parent === row.id || !moduleRows.has(row.parent)) continue;
    if (!children.has(row.parent)) children.set(row.parent, []);
    children.get(row.parent).push(row.id);
  }
  const resolveGroup = (raw) => {
    if (typeof raw !== 'string' || !raw) return [];
    const out = new Set();
    const visitModule = (id, seen = new Set()) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      const row = moduleRows.get(id);
      if (row) for (const pid of row.parts) out.add(pid);
      for (const pid of fieldModules.get(id) || []) out.add(pid);
      for (const childId of children.get(id) || []) visitModule(childId, seen);
    };
    if (raw.startsWith('module:')) visitModule(raw.slice('module:'.length));
    else if (raw.startsWith('subassembly:')) {
      const id = raw.slice('subassembly:'.length);
      for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
        if (isObj(sub) && sub.id === id) for (const pid of Array.isArray(sub.parts) ? sub.parts : []) out.add(pid);
      }
      for (const row of moduleRows.values()) if (row.sub && row.id === id) for (const pid of row.parts) out.add(pid);
      for (const pid of fieldSubs.get(id) || []) out.add(pid);
    } else if (raw.startsWith('branch:')) {
      const id = raw.slice('branch:'.length);
      if (allIds.has(id)) {
        out.add(id);
        const stack = [id];
        while (stack.length) {
          const cur = stack.pop();
          for (const child of snapChildren.get(cur) || []) if (!out.has(child)) { out.add(child); stack.push(child); }
        }
      }
    } else {
      visitModule(raw);
      for (const pid of resolveGroup(`subassembly:${raw}`)) out.add(pid);
      for (const pid of resolveGroup(`branch:${raw}`)) out.add(pid);
    }
    return [...out].sort(byString);
  };

  for (const field of ['lockedGroupIds', 'protectedGroupIds']) {
    for (const list of [model?.[field], model?.meta?.[field]]) {
      for (const gid of Array.isArray(list) ? list : []) {
        for (const pid of resolveGroup(gid)) add(pid, `模型显式组锁 ${field}:${gid}`, LOCK_SOURCE.GROUP_LOCK);
      }
    }
  }
  const containerLocked = (row) => row && (
    row.protected === true || row.locked === true || row.manualLock === true
    || row.userLocked === true || row.lock === true || row.frozen === true
    || row.userConfirmed === true || row.status === 'confirmed' || Boolean(row.confirmedBy)
    || Boolean(row.lockedBy) || Boolean(row.lockReason)
  );
  for (const mod of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(mod) || !containerLocked(mod)) continue;
    for (const pid of resolveGroup(`module:${mod.id}`)) add(pid, `模块声明显式锁 ${mod.id}`, LOCK_SOURCE.MODULE_CONTAINER_LOCK);
  }
  for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isObj(sub) || !containerLocked(sub)) continue;
    for (const pid of resolveGroup(`subassembly:${sub.id}`)) add(pid, `子组件声明显式锁 ${sub.id}`, LOCK_SOURCE.SUBASSEMBLY_CONTAINER_LOCK);
  }
  for (const mech of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isObj(mech)) continue;
    const label = typeof mech.id === 'string' && mech.id ? mech.id : '?';
    for (const id of Array.isArray(mech.parts) ? mech.parts : []) add(id, `可开合机构 ${label} 运动件`, LOCK_SOURCE.MECHANISM);
    for (const group of Array.isArray(mech.groups) ? mech.groups : []) {
      if (!isObj(group)) continue;
      for (const id of [
        ...(Array.isArray(group.parts) ? group.parts : []),
        ...(Array.isArray(group.partIds) ? group.partIds : []),
      ]) add(id, `可开合机构 ${label} 的 group 运动件`, LOCK_SOURCE.MECHANISM);
    }
  }
  for (const p of Array.isArray(model?.parts) ? model.parts : []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    const reasons = [];
    const sources = new Set();
    for (const key of ['protected', 'locked', 'manualLock', 'userLocked', 'lock', 'frozen', 'userConfirmed']) {
      if (p[key] === true) {
        reasons.push(`${key}:true`);
        sources.add(key === 'protected'
          ? LOCK_SOURCE.EXPLICIT_PROTECTED
          : key === 'userConfirmed' ? LOCK_SOURCE.USER_CONFIRMED : LOCK_SOURCE.MANUAL);
      }
    }
    if (p.status === 'confirmed') {
      reasons.push('status:confirmed');
      sources.add(LOCK_SOURCE.CONFIRMED);
    }
    if (p.confirmedBy) {
      reasons.push(`confirmedBy:${p.confirmedBy}`);
      sources.add(LOCK_SOURCE.MANUAL);
    }
    if (p.lockedBy) {
      reasons.push(`lockedBy:${p.lockedBy}`);
      sources.add(LOCK_SOURCE.MANUAL);
    }
    if (p.lockReason) {
      reasons.push(`lockReason:${p.lockReason}`);
      sources.add(LOCK_SOURCE.MANUAL);
    }
    if (Array.isArray(p.rootAt) && Array.isArray(p.at) && p.rootAt.some((v, i) => v !== p.at[i])) {
      reasons.push('rootAt 与 at 不一致（固定根偏移）');
      sources.add(LOCK_SOURCE.ROOT_OFFSET);
    }
    if (p.subassembly !== undefined && p.subassembly !== null && p.subassembly !== '') {
      reasons.push(`subassembly:${p.subassembly}`);
      sources.add(LOCK_SOURCE.PART_SUBASSEMBLY_OR_MOUNT);
    }
    if (p.subassemblyAnchor) {
      reasons.push(`subassemblyAnchor:${p.subassemblyAnchor}`);
      sources.add(LOCK_SOURCE.PART_SUBASSEMBLY_OR_MOUNT);
    }
    if (p.mount) {
      reasons.push(`mount:${p.mount}`);
      sources.add(LOCK_SOURCE.PART_SUBASSEMBLY_OR_MOUNT);
    }
    if (typeof p.module === 'string' && moduleRows.get(p.module)?.sub) {
      reasons.push(`子组件模块:${p.module}`);
      sources.add(LOCK_SOURCE.PART_SUBASSEMBLY_OR_MOUNT);
    }
    for (const name of ['restSupports', 'groundSupports', 'assemblyAccess']) {
      for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
        if (!isObj(item)) continue;
        const ids = [
          ...(Array.isArray(item.parts) ? item.parts : []),
          ...(Array.isArray(item.lift?.parts) ? item.lift.parts : []),
          item.part, item.on,
          ...(Array.isArray(item.insertions) ? item.insertions.map((x) => x?.part) : []),
        ];
        if (ids.includes(p.id)) {
          reasons.push(`${name} 声明依赖`);
          sources.add(LOCK_SOURCE.SUPPORT);
        }
      }
    }
    for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
      if (isObj(link) && (link.a === p.id || link.b === p.id)) {
        reasons.push('illegalLinks 声明件');
        sources.add(LOCK_SOURCE.ILLEGAL_LINK);
      }
    }
    if (reasons.length) {
      add(p.id, reasons.join('；'));
      for (const source of sources) recordLockSource(locked, p.id, source);
    }
  }
  for (const factList of [observations?.lockedFacts, model?.meta?.lockedFacts]) {
    for (const fact of Array.isArray(factList) ? factList : []) {
      if (!isObj(fact) || fact.authority !== 'user-confirmed') continue;
      const label = fact.key || fact.id || 'userFact';
      for (const pid of [...(Array.isArray(fact.partIds) ? fact.partIds : []), ...(Array.isArray(fact.partId) ? fact.partId : [fact.partId])]) {
        add(pid, `user-confirmed 真值锁 ${label}`, LOCK_SOURCE.USER_CONFIRMED);
      }
      for (const gid of [...(Array.isArray(fact.groupIds) ? fact.groupIds : []), ...(Array.isArray(fact.groupId) ? fact.groupId : [fact.groupId])]) {
        for (const pid of resolveGroup(gid)) add(pid, `user-confirmed 组真值锁 ${label}:${gid}`, LOCK_SOURCE.USER_CONFIRMED);
      }
    }
  }
  if (review !== undefined) {
    const invalid = (code, msg, partId) => ({ ok: false, errors: [candidateIssue(code, msg, partId ? { partId } : {})], locked });
    if (!isObj(review) || review.ok !== true || !Array.isArray(review.parts)
      || !Array.isArray(review.errors) || !Array.isArray(review.warnings)) {
      return invalid('review-invalid', 'options.review 必须是 loadFreshCorrectionContext 返回的 ok:true 新鲜 review');
    }
    if (review.errors.length) {
      return invalid('review-has-errors', `新鲜 review 携带 ${review.errors.length} 条错误，禁止继续试算`);
    }
    const seen = new Set();
    const boolFields = ['locked', 'protected', 'confirmedLock', 'effectiveLocked', 'identityAccepted'];
    for (const row of review.parts) {
      if (!isObj(row) || typeof row.partId !== 'string' || !row.partId || seen.has(row.partId)) {
        return invalid('review-part-malformed', 'review.parts 必须逐实例唯一合法');
      }
      seen.add(row.partId);
      const basePart = modelPartsById.get(row.partId);
      if (!basePart) {
        return invalid('review-part-unknown', `review 引用了模型中不存在的实例 ${row.partId}`, row.partId);
      }
      if (typeof row.part !== 'string' || row.part !== basePart.part) {
        return invalid('review-part-mismatch', `review 的 ${row.partId} 件号与基线不一致（${String(row.part)} ≠ ${basePart.part}）`, row.partId);
      }
      for (const field of boolFields) {
        if (typeof row[field] !== 'boolean') {
          return invalid('review-lock-field-invalid', `review 的 ${row.partId}.${field} 必须是布尔值`, row.partId);
        }
      }
      if (row.identityAccepted === true) {
        return invalid('review-identity-accepted', `review 的 ${row.partId} 已确认真值，禁止自动试算`, row.partId);
      }
      if (row.effectiveLocked !== (row.locked || row.protected || row.confirmedLock)) {
        return invalid('review-lock-contradiction', `review 的 ${row.partId} effectiveLocked 与 locked/protected/confirmedLock 矛盾`, row.partId);
      }
      if (row.confirmedLock && row.status !== 'confirmed' && row.baseline?.confirmed !== true) {
        return invalid('review-lock-contradiction', `review 的 ${row.partId} confirmedLock 与 status 矛盾`, row.partId);
      }
      if (row.status === 'confirmed' && !row.confirmedLock && row.baseline?.confirmed !== true) {
        return invalid('review-lock-contradiction', `review 的 ${row.partId} status:confirmed 与 confirmedLock 矛盾`, row.partId);
      }
      if (row.baseline !== undefined) {
        if (!isObj(row.baseline) || row.baseline.partId !== row.partId || row.baseline.part !== row.part) {
          return invalid('review-baseline-mismatch', `review 的 ${row.partId} baseline 与当前实例不一致`, row.partId);
        }
        for (const field of ['locked', 'protected', 'confirmed', 'effectiveLocked']) {
          if (row.baseline[field] !== undefined && typeof row.baseline[field] !== 'boolean') {
            return invalid('review-lock-field-invalid', `review 的 ${row.partId}.baseline.${field} 必须是布尔值`, row.partId);
          }
        }
      }
      const rowNeedsLock = row.locked || row.effectiveLocked || row.protected || row.confirmedLock
        || row.confirmed === true || row.status === 'confirmed' || row.baseline?.effectiveLocked === true
        || row.baseline?.locked === true
        || row.baseline?.confirmed === true || row.baseline?.status === 'confirmed';
      if (rowNeedsLock) {
        add(row.partId, `review 锁：${row.lockReason || row.baseline?.lockReason || 'effectiveLocked/confirmed'}`);
        const strictReview = row.locked === true || row.confirmedLock === true
          || row.confirmed === true || row.status === 'confirmed'
          || row.baseline?.locked === true
          || row.baseline?.confirmed === true || row.baseline?.status === 'confirmed';
        if (strictReview) {
          recordLockSource(locked, row.partId, LOCK_SOURCE.REVIEW_MANUAL_OR_CONFIRMED);
        }
        const protectedish = row.protected === true || row.effectiveLocked === true;
        if (protectedish) {
          const rawSources = row.lockSources;
          const validSources = Array.isArray(rawSources)
            && rawSources.length > 0
            && rawSources.every((source) => typeof source === 'string' && source.length > 0);
          if (!validSources) {
            recordLockSource(locked, row.partId, LOCK_SOURCE.REVIEW_PROTECTED_UNKNOWN);
          } else {
            for (const tag of rawSources) recordLockSource(locked, row.partId, tag);
          }
        }
        if (row.baseline?.effectiveLocked === true && row.effectiveLocked !== true) {
          recordLockSource(locked, row.partId, LOCK_SOURCE.REVIEW_BASELINE_LOCK);
        }
      }
    }
    const modelIds = new Set([...allIds].sort(byString));
    const reviewIds = new Set([...seen].sort(byString));
    if (modelIds.size !== reviewIds.size || [...modelIds].some((id) => !reviewIds.has(id))) {
      return invalid('review-part-missing', 'review.parts 未覆盖全部模型实例，锁定标记不可跳过');
    }
  }
  return { ok: true, errors: [], locked, resolveGroup };
}

/** Validate fresh review structure. A missing review cannot authorize any change. */
export function validateFreshReview(review, model) {
  if (review === undefined || review === null) {
    return { ok: false, errors: [candidateIssue('review-required', '缺少 options.review：无法独立核验新鲜复核锁，fail closed')] };
  }
  return collectHypothesisLocks(model, review, undefined);
}
