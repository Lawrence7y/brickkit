/**
 * Evidence-bounded complementary-hinge repair for local collision groups.
 * Candidate clip types are discovered from catalog connectors and admitted
 * only when the repository's known family table proves complementarity.
 */
import {
  PLATE, barClipMatches, partBoxes, partConnectors, partsConnected, validate, unionBox,
} from '../core.js';
import { connectorFamilyCompatibility } from '../connectors/compatibility.js';
import { isPlainRectangleDefinition } from './seam.js';
import { auditHingeCompatibility } from './hinge.js';
import { issueKeysOf, newIssueKeys } from '../repair-visible.js';

const VALIDATE_OPTIONS = Object.freeze({ seamAudit: true, motionAudit: true });
const UP_DIRECTIONS = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);
const INSTANCE_KEYS = new Set(['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'step']);
const MAX_SHOULDER_SEARCH_NODES = 8192;
const MAX_GROUP_SEARCH_NODES = 512;
const EPS = 1e-7;
const clipCatalogCache = new WeakMap();

const clone = (value) => JSON.parse(JSON.stringify(value));

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}

const stableJson = (value) => JSON.stringify(stable(value));
const pairKey = (ids) => [...ids].sort().join('|');

function referencesId(value, id) {
  if (value === id) return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => referencesId(item, id));
  return Object.values(value).some((item) => referencesId(item, id));
}

function externallyReferenced(model, id) {
  for (const part of model.parts ?? []) {
    if (part?.id === id) continue;
    if (referencesId(part, id)) return true;
  }
  return referencesId({ ...model, parts: undefined }, id);
}

function audit(model, catalog) {
  const report = validate(model, catalog, VALIDATE_OPTIONS);
  const byId = new Map((model.parts ?? []).filter((part) => part?.id).map((part) => [part.id, part]));
  const hinge = auditHingeCompatibility(model, catalog);
  const keys = issueKeysOf(report, byId);
  const hingeKeys = {
    errors: issueKeysOf({ errors: hinge.errors ?? [], warnings: [] }, byId).errors,
    warnings: issueKeysOf({ errors: [], warnings: hinge.warnings ?? [] }, byId).warnings,
  };
  return { report, hinge, keys, hingeKeys };
}

function hasNewIssues(before, after) {
  return newIssueKeys(before.keys.errors, after.keys.errors).length > 0
    || newIssueKeys(before.keys.warnings, after.keys.warnings).length > 0
    || newIssueKeys(before.hingeKeys.errors, after.hingeKeys.errors).length > 0
    || newIssueKeys(before.hingeKeys.warnings, after.hingeKeys.warnings).length > 0;
}

function plainMutableTarget(part, def) {
  return Boolean(part && def && Array.isArray(part.at) && part.at.length === 3
    && part.at.every(Number.isFinite) && UP_DIRECTIONS.has(part.up ?? '+y')
    && [0, 90, 180, 270].includes(Number(part.rot ?? 0))
    && (part.snot ?? 0) === 0
    && Object.keys(part).every((key) => INSTANCE_KEYS.has(key)));
}

function clipDefinitions(catalog) {
  if (clipCatalogCache.has(catalog)) return clipCatalogCache.get(catalog);
  const clips = [];
  for (const [partNo, def] of Object.entries(catalog.parts)) {
    if (def?.kind !== 'clip' && !Array.isArray(def?.clips)) continue;
    try {
      const probe = { id: 'clip-probe', part: partNo, color: 0, at: [0, 0, 0], rot: 0, up: '+y' };
      const connectors = partConnectors(probe, def);
      if ((connectors.receptors ?? []).some((port) => port.kind === 'clip')) clips.push({ partNo, def });
    } catch { /* unsupported catalog geometry stays out of the candidate set */ }
  }
  clips.sort((a, b) => a.partNo.localeCompare(b.partNo));
  clipCatalogCache.set(catalog, clips);
  return clips;
}

