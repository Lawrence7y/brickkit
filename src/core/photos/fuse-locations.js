/**
 * @fileoverview Phase 35 C: deterministic cross-view fusion of whole-model photo evidence.
 *
 * Pure function, no I/O. Groups observations by known model instance id only (never by
 * part number or color). Independence is enforced per part: repeated SHA256 views and
 * near-coincident view directions on the unit sphere (including azimuth wrap, polar
 * collapse and roll-only changes) cannot vote twice. Repeated support is distinguished
 * from conflicting color evidence, and only multiple independent usable views can
 * corroborate a visual consistency/mismatch. Observations are projection hypotheses,
 * never identity claims (`identityAccepted: false`); model pose, input status and any
 * explicit lock facts are preserved unchanged. Returned actions are Chinese review or
 * retake advice only and never propose applying model edits.
 *
 * Input views are A registration rows without dense owners/ids, each optionally carrying
 * B observations as `view.observations`:
 *   { photoId, sha256, kind, status, pose:{az,el,roll}, degraded?, observations?: [...] }
 */

import { hexToRgb } from '../audit/color-availability.js';
import { srgbToLab } from '../sample-color.js';
import { deltaE2000 } from '../local-appearance.js';

export const FUSE_LOCATIONS_VERSION = '1.0';
export const FUSE_LOCATIONS_THRESHOLDS = Object.freeze({
  minIndependentViews: 2,
  viewSameDirectionDeg: 20,
  colorConflictDeltaE: 16,
  minOwnerPixels: 1,
  requirePositiveCoverage: true,
});

