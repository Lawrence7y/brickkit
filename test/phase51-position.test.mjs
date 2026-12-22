// Phase 51A: global position candidate generation.
// Deterministic, read-only, fail-closed. Real production builder, real
// connectors/snapPart, STRICT_OPTS validate and recompute; fixed baseline
// camera multi-view synthetic contexts (never a refit, never truth hints).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { partCenter } from '../src/core/geom/transforms.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  GLOBAL_POSITION_CANDIDATES_FORMAT,
  GLOBAL_POSITION_LIMITS,
  enumerateGlobalPositionCandidates,
} from '../src/core/repair/global-position-candidates.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const isObjRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const ALLOWED_CHANGE_KEYS = ['part', 'at', 'rot', 'up', 'snot', 'snap', 'rootAt'];
const FORBIDDEN_KEYS = [
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot',
  'frame', 'frames', 'registration', 'tmp', 'temp',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs',
];

/* ───────────── fixed-camera synthetic contexts (same shape as Phase 41) ───────────── */

function warpOwners(srcOwners, w, h, transform) {
  const out = new Int32Array(w * h).fill(-1);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) out[row + x] = srcOwners[sy * w + sx];
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

/**
 * Synthetic registered context: the baseline camera is computed once from
 * `baseline` (pad = REGISTER_PAD, exactly like production registration), the
 * photo mask is drawn from `photoModel` under that same fixed camera and
 * warped by a known similarity transform; registration.owners is the warped
 * baseline owners the module under test reproduces bit-for-bit. The module
 * never learns whether a view "knows the answer": support comes only from the
 * fixed-camera outline residual.
 */
function makeContext({
  baseline, photoModel, photoId, az = 0, el = 0, w = 96, h = 96,
  transform = { scale: 0.9, dx: 4.8, dy: 4.8, roll: 0 },
}) {
  const baselineFrame = createBaselineProjectionFrame(baseline, catalog, { az, el, w, h, pad: REGISTER_PAD });
  const baseRaster = projectVisibleOwnersWithFrame(baseline, catalog, baselineFrame, { allowExpand: false });
  const photoRaster = projectVisibleOwnersWithFrame(photoModel, catalog, baselineFrame, { allowExpand: true });
  const photoMask = new Uint8Array(w * h);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - photoRaster.offX;
      const ly = sy - photoRaster.offY;
      if (lx >= 0 && lx < photoRaster.rw && ly >= 0 && ly < photoRaster.rh
        && photoRaster.mask[ly * photoRaster.rw + lx]) {
        photoMask[row + x] = 1;
      }
      sxF += ux;
      syF += uy;
    }
  }
  const baseOwnersWarped = warpOwners(baseRaster.owners, w, h, transform);
  const sha = sha256(photoId);
  return {
    frame: {
      photoId, kind: 'exterior', sha256: sha, az, el, roll: 0, rollLocked: true, w, h,
      rgba: new Uint8Array(w * h * 4), mask: photoMask, degraded: false,
    },
    registration: {
      photoId, sha256: sha, kind: 'exterior', w, h, status: 'registered', reasons: [],
      pose: { az, el, roll: transform.roll }, iou: 0.85, initialIoU: 0.85,
      transform: { ...transform }, owners: baseOwnersWarped, ids: baseRaster.ids.slice(),
    },
  };
}

/* ───────────── fixtures (real builder + strict validate) ───────────── */