function barPorts(model, catalog) {
  const out = [];
  for (const owner of model.parts ?? []) {
    const def = catalog.parts[owner?.part];
    if (!def) continue;
    try {
      const connectors = partConnectors(owner, def);
      for (const port of connectors.studs ?? []) if (port.kind === 'bar') out.push({ owner, def, port });
    } catch { /* malformed unrelated parts are left for validate */ }
  }
  out.sort((a, b) => a.owner.id.localeCompare(b.owner.id) || a.port.index - b.port.index);
  return out;
}

function boxGap(point, box) {
  const dx = Math.max(box.x0 - point[0], 0, point[0] - box.x1);
  const dy = Math.max(box.y0 - point[1], 0, point[1] - box.y1) * PLATE;
  const dz = Math.max(box.z0 - point[2], 0, point[2] - box.z1);
  return Math.hypot(dx, dy, dz);
}

function atForPort(targetBar, clipAtOrigin) {
  return [
    targetBar.pos[0] - clipAtOrigin.pos[0],
    targetBar.pos[1] - clipAtOrigin.pos[1],
    targetBar.pos[2] - clipAtOrigin.pos[2],
  ];
}

function moveDistance(from, to) {
  return Math.abs(to[0] - from[0]) + Math.abs(to[2] - from[2]) + Math.abs(to[1] - from[1]) * PLATE;
}

function movementLimit(targetDef, clipDef) {
  return Math.max(1, ...[...(targetDef.size ?? []), ...(clipDef.size ?? [])]);
}

function collisionPairs(report) {
  return [...new Map((report.errors ?? [])
    .filter((item) => item.code === 'overlap' && Array.isArray(item.parts) && item.parts.length === 2)
    .map((item) => {
      const ids = [...item.parts].sort();
      return [pairKey(ids), ids];
    })).values()].sort((a, b) => pairKey(a).localeCompare(pairKey(b)));
}

function overlaps(boxesA, boxesB) {
  for (const a of boxesA) for (const b of boxesB) {
    if (Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0.04
      && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 0.10
      && Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0) > 0.04) return true;
  }
  return false;
}

function issuePairSet(report) {
  return new Set((report.errors ?? []).filter((item) => item.code === 'overlap' && Array.isArray(item.parts))
    .map((item) => pairKey(item.parts)));
}

function memberInterface(beforeModel, afterModel, catalog, member) {
  const beforeById = new Map((beforeModel.parts ?? []).map((part) => [part?.id, part]));
  const afterById = new Map((afterModel.parts ?? []).map((part) => [part?.id, part]));
  const targetBefore = beforeById.get(member.targetId), targetAfter = afterById.get(member.targetId);
  const anchorBefore = beforeById.get(member.anchorId), anchorAfter = afterById.get(member.anchorId);
  if (!targetBefore || !targetAfter || !anchorBefore || !anchorAfter || member.targetId === member.anchorId) return false;
  if (externallyReferenced(beforeModel, member.targetId)) return false;
  if (stableJson(anchorBefore) !== stableJson(anchorAfter)) return false;
  const allowed = new Set(['part', 'at', 'rot']);
  for (const key of new Set([...Object.keys(targetBefore), ...Object.keys(targetAfter)])) {
    if (!allowed.has(key) && stableJson(targetBefore[key]) !== stableJson(targetAfter[key])) return false;
  }
  if (targetBefore.part !== member.oldPart || targetAfter.part !== member.clipPart
    || stableJson(targetAfter.at) !== stableJson(member.at) || (targetAfter.rot ?? 0) !== member.rot
    || (targetAfter.up ?? '+y') !== member.up || (targetBefore.up ?? '+y') !== member.oldUp) return false;
  const anchorDef = catalog.parts[anchorAfter.part], targetDef = catalog.parts[targetAfter.part];
  if (!anchorDef || !targetDef) return false;
  let anchorConnectors, targetConnectors;
  try {
    anchorConnectors = partConnectors(anchorAfter, anchorDef);
    targetConnectors = partConnectors(targetAfter, targetDef);
  } catch { return false; }
  const bar = (anchorConnectors.studs ?? []).find((port) => port.kind === 'bar' && port.index === member.barIndex);
  const clip = (targetConnectors.receptors ?? []).find((port) => port.kind === 'clip' && port.index === member.clipIndex);
  if (!bar || !clip) return false;
  if (connectorFamilyCompatibility({ partNo: anchorAfter.part }, { partNo: targetAfter.part }).state !== 'compatible') return false;
  if (!barClipMatches(bar, clip) || !partsConnected(anchorAfter, anchorDef, targetAfter, targetDef, anchorConnectors, targetConnectors)) return false;

  const beforeCollisionKeys = new Set(member.collisionPairs.map((ids) => pairKey(ids)));
  const afterCollisionKeys = issuePairSet(validate(afterModel, catalog, VALIDATE_OPTIONS));
  return [...beforeCollisionKeys].every((key) => !afterCollisionKeys.has(key));
}