const HEX64_LOWER = /^[0-9a-f]{64}$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_KINDS = new Set(['exterior', 'top', 'bottom']);
const ALLOWED_COLOR_VERDICTS = new Set(['consistent', 'mismatch', 'unknown']);
const VALID_ROTS = new Set([0, 90, 180, 270]);
const VALID_UPS = new Set(['+y', '-y', '+z', '-z', '+x', '-x']);
const RECT_EPS = 1e-9;
const SAME_POSE_EPS_DEG = 1e-6;
const ANGLE_EPS_DEG = 1e-6;
const PLATE_HEIGHT_RATIO = 0.4; // vertical plate height vs horizontal stud pitch (model coordinates only)
const MAX_REASONS = 12;
// Required clearance for suggested retake directions (threshold + small margin so rounding stays independent).
const DIRECTION_MARGIN_DEG = 1;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createSink() {
  const errors = [];
  const warnings = [];
  const seenErrors = new Set();
  const seenWarnings = new Set();
  const push = (list, seen, code, msg, extra = {}) => {
    const item = { code: String(code), msg: String(msg) };
    if (typeof extra.photoId === 'string' && extra.photoId !== '') item.photoId = extra.photoId;
    if (typeof extra.partId === 'string' && extra.partId !== '') item.partId = extra.partId;
    const key = `${item.code}\u0000${item.msg}\u0000${item.photoId || ''}\u0000${item.partId || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  return {
    errors,
    warnings,
    error(code, msg, extra) { push(errors, seenErrors, code, msg, extra); },
    warn(code, msg, extra) { push(warnings, seenWarnings, code, msg, extra); },
  };
}

function cleanReasons(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.length > 200 ? item.slice(0, 200) : item;
    if (text.trim() === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= MAX_REASONS) break;
  }
  return out;
}

function uniquePush(list, value) {
  if (!list.includes(value)) list.push(value);
}

function normalizePose(raw) {
  if (!isRecord(raw)) return null;
  const { az, el, roll } = raw;
  if (![az, el, roll].every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  if (Math.abs(el) > 90 + 1e-9) return null;
  return { az, el, roll };
}

function norm360(value) {
  const r = value % 360;
  return r < 0 ? r + 360 : r;
}

function angleDeltaDeg(a, b) {
  let d = norm360(a) - norm360(b);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

function samePose(a, b) {
  return Math.abs(angleDeltaDeg(a.az, b.az)) <= SAME_POSE_EPS_DEG
    && Math.abs(a.el - b.el) <= SAME_POSE_EPS_DEG
    && Math.abs(angleDeltaDeg(a.roll, b.roll)) <= SAME_POSE_EPS_DEG;
}

function viewDirection(pose) {
  const a = (pose.az * Math.PI) / 180;
  const e = (pose.el * Math.PI) / 180;
  return [
    Math.sin(a) * Math.cos(e),
    Math.sin(e),
    Math.cos(a) * Math.cos(e),
  ];
}

function directionAngleDeg(v1, v2) {
  const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2];
  const clamped = Math.max(-1, Math.min(1, dot));
  return (Math.acos(clamped) * 180) / Math.PI;
}

function validRectNorm(value) {
  if (!Array.isArray(value) || value.length !== 4) return null;
  if (!value.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const [x, y, w, h] = value;
  if (x < 0 || y < 0 || x > 1 || y > 1) return null;
  if (w <= 0 || h <= 0 || w > 1 || h > 1) return null;
  if (x + w > 1 + RECT_EPS || y + h > 1 + RECT_EPS) return null;
  return [x, y, w, h];
}

function rectWithin(inner, outer, eps = 1e-5) {
  return inner[0] >= outer[0] - eps
    && inner[1] >= outer[1] - eps
    && inner[0] + inner[2] <= outer[0] + outer[2] + eps
    && inner[1] + inner[3] <= outer[1] + outer[3] + eps;
}

function colorDeltaE(hexA, hexB) {
  const rgbA = hexToRgb(hexA);
  const rgbB = hexToRgb(hexB);
  if (!rgbA || !rgbB) return null;
  const labA = srgbToLab(rgbA[0], rgbA[1], rgbA[2]);
  const labB = srgbToLab(rgbB[0], rgbB[1], rgbB[2]);
  return deltaE2000(labA, labB);
}

function hasObservedColorConflict(obsList, threshold) {
  const items = obsList.filter((o) => typeof o.out.observedHex === 'string');
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (items[i].out.observedHex === items[j].out.observedHex) continue;
      const de = colorDeltaE(items[i].out.observedHex, items[j].out.observedHex);
      if (de !== null && de >= threshold) return true;
    }
  }
  return false;
}

// ───────────────────────────── model normalization

function collectModelLockIds(model) {
  const ids = new Set();
  const add = (value) => {
    if (typeof value === 'string' && value.trim() !== '') ids.add(value);
  };
  const takeList = (value) => {
    if (Array.isArray(value)) for (const item of value) add(item);
  };
  for (const container of [model, isRecord(model?.meta) ? model.meta : null]) {
    if (!isRecord(container)) continue;
    for (const field of ['lockedIds', 'protectedPartIds', 'lockedPartIds']) takeList(container[field]);
    for (const field of ['locked', 'protected', 'manualLocks']) takeList(container[field]);
  }
  return ids;
}

function explicitPartLocked(raw) {
  for (const field of ['locked', 'manualLock', 'userLocked', 'lock', 'frozen']) {
    if (raw[field] === true) return true;
  }
  if (typeof raw.lockedBy === 'string' && raw.lockedBy.trim() !== '') return true;
  if (typeof raw.lockReason === 'string' && raw.lockReason.trim() !== '') return true;
  return false;
}

function normalizeModelParts(model, sink) {
  const parts = [];
  const byId = new Map();
  if (!isRecord(model)) {
    sink.error('model-invalid', 'model must be an object with a parts array');
    return { parts, byId };
  }
  if (!Array.isArray(model.parts)) {
    sink.error('model-parts-invalid', 'model.parts must be an array');
    return { parts, byId };
  }
  const modelLockIds = collectModelLockIds(model);
  for (let index = 0; index < model.parts.length; index++) {
    const raw = model.parts[index];
    if (!isRecord(raw)) {
      sink.error('part-invalid', `parts[${index}] must be an object`);
      continue;
    }
    const partId = typeof raw.id === 'string' && raw.id.trim() !== '' ? raw.id : null;
    if (!partId) {
      sink.error('part-id-missing', `parts[${index}] is missing a non-empty string id`);
      continue;
    }
    const existing = byId.get(partId);
    if (existing) {
      sink.error('part-id-duplicate', `Duplicate model part id: ${partId}`, { partId });
      existing.ambiguous = true;
      continue;
    }
    const part = typeof raw.part === 'string' && raw.part.trim() !== '' ? raw.part : null;
    if (!part) sink.error('part-number-invalid', `Model part ${partId} is missing a valid part number`, { partId });
    const at = Array.isArray(raw.at) && raw.at.length === 3
      && raw.at.every((v) => typeof v === 'number' && Number.isFinite(v))
      ? [raw.at[0], raw.at[1], raw.at[2]]
      : null;
    if (!at) sink.error('part-at-invalid', `Model part ${partId} has an invalid at position`, { partId });
    let rot = 0;
    if (raw.rot !== undefined && raw.rot !== null) {
      if (VALID_ROTS.has(raw.rot)) rot = raw.rot;
      else {
        rot = null;
        sink.error('part-rot-invalid', `Model part ${partId} has an invalid rot (expected 0/90/180/270)`, { partId });
      }
    }
    let up = '+y';
    if (raw.up !== undefined && raw.up !== null) {
      if (VALID_UPS.has(raw.up)) up = raw.up;
      else {
        up = null;
        sink.error('part-up-invalid', `Model part ${partId} has an invalid up direction`, { partId });
      }
    }
    const inputStatus = typeof raw.status === 'string' ? raw.status : null;
    const inputLocked = explicitPartLocked(raw)
      || modelLockIds.has(partId)
      || inputStatus === 'confirmed';
    const row = {
      partId,
      part,
      at,
      rot,
      up,
      inputStatus,
      inputLocked,
      ambiguous: false,
    };
    parts.push(row);
    byId.set(partId, row);
  }
  return { parts, byId };
}

// ───────────────────────────── view normalization

function normalizeViews(views, sink) {
  const rows = [];
  const inputCount = Array.isArray(views) ? views.length : 0;
  if (!Array.isArray(views)) {
    sink.error('views-invalid', 'views must be an array of registration rows');
    return { rows, inputCount };
  }
  for (let index = 0; index < views.length; index++) {
    const raw = views[index];
    if (!isRecord(raw)) {
      sink.error('view-invalid', `views[${index}] must be an object`);
      continue;
    }
    const photoId = typeof raw.photoId === 'string' && raw.photoId.trim() !== '' ? raw.photoId : null;
    if (!photoId) {
      sink.error('view-photo-id-missing', `views[${index}] is missing a non-empty photoId`);
      continue;
    }
    const row = {
      index,
      raw,
      photoId,
      sha256: null,
      kind: null,
      status: typeof raw.status === 'string' ? raw.status : null,
      pose: null,
      direction: null,
      blockers: [],
      rawObservations: [],
      usable: false,
    };

    if (typeof raw.sha256 === 'string' && HEX64_LOWER.test(raw.sha256)) {
      row.sha256 = raw.sha256;
    } else {
      row.blockers.push('view-sha256-invalid');
      sink.warn('view-sha256-invalid', `View ${photoId} sha256 must be lowercase 64 hex; view cannot give evidence credit`, { photoId });
    }

    if (ALLOWED_KINDS.has(raw.kind)) {
      row.kind = raw.kind;
    } else {
      row.blockers.push('view-kind-unsupported');
      sink.warn('view-kind-unsupported', `View ${photoId} kind is not exterior/top/bottom; view cannot give evidence credit`, { photoId });
    }

    if (raw.status === 'registered') {
      row.status = 'registered';
    } else if (raw.status === 'uncertain') {
      row.status = 'uncertain';
      row.blockers.push('view-uncertain');
    } else {
      row.blockers.push('view-status-invalid');
      sink.warn('view-status-invalid', `View ${photoId} status is missing or invalid; view cannot give evidence credit`, { photoId });
    }

    if (raw.degraded === true) {
      row.blockers.push('view-degraded');
      sink.warn('view-degraded', `View ${photoId} is degraded; view cannot give evidence credit`, { photoId });
    }

    row.pose = normalizePose(raw.pose);
    if (!row.pose) {
      row.blockers.push('view-pose-invalid');
      sink.warn('view-pose-invalid', `View ${photoId} pose is missing or corrupt; view cannot give evidence credit`, { photoId });
    } else {
      row.direction = viewDirection(row.pose);
    }

    if (Array.isArray(raw.observations)) {
      row.rawObservations = raw.observations;
    } else if (raw.observations === undefined || raw.observations === null) {
      row.rawObservations = [];
    } else {
      row.blockers.push('view-observations-invalid');
      sink.warn('view-observations-invalid', `View ${photoId} observations must be an array; observations ignored`, { photoId });
    }

    row.usable = row.blockers.length === 0;
    rows.push(row);
  }

  const byPhotoId = new Map();
  for (const row of rows) {
    if (!byPhotoId.has(row.photoId)) byPhotoId.set(row.photoId, []);
    byPhotoId.get(row.photoId).push(row);
  }
  for (const [photoId, list] of byPhotoId) {
    if (list.length > 1) {
      sink.error('view-photo-id-duplicate', `Duplicate view photoId: ${photoId}`, { photoId });
      for (const row of list) {
        uniquePush(row.blockers, 'view-photo-id-duplicate');
        row.usable = false;
      }
    }
  }
  return { rows, inputCount };
}

// ───────────────────────────── observation normalization

function normalizeObservation(raw, viewRow, modelInfo, sink) {
  if (!isRecord(raw)) {
    sink.warn('observation-invalid', 'Observation row must be an object; abstained', { photoId: viewRow.photoId });
    return null;
  }
  const partIdRaw = raw.partId;
  if (typeof partIdRaw !== 'string' || partIdRaw.trim() === '') {
    sink.error('observation-part-unknown', 'Observation is missing a known model partId', { photoId: viewRow.photoId });
    return null;
  }
  const modelPart = modelInfo.byId.get(partIdRaw);
  if (!modelPart) {
    sink.error('observation-part-unknown', `Observation references unknown model partId: ${partIdRaw}`, {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  if (modelPart.ambiguous) {
    sink.warn('observation-part-ambiguous', `Observation for duplicated model partId ${partIdRaw} is ignored`, {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  if (raw.photoId !== viewRow.photoId) {
    sink.error('observation-photo-unknown', `Observation photoId does not match the containing view ${viewRow.photoId}`, {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  if (typeof raw.sha256 !== 'string' || !HEX64_LOWER.test(raw.sha256)) {
    sink.warn('observation-sha256-invalid', 'Observation sha256 must be lowercase 64 hex; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  if (viewRow.sha256 !== null && raw.sha256 !== viewRow.sha256) {
    sink.warn('observation-sha256-mismatch', 'Observation sha256 does not match its view sha256; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  const pose = normalizePose(raw.pose);
  if (!pose) {
    sink.warn('observation-pose-invalid', 'Observation pose is missing or corrupt; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  if (viewRow.pose && !samePose(pose, viewRow.pose)) {
    sink.warn('observation-pose-mismatch', 'Observation pose does not match its view pose; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }
  const rectNorm = validRectNorm(raw.rectNorm);
  if (!rectNorm) {
    sink.warn('observation-rect-invalid', 'Observation rectNorm is missing or invalid; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }

  let sampleRectNorm = null;
  let sampleInvalid = false;
  if (raw.sampleRectNorm !== null && raw.sampleRectNorm !== undefined) {
    const sample = validRectNorm(raw.sampleRectNorm);
    if (!sample) {
      sampleInvalid = true;
      sink.warn('observation-sample-rect-invalid', 'Observation sampleRectNorm is invalid; color claim cannot be credited', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
    } else if (!rectWithin(sample, rectNorm)) {
      sampleInvalid = true;
      sink.warn('observation-sample-rect-outside', 'Observation sampleRectNorm is not inside rectNorm; color claim cannot be credited', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
    } else {
      sampleRectNorm = [sample[0], sample[1], sample[2], sample[3]];
    }
  }

  const { ownerPixels, samplePixels, coverage } = raw;
  if (!(typeof ownerPixels === 'number' && Number.isInteger(ownerPixels) && ownerPixels >= 0)
    || !(typeof samplePixels === 'number' && Number.isInteger(samplePixels) && samplePixels >= 0)
    || !(typeof coverage === 'number' && Number.isFinite(coverage) && coverage >= 0 && coverage <= 1)) {
    sink.warn('observation-metrics-invalid', 'Observation ownerPixels/samplePixels/coverage are invalid; abstained', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
    return null;
  }

  const blockers = [];
  for (const code of viewRow.blockers) uniquePush(blockers, code);
  if (ownerPixels <= 0 || coverage <= 0) uniquePush(blockers, 'zero-foreground');

  let effectiveVerdict = 'unknown';
  if (ALLOWED_COLOR_VERDICTS.has(raw.colorVerdict)) {
    effectiveVerdict = raw.colorVerdict;
  } else {
    sink.warn('observation-color-verdict-invalid', 'Observation colorVerdict is missing or invalid; treated as unknown', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
  }

  let observedHex = null;
  if (raw.observedHex !== null && raw.observedHex !== undefined) {
    if (typeof raw.observedHex === 'string' && HEX_COLOR.test(raw.observedHex.trim())) {
      observedHex = raw.observedHex.trim().toUpperCase();
    } else {
      sink.warn('observation-color-hex-invalid', 'Observation observedHex is invalid; treated as missing', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
    }
  }
  let deltaE = null;
  if (raw.deltaE !== null && raw.deltaE !== undefined) {
    if (typeof raw.deltaE === 'number' && Number.isFinite(raw.deltaE) && raw.deltaE >= 0) {
      deltaE = raw.deltaE;
    } else {
      sink.warn('observation-color-delta-invalid', 'Observation deltaE is invalid; treated as missing', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
    }
  }

  if (effectiveVerdict !== 'unknown') {
    if (sampleInvalid || sampleRectNorm === null || samplePixels <= 0) {
      sink.warn('observation-color-sample-unsupported', 'Decisive color verdict lacks a valid sampled interior; downgraded to unknown', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
      effectiveVerdict = 'unknown';
    } else if (observedHex === null || deltaE === null) {
      sink.warn('observation-color-evidence-incomplete', 'Decisive color verdict lacks observedHex/deltaE; downgraded to unknown', {
        photoId: viewRow.photoId,
        partId: partIdRaw,
      });
      effectiveVerdict = 'unknown';
    }
  }

  if (raw.identityAccepted === true) {
    sink.warn('observation-identity-claim-ignored', 'Observation identityAccepted=true is ignored; identity is never accepted here', {
      photoId: viewRow.photoId,
      partId: partIdRaw,
    });
  }

  const usable = blockers.length === 0;
  const out = {
    partId: partIdRaw,
    photoId: viewRow.photoId,
    sha256: raw.sha256,
    pose: { az: pose.az, el: pose.el, roll: pose.roll },
    rectNorm: [rectNorm[0], rectNorm[1], rectNorm[2], rectNorm[3]],
    sampleRectNorm: sampleRectNorm ? [sampleRectNorm[0], sampleRectNorm[1], sampleRectNorm[2], sampleRectNorm[3]] : null,
    ownerPixels,
    samplePixels,
    coverage,
    colorVerdict: effectiveVerdict,
    observedHex,
    deltaE,
    reasons: cleanReasons(raw.reasons),
    usable,
    blockers,
    independenceGroup: null,
    identityAccepted: false,
  };
  return { out, row: viewRow };
}

// ───────────────────────────── per-part fusion

function makeUnionFind(size) {
  const parent = Array.from({ length: size }, (_, i) => i);
  const find = (x) => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let cur = x;
    while (parent[cur] !== cur) {
      const next = parent[cur];
      parent[cur] = r;
      cur = next;
    }
    return r;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };
  return { find, union };
}

function fusePart(partState, thresholds) {
  const attached = partState.obs;
  const usableObs = attached.filter((o) => o.out.usable);
  const nodeByRow = new Map();
  const nodeList = [];
  for (const o of usableObs) {
    const key = o.row.index;
    if (!nodeByRow.has(key)) {
      const node = { row: o.row, nodeIndex: -1, group: null };
      nodeByRow.set(key, node);
      nodeList.push(node);
    }
  }
  nodeList.sort((a, b) => a.row.index - b.row.index);
  nodeList.forEach((node, i) => { node.nodeIndex = i; });

  const uf = makeUnionFind(nodeList.length);
  for (let i = 0; i < nodeList.length; i++) {
    const a = nodeList[i].row;
    for (let j = i + 1; j < nodeList.length; j++) {
      const b = nodeList[j].row;
      const sameSha = a.sha256 !== null && b.sha256 !== null && a.sha256 === b.sha256;
      const nearDirection = directionAngleDeg(a.direction, b.direction)
        <= thresholds.viewSameDirectionDeg + ANGLE_EPS_DEG;
      if (sameSha || nearDirection) uf.union(i, j);
    }
  }
  const rootToGroup = new Map();
  let nextGroup = 1;
  for (const node of nodeList) {
    const root = uf.find(node.nodeIndex);
    if (!rootToGroup.has(root)) rootToGroup.set(root, nextGroup++);
    node.group = rootToGroup.get(root);
  }
  for (const o of attached) {
    if (o.out.usable && nodeByRow.has(o.row.index)) {
      o.out.independenceGroup = nodeByRow.get(o.row.index).group;
    } else {
      o.out.independenceGroup = null;
    }
  }

  const groups = new Map();
  for (const o of attached) {
    if (!o.out.usable || o.out.independenceGroup === null) continue;
    const gid = o.out.independenceGroup;
    if (!groups.has(gid)) {
      groups.set(gid, { gid, obs: [], consistent: [], mismatch: [], conflict: false, verdict: 'unknown' });
    }
    const group = groups.get(gid);
    group.obs.push(o);
    if (o.out.colorVerdict === 'consistent') group.consistent.push(o);
    else if (o.out.colorVerdict === 'mismatch') group.mismatch.push(o);
  }
  const groupList = [...groups.values()].sort((a, b) => a.gid - b.gid);
  for (const group of groupList) {
    group.conflict = (group.consistent.length > 0 && group.mismatch.length > 0)
      || hasObservedColorConflict(group.consistent.concat(group.mismatch), thresholds.colorConflictDeltaE);
    if (group.conflict) group.verdict = 'conflict';
    else if (group.consistent.length > 0) group.verdict = 'consistent';
    else if (group.mismatch.length > 0) group.verdict = 'mismatch';
    else group.verdict = 'unknown';
  }

  const decisive = [];
  let hasConsistent = false;
  let hasMismatch = false;
  let consistentGroups = 0;
  let mismatchGroups = 0;
  let conflictGroups = 0;
  let unknownGroups = 0;
  for (const group of groupList) {
    if (group.consistent.length > 0) { hasConsistent = true; consistentGroups += 1; }
    if (group.mismatch.length > 0) { hasMismatch = true; mismatchGroups += 1; }
    if (group.conflict) conflictGroups += 1;
    if (group.verdict === 'unknown') unknownGroups += 1;
    decisive.push(...group.consistent, ...group.mismatch);
  }

  let conflict = groupList.some((g) => g.conflict) || (hasConsistent && hasMismatch);
  if (!conflict) conflict = hasObservedColorConflict(decisive, thresholds.colorConflictDeltaE);

  let colorVerdict = 'unknown';
  if (conflict) {
    colorVerdict = 'conflict';
  } else {
    let consistentGroupVerdicts = 0;
    let mismatchGroupVerdicts = 0;
    for (const group of groupList) {
      if (group.verdict === 'consistent') consistentGroupVerdicts += 1;
      else if (group.verdict === 'mismatch') mismatchGroupVerdicts += 1;
    }
    if (consistentGroupVerdicts >= thresholds.minIndependentViews) colorVerdict = 'consistent';
    else if (mismatchGroupVerdicts >= thresholds.minIndependentViews) colorVerdict = 'mismatch';
  }

  const independentViews = groupList.length;
  const status = independentViews >= 2 ? 'multi-view' : independentViews === 1 ? 'single-view' : 'unobserved';
  const evidence = {
    observations: attached.length,
    usableObservations: usableObs.length,
    blockedObservations: attached.length - usableObs.length,
    independentGroups: independentViews,
    consistentGroups,
    mismatchGroups,
    conflictGroups,
    unknownGroups,
  };
  const oneOffMismatch = colorVerdict === 'unknown'
    && !conflict
    && mismatchGroups === 1
    && consistentGroups === 0;

  return {
    status,
    colorVerdict,
    independentViews,
    observations: attached.map((o) => o.out),
    evidence,
    oneOffMismatch,
    mismatchGroups,
    consistentGroups,
  };
}

// ───────────────────────────── retake direction hypotheses (model coordinates only)

function modelCenter(modelParts) {
  const mins = [Infinity, Infinity, Infinity];
  const maxs = [-Infinity, -Infinity, -Infinity];
  let count = 0;
  for (const part of modelParts) {
    if (!part.at) continue;
    for (let k = 0; k < 3; k++) {
      if (part.at[k] < mins[k]) mins[k] = part.at[k];
      if (part.at[k] > maxs[k]) maxs[k] = part.at[k];
    }
    count += 1;
  }
  if (count === 0) return null;
  return [(mins[0] + maxs[0]) / 2, (mins[1] + maxs[1]) / 2, (mins[2] + maxs[2]) / 2];
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function roundAz(value) {
  return norm360(Math.round(norm360(value) / 5) * 5);
}

function roundEl(value) {
  return clampNumber(Math.round(value / 5) * 5, -60, 60);
}

function baseDirectionFromModel(partAt, center) {
  if (!Array.isArray(partAt) || !center) return { az: null, el: 30 };
  const dx = partAt[0] - center[0];
  const dz = partAt[2] - center[2];
  const dy = (partAt[1] - center[1]) * PLATE_HEIGHT_RATIO;
  const horizontal = Math.hypot(dx, dz);
  if (horizontal > 1e-6) {
    const az = norm360((Math.atan2(dx, dz) * 180) / Math.PI);
    const el = clampNumber((Math.atan2(dy, horizontal) * 180) / Math.PI, -45, 60);
    return { az, el };
  }
  if (Math.abs(dy) > 1e-6) {
    const el = clampNumber((Math.atan2(dy, 1e-6) * 180) / Math.PI, -45, 60);
    return { az: null, el };
  }
  return { az: null, el: 30 };
}

function uniqueAzList(list) {
  const out = [];
  for (const az of list) {
    const r = roundAz(az);
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

function uniqueElList(list) {
  const out = [];
  for (const el of list) {
    const r = roundEl(el);
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

function candidateDirectionVector(dir) {
  return viewDirection({ az: dir.az, el: dir.el, roll: 0 });
}

function retakeDirections(partAt, center, avoidDirections, thresholds, count = 2) {
  const required = thresholds.viewSameDirectionDeg + DIRECTION_MARGIN_DEG;
  const base = baseDirectionFromModel(partAt, center);
  const baseEl = base.el;
  const azList = base.az !== null
    ? uniqueAzList([base.az, base.az + 90, base.az - 90, base.az + 180, base.az + 45, base.az - 45, base.az + 135, base.az - 135])
    : uniqueAzList([0, 90, 270, 180, 45, 135, 225, 315]);
  const elList = uniqueElList([baseEl, 30, 0, 45, -15]);
  const candidates = [];
  for (const el of elList) {
    for (const az of azList) candidates.push({ az, el });
  }
  const candidateVecs = candidates.map(candidateDirectionVector);
  const minToAvoid = (vec) => {
    let min = Infinity;
    for (const avoid of avoidDirections) {
      const angle = directionAngleDeg(vec, avoid);
      if (angle < min) min = angle;
    }
    return min === Infinity ? 180 : min;
  };
  const chosen = [];
  const chosenVecs = [];
  while (chosen.length < count) {
    const requireFromChosen = chosen.length > 0;
    let best = -1;
    let bestScore = -1;
    let firstAcceptable = -1;
    for (let i = 0; i < candidates.length; i++) {
      const vec = candidateVecs[i];
      if (chosenVecs.some((cv) => directionAngleDeg(vec, cv) < 1e-6)) continue;
      let score = minToAvoid(vec);
      if (requireFromChosen) {
        for (const cv of chosenVecs) score = Math.min(score, directionAngleDeg(vec, cv));
      }
      if (score >= required) {
        firstAcceptable = i;
        break;
      }
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = i;
      }
    }
    const idx = firstAcceptable >= 0 ? firstAcceptable : best;
    if (idx < 0) break;
    chosen.push({ az: candidates[idx].az, el: candidates[idx].el });
    chosenVecs.push(candidateVecs[idx]);
  }
  if (chosen.length === 0) {
    chosen.push({ az: roundAz(base.az ?? 0), el: roundEl(base.el) });
  }
  return chosen;
}

function formatDirections(dirs) {
  return dirs.map((d) => `az=${d.az}°/el=${d.el}°`).join('、');
}

function buildActions(partSummaries, viewRows, center, thresholds) {
  const actions = [];
  for (const summary of partSummaries) {
    const { partState, fusion, model } = summary;
    const attached = partState.obs;
    const usableDirs = [];
    for (const o of attached) {
      if (o.out.usable && o.row.direction) usableDirs.push(o.row.direction);
    }
    const avoid = usableDirs.length > 0
      ? usableDirs
      : viewRows.filter((r) => r.direction).map((r) => r.direction);
    const makeDirs = () => retakeDirections(model.at, center, avoid, thresholds, 2);
    const uniquePhotoIds = (list) => {
      const out = [];
      for (const o of list) {
        if (!out.includes(o.out.photoId)) out.push(o.out.photoId);
      }
      return out;
    };
    const decisiveObs = attached.filter((o) => o.out.usable
      && (o.out.colorVerdict === 'consistent' || o.out.colorVerdict === 'mismatch'));
    const mismatchObs = decisiveObs.filter((o) => o.out.colorVerdict === 'mismatch');
    const usableObs = attached.filter((o) => o.out.usable);
    const partId = model.partId;

    if (fusion.independentViews === 0) {
      const dirs = makeDirs();
      actions.push({
        code: 'unobserved-retake',
        msg: `原因：零件 ${partId} 没有可用的独立可见证据（视角不确定/降级、证据无效或前景像素为零均不计）。建议：按模型坐标假设从 ${formatDirections(dirs)} 方向补拍清晰、独立的整模照片；缺证不等于部件不存在，也不自动修改模型或零件状态。`,
        partId,
        photoIds: uniquePhotoIds(attached),
        priority: 3,
        directions: dirs,
      });
    } else if (fusion.colorVerdict === 'conflict') {
      const dirs = makeDirs();
      actions.push({
        code: 'color-conflict-review',
        msg: `原因：零件 ${partId} 的跨视角外观颜色证据相互冲突（存在不一致判定或明显不同的观测颜色），不能据此判断。建议：人工复核相关照片与光照/白平衡，并按模型坐标假设从 ${formatDirections(dirs)} 方向补拍独立清晰的整模照片；不自动修改模型或零件状态。`,
        partId,
        photoIds: uniquePhotoIds(decisiveObs.length ? decisiveObs : attached),
        priority: 1,
        directions: dirs,
      });
    } else if (fusion.colorVerdict === 'mismatch') {
      const dirs = makeDirs();
      actions.push({
        code: 'corroborated-mismatch-review',
        msg: `原因：至少 2 个独立可用视角一致报告零件 ${partId} 的外观颜色与模型当前颜色假设不符（已排除同 SHA/同方向重复视角）。建议：人工核对实物颜色、光照与模型颜色设置，并从 ${formatDirections(dirs)} 方向补拍独立视角复核；不自动修改模型或零件状态。`,
        partId,
        photoIds: uniquePhotoIds(mismatchObs),
        priority: 2,
        directions: dirs,
      });
    } else if (fusion.oneOffMismatch) {
      const dirs = makeDirs();
      actions.push({
        code: 'single-view-mismatch-retake',
        msg: `原因：零件 ${partId} 仅在 1 个独立可用视角出现颜色不匹配，单视角信号尚未印证。建议：从与现有视角夹角较大的方向（${formatDirections(dirs)}）补拍至少 2 个独立整模视角复核后再判断；不自动修改模型或零件状态。`,
        partId,
        photoIds: uniquePhotoIds(mismatchObs),
        priority: 2,
        directions: dirs,
      });
    } else if (fusion.independentViews === 1) {
      const dirs = makeDirs();
      actions.push({
        code: 'single-view-corroboration-retake',
        msg: `原因：零件 ${partId} 仅有 1 个独立可用视角，无法形成跨视角颜色印证。建议：从与现有视角不同的方向（${formatDirections(dirs)}）补拍至少 1 个独立整模视角；不自动修改模型或零件状态。`,
        partId,
        photoIds: uniquePhotoIds(usableObs),
        priority: 3,
        directions: dirs,
      });
    }
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  actions.sort((a, b) => a.priority - b.priority
    || cmp(a.code, b.code)
    || cmp(a.partId, b.partId)
    || cmp(a.photoIds.join(','), b.photoIds.join(','))
    || cmp(a.msg, b.msg));
  return actions;
}

// ───────────────────────────── main entry

/**
 * Fuse whole-model photo observations per known model instance.
 *
 * @param {object} model BrickKit model (read-only; `parts` with unique string ids)
 * @param {Array<object>} views A registration rows (without dense owners/ids) augmented
 *   with B `observations` arrays per view row
 * @returns {{ok:boolean,errors:object[],warnings:object[],stats:object,parts:object[],actions:object[]}}
 */
export function fusePartLocations(model, views) {
  const sink = createSink();
  const thresholds = FUSE_LOCATIONS_THRESHOLDS;
  const { parts: modelParts, byId: modelById } = normalizeModelParts(model, sink);
  const { rows: viewRows, inputCount: viewInputCount } = normalizeViews(views, sink);

  const partStates = modelParts.map((modelPart) => ({ model: modelPart, obs: [] }));
  const stateById = new Map(partStates.map((s) => [s.model.partId, s]));
  let ignoredObservations = 0;

  for (const row of viewRows) {
    for (const rawObs of row.rawObservations) {
      const normalized = normalizeObservation(rawObs, row, { byId: modelById }, sink);
      if (!normalized) {
        ignoredObservations += 1;
        continue;
      }
      const state = stateById.get(normalized.out.partId);
      if (!state) {
        ignoredObservations += 1;
        continue;
      }
      state.obs.push(normalized);
    }
  }

  const center = modelCenter(modelParts);
  const parts = [];
  const partSummaries = [];
  const statusCounts = { 'multi-view': 0, 'single-view': 0, unobserved: 0 };
  const colorCounts = { consistent: 0, mismatch: 0, conflict: 0, unknown: 0 };
  let totalObservations = 0;
  let usableObservations = 0;
  let blockedObservations = 0;
  const viewsWithUsableObservations = new Set();

  for (const state of partStates) {
    const fusion = state.model.ambiguous
      ? {
        status: 'unobserved',
        colorVerdict: 'unknown',
        independentViews: 0,
        observations: [],
        evidence: {
          observations: 0,
          usableObservations: 0,
          blockedObservations: 0,
          independentGroups: 0,
          consistentGroups: 0,
          mismatchGroups: 0,
          conflictGroups: 0,
          unknownGroups: 0,
        },
        oneOffMismatch: false,
        mismatchGroups: 0,
        consistentGroups: 0,
      }
      : fusePart(state, thresholds);
    const modelPart = state.model;
    const partOut = {
      partId: modelPart.partId,
      part: modelPart.part,
      at: modelPart.at ? [modelPart.at[0], modelPart.at[1], modelPart.at[2]] : null,
      rot: modelPart.rot,
      up: modelPart.up,
      inputStatus: modelPart.inputStatus,
      inputLocked: modelPart.inputLocked,
      status: fusion.status,
      colorVerdict: fusion.colorVerdict,
      independentViews: fusion.independentViews,
      observations: fusion.observations,
      evidence: fusion.evidence,
      identityAccepted: false,
    };
    parts.push(partOut);
    partSummaries.push({ partState: state, fusion, model: modelPart });
    statusCounts[fusion.status] += 1;
    colorCounts[fusion.colorVerdict] += 1;
    totalObservations += fusion.evidence.observations;
    usableObservations += fusion.evidence.usableObservations;
    blockedObservations += fusion.evidence.blockedObservations;
    for (const obs of fusion.observations) {
      if (!obs.usable) continue;
      const row = state.obs.find((o) => o.out === obs)?.row;
      if (row) viewsWithUsableObservations.add(row.index);
    }
  }

  const actions = buildActions(
    partSummaries.filter((s) => !s.model.ambiguous),
    viewRows,
    center,
    thresholds,
  );

  const shaCounts = new Map();
  for (const row of viewRows) {
    if (row.sha256 === null) continue;
    shaCounts.set(row.sha256, (shaCounts.get(row.sha256) || 0) + 1);
  }
  let duplicateShaViews = 0;
  for (const row of viewRows) {
    if (row.sha256 !== null && (shaCounts.get(row.sha256) || 0) > 1) duplicateShaViews += 1;
  }

  const stats = {
    parts: parts.length,
    views: viewInputCount,
    usableViews: viewRows.filter((r) => r.usable).length,
    viewsWithUsableObservations: viewsWithUsableObservations.size,
    observations: totalObservations,
    usableObservations,
    blockedObservations,
    ignoredObservations,
    multiView: statusCounts['multi-view'],
    singleView: statusCounts['single-view'],
    unobserved: statusCounts.unobserved,
    consistent: colorCounts.consistent,
    mismatch: colorCounts.mismatch,
    conflict: colorCounts.conflict,
    unknown: colorCounts.unknown,
    duplicateShaViews,
    errors: sink.errors.length,
    warnings: sink.warnings.length,
    thresholds: {
      minIndependentViews: thresholds.minIndependentViews,
      viewSameDirectionDeg: thresholds.viewSameDirectionDeg,
      colorConflictDeltaE: thresholds.colorConflictDeltaE,
      minOwnerPixels: thresholds.minOwnerPixels,
      requirePositiveCoverage: thresholds.requirePositiveCoverage,
    },
  };

  return {
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    stats,
    parts,
    actions,
  };
}
