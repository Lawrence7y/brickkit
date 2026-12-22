/**
 * Phase 45 A: untrusted multi-view structure hint validation.
 *
 * `hints` is produced by Phase 45 B (`locateStructure`) or by a caller that
 * passes `hints` explicitly, and is therefore treated as untrusted data:
 *   { anchors: [{ parentId, stud, support }], removeIds: string[], groups: string[][] }
 *
 * Contract:
 *   - the container itself must be an object whose `anchors` / `removeIds` /
 *     `groups` fields (when present) are arrays; anything else fails closed
 *     with an error and zero usable evidence;
 *   - individual malformed / unverifiable entries are rejected one by one and
 *     summarized as diagnostics (never trusted, never crash, never widen a
 *     search budget);
 *   - anchors only survive when the parent instance exists and `stud` is a real
 *     `snapPart` stud index on that parent's real connectors;
 *   - groups only survive when they contain 1..2 distinct existing instances
 *     that are actually adjacent (real connector contact or touching/adjacent
 *     world boxes);
 *   - extra keys (e.g. fabricated `locked: false` / `overrideLocks: true`) are
 *     ignored: hints can never override locks.
 *
 * Pure, synchronous, deterministic and read-only.
 */
import { partBoxes } from '../collision/boxes.js';
import { partConnectors, partsConnected } from '../connectors/matching.js';
import { byString, getDef, isObj } from './group-geometry.js';

export const HINT_LIMITS = Object.freeze({
  maxAnchors: 12,
  maxRemoveIds: 8,
  maxGroups: 8,
  maxScanEntries: 128,
  maxGroupSize: 2,
});

const ADJACENCY_GAP = 0.51;
// Two parts on the same snap parent with at most one empty stud column between
// them still form a small adjacent region (e.g. two bricks separated by one
// free stud on a base plate). This only sanity-checks untrusted hint groups;
// physical validity is always re-validated by the strict evaluator.
const ADJACENCY_SAME_PARENT_GAP = 1.51;

function hintIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (Number.isInteger(extra.omitted) && extra.omitted > 0) out.omitted = extra.omitted;
  return out;
}

function unionBoxOf(boxes) {
  if (!Array.isArray(boxes) || !boxes.length) return null;
  let out = null;
  for (const b of boxes) {
    if (!isObj(b)) continue;
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    if (!out) { out = { x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, z0: b.z0, z1: b.z1 }; continue; }
    out.x0 = Math.min(out.x0, b.x0); out.x1 = Math.max(out.x1, b.x1);
    out.y0 = Math.min(out.y0, b.y0); out.y1 = Math.max(out.y1, b.y1);
    out.z0 = Math.min(out.z0, b.z0); out.z1 = Math.max(out.z1, b.z1);
  }
  return out;
}

const axisGap = (a0, a1, b0, b1) => Math.max(0, Math.max(a0, b0) - Math.min(a1, b1));

/**
 * Adjacency used only to sanity-check a hinted `group` of 1..2 instances.
 * Real connector contact counts; otherwise the parts must touch or sit within
 * one stud of each other in every axis (e.g. two 1x1 bricks on neighbouring
 * studs of the same base plate, which share no connector with each other).
 */
export function hintsAdjacent(makeConn) {
  return (idA, idB) => {
    const a = makeConn(idA);
    const b = makeConn(idB);
    if (!a || !b) return false;
    if (partsConnected(a.part, a.def, b.part, b.def, a.conn, b.conn)
      || partsConnected(b.part, b.def, a.part, a.def, b.conn, a.conn)) return true;
    const ba = unionBoxOf(a.boxes);
    const bb = unionBoxOf(b.boxes);
    if (!ba || !bb) return false;
    const gx = axisGap(ba.x0, ba.x1, bb.x0, bb.x1);
    const gy = axisGap(ba.y0, ba.y1, bb.y0, bb.y1);
    const gz = axisGap(ba.z0, ba.z1, bb.z0, bb.z1);
    if (gx <= ADJACENCY_GAP && gy <= ADJACENCY_GAP && gz <= ADJACENCY_GAP) return true;
    if (gy > ADJACENCY_GAP || gx > ADJACENCY_SAME_PARENT_GAP || gz > ADJACENCY_SAME_PARENT_GAP) return false;
    const pa = isObj(a.part.snap) ? a.part.snap.on : null;
    const pb = isObj(b.part.snap) ? b.part.snap.on : null;
    return (typeof pa === 'string' && pa === pb) || pa === idB || pb === idA;
  };
}

