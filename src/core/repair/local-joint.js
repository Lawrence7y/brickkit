/**
 * Explicit, evidence-bounded local equivalence repair.
 *
 * This module supports two evidence-bounded actions: coalescing exact duplicate
 * brick/plate instances, and retiling a same-course, same-color overlap pair
 * into exactly two plain rectangles with the same occupied cell/connector set.
 * All other local layouts remain unsupported.
 */
import { connectorPairMatches, partBoxes, partConnectors, validate } from '../core.js';
import { isPlainRectangleDefinition } from './seam.js';
import { proposeShoulderRepairs, verifyShoulderCandidate } from './shoulder.js';
import { issueKeysOf, newIssueKeys } from '../repair-visible.js';

const VALIDATE_OPTIONS = Object.freeze({ seamAudit: true, motionAudit: true });
const INSTANCE_KEYS = new Set(['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'step']);
const UP_DIRECTIONS = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);

const clone = (value) => JSON.parse(JSON.stringify(value));

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

const stableJson = (value) => JSON.stringify(stable(value));

function referencesId(value, id) {
  if (value === id) return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => referencesId(item, id));
  return Object.values(value).some((item) => referencesId(item, id));
}

function externallyReferenced(model, ids) {
  const targets = new Set(ids);
  for (const part of model.parts ?? []) {
    if (targets.has(part?.id)) continue;
    for (const id of targets) if (referencesId(part, id)) return true;
  }
  const declarations = { ...model, parts: undefined };
  for (const id of targets) if (referencesId(declarations, id)) return true;
  return false;
}

function connectorSignature(part, def) {
  const connectors = partConnectors(part, def);
  return stableJson({ studs: connectors.studs, receptors: connectors.receptors });
}

function eligiblePair(model, catalog, ids) {
  if (!Array.isArray(ids) || ids.length !== 2 || ids.some((id) => typeof id !== 'string') || ids[0] === ids[1]) return null;
  const byId = new Map((model.parts ?? []).map((part) => [part?.id, part]));
  const [first, second] = ids.map((id) => byId.get(id));
  if (!first || !second || externallyReferenced(model, ids)) return null;
  const def = catalog?.parts?.[first.part];
  const up = first.up ?? '+y';
  if (!def || first.part !== second.part || first.color !== second.color
    || (first.step ?? null) !== (second.step ?? null)
    || stableJson(first.at) !== stableJson(second.at)
    || (first.rot ?? 0) !== (second.rot ?? 0)
    || !UP_DIRECTIONS.has(up) || (second.up ?? '+y') !== up
    || ![0, 90, 180, 270].includes(Number(first.rot ?? 0))
    || ![0, 90, 180, 270].includes(Number(second.rot ?? 0))
    || (first.snot ?? 0) !== 0 || (second.snot ?? 0) !== 0
    || !Array.isArray(first.at) || first.at.length !== 3 || !first.at.every(Number.isInteger)
    || Object.keys(first).some((key) => !INSTANCE_KEYS.has(key))
    || Object.keys(second).some((key) => !INSTANCE_KEYS.has(key))
    || !isPlainRectangleDefinition(def)) return null;

  const firstBoxes = partBoxes(first, def);
  const secondBoxes = partBoxes(second, def);
  if (firstBoxes.length !== 1 || secondBoxes.length !== 1
    || stableJson(firstBoxes) !== stableJson(secondBoxes)) return null;
  if (connectorSignature(first, def) !== connectorSignature(second, def)) return null;
  const geometryFreezeReasons = [];
  if (up !== '+y') geometryFreezeReasons.push('non-upright');
  return { first, second, def, ids: [...ids].sort(), geometryFreezeReasons };
}