function unchangedOutsideTargets(beforeModel, afterModel, targetIds) {
  if (stableJson({ ...beforeModel, parts: undefined }) !== stableJson({ ...afterModel, parts: undefined })) return false;
  if ((beforeModel.parts ?? []).length !== (afterModel.parts ?? []).length) return false;
  const targetSet = new Set(targetIds);
  for (const before of beforeModel.parts ?? []) {
    const after = afterModel.parts.find((part) => part?.id === before?.id);
    if (!after) return false;
    if (targetSet.has(before.id)) continue;
    if (stableJson(before) !== stableJson(after)) return false;
  }
  return true;
}

function targetIdsUnchangedOutside(beforeModel, afterModel, targetIds) {
  if (stableJson({ ...beforeModel, parts: undefined }) !== stableJson({ ...afterModel, parts: undefined })
    || (beforeModel.parts ?? []).length !== (afterModel.parts ?? []).length) return false;
  const targets = new Set(targetIds);
  for (const before of beforeModel.parts ?? []) {
    const after = afterModel.parts.find((part) => part?.id === before?.id);
    if (!after) return false;
    if (!targets.has(before.id)) {
      if (stableJson(before) !== stableJson(after)) return false;
      continue;
    }
    const allowed = new Set(['part', 'at', 'rot', 'up']);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!allowed.has(key) && stableJson(before[key]) !== stableJson(after[key])) return false;
    }
  }
  return true;
}

// Reconstruct the missing support surface from the unchanged cover's sockets.
// A single displaced plate must cover the entire remainder with equal area.
function repack(before, trial, catalog, members, blocked = new Set()) {
  const byId = new Map(trial.parts.map(p => [p.id, p]));
  const boxes = p => partBoxes(p, catalog.parts[p.part]);
  const ports = p => partConnectors(p, catalog.parts[p.part]);
  const key = pos => pos.map(v => Math.round(v * 1e6)).join(',');
  const plates = [];
  const targets = new Set(members.map(m => m.targetId));
  for (const coverId of new Set(members.flatMap(m => m.obstacleIds))) {
    const cover = byId.get(coverId);
    const leaves = members.filter(m => m.obstacleIds.includes(coverId)).map(m => byId.get(m.targetId));
    const solids = leaves.flatMap(boxes);
    const displaced = trial.parts.filter(p => !targets.has(p.id) && p.id !== coverId && overlaps(solids, boxes(p)));
    if (!displaced.length) continue;
    const [plate] = displaced;
    if (blocked.has(plate.id)) return 'protected';
    const def = catalog.parts[plate.part];
    if (displaced.length !== 1 || !plainMutableTarget(plate, def) || externallyReferenced(before, plate.id)
      || !isPlainRectangleDefinition(def) || def.h !== 1 || plate.up !== cover.up
      || !isPlainRectangleDefinition(catalog.parts[cover.part]) || plates.some(row => row.id === plate.id)) return 'unsupportedRetile';
    // Exclude the optional central half-grid socket (negative indices).
    const holes = new Map(ports(cover).receptors.filter(r => r.kind === 'antistud' && r.i >= 0 && r.k >= 0).map(r => [key(r.pos), r]));
    for (const leaf of leaves) {
      if (leaf.up !== plate.up) return 'unsupportedRetile';
      for (const stud of ports(leaf).studs.filter(s => s.kind === 'top')) {
        if (!holes.delete(key(stud.pos))) return 'unsupportedRetile';
      }
    }
    if (!holes.size || holes.size !== def.size[0] * def.size[1]) return 'unsupportedRetile';
    const first = holes.values().next().value;
    let fit;
    search: for (const [part, d] of Object.entries(catalog.parts)) {
      if (d.h !== 1 || !isPlainRectangleDefinition(d) || d.size[0] * d.size[1] !== holes.size) continue;
      for (const rot of [0, 90]) {
        const probe = { ...plate, part, rot, at: [0, 0, 0] };
        for (const stud of ports(probe).studs) {
          const next = { ...probe, at: atForPort(first, stud) };
          const studs = ports(next).studs;
          if (studs.length === holes.size && studs.every(s => s.kind === 'top' && holes.has(key(s.pos)))) {
            fit = next;
            break search;
          }
        }
      }
    }
    if (!fit) return 'unsupportedRetile';
    plates.push({ id: plate.id, coverId, oldPart: plate.part, part: fit.part, at: fit.at, rot: fit.rot });
    Object.assign(plate, fit);
  }
  return plates;
}