function strictOk(model) {
  const report = validate(clone(model), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `fixture not strict-valid: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
}

/** 8x4 plate deck with four 1x1 plates on studs 0..3 (the rest of the plate is free). */
function fourPlatesModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51-four-plates', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  for (const i of [0, 1, 2, 3]) b.add('3024', 1, { id: `p${i}`, on: 'deck', stud: i, step: 2 });
  return b.model();
}

/** The photo model: p1 has been moved to a free deck stud; the rest is unchanged. */
function fourPlatesPhotoModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51-four-plates-photo', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  for (const i of [0, 2, 3]) b.add('3024', 1, { id: `p${i}`, on: 'deck', stud: i, step: 2 });
  b.add('3024', 1, { id: 'p1', on: 'deck', stud: 5, step: 2 });
  return b.model();
}

/** 8x4 plate deck + one 1x2 brick on stud #8. */
function deckBrickModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51-deck-brick', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 's1', on: 'deck', stud: 8, step: 2 });
  return b.model();
}

/** 8x4 plate deck + 1x2 brick a + 1x1 plate b on top of a (a has a free stud). */
function chainModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51-chain', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'a', on: 'deck', stud: 8, step: 2 });
  b.add('3024', 1, { id: 'b', on: 'a', stud: 0, step: 3 });
  return b.model();
}

/** 8x4 plate deck + a 1x2 plate on top of a 1x2 brick: the plate can slide one stud. */
function slideModel() {
  const b = createBuilder({ catalog, meta: { name: 'p51-slide', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'a', on: 'deck', stud: 4, step: 2 });
  b.add('3023', 1, { id: 'p', on: 'a', stud: 1, step: 2 });
  return b.model();
}

/* ───────────── shared assertions ───────────── */

function assertHygiene(result) {
  assert.equal(result.format, GLOBAL_POSITION_CANDIDATES_FORMAT);
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
  assert.equal(typeof result.ok, 'boolean');
  assert.ok(Array.isArray(result.errors));
  assert.ok(Array.isArray(result.warnings));
  assert.equal(typeof result.truncated, 'boolean');
  assert.ok(['review-candidate', 'ambiguous', 'insufficient', 'keep'].includes(result.decision));
  assert.ok(Array.isArray(result.hypotheses));
  assert.ok(Array.isArray(result.rows));
  assert.equal(typeof result.stats, 'object');
  assert.ok(Array.isArray(result.limitations) && result.limitations.length > 0);
  for (const issue of [...result.errors]) {
    assert.equal(typeof issue.code, 'string');
    assert.equal(typeof issue.msg, 'string');
  }
  const walk = (value, depth = 0) => {
    if (depth > 14 || value === null || typeof value !== 'object') return;
    assert.ok(!ArrayBuffer.isView(value), 'result must not contain TypedArrays');
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      assert.ok(!FORBIDDEN_KEYS.includes(key), `forbidden sensitive field in result: ${key}`);
      walk(item, depth + 1);
    }
  };
  walk(result);
  const text = JSON.stringify(result);
  assert.ok(!text.includes('D:'), 'no absolute drive paths');
  assert.ok(!text.includes('catalog/parts'), 'no file paths');
  assert.ok(!text.includes('"rgba"'), 'no raw pixels');
}

function assertValidCandidate(result, baseline, catalogRef) {
  const baseById = new Map(baseline.parts.map((p) => [p.id, p]));
  const idsSeen = new Set();
  for (const h of result.hypotheses) {
    assert.equal(typeof h.id, 'string');
    assert.ok(h.id.length > 0 && !idsSeen.has(h.id), `unique deterministic id ${h.id}`);
    idsSeen.add(h.id);
    assert.ok(['translate', 'rotate', 'resnap'].includes(h.kind), `kind ${h.kind}`);
    assert.ok(Array.isArray(h.changes) && h.changes.length >= 1);
    assert.ok(h.changes.length <= GLOBAL_POSITION_LIMITS.maxChanges);
    assert.ok(Array.isArray(h.changedParts));
    assert.deepEqual(h.changedParts, h.changes.map((c) => c.partId));
    assert.ok(Array.isArray(h.connectionEdges) && h.connectionEdges.length > 0);
    assert.ok(h.positionDelta && isObjRecord(h.positionDelta.at));
    assert.ok(h.connectorEvidence && h.connectorEvidence.hasRealContact === true);
    assert.equal(h.replayable, true);

    for (const change of h.changes) {
      const before = baseById.get(change.partId);
      assert.ok(before, `change targets existing instance ${change.partId}`);
      const changed = Object.keys({ ...before, ...change.after })
        .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(change.after[k]));
      assert.ok(changed.length > 0, 'candidate is not a no-op');
      assert.ok(changed.every((k) => ALLOWED_CHANGE_KEYS.includes(k)), `only pose fields allowed, got ${changed.join(',')}`);
      // no fabricated metadata fields
      for (const key of Object.keys(change.after)) {
        assert.ok(Object.prototype.hasOwnProperty.call(before, key), `no new field ${key}`);
      }
      assert.ok(h.connectorEvidence.contactWitness.contacts.length > 0);
      for (const contact of h.connectorEvidence.contactWitness.contacts) {
        assert.ok(baseById.has(contact), `contact ${contact} is an existing instance`);
      }
      assert.ok(h.connectionEdges.every((e) => e.real === true && typeof e.a === 'string'
        && typeof e.b === 'string' && e.a !== e.b));
    }

    // replay the changes onto a clone and check strict validity
    const replay = clone(baseline);
    for (const change of h.changes) {
      const idx = replay.parts.findIndex((p) => p.id === change.partId);
      assert.ok(idx >= 0, `replay target ${change.partId} exists`);
      replay.parts[idx] = clone(change.after);
    }
    const report = validate(clone(replay), catalogRef, STRICT_OPTS);
    assert.equal(report.ok, true, `candidate ${h.id} must replay strict-valid: ${JSON.stringify(report.errors)}`);
  }
}

const hashOf = (value) => sha256(JSON.stringify(value));

/* ───────────── tests ───────────── */

test('P51A envelope: shell fields, no sensitive payload, no unique pick, deterministic, input frozen', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const photo = fourPlatesPhotoModel();
  strictOk(photo);
  const contexts = [
    makeContext({ baseline, photoModel: photo, photoId: 'front', az: 0 }),
    makeContext({ baseline, photoModel: photo, photoId: 'right', az: 90 }),
    makeContext({ baseline, photoModel: photo, photoId: 'back', az: 180 }),
  ];
  const modelHash = hashOf(baseline);
  const catalogHash = hashOf(catalog);
  const contextHash = sha256(JSON.stringify(contexts.map((c) => ({
    photoId: c.frame.photoId, sha: c.frame.sha256, mask: Array.from(c.frame.mask),
  }))));

  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assertHygiene(result);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.bestId, null, 'never a unique choice');
  assert.equal(result.stats.views.registered, 3);
  assert.equal(result.stats.views.usable, 3);
  assert.equal(result.stats.contexts, undefined);
  assert.equal(result.stats.evidence.groups, 3);
  assert.equal(result.stats.evidence.fromViews, true);
  assertValidCandidate(result, baseline, catalog);

  // deterministic + inputs frozen
  const repeat = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assert.equal(JSON.stringify(repeat), JSON.stringify(result), 'repeat run is byte-identical');
  assert.equal(hashOf(baseline), modelHash, 'model unchanged');
  assert.equal(hashOf(catalog), catalogHash, 'catalog unchanged');
  assert.equal(sha256(JSON.stringify(contexts.map((c) => ({
    photoId: c.frame.photoId, sha: c.frame.sha256, mask: Array.from(c.frame.mask),
  })))), contextHash, 'contexts unchanged');
});

test('P51A rejects malformed inputs fail-closed (model, catalog, options, contexts)', () => {
  const baseline = deckBrickModel();
  const rNullModel = enumerateGlobalPositionCandidates(null, catalog, undefined);
  assert.equal(rNullModel.ok, false);
  assert.ok(rNullModel.errors.some((e) => e.code === 'invalid-model'));
  assert.equal(rNullModel.hypotheses.length, 0);
  assert.equal(rNullModel.applied, 0);
  assert.equal(rNullModel.identityAccepted, false);

  const rNullCatalog = enumerateGlobalPositionCandidates(baseline, null, undefined);
  assert.equal(rNullCatalog.ok, false);
  assert.ok(rNullCatalog.errors.some((e) => e.code === 'invalid-catalog'));

  const rBadOpt = enumerateGlobalPositionCandidates(baseline, catalog, undefined, { maxCandidates: 0 });
  assert.equal(rBadOpt.ok, false);
  assert.ok(rBadOpt.errors.some((e) => e.code === 'invalid-max-candidates'));

  const rBadProbes = enumerateGlobalPositionCandidates(baseline, catalog, undefined, { maxProbes: -1 });
  assert.equal(rBadProbes.ok, false);

  // malformed context provenance fails closed (no candidate, no silent drop)
  const bad = enumerateGlobalPositionCandidates(baseline, catalog, [{ frame: null, registration: null }]);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
  assert.equal(bad.bestId, null);
  assert.equal(bad.hypotheses.length, 0);

  const notArray = enumerateGlobalPositionCandidates(baseline, catalog, 'not-an-array');
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some((e) => e.code === 'invalid-contexts'));

  // active field constraints cannot be independently verified for pose edits -> refused
  const fc = enumerateGlobalPositionCandidates(baseline, catalog, undefined, {
    fieldConstraints: { version: 1, fields: [] },
  });
  assert.equal(fc.ok, false);
  assert.ok(fc.errors.length > 0);
});

test('P51A covers translate, rotate and re-clutch on a real multi-view fixture', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const photo = fourPlatesPhotoModel();
  strictOk(photo);
  const contexts = [
    makeContext({ baseline, photoModel: photo, photoId: 'front', az: 0 }),
    makeContext({ baseline, photoModel: photo, photoId: 'right', az: 90 }),
    makeContext({ baseline, photoModel: photo, photoId: 'back', az: 180 }),
  ];
  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assertHygiene(result);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.bestId, null);
  assertValidCandidate(result, baseline, catalog);

  const kinds = new Set(result.hypotheses.map((h) => h.kind));
  assert.ok(kinds.has('translate'), `translate family missing: ${[...kinds]}`);
  assert.ok(kinds.has('rotate'), `rotate family missing: ${[...kinds]}`);
  // the 1x1 plate also enumerates same-position different-posture candidates
  const rotates = result.hypotheses.filter((h) => h.kind === 'rotate');
  assert.ok(rotates.length > 0, 'rotate candidates exist');
  for (const h of rotates) {
    const before = baseline.parts.find((p) => p.id === h.changes[0].partId);
    const after = h.changes[0].after;
    const a = partCenter(before, catalog.parts[before.part]);
    const b = partCenter(after, catalog.parts[after.part]);
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(a[i] - b[i]) < 1e-6, `rotate keeps centre axis ${i}`);
    assert.ok((before.rot ?? 0) !== (after.rot ?? 0) || (before.up || '+y') !== (after.up || '+y'));
    assert.equal(h.positionDelta.at.distanceStuds, 0, 'rotate has zero position delta');
  }
  // supported candidates are supported by >= 2 independent groups
  const supported = result.hypotheses.filter((h) => h.positionEvidence.tier === 'supported');
  assert.ok(supported.length > 0, 'at least one candidate is supported by 2+ independent groups');
  assert.ok(supported.every((h) => h.positionEvidence.views.groups.length >= 2));
  // never more than the hard default cap
  assert.ok(result.hypotheses.length <= GLOBAL_POSITION_LIMITS.maxCandidates);
  assert.equal(result.stats.probes.limit, GLOBAL_POSITION_LIMITS.maxProbes);
});

test('P51A re-clutch over real connectors appears for a brick + loose studs, including 1x2 brick positions', () => {
  const baseline = deckBrickModel();
  strictOk(baseline);
  const contexts = [makeContext({ baseline, photoModel: baseline, photoId: 'front', az: 0 })];
  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assertHygiene(result);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.bestId, null);
  assertValidCandidate(result, baseline, catalog);
  assert.ok(result.hypotheses.length > 0);
  const resnaps = result.hypotheses.filter((h) => h.kind === 'resnap' || h.kind === 'translate');
  assert.ok(resnaps.length > 0, `re-clutch candidates missing: ${[...new Set(result.hypotheses.map((h) => h.kind))]}`);
  for (const h of result.hypotheses) {
    assert.equal(h.changes[0].partId, 's1', 'only the loose brick is a candidate (the deck is the root snap parent)');
    assert.ok(h.connectorEvidence.contactWitness.contacts.includes('deck'), 'contact witness names the real deck');
  }
});

test('P51A translation candidates appear for a sliding part and stay really connected', () => {
  const baseline = slideModel();
  strictOk(baseline);
  const contexts = [makeContext({ baseline, photoModel: baseline, photoId: 'front', az: 0 })];
  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assertHygiene(result);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assertValidCandidate(result, baseline, catalog);
  const translates = result.hypotheses.filter((h) => h.kind === 'translate');
  assert.ok(translates.length > 0, `translate family missing: ${[...new Set(result.hypotheses.map((h) => h.kind))]}`);
  for (const h of translates) {
    assert.ok(h.positionDelta.at.distanceStuds > 0.99, 'translate really moved');
    assert.ok(h.connectorEvidence.contactWitness.count >= 1, 'still really connected');
  }
  // the re-clutched plate also gets resnap candidates on the brick's free stud
  assert.ok(result.hypotheses.some((h) => h.kind === 'resnap' || h.kind === 'translate'));
});

test('P51A duplicate directions and duplicate sha256 do not add votes', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const photo = fourPlatesPhotoModel();
  strictOk(photo);

  const front = makeContext({ baseline, photoModel: photo, photoId: 'front', az: 0 });
  const nearFront = makeContext({ baseline, photoModel: photo, photoId: 'front_near', az: 10 }); // <=20° collapses
  const dupSha = makeContext({ baseline, photoModel: photo, photoId: 'front_dup', az: 90 });
  dupSha.frame.sha256 = front.frame.sha256;
  dupSha.registration.sha256 = front.frame.sha256;
  const contexts = [front, nearFront, dupSha];
  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assertHygiene(result);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  // 3 registered views collapse to 1 independent group (near direction + duplicate sha)
  assert.equal(result.stats.views.registered, 3);
  assert.equal(result.stats.evidence.groups, 1);
  assert.equal(result.decision, 'insufficient', 'a single independent group can never give a unique review candidate');
  assert.equal(result.bestId, null);
  for (const h of result.hypotheses) {
    assert.ok((h.positionEvidence.views.groups || []).length <= 1);
    assert.notEqual(h.positionEvidence.tier, 'supported');
  }
});

test('P51A three independent groups support candidates but bestId stays null (ambiguous, never unique)', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const photo = fourPlatesPhotoModel();
  strictOk(photo);
  const contexts = [
    makeContext({ baseline, photoModel: photo, photoId: 'front', az: 0 }),
    makeContext({ baseline, photoModel: photo, photoId: 'right', az: 90 }),
    makeContext({ baseline, photoModel: photo, photoId: 'back', az: 180 }),
  ];
  const result = enumerateGlobalPositionCandidates(baseline, catalog, contexts);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.stats.evidence.groups, 3);
  const supported = result.hypotheses.filter((h) => h.positionEvidence.tier === 'supported');
  assert.ok(supported.length > 0, 'multi-group support is measured');
  assert.ok(supported.every((h) => h.positionEvidence.views.groups.length >= 2));
  assert.equal(result.bestId, null, 'the module never picks a unique answer');
  assert.equal(result.decision, 'ambiguous', 'several supported candidates remain');
  assert.ok(result.hypotheses.length > 1);
  // ids stay unique even when two candidates share a physical position
  const ids = result.hypotheses.map((h) => h.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('P51A locks: locked instance and locked parent are blocked, everything else still enumerates', () => {
  const base = deckBrickModel();
  strictOk(base);

  const locked = clone(base);
  locked.parts.find((p) => p.id === 's1').locked = true;
  assert.equal(validate(clone(locked), catalog, STRICT_OPTS).ok, true, 'locked fixture stays strict-valid');
  const r1 = enumerateGlobalPositionCandidates(locked, catalog, undefined);
  assertHygiene(r1);
  assert.equal(r1.ok, true, JSON.stringify(r1.errors));
  assert.equal(r1.hypotheses.length, 0, 'a locked instance yields no candidates');
  assert.equal(r1.stats.instances.locked, 1);
  assert.ok(r1.stats.reasons.includes('no-eligible-instances'));

  // locking the snap parent freezes the child's contact endpoints too
  const frozenParent = clone(base);
  frozenParent.parts.find((p) => p.id === 'deck').protected = true;
  const r2 = enumerateGlobalPositionCandidates(frozenParent, catalog, undefined);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.hypotheses.length, 0, 'frozen parent blocks child re-clutch');
  assert.equal(r2.stats.instances.locked, 1);
  assert.ok(r2.stats.instances.skipped >= 1);

  // a locked instance in a bigger model does not stop the others
  const many = fourPlatesModel();
  const oneLocked = clone(many);
  oneLocked.parts.find((p) => p.id === 'p0').locked = true;
  const r3 = enumerateGlobalPositionCandidates(oneLocked, catalog, undefined);
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
  assert.ok(r3.hypotheses.length > 0, 'other instances still enumerate');
  assert.ok(r3.hypotheses.every((h) => h.changes[0].partId !== 'p0'), 'the locked instance never changes');
});

test('P51A locks: protectedPartIds and user-confirmed observations block the instance', () => {
  const base = deckBrickModel();

  const prot = clone(base);
  prot.protectedPartIds = ['s1'];
  const r = enumerateGlobalPositionCandidates(prot, catalog, undefined);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.hypotheses.length, 0);
  assert.equal(r.bestId, null);

  const obs = { lockedFacts: [{ key: 'identity', authority: 'user-confirmed', partId: 's1' }] };
  const r2 = enumerateGlobalPositionCandidates(base, catalog, undefined, { observations: obs });
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.equal(r2.hypotheses.length, 0, 'user-confirmed observation locks the instance');
});

test('P51A budgets: maxCandidates truncates honestly, maxInstances limits scope, maxProbes caps generation', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const full = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(full.ok, true, JSON.stringify(full.errors));
  assert.equal(full.truncated, false, `a small fixture must not truncate: ${JSON.stringify(full.stats.reasons)}`);
  assert.ok(full.hypotheses.length > 3);

  const capped = enumerateGlobalPositionCandidates(baseline, catalog, undefined, { maxCandidates: 2 });
  assert.equal(capped.ok, true, JSON.stringify(capped.errors));
  assert.equal(capped.hypotheses.length, 2);
  assert.equal(capped.truncated, true);
  assert.ok(capped.stats.reasons.includes('candidate-budget-exhausted'));

  const oneInstance = enumerateGlobalPositionCandidates(baseline, catalog, undefined, { maxInstances: 1 });
  assert.equal(oneInstance.ok, true, JSON.stringify(oneInstance.errors));
  assert.ok(oneInstance.hypotheses.length > 0);
  assert.equal(oneInstance.truncated, true);
  assert.ok(oneInstance.stats.reasons.includes('instances-truncated'));
  assert.ok(oneInstance.hypotheses.every((h) => h.changes[0].partId === oneInstance.hypotheses[0].changes[0].partId));

  const tiny = enumerateGlobalPositionCandidates(baseline, catalog, undefined, { maxProbes: 3 });
  assert.equal(tiny.ok, true, JSON.stringify(tiny.errors));
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.stats.reasons.includes('probe-budget-exhausted'));
  assert.ok(tiny.stats.probes.generated <= 3 + 1, `probe budget respected: ${tiny.stats.probes.generated}`);
});

test('P51A every emitted candidate is strict-valid on replay and carries complete changed parts / edges / delta', () => {
  const baseline = chainModel();
  strictOk(baseline);
  const result = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.ok(result.hypotheses.length > 0);
  assertValidCandidate(result, baseline, catalog);
  assert.equal(validate(clone(baseline), catalog, STRICT_OPTS).ok, true, 'the replay never mutates the baseline');
});

test('P51A same position, different posture: rotation candidates keep the part centre and the shape family', () => {
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const result = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assertValidCandidate(result, baseline, catalog);
  const samePosition = result.hypotheses.filter((h) => h.positionDelta.at.distanceStuds === 0);
  assert.ok(samePosition.length > 0, 'same-position different-posture candidates exist');
  assert.ok(samePosition.some((h) => h.positionDelta.up.before !== h.positionDelta.up.after
    || h.positionDelta.rot.before !== h.positionDelta.rot.after));
  // a rotation never moves the part; a 1x1 part is rotation-symmetric, so the
  // honest posture coverage is proven on the 1x2 brick fixture below
  const symmetric = result.hypotheses.filter((h) => h.kind === 'rotate');
  assert.ok(symmetric.length > 0);
});

test('P51A asymmetric part: 1x2 brick rotations are enumerated in place on its real anchor', () => {
  const b = createBuilder({ catalog, meta: { name: 'p51-asym', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'a', on: 'deck', stud: 8, step: 2 });
  const baseline = b.model();
  strictOk(baseline);
  const result = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const rotates = result.hypotheses.filter((h) => h.kind === 'rotate');
  // A 1x2 brick's quarter-turn in place keeps the real stud anchor it declared.
  assert.ok(rotates.length >= 3, `a 1x2 brick has 3 non-identity in-place rotations, got ${rotates.length}`);
  assert.ok(rotates.every((h) => h.changes[0].partId === 'a'));
  for (const h of rotates) {
    assert.equal(h.positionDelta.at.distanceStuds, 0, 'rotate is in-place');
    assert.notEqual(h.positionDelta.rot.before, h.positionDelta.rot.after);
    assert.equal(h.changes[0].after.up, '+y');
    assert.equal(h.changes[0].after.rot, h.positionDelta.rot.after);
  }
  assertValidCandidate(result, baseline, catalog);
});

test('P51A wrong part re-clutched: same-footprint family alternatives are emitted with the real anchor', () => {
  const baseline = deckBrickModel();
  strictOk(baseline);
  const result = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assertValidCandidate(result, baseline, catalog);
  const alt = result.hypotheses.filter((h) => h.kind === 'resnap' && h.subkind && h.subkind.includes('alternative-part'));
  assert.ok(alt.length > 0, 'alternative-part family must be present');
  for (const h of alt) {
    const after = h.changes[0].after;
    assert.notEqual(after.part, '3004', 'the part number really changed within the family');
    assert.equal(h.positionDelta.identityPreserving, false);
    // every alternative is same footprint and a real family class
    const beforeDef = catalog.parts['3004'];
    const afterDef = catalog.parts[after.part];
    assert.ok(afterDef, `alternative ${after.part} must exist in catalog`);
    assert.deepEqual(afterDef.size, beforeDef.size, 'same footprint');
    // the real contact witness still names the deck
    assert.ok(h.connectorEvidence.contactWitness.contacts.includes('deck'));
  }
  // the same family candidate must stay strictly valid on replay (assertValidCandidate covered it)
});

test('P51A no snap evidence / no real contact candidates are blocked conservatively, never silently emitted', () => {
  // a freely placed part (no snap declaration) is blocked as no-snap-evidence
  const b = createBuilder({ catalog, meta: { name: 'p51-nosnap', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'a', on: 'deck', stud: 8, step: 2 });
  const base = b.model();
  // add a part with no snap field at all (resting on the plate, not declared)
  base.parts.push({ id: 'free', part: '3004', color: 1, at: [0, 4, 0], rot: 0, up: '+y', step: 3 });
  const report = validate(clone(base), catalog, STRICT_OPTS);
  // If the fixture is invalid we simply expect the enumeration to fail closed.
  if (!report.ok) {
    const r = enumerateGlobalPositionCandidates(base, catalog, undefined);
    assert.equal(r.ok, false, 'an invalid baseline fails closed');
    assert.equal(r.hypotheses.length, 0);
    return;
  }
  const r = enumerateGlobalPositionCandidates(base, catalog, undefined);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok(r.hypotheses.every((h) => h.changes[0].partId !== 'free'), 'snap-less instance is never a candidate');
  assert.ok(r.hypotheses.every((h) => h.connectorEvidence.contactWitness.contacts.length > 0));
});

test('P51A a candidate that would lose every real contact is not emitted (disconnected check)', () => {
  // the deck is locked as an instance -> makes the deck not eligible, but children can still move;
  // verify all emitted candidates have a real contact witness; the disconnected branches are blocked.
  const baseline = fourPlatesModel();
  strictOk(baseline);
  const result = enumerateGlobalPositionCandidates(baseline, catalog, undefined);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  for (const h of result.hypotheses) {
    assert.ok(h.connectorEvidence.hasRealContact === true);
    assert.ok(h.connectorEvidence.contactWitness.contacts.length > 0);
    assert.ok(h.connectionEdges.length > 0);
  }
});

test('P51A blocks are disclosed as compact rows (locked / no-snap-evidence / truncation), never silent', () => {
  // locked instance appears as a row
  const base = deckBrickModel();
  const locked = clone(base);
  locked.parts.find((p) => p.id === 's1').locked = true;
  const r = enumerateGlobalPositionCandidates(locked, catalog, undefined);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.ok(Array.isArray(r.rows));
  assert.ok(r.rows.some((row) => row.code === 'locked-instance' && row.partId === 's1'), JSON.stringify(r.rows));
  for (const row of r.rows) {
    assert.equal(typeof row.code, 'string');
    assert.equal(typeof row.msg, 'string');
  }

  // snap-less instance appears as a row (no-snap-evidence)
  const b = createBuilder({ catalog, meta: { name: 'p51-row-nosnap', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'a', on: 'deck', stud: 8, step: 2 });
  const m = b.model();
  // a plate resting exactly on top of a's free stud, with no snap declaration at all
  m.parts.push({ id: 'free', part: '3024', color: 1, at: [2, 4, 0], rot: 0, up: '+y', step: 3 });
  assert.equal(validate(clone(m), catalog, STRICT_OPTS).ok, true);
  const r2 = enumerateGlobalPositionCandidates(m, catalog, undefined);
  assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  assert.ok(r2.rows.some((row) => row.code === 'no-snap-evidence' && row.partId === 'free'), JSON.stringify(r2.rows));
  assert.ok(r2.hypotheses.every((h) => h.changes[0].partId !== 'free'));

  // budget truncation is a row too
  const r3 = enumerateGlobalPositionCandidates(fourPlatesModel(), catalog, undefined, { maxCandidates: 1 });
  assert.equal(r3.truncated, true);
  assert.ok(r3.rows.some((row) => row.code === 'candidate-budget-exhausted'), JSON.stringify(r3.rows));
  assert.ok(r3.rows.some((row) => Number.isInteger(row.omitted) && row.omitted > 0));
});