function eligibleRetilePair(model, catalog, ids) {
  if (!Array.isArray(ids) || ids.length !== 2 || ids.some((id) => typeof id !== 'string') || ids[0] === ids[1]) return null;
  const orderedIds = [...ids].sort();
  const byId = new Map((model.parts ?? []).map((part) => [part?.id, part]));
  const parts = orderedIds.map((id) => byId.get(id));
  if (parts.some((part) => !part) || externallyReferenced(model, orderedIds)) return null;
  const [first, second] = parts;
  if (first.color !== second.color || (first.step ?? null) !== (second.step ?? null)) return null;

  const entries = [];
  for (const part of parts) {
    const def = catalog.parts[part.part];
    const rot = Number(part.rot ?? 0);
    if (!def || !isPlainRectangleDefinition(def)
      || (part.up ?? '+y') !== '+y' || (part.snot ?? 0) !== 0
      || ![0, 90, 180, 270].includes(rot)
      || !Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)
      || Object.keys(part).some((key) => !INSTANCE_KEYS.has(key))) return null;
    const boxes = partBoxes(part, def);
    if (boxes.length !== 1) return null;
    const box = boxes[0];
    const [w, d] = rot % 180 === 0 ? def.size : [def.size[1], def.size[0]];
    if (![box.x0, box.x1, box.y0, box.y1, box.z0, box.z1].every(Number.isInteger)
      || box.x1 - box.x0 !== w || box.z1 - box.z0 !== d
      || box.y1 - box.y0 !== def.h) return null;
    entries.push({ part, def, box });
  }
  if (entries[0].def.h !== entries[1].def.h
    || entries[0].box.y0 !== entries[1].box.y0
    || entries[0].box.y1 !== entries[1].box.y1
    || stableJson(entries[0].box) === stableJson(entries[1].box)) return null;

  const cells = [...new Set(entries.flatMap((entry) => cellsForBox(entry.box)))].sort(compareCellKeys);
  const firstCells = new Set(cellsForBox(entries[0].box));
  const secondCells = cellsForBox(entries[1].box);
  if (!secondCells.some((cell) => firstCells.has(cell))) return null;
  return {
    ids: orderedIds,
    entries,
    color: first.color,
    step: first.step,
    y: entries[0].box.y0,
    height: entries[0].def.h,
    cells,
    bounds: {
      x0: Math.min(...entries.map((entry) => entry.box.x0)),
      x1: Math.max(...entries.map((entry) => entry.box.x1)),
      z0: Math.min(...entries.map((entry) => entry.box.z0)),
      z1: Math.max(...entries.map((entry) => entry.box.z1)),
    },
  };
}

function compareCellKeys(a, b) {
  const [ax, az] = a.split(',').map(Number);
  const [bx, bz] = b.split(',').map(Number);
  return ax - bx || az - bz;
}

function cellsForBox(box) {
  const cells = [];
  for (let x = box.x0; x < box.x1; x++) for (let z = box.z0; z < box.z1; z++) cells.push(`${x},${z}`);
  return cells;
}

function connectorPoint(connector, collection) {
  return { collection, kind: connector.kind, pos: connector.pos, dir: connector.dir ?? null };
}

function connectorUnionSignature(model, ids, catalog) {
  const signatures = new Set();
  for (const id of ids) {
    const part = model.parts.find((item) => item.id === id);
    const def = catalog.parts[part?.part];
    if (!part || !def) return null;
    let connectors;
    try { connectors = partConnectors(part, def); } catch { return null; }
    for (const connector of connectors.studs) signatures.add(stableJson(connectorPoint(connector, 'stud')));
    for (const connector of connectors.receptors) signatures.add(stableJson(connectorPoint(connector, 'receptor')));
  }
  return [...signatures].sort();
}

function externalConnectionSignature(model, ids, catalog) {
  const localIds = new Set(ids);
  const localParts = (model.parts ?? []).filter((part) => localIds.has(part?.id));
  const externalParts = (model.parts ?? []).filter((part) => !localIds.has(part?.id));
  const connectionKeys = new Set();
  const cache = new Map();
  const connectorsOf = (part) => {
    if (cache.has(part.id)) return cache.get(part.id);
    const def = catalog.parts[part.part];
    if (!def) return null;
    let connectors;
    try { connectors = partConnectors(part, def); } catch { return null; }
    cache.set(part.id, connectors);
    return connectors;
  };
  for (const local of localParts) {
    const localConnectors = connectorsOf(local);
    if (!localConnectors) return null;
    for (const external of externalParts) {
      const externalConnectors = connectorsOf(external);
      if (!externalConnectors) return null;
      for (const stud of localConnectors.studs) for (const receptor of externalConnectors.receptors) {
        if (connectorPairMatches(stud, receptor)) {
          connectionKeys.add(stableJson({ externalId: external.id, local: connectorPoint(stud, 'stud'), external: connectorPoint(receptor, 'receptor') }));
        }
      }
      for (const stud of externalConnectors.studs) for (const receptor of localConnectors.receptors) {
        if (connectorPairMatches(stud, receptor)) {
          connectionKeys.add(stableJson({ externalId: external.id, local: connectorPoint(receptor, 'receptor'), external: connectorPoint(stud, 'stud') }));
        }
      }
    }
  }
  return [...connectionKeys].sort();
}