/**
 * Validate untrusted hints against the baseline model and real catalog.
 *
 * @param {object} model read-only baseline model
 * @param {object} catalog merged catalog
 * @param {*} hints untrusted hints payload
 * @param {object} [rawLimits] bounded scan/cap knobs
 * @returns {{ok:boolean, errors:object[], diagnostics:object[], anchors:object[],
 *   removeIds:string[], groups:string[][], counts:object}}
 */
export function normalizeStructureHints(model, catalog, hints, rawLimits = null) {
  const limits = { ...HINT_LIMITS, ...(isObj(rawLimits) ? rawLimits : {}) };
  const errors = [];
  const diagnostics = [];
  const counts = {
    anchors: { input: 0, valid: 0, rejected: 0, omitted: 0, duplicate: 0 },
    removeIds: { input: 0, valid: 0, rejected: 0, omitted: 0, duplicate: 0 },
    groups: { input: 0, valid: 0, rejected: 0, omitted: 0, duplicate: 0 },
  };

  const parts = Array.isArray(model?.parts) ? model.parts : [];
  const byId = new Map();
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) byId.set(p.id, { part: p, index: i });
  }
  const connCache = new Map();
  const makeConn = (id) => {
    if (connCache.has(id)) return connCache.get(id);
    const entry = byId.get(id);
    const def = entry ? getDef(catalog, entry.part.part) : null;
    let row = null;
    if (entry && def) {
      try {
        row = { part: entry.part, def, conn: partConnectors(entry.part, def), boxes: partBoxes(entry.part, def) };
      } catch {
        row = null;
      }
    }
    connCache.set(id, row);
    return row;
  };
  const adjacent = hintsAdjacent(makeConn);

  const out = {
    ok: true, errors, diagnostics, anchors: [], removeIds: [], groups: [], counts,
  };
  if (hints === undefined || hints === null) return out;
  if (!isObj(hints)) {
    errors.push(hintIssue('invalid-hints', 'hints 必须是 { anchors, removeIds, groups } 对象'));
    out.ok = false;
    return out;
  }
  for (const key of ['anchors', 'removeIds', 'groups']) {
    if (hints[key] !== undefined && !Array.isArray(hints[key])) {
      errors.push(hintIssue('invalid-hints', `hints.${key} 必须是数组`));
    }
  }
  if (errors.length) {
    out.ok = false;
    return out;
  }

  // —— anchors: parent studs ordered by multi-view support (higher first) ——
  const rawAnchors = Array.isArray(hints.anchors) ? hints.anchors : [];
  counts.anchors.input = rawAnchors.length;
  if (rawAnchors.length > limits.maxScanEntries) {
    counts.anchors.omitted += rawAnchors.length - limits.maxScanEntries;
  }
  const anchorByKey = new Map();
  for (const row of rawAnchors.slice(0, limits.maxScanEntries)) {
    if (!isObj(row) || typeof row.parentId !== 'string' || !row.parentId) { counts.anchors.rejected += 1; continue; }
    const entry = byId.get(row.parentId);
    if (!entry) { counts.anchors.rejected += 1; continue; }
    const connRow = makeConn(row.parentId);
    if (!connRow || !Array.isArray(connRow.conn?.studs)) { counts.anchors.rejected += 1; continue; }
    if (!Number.isInteger(row.stud) || row.stud < 0 || row.stud >= connRow.conn.studs.length) {
      counts.anchors.rejected += 1;
      continue;
    }
    if (typeof row.support !== 'number' || !Number.isFinite(row.support) || row.support < 0) {
      counts.anchors.rejected += 1;
      continue;
    }
    const key = `${row.parentId}\u0000${row.stud}`;
    const prior = anchorByKey.get(key);
    if (prior) {
      counts.anchors.duplicate += 1;
      if (row.support > prior.support) anchorByKey.set(key, { parentId: row.parentId, stud: row.stud, support: row.support });
    } else {
      anchorByKey.set(key, { parentId: row.parentId, stud: row.stud, support: row.support });
    }
  }
  let anchors = [...anchorByKey.values()].sort((a, b) => b.support - a.support
    || byString(a.parentId, b.parentId) || a.stud - b.stud);
  if (anchors.length > limits.maxAnchors) {
    counts.anchors.omitted += anchors.length - limits.maxAnchors;
    anchors = anchors.slice(0, limits.maxAnchors);
  }
  out.anchors = anchors;
  counts.anchors.valid = anchors.length;
  if (counts.anchors.rejected > 0) {
    diagnostics.push(hintIssue('hint-anchor-rejected',
      `hints.anchors 有 ${counts.anchors.rejected} 条条目无法核验（父件不存在或 stud 不是真实 snapPart 凸点索引），已忽略`,
      { omitted: counts.anchors.rejected }));
  }
  if (counts.anchors.omitted > 0) {
    diagnostics.push(hintIssue('hint-anchors-truncated',
      `hints.anchors 超过上限，${counts.anchors.omitted} 条锚点未使用`, { omitted: counts.anchors.omitted }));
  }

  // —— removeIds: suspected redundant/wrong instances ——
  const rawRemove = Array.isArray(hints.removeIds) ? hints.removeIds : [];
  counts.removeIds.input = rawRemove.length;
  if (rawRemove.length > limits.maxScanEntries) {
    counts.removeIds.omitted += rawRemove.length - limits.maxScanEntries;
  }
  const removeSeen = new Set();
  for (const raw of rawRemove.slice(0, limits.maxScanEntries)) {
    if (typeof raw !== 'string' || !raw) { counts.removeIds.rejected += 1; continue; }
    if (!byId.has(raw)) { counts.removeIds.rejected += 1; continue; }
    if (removeSeen.has(raw)) { counts.removeIds.duplicate += 1; continue; }
    removeSeen.add(raw);
  }
  let removeIds = [...removeSeen].sort((a, b) => byId.get(a).index - byId.get(b).index);
  if (removeIds.length > limits.maxRemoveIds) {
    counts.removeIds.omitted += removeIds.length - limits.maxRemoveIds;
    removeIds = removeIds.slice(0, limits.maxRemoveIds);
  }
  out.removeIds = removeIds;
  counts.removeIds.valid = removeIds.length;
  if (counts.removeIds.rejected > 0) {
    diagnostics.push(hintIssue('hint-remove-rejected',
      `hints.removeIds 有 ${counts.removeIds.rejected} 条条目不是现有实例，已忽略`,
      { omitted: counts.removeIds.rejected }));
  }
  if (counts.removeIds.omitted > 0) {
    diagnostics.push(hintIssue('hint-remove-truncated',
      `hints.removeIds 超过上限，${counts.removeIds.omitted} 条未使用`, { omitted: counts.removeIds.omitted }));
  }

  // —— groups: adjacent 1..2 instance regions to rebuild ——
  const rawGroups = Array.isArray(hints.groups) ? hints.groups : [];
  counts.groups.input = rawGroups.length;
  if (rawGroups.length > limits.maxScanEntries) {
    counts.groups.omitted += rawGroups.length - limits.maxScanEntries;
  }
  const groupByKey = new Map();
  for (const row of rawGroups.slice(0, limits.maxScanEntries)) {
    if (!Array.isArray(row) || row.length < 1 || row.length > limits.maxGroupSize) { counts.groups.rejected += 1; continue; }
    const ids = [];
    let bad = false;
    for (const value of row) {
      if (typeof value !== 'string' || !value || !byId.has(value) || ids.includes(value)) { bad = true; break; }
      ids.push(value);
    }
    if (bad) { counts.groups.rejected += 1; continue; }
    if (ids.length === 2 && !adjacent(ids[0], ids[1])) { counts.groups.rejected += 1; continue; }
    ids.sort((a, b) => byId.get(a).index - byId.get(b).index);
    const key = ids.join('\u0000');
    if (groupByKey.has(key)) { counts.groups.duplicate += 1; continue; }
    groupByKey.set(key, ids);
  }
  let groups = [...groupByKey.values()].sort((a, b) => byId.get(a[0]).index - byId.get(b[0]).index
    || a.length - b.length || byString(a.join('\u0000'), b.join('\u0000')));
  if (groups.length > limits.maxGroups) {
    counts.groups.omitted += groups.length - limits.maxGroups;
    groups = groups.slice(0, limits.maxGroups);
  }
  out.groups = groups;
  counts.groups.valid = groups.length;
  if (counts.groups.rejected > 0) {
    diagnostics.push(hintIssue('hint-group-rejected',
      `hints.groups 有 ${counts.groups.rejected} 条条目不是 1–2 个现有且相邻实例，已忽略`,
      { omitted: counts.groups.rejected }));
  }
  if (counts.groups.omitted > 0) {
    diagnostics.push(hintIssue('hint-groups-truncated',
      `hints.groups 超过上限，${counts.groups.omitted} 组未使用`, { omitted: counts.groups.omitted }));
  }

  return out;
}