export function verifyShoulderCandidate(beforeModel, afterModel, catalog, source) {
  if (source?.kind !== 'complementary-hinge-group' || !Array.isArray(source.ids)
    || !Array.isArray(source.members) || source.members.length === 0) return false;
  const replay = applyMembers(beforeModel, source.members);
  const plates = repack(beforeModel, replay, catalog, source.members);
  if (!Array.isArray(plates) || stableJson(plates) !== stableJson(source.plates ?? [])
    || stableJson(replay) !== stableJson(afterModel)) return false;
  const targetIds = [...source.members.map(member => member.targetId), ...plates.map(p => p.id)];
  if (new Set(targetIds).size !== targetIds.length
    || stableJson([...targetIds].sort()) !== stableJson([...source.ids].sort())
    || !targetIdsUnchangedOutside(beforeModel, afterModel, targetIds)) return false;
  const anchors = new Set();
  for (const member of source.members) {
    if (anchors.has(member.anchorId) || !memberInterface(beforeModel, afterModel, catalog, member)) return false;
    anchors.add(member.anchorId);
  }
  return true;
}

function fitOptionsForTarget(model, catalog, target, collisionIds, bars, clips, diagnostics, budget) {
  const options = [];
  const targetDef = catalog.parts[target.part];
  if (!plainMutableTarget(target, targetDef) || externallyReferenced(model, target.id)) {
    diagnostics.rejected.unsupportedOrReferenced += 1;
    return options;
  }
  let targetConnectors;
  try { targetConnectors = partConnectors(target, targetDef); } catch { diagnostics.rejected.unsupportedOrReferenced += 1; return options; }
  const hasHingeRole = targetDef.category === 'hinge' || targetDef.kind === 'hinge'
    || (targetConnectors.studs ?? []).some((port) => port.kind === 'bar')
    || (targetConnectors.receptors ?? []).some((port) => port.kind === 'clip');
  if (!hasHingeRole) { diagnostics.rejected.unsupportedOrReferenced += 1; return options; }
  const targetBoxes = partBoxes(target, targetDef);
  if (!targetBoxes.length) { diagnostics.rejected.unsupportedOrReferenced += 1; return options; }
  const targetBox = unionBox(targetBoxes);
  const obstacleIds = [...new Set(collisionIds.filter((ids) => ids.includes(target.id)).flatMap((ids) => ids.filter((id) => id !== target.id)))].sort();
  if (!obstacleIds.length) return options;
  const rankedBars = [];
  for (const anchor of bars) {
    if (anchor.owner.id === target.id) continue;
    const compatibleClips = [];
    for (const entry of clips) {
      const family = connectorFamilyCompatibility({ partNo: anchor.owner.part }, { partNo: entry.partNo });
      if (family.state === 'compatible') compatibleClips.push(entry);
      else if (family.state === 'unknown') diagnostics.rejected.unknownOrIncompatibleFamily += 1;
    }
    if (!compatibleClips.length) {
      diagnostics.rejected.noKnownCompatibleBar += 1;
      continue;
    }
    rankedBars.push({ anchor, compatibleClips, distance: boxGap(anchor.port.pos, targetBox) });
  }
  rankedBars.sort((a, b) => a.distance - b.distance || a.anchor.owner.id.localeCompare(b.anchor.owner.id) || a.anchor.port.index - b.anchor.port.index);
  if (!rankedBars.length) { diagnostics.rejected.noKnownCompatibleBar += 1; return options; }
  const localReach = Math.max(1, ...(targetDef.size ?? []));
  const nearestDistance = rankedBars[0].distance;
  const nearbyBars = rankedBars.filter((entry) => entry.distance <= nearestDistance + localReach + EPS);

  const oldUp = target.up ?? '+y';
  // Preserve the mounting normal. Only quarter turns within its plane are allowed.
  const ups = [oldUp];
  const rotations = [...new Set([Number(target.rot ?? 0), 0, 90, 180, 270])];
  const oldRot = Number(target.rot ?? 0);
  for (const { anchor, compatibleClips } of nearbyBars) {
    for (const clipType of compatibleClips) {
      for (const up of ups) for (const rot of rotations) {
        if (budget.searchNodes >= budget.maxSearchNodes) { budget.truncated = true; return options; }
        budget.searchNodes += 1;
        const origin = { ...target, part: clipType.partNo, at: [0, 0, 0], rot, up };
        let originConnectors;
        try { originConnectors = partConnectors(origin, clipType.def); } catch { diagnostics.rejected.noInterfaceFit += 1; continue; }
        const originClips = (originConnectors.receptors ?? []).filter((port) => port.kind === 'clip');
        for (const originClip of originClips) {
          if (budget.searchNodes >= budget.maxSearchNodes) { budget.truncated = true; return options; }
          budget.searchNodes += 1;
          const at = atForPort(anchor.port, originClip);
          const move = moveDistance(target.at, at);
          if (!Number.isFinite(move) || move > movementLimit(targetDef, clipType.def) + 1e-6) {
            diagnostics.rejected.distantFit += 1;
            continue;
          }
          const candidateModel = clone(model);
          const candidateTarget = candidateModel.parts.find((part) => part.id === target.id);
          candidateTarget.part = clipType.partNo;
          candidateTarget.at = [...at];
          candidateTarget.rot = rot;
          if (Object.hasOwn(target, 'up') || up !== '+y') candidateTarget.up = up;
          let actualConnectors;
          try { actualConnectors = partConnectors(candidateTarget, clipType.def); } catch { diagnostics.rejected.noInterfaceFit += 1; continue; }
          const clip = (actualConnectors.receptors ?? []).find((port) => port.kind === 'clip' && port.index === originClip.index);
          if (!clip || !barClipMatches(anchor.port, clip)
            || connectorFamilyCompatibility({ partNo: anchor.owner.part }, { partNo: clipType.partNo }).state !== 'compatible'
            || !partsConnected(anchor.owner, anchor.def, candidateTarget, clipType.def, partConnectors(anchor.owner, anchor.def), actualConnectors)) {
            diagnostics.rejected.noInterfaceFit += 1;
            continue;
          }
          const member = {
            targetId: target.id,
            obstacleIds,
            collisionPairs: collisionIds.filter((ids) => ids.includes(target.id)).map((ids) => [...ids].sort()),
            anchorId: anchor.owner.id,
            barIndex: anchor.port.index,
            clipPart: clipType.partNo,
            clipIndex: clip.index,
            oldPart: target.part,
            at: [...at],
            rot,
            up,
            oldUp,
            hadUp: Object.hasOwn(target, 'up'),
            color: target.color,
            step: target.step ?? null,
            distance: anchor.distance,
            move,
            oldRot,
          };
          const trialSource = { kind: 'complementary-hinge-fit', ids: [target.id], members: [member] };
          if (!memberInterface(model, candidateModel, catalog, member)) {
            diagnostics.rejected.localClearance += 1;
            continue;
          }
          options.push({ member, model: candidateModel, source: trialSource });
        }
      }
    }
  }
  options.sort((a, b) => a.member.distance - b.member.distance
    || a.member.move - b.member.move
    || a.member.targetId.localeCompare(b.member.targetId)
    || a.member.anchorId.localeCompare(b.member.anchorId)
    || a.member.clipPart.localeCompare(b.member.clipPart)
    || a.member.rot - b.member.rot
    || a.member.clipIndex - b.member.clipIndex);
  const unique = new Map();
  for (const option of options) {
    const key = `${option.member.targetId}|${option.member.anchorId}|${option.member.barIndex}|${option.member.clipPart}|${option.member.clipIndex}|${option.member.rot}|${option.member.at.join(',')}`;
    if (!unique.has(key)) unique.set(key, option);
  }
  return [...unique.values()].slice(0, 8);
}