const MAX_RETILE_CELLS = 256;
const MAX_RETILE_SEARCH_NODES = 4096;

function rectangleChoices(catalog, pair) {
  const preferred = new Set(pair.entries.map((entry) => entry.part.part));
  const bySize = new Map();
  for (const [partNo, def] of Object.entries(catalog.parts)) {
    if (!isPlainRectangleDefinition(def) || def.h !== pair.height) continue;
    for (const rot of [0, 90]) {
      const [w, d] = rot === 0 ? def.size : [def.size[1], def.size[0]];
      if (w > pair.bounds.x1 - pair.bounds.x0 || d > pair.bounds.z1 - pair.bounds.z0 || w * d >= pair.cells.length) continue;
      const key = `${w}x${d}`;
      const choice = { part: partNo, rot, w, d, preferred: preferred.has(partNo) };
      const current = bySize.get(key);
      if (!current || Number(choice.preferred) > Number(current.preferred)
        || (choice.preferred === current.preferred && partNo.localeCompare(current.part) < 0)
        || (choice.part === current.part && rot < current.rot)) bySize.set(key, choice);
    }
  }
  return [...bySize.values()].sort((a, b) => Number(b.preferred) - Number(a.preferred)
    || b.w * b.d - a.w * a.d || a.w - b.w || a.d - b.d || a.part.localeCompare(b.part) || a.rot - b.rot);
}

function enumerateTwoRectLayouts(catalog, pair, nodeLimit = MAX_RETILE_SEARCH_NODES) {
  if (pair.cells.length > MAX_RETILE_CELLS) return { layouts: [], nodes: 0, truncated: true };
  const target = new Set(pair.cells);
  const choices = rectangleChoices(catalog, pair);
  const placements = [];
  const byCells = new Map();
  let nodes = 0;
  let truncated = false;
  outer: for (const choice of choices) {
    for (let x = pair.bounds.x0; x <= pair.bounds.x1 - choice.w; x++) {
      for (let z = pair.bounds.z0; z <= pair.bounds.z1 - choice.d; z++) {
        if (nodes >= nodeLimit) { truncated = true; break outer; }
        nodes += 1;
        const cells = [];
        let fits = true;
        for (let dx = 0; dx < choice.w && fits; dx++) for (let dz = 0; dz < choice.d; dz++) {
          const cell = `${x + dx},${z + dz}`;
          if (!target.has(cell)) { fits = false; break; }
          cells.push(cell);
        }
        if (!fits) continue;
        cells.sort(compareCellKeys);
        const placement = { ...choice, x, z, cells, cellKey: cells.join('|') };
        placements.push(placement);
        if (!byCells.has(placement.cellKey)) byCells.set(placement.cellKey, []);
        byCells.get(placement.cellKey).push(placement);
      }
    }
  }
  const layouts = [];
  const seen = new Set();
  for (const placement of placements) {
    if (nodes >= nodeLimit) { truncated = true; break; }
    nodes += 1;
    const complement = pair.cells.filter((cell) => !placement.cells.includes(cell));
    if (!complement.length) continue;
    const others = byCells.get(complement.join('|')) ?? [];
    for (const other of others) {
      if (other === placement) continue;
      const key = [placement, other].map((item) => `${item.part}:${item.rot}:${item.x}:${item.z}`).sort().join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      layouts.push([placement, other]);
    }
  }
  layouts.sort((a, b) => a.map((item) => `${item.part}:${item.rot}:${item.x}:${item.z}`).join('|')
    .localeCompare(b.map((item) => `${item.part}:${item.rot}:${item.x}:${item.z}`).join('|')));
  return { layouts, nodes, truncated };
}

function audit(model, catalog) {
  const report = validate(model, catalog, VALIDATE_OPTIONS);
  const byId = new Map((model.parts ?? []).filter((part) => part?.id).map((part) => [part.id, part]));
  return { report, keys: issueKeysOf(report, byId) };
}

function hasNewIssue(before, after) {
  return newIssueKeys(before.keys.errors, after.keys.errors).length > 0
    || newIssueKeys(before.keys.warnings, after.keys.warnings).length > 0;
}