function applyMembers(model, members) {
  const trial = clone(model);
  for (const member of members) {
    const target = trial.parts.find((part) => part.id === member.targetId);
    target.part = member.clipPart;
    target.at = [...member.at];
    target.rot = member.rot;
    if (member.hadUp || member.up !== '+y') target.up = member.up;
  }
  return trial;
}

function makeGroupSource(members) {
  const normalized = members.map((member) => ({ ...member, at: [...member.at], collisionPairs: member.collisionPairs.map((ids) => [...ids]) }))
    .sort((a, b) => a.targetId.localeCompare(b.targetId));
  return {
    kind: 'complementary-hinge-group',
    ids: normalized.map((member) => member.targetId),
    members: normalized,
    proof: ['known-complementary-interface-family', 'exact-bar-clip-geometry', 'collision-part-replaced', 'same-part-count', 'semantic-rows-unchanged'],
  };
}

function countOverlaps(report) { return (report.errors ?? []).filter((item) => item.code === 'overlap').length; }

function safeCandidate(beforeAudit, afterModel, catalog) {
  const afterAudit = audit(afterModel, catalog);
  const newErrors = newIssueKeys(beforeAudit.keys.errors, afterAudit.keys.errors);
  const newWarnings = newIssueKeys(beforeAudit.keys.warnings, afterAudit.keys.warnings);
  const newHingeErrors = newIssueKeys(beforeAudit.hingeKeys.errors, afterAudit.hingeKeys.errors);
  const newHingeWarnings = newIssueKeys(beforeAudit.hingeKeys.warnings, afterAudit.hingeKeys.warnings);
  const oldPairs = issuePairSet(beforeAudit.report);
  const improved = countOverlaps(afterAudit.report) < countOverlaps(beforeAudit.report)
    && [...issuePairSet(afterAudit.report)].every(pair => oldPairs.has(pair));
  return { audit: afterAudit, ok: !newErrors.length && !newWarnings.length && !newHingeErrors.length && !newHingeWarnings.length && improved,
    newErrors: newErrors.slice(0, 3), newWarnings: newWarnings.slice(0, 3), newHingeErrors: newHingeErrors.slice(0, 3), newHingeWarnings: newHingeWarnings.slice(0, 3) };
}