/**
 * Check that a proposed model is exactly the coalescing represented by the
 * source metadata. This is repeated at the planner gate before any lock
 * exception is considered.
 */
export function verifyLocalJointConsolidation(beforeModel, afterModel, catalog, source) {
  if (source?.kind !== 'exact-coincident-equivalence' || !Array.isArray(source.ids)
    || typeof source.removedId !== 'string' || typeof source.retainedId !== 'string') return false;
  const pair = eligiblePair(beforeModel, catalog, source.ids);
  if (!pair || pair.ids[0] !== source.retainedId || pair.ids[1] !== source.removedId) return false;
  if (stableJson(source.geometryFreezeReasons ?? []) !== stableJson(pair.geometryFreezeReasons)) return false;
  const beforeParts = beforeModel.parts ?? [];
  const afterParts = afterModel?.parts ?? [];
  if (afterParts.length !== beforeParts.length - 1) return false;
  if (stableJson({ ...beforeModel, parts: undefined }) !== stableJson({ ...afterModel, parts: undefined })) return false;
  const removed = beforeParts.filter((part) => !afterParts.some((next) => next?.id === part?.id));
  if (removed.length !== 1 || removed[0]?.id !== source.removedId) return false;
  for (const part of beforeParts) {
    if (part?.id === source.removedId) continue;
    const after = afterParts.find((next) => next?.id === part?.id);
    if (!after || stableJson(part) !== stableJson(after)) return false;
  }
  return afterParts.every((part) => beforeParts.some((prior) => prior?.id === part?.id));
}

/** Verify a two-piece, no-deletion retile against the original local union. */
export function verifyLocalJointRetile(beforeModel, afterModel, catalog, source) {
  if (source?.kind !== 'two-piece-overlap-retile' || !Array.isArray(source.ids)
    || !Array.isArray(source.tiles) || source.tiles.length !== 2) return false;
  const pair = eligibleRetilePair(beforeModel, catalog, source.ids);
  if (!pair || stableJson(pair.cells) !== stableJson(source.unionCells)) return false;
  const beforeParts = beforeModel.parts ?? [];
  const afterParts = afterModel?.parts ?? [];
  if (afterParts.length !== beforeParts.length
    || stableJson({ ...beforeModel, parts: undefined }) !== stableJson({ ...afterModel, parts: undefined })) return false;
  for (const part of beforeParts) {
    const after = afterParts.find((item) => item?.id === part?.id);
    if (!after) return false;
    if (!pair.ids.includes(part.id)) {
      if (stableJson(part) !== stableJson(after)) return false;
      continue;
    }
    const allowed = new Set(['part', 'at', 'rot']);
    for (const key of new Set([...Object.keys(part), ...Object.keys(after)])) {
      if (!allowed.has(key) && stableJson(part[key]) !== stableJson(after[key])) return false;
    }
  }

  const tilesById = new Map(source.tiles.map((tile) => [tile?.id, tile]));
  if (pair.ids.some((id) => !tilesById.has(id)) || tilesById.size !== 2) return false;
  const boxes = [];
  for (const id of pair.ids) {
    const part = afterParts.find((item) => item.id === id);
    const tile = tilesById.get(id);
    if (part.part !== tile.part || stableJson(part.at) !== stableJson(tile.at) || (part.rot ?? 0) !== tile.rot
      || (part.up ?? '+y') !== '+y' || (part.snot ?? 0) !== 0
      || !Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)
      || ![0, 90, 180, 270].includes(Number(part.rot ?? 0))) return false;
    const def = catalog.parts[part.part];
    if (!def || !isPlainRectangleDefinition(def) || def.h !== pair.height) return false;
    const partBoxesForTile = partBoxes(part, def);
    if (partBoxesForTile.length !== 1) return false;
    boxes.push(partBoxesForTile[0]);
  }
  if (boxes.some((box) => box.y0 !== pair.entries[0].box.y0 || box.y1 !== pair.entries[0].box.y1)) return false;
  const firstCells = new Set(cellsForBox(boxes[0]));
  const secondCells = cellsForBox(boxes[1]);
  if (secondCells.some((cell) => firstCells.has(cell))) return false;
  const afterCells = [...new Set([...firstCells, ...secondCells])].sort(compareCellKeys);
  if (stableJson(afterCells) !== stableJson(pair.cells)) return false;

  const beforeConnectors = connectorUnionSignature(beforeModel, pair.ids, catalog);
  const afterConnectors = connectorUnionSignature(afterModel, pair.ids, catalog);
  const beforeExternal = externalConnectionSignature(beforeModel, pair.ids, catalog);
  const afterExternal = externalConnectionSignature(afterModel, pair.ids, catalog);
  return beforeConnectors !== null && afterConnectors !== null
    && stableJson(beforeConnectors) === stableJson(afterConnectors)
    && beforeExternal !== null && afterExternal !== null
    && stableJson(beforeExternal) === stableJson(afterExternal);
}