/** Generate side-interface replacement candidates, composing matched ports in groups when possible. */
export function proposeShoulderRepairs(model, catalog, {
  blockedIds = [], skipPairs = [], maxCandidates = 4, maxEvaluations = 16,
} = {}) {
  if (!Array.isArray(model?.parts) || !catalog?.parts) throw new TypeError('需要有效模型与 catalog.parts');
  if (!Array.isArray(blockedIds) || !blockedIds.every((id) => typeof id === 'string')) throw new TypeError('blockedIds 必须是字符串数组');
  if (!Array.isArray(skipPairs)) throw new TypeError('skipPairs 必须是数组');
  if (!Number.isInteger(maxCandidates) || maxCandidates < 0) throw new TypeError('maxCandidates 必须是非负整数');
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 0) throw new TypeError('maxEvaluations 必须是非负整数');
  if (maxCandidates === 0 || maxEvaluations === 0) {
    return { candidates: [], evaluations: 0, searchNodes: 0, truncated: maxEvaluations === 0, diagnostics: { status: maxCandidates === 0 ? 'candidate-budget-zero' : 'budget-exhausted', overlapPairs: null, rejected: {} } };
  }
  const sourceModel = clone(model);
  const baseline = audit(sourceModel, catalog);
  const skipped = new Set(skipPairs.filter((ids) => Array.isArray(ids) && ids.length === 2).map(pairKey));
  const collisions = collisionPairs(baseline.report).filter((ids) => !skipped.has(pairKey(ids)));
  const rejected = {
    protected: 0,
    unsupportedOrReferenced: 0,
    noKnownCompatibleBar: 0,
    unknownOrIncompatibleFamily: 0,
    distantFit: 0,
    noInterfaceFit: 0,
    localClearance: 0,
    unsupportedRetile: 0,
    strictAudit: 0,
  };
  const diagnostics = {
    status: collisions.length ? 'search' : 'no-collision-pair',
    overlapPairs: collisions.length,
    scannedTargets: 0,
    groupedCandidates: 0,
    individualCandidates: 0,
    optionCount: 0,
    groupSearchNodes: 0,
    strictExamples: [],
    rejected,
  };
  const empty = { candidates: [], evaluations: 0, searchNodes: 0, truncated: false, diagnostics };
  if (!collisions.length) return empty;

  const blocked = new Set(blockedIds);
  const bars = barPorts(sourceModel, catalog);
  const clips = clipDefinitions(catalog);
  const targetsById = new Map();
  for (const ids of collisions) for (const id of ids) {
    if (!targetsById.has(id)) targetsById.set(id, []);
    targetsById.get(id).push(ids);
  }
  const byId = new Map(sourceModel.parts.map((part) => [part.id, part]));
  const targetIds = [...targetsById.keys()].sort((a, b) => {
    const da = catalog.parts[byId.get(a)?.part], db = catalog.parts[byId.get(b)?.part];
    const rank = (def) => def?.category === 'hinge' ? 0 : def?.category === 'plate' ? 1 : 2;
    return rank(da) - rank(db) || a.localeCompare(b);
  });
  const budget = { maxSearchNodes: Math.min(MAX_SHOULDER_SEARCH_NODES, Math.max(64, maxEvaluations * 64)), searchNodes: 0, truncated: false };
  const options = [];

  for (const targetId of targetIds) {
    if (budget.truncated) break;
    const target = byId.get(targetId);
    if (blocked.has(targetId)) { rejected.protected += 1; continue; }
    diagnostics.scannedTargets += 1;
    const targetOptions = fitOptionsForTarget(sourceModel, catalog, target, collisions, bars, clips, diagnostics, budget);
    diagnostics.optionCount += targetOptions.length;
    options.push(...targetOptions);
  }
  options.sort((a, b) => a.member.distance - b.member.distance
    || a.member.move - b.member.move
    || a.member.targetId.localeCompare(b.member.targetId)
    || a.member.anchorId.localeCompare(b.member.anchorId)
    || a.member.clipPart.localeCompare(b.member.clipPart)
    || a.member.rot - b.member.rot
    || a.member.clipIndex - b.member.clipIndex);

  const candidates = [];
  let evaluations = 0;
  let truncated = budget.truncated;
  const candidateKeys = new Set();
  const tryMembers = (members, grouped) => {
    if (!members.length || candidates.length >= maxCandidates) return false;
    if (evaluations >= maxEvaluations) { truncated = true; return false; }
    evaluations += 1;
    const source = makeGroupSource(members);
    const trial = applyMembers(sourceModel, source.members);
    const plates = repack(sourceModel, trial, catalog, source.members, blocked);
    if (!Array.isArray(plates)) { rejected[plates]++; return false; }
    source.plates = plates;
    source.ids.push(...plates.map(p => p.id));
    if (plates.length) source.proof.push('equal-area-cover-socket-retile');
    if (!verifyShoulderCandidate(sourceModel, trial, catalog, source)) {
      rejected.localClearance += 1;
      return false;
    }
    const auditResult = safeCandidate(baseline, trial, catalog);
    if (!auditResult.ok) {
      rejected.strictAudit += 1;
      if (diagnostics.strictExamples.length < 5) diagnostics.strictExamples.push({
        targets: source.ids,
        newErrors: auditResult.newErrors,
        newWarnings: auditResult.newWarnings,
        newHingeErrors: auditResult.newHingeErrors,
        newHingeWarnings: auditResult.newHingeWarnings,
        overlapCount: countOverlaps(auditResult.audit.report),
      });
      return false;
    }
    const fingerprint = stableJson(source.members.map((member) => [member.targetId, member.anchorId, member.clipPart, member.clipIndex, member.rot, member.at]));
    if (candidateKeys.has(fingerprint)) return false;
    candidateKeys.add(fingerprint);
    candidates.push({
      model: trial,
      changes: source.ids.flatMap(id => ['part', 'at', 'rot'].map(field => ({ id, field }))),
      reason: grouped
        ? `装配态拟合 ${source.members.length} 对互补杆夹，按底孔重铺 ${plates.length} 件；静态连通以完整审计为准`
        : '按目录已知互补杆/夹接口、真实连接器位置与有限杆段推导肩部替换件姿态；完整校验无新增问题',
      source,
    });
    return true;
  };

  // First search a complete local interface group. This keeps all members of
  // an originally detached wing set in one auditable step, avoiding a partial
  // intermediate state whose grouped floating issue would look like a new key.
  const collisionKeys = collisions.map(pairKey);
  const optionsByCollision = new Map(collisionKeys.map((key) => [key, options.filter((option) => option.member.collisionPairs.some((ids) => pairKey(ids) === key))]));
  let groupNodes = 0;
  const searchGroups = (covered, members, usedTargets, usedAnchors) => {
    if (candidates.length >= maxCandidates || truncated) return;
    if (++groupNodes > MAX_GROUP_SEARCH_NODES) { truncated = true; return; }
    if (collisionKeys.every((key) => covered.has(key))) {
      tryMembers(members, members.length > 1);
      return;
    }
    if (members.length >= Math.min(8, collisions.length)) return;
    const nextKey = collisionKeys.find((key) => !covered.has(key));
    const choices = (optionsByCollision.get(nextKey) ?? []).filter((option) =>
      !usedTargets.has(option.member.targetId) && !usedAnchors.has(option.member.anchorId)
        && !usedTargets.has(option.member.anchorId) && !usedAnchors.has(option.member.targetId));
    for (const option of choices) {
      const nextCovered = new Set(covered);
      for (const ids of option.member.collisionPairs) nextCovered.add(pairKey(ids));
      searchGroups(nextCovered, [...members, option.member], new Set([...usedTargets, option.member.targetId]), new Set([...usedAnchors, option.member.anchorId]));
      if (candidates.length >= maxCandidates || truncated) return;
    }
  };
  if (options.length) searchGroups(new Set(), [], new Set(), new Set());
  diagnostics.groupSearchNodes = groupNodes;

  // A group can be physically sound but fail global issue-key non-regression.
  // Keep only independently strict-safe members as conservative fallbacks.
  for (const option of options) {
    if (candidates.length >= maxCandidates || truncated) break;
    tryMembers([option.member], false);
  }
  if (evaluations >= maxEvaluations && candidates.length < maxCandidates && options.length) truncated = true;
  diagnostics.groupedCandidates = candidates.filter((candidate) => candidate.source.members.length > 1).length;
  diagnostics.individualCandidates = candidates.filter((candidate) => candidate.source.members.length === 1).length;
  diagnostics.searchNodes = budget.searchNodes + groupNodes;
  diagnostics.status = candidates.length ? 'candidates-found'
    : budget.truncated || truncated ? 'budget-exhausted'
      : collisions.length ? 'no-safe-candidate' : 'no-collision-pair';
  return { candidates, evaluations, searchNodes: diagnostics.searchNodes, truncated: budget.truncated || truncated, diagnostics };
}