export function verifyLocalJointCandidate(beforeModel, afterModel, catalog, source) {
  if (source?.kind === 'exact-coincident-equivalence') return verifyLocalJointConsolidation(beforeModel, afterModel, catalog, source);
  if (source?.kind === 'two-piece-overlap-retile') return verifyLocalJointRetile(beforeModel, afterModel, catalog, source);
  if (source?.kind === 'complementary-hinge-group') return verifyShoulderCandidate(beforeModel, afterModel, catalog, source);
  return false;
}

/**
 * Generate tightly bounded exact-duplicate and two-piece-retile candidates.
 *
 * @param {object} model input model, never mutated
 * @param {object} catalog merged catalog
 * @param {{blockedIds?:string[],maxCandidates?:number,maxEvaluations?:number}} options
 */
export function proposeLocalJointRepairs(model, catalog, {
  blockedIds = [], maxCandidates = 4, maxEvaluations = 16,
} = {}) {
  if (!Array.isArray(model?.parts) || !catalog?.parts) throw new TypeError('需要有效模型与 catalog.parts');
  if (!Array.isArray(blockedIds) || !blockedIds.every((id) => typeof id === 'string')) throw new TypeError('blockedIds 必须是字符串数组');
  if (!Number.isInteger(maxCandidates) || maxCandidates < 0) throw new TypeError('maxCandidates 必须是非负整数');
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 0) throw new TypeError('maxEvaluations 必须是非负整数');
  if (maxCandidates === 0) {
    return {
      candidates: [], evaluations: 0, truncated: false,
      diagnostics: { status: 'candidate-budget-zero', overlapPairs: null, rejected: { protected: 0, incompatible: 0, invalid: 0 } },
    };
  }
  if (maxEvaluations === 0) {
    return {
      candidates: [], evaluations: 0, truncated: true,
      diagnostics: { status: 'budget-exhausted', overlapPairs: null, rejected: { protected: 0, incompatible: 0, invalid: 0 } },
    };
  }

  const sourceModel = clone(model);
  const baseline = audit(sourceModel, catalog);
  const blocked = new Set(blockedIds);
  const pairs = [...new Map((baseline.report.errors ?? [])
    .filter((error) => error?.code === 'overlap' && Array.isArray(error.parts) && error.parts.length === 2)
    .map((error) => [error.parts.slice().sort().join('|'), error.parts.slice().sort()])).values()]
    .sort((a, b) => a.join('|').localeCompare(b.join('|')));
  const candidates = [];
  const rejected = { protected: 0, incompatible: 0, invalid: 0 };
  let evaluations = 0;
  let truncated = false;
  let searchNodes = 0;

  outer: for (const ids of pairs) {
    if (evaluations >= maxEvaluations) { truncated = true; break; }
    if (ids.some((id) => blocked.has(id))) { evaluations += 1; rejected.protected += 1; continue; }
    const duplicate = eligiblePair(sourceModel, catalog, ids);
    if (duplicate) {
      evaluations += 1;
      const retainedId = duplicate.ids[0];
      const removedId = duplicate.ids[1];
      const candidateModel = clone(sourceModel);
      candidateModel.parts = candidateModel.parts.filter((part) => part.id !== removedId);
      const source = {
        kind: 'exact-coincident-equivalence',
        ids: duplicate.ids,
        retainedId,
        removedId,
        proof: ['identical-plain-rectangle', 'exact-part-boxes', 'identical-connectors', 'no-external-references'],
        geometryFreezeReasons: duplicate.geometryFreezeReasons,
      };
      if (!verifyLocalJointConsolidation(sourceModel, candidateModel, catalog, source)) {
        rejected.incompatible += 1;
        continue;
      }
      const after = audit(candidateModel, catalog);
      const beforeOverlapCount = baseline.report.errors.filter((error) => error.code === 'overlap').length;
      const afterOverlapCount = after.report.errors.filter((error) => error.code === 'overlap').length;
      if (hasNewIssue(baseline, after) || afterOverlapCount >= beforeOverlapCount) {
        rejected.invalid += 1;
        continue;
      }
      candidates.push({
        model: candidateModel,
        changes: [],
        reason: { kind: 'exact-coincident-equivalence', message: `局部等价合并 ${removedId} → ${retainedId}：两件普通砖/板完全重合，外形包络与凸点/底孔连接器保持不变` },
        source,
      });
      if (candidates.length >= maxCandidates) break;
      continue;
    }

    const pair = eligibleRetilePair(sourceModel, catalog, ids);
    if (!pair) { evaluations += 1; rejected.incompatible += 1; continue; }
    const layoutResult = enumerateTwoRectLayouts(catalog, pair);
    searchNodes += layoutResult.nodes;
    if (layoutResult.truncated) truncated = true;
    if (!layoutResult.layouts.length) { evaluations += 1; rejected.incompatible += 1; continue; }
    const beforeOverlapCount = baseline.report.errors.filter((error) => error.code === 'overlap').length;
    for (const layout of layoutResult.layouts) {
      if (candidates.length >= maxCandidates) break outer;
      if (evaluations >= maxEvaluations) { truncated = true; break outer; }
      evaluations += 1;
      const candidateModel = clone(sourceModel);
      const tiles = layout.map((placement, index) => ({
        id: pair.ids[index],
        part: placement.part,
        at: [placement.x, pair.y, placement.z],
        rot: placement.rot,
      }));
      for (const tile of tiles) {
        const part = candidateModel.parts.find((item) => item.id === tile.id);
        part.part = tile.part;
        part.at = [...tile.at];
        part.rot = tile.rot;
      }
      const source = {
        kind: 'two-piece-overlap-retile',
        ids: [...pair.ids],
        unionCells: [...pair.cells],
        tiles: tiles.map((tile) => ({ ...tile, at: [...tile.at] })),
        proof: ['same-color-and-step', 'same-course-height', 'plain-upright-rectangles', 'disjoint-exact-cell-union', 'same-connector-point-set', 'same-external-snaps'],
      };
      if (!verifyLocalJointRetile(sourceModel, candidateModel, catalog, source)) {
        rejected.invalid += 1;
        continue;
      }
      const after = audit(candidateModel, catalog);
      const afterOverlapCount = after.report.errors.filter((error) => error.code === 'overlap').length;
      if (hasNewIssue(baseline, after) || afterOverlapCount >= beforeOverlapCount) {
        rejected.invalid += 1;
        continue;
      }
      candidates.push({
        model: candidateModel,
        changes: [],
        reason: { kind: 'two-piece-overlap-retile', message: `局部两件重铺 ${pair.ids.join('+')}：保持同一高度带的实体格位并集、凸点/底孔点集和外部扣合点不变` },
        source,
      });
    }
  }

  let shoulderDiagnostics = null;
  const shoulderBudget = Math.max(0, maxEvaluations - evaluations);
  const shoulderCandidateBudget = Math.max(0, maxCandidates - candidates.length);
  if (shoulderBudget > 0 && shoulderCandidateBudget > 0) {
    const skipPairs = candidates.map((candidate) => candidate.source?.ids)
      .filter((ids) => Array.isArray(ids) && ids.length === 2);
    const shoulder = proposeShoulderRepairs(sourceModel, catalog, {
      blockedIds,
      skipPairs,
      maxCandidates: shoulderCandidateBudget,
      maxEvaluations: shoulderBudget,
    });
    evaluations += shoulder.evaluations;
    searchNodes += shoulder.searchNodes;
    truncated ||= shoulder.truncated;
    rejected.shoulder = shoulder.diagnostics.rejected;
    shoulderDiagnostics = shoulder.diagnostics;
    candidates.push(...shoulder.candidates);
  }

  return {
    candidates,
    evaluations,
    truncated,
    diagnostics: {
      status: candidates.length ? 'candidates-found' : pairs.length ? 'no-safe-candidate' : 'no-overlap-pair',
      overlapPairs: pairs.length,
      searchNodes,
      shoulder: shoulderDiagnostics,
      rejected,
    },
  };
}
