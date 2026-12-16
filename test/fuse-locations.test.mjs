/**
 * Phase 35 C unit tests: fuse-locations.
 *
 * All inputs are synthetic and generated in memory. No drives, network or private
 * fixtures are read; outputs are deterministic and inputs are never mutated.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { fusePartLocations } from '../src/core/photos/fuse-locations.js';

const CJK = /[\u4e00-\u9fff]/;

function hash64(label) {
  return createHash('sha256').update(String(label)).digest('hex');
}

function modelPart(id, extra = {}) {
  return { id, part: '3001', color: 4, at: [0, 0, 0], step: 1, ...extra };
}

function viewRow(photoId, opts = {}) {
  const {
    az = 0, el = 0, roll = 0,
    sha256 = hash64(photoId),
    kind = 'exterior',
    status = 'registered',
    degraded,
    observations = [],
  } = opts;
  const row = {
    photoId,
    sha256,
    kind,
    w: 128,
    h: 128,
    status,
    reasons: [],
    pose: { az, el, roll },
    iou: 0.6,
    initialIoU: 0.4,
    transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    observations,
  };
  if (degraded !== undefined) row.degraded = degraded;
  return row;
}

function makeObs(view, partId, opts = {}, extra = {}) {
  const merged = { ...opts, ...extra };
  const {
    sha256 = view.sha256,
    pose = { ...view.pose },
    rectNorm = [0.2, 0.2, 0.3, 0.3],
    sampleRectNorm = [0.25, 0.25, 0.2, 0.2],
    ownerPixels = 50,
    samplePixels = 20,
    coverage = 0.5,
    colorVerdict = 'unknown',
    observedHex = null,
    deltaE = null,
    reasons = ['synthetic-observation'],
    identityAccepted = false,
  } = merged;
  return {
    partId,
    photoId: view.photoId,
    sha256,
    pose,
    rectNorm,
    sampleRectNorm,
    ownerPixels,
    samplePixels,
    coverage,
    colorVerdict,
    observedHex,
    deltaE,
    reasons,
    identityAccepted,
  };
}

function consistent(hex = '#CC0000', deltaE = 2) {
  return { colorVerdict: 'consistent', observedHex: hex, deltaE };
}

function mismatch(hex = '#FF0000', deltaE = 20) {
  return { colorVerdict: 'mismatch', observedHex: hex, deltaE };
}

function partOf(result, partId) {
  const row = result.parts.find((p) => p.partId === partId);
  assert.ok(row, `missing part ${partId}`);
  return row;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function directionVec(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function angleBetween(a, b) {
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

function assertActionShape(action) {
  assert.equal(typeof action.code, 'string');
  assert.ok(action.code.length > 0);
  assert.equal(typeof action.msg, 'string');
  assert.match(action.msg, CJK, 'action message must be actionable Chinese');
  assert.match(action.msg, /不自动修改模型/);
  assert.equal(typeof action.partId, 'string');
  assert.ok(Array.isArray(action.photoIds));
  assert.equal(new Set(action.photoIds).size, action.photoIds.length, 'photoIds must be deduplicated');
  assert.equal(typeof action.priority, 'number');
  assert.ok(Number.isInteger(action.priority) && action.priority > 0);
  assert.ok(Array.isArray(action.directions) && action.directions.length > 0);
  for (const dir of action.directions) {
    assert.ok(Number.isFinite(dir.az) && dir.az >= 0 && dir.az < 360);
    assert.ok(Number.isFinite(dir.el) && dir.el >= -90 && dir.el <= 90);
  }
  assert.match(action.msg, /az=\d+°\/el=-?\d+°/);
  assert.doesNotMatch(action.msg, /自动替换|应用修改|自动删除/);
}

test('C01 model duplicate ids and unknown observation references are rejected without phantom rows or credit', () => {
  const dupModel = {
    parts: [
      modelPart('p1', { at: [0, 0, 0] }),
      modelPart('p1', { at: [1, 0, 0] }),
    ],
  };
  const dupView = viewRow('a', { observations: [] });
  const dupObs = makeObs(dupView, 'p1', mismatch());
  dupView.observations.push(dupObs);
  const dupResult = fusePartLocations(dupModel, [dupView]);
  assert.equal(dupResult.ok, false);
  assert.ok(dupResult.errors.some((e) => e.code === 'part-id-duplicate' && e.partId === 'p1'));
  assert.equal(dupResult.parts.length, 1, 'duplicate model instance is not returned twice');
  assert.equal(dupResult.parts[0].status, 'unobserved');
  assert.equal(dupResult.parts[0].independentViews, 0);
  assert.deepEqual(dupResult.parts[0].observations, []);
  assert.equal(dupResult.actions.length, 0, 'ambiguous model ids get no advice claims');

  const model = { parts: [modelPart('p1')] };
  const goodView = viewRow('a', { observations: [] });
  const ghost = makeObs(goodView, 'ghost');
  const wrongPhoto = { ...makeObs(goodView, 'p1'), photoId: 'other' };
  goodView.observations.push(ghost, wrongPhoto);
  const unknownResult = fusePartLocations(model, [goodView]);
  assert.equal(unknownResult.ok, false);
  assert.ok(unknownResult.errors.some((e) => e.code === 'observation-part-unknown' && e.partId === 'ghost'));
  assert.ok(unknownResult.errors.some((e) => e.code === 'observation-photo-unknown'));
  assert.equal(partOf(unknownResult, 'p1').status, 'unobserved');
  assert.equal(unknownResult.stats.ignoredObservations, 2);

  const viewA = viewRow('dup', { observations: [] });
  const viewB = viewRow('dup', { observations: [] });
  const dupViewResult = fusePartLocations(model, [viewA, viewB]);
  assert.equal(dupViewResult.ok, false);
  assert.ok(dupViewResult.errors.some((e) => e.code === 'view-photo-id-duplicate' && e.photoId === 'dup'));
});

test('C02 every model instance appears once; pose, input status and lock facts stay separate from observation status; lookalikes never merge', () => {
  const model = {
    parts: [
      modelPart('p1', { part: '3001', color: 4, at: [0, 0, 0], rot: 90, up: '+z', status: 'confirmed', locked: true, lockedBy: 'user' }),
      modelPart('p2', { part: '3001', color: 4, at: [2, 0, 0], rot: 180, up: '+y', status: 'inferred' }),
      modelPart('p3', { part: '3001', color: 4, at: [4, 0, 0], status: 'uncertain' }),
    ],
  };
  const vA = viewRow('a', { az: 0, el: 0, observations: [] });
  const vB = viewRow('b', { az: 180, el: 0, observations: [] });
  vA.observations.push(makeObs(vA, 'p1', consistent('#CC0000', 2)));
  vB.observations.push(makeObs(vB, 'p1', consistent('#CE0000', 2)));
  const before = JSON.stringify(model);
  const result = fusePartLocations(model, [vA, vB]);
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(model), before, 'input model is untouched');
  assert.deepEqual(result.parts.map((p) => p.partId), ['p1', 'p2', 'p3']);

  const p1 = partOf(result, 'p1');
  assert.deepEqual(p1.at, [0, 0, 0]);
  assert.equal(p1.rot, 90);
  assert.equal(p1.up, '+z');
  assert.equal(p1.inputStatus, 'confirmed');
  assert.equal(p1.inputLocked, true);
  assert.equal(p1.status, 'multi-view');
  assert.notEqual(p1.status, p1.inputStatus);
  assert.equal(p1.colorVerdict, 'consistent');
  assert.equal(p1.identityAccepted, false);
  assert.ok(p1.observations.every((o) => o.identityAccepted === false));

  // Same part number and color as p1, but no observations of its own: must not inherit p1's evidence.
  const p2 = partOf(result, 'p2');
  assert.deepEqual(p2.at, [2, 0, 0]);
  assert.equal(p2.rot, 180);
  assert.equal(p2.up, '+y');
  assert.equal(p2.inputStatus, 'inferred');
  assert.equal(p2.inputLocked, false);
  assert.equal(p2.status, 'unobserved');
  assert.equal(p2.colorVerdict, 'unknown');
  assert.equal(p2.independentViews, 0);
  assert.deepEqual(p2.observations, []);

  const p3 = partOf(result, 'p3');
  assert.equal(p3.inputStatus, 'uncertain');
  assert.equal(p3.status, 'unobserved');
});

test('C03 duplicate SHA and near-coincident directions (wrap, roll-only, poles) never vote twice; opposing views do', () => {
  const model = { parts: [modelPart('p1')] };

  // Two photo ids with the same SHA at opposite declared directions still one physical photo.
  const sha = hash64('shared-photo');
  const dupA = viewRow('dupA', { az: 0, el: 0, sha256: sha, observations: [] });
  const dupB = viewRow('dupB', { az: 180, el: 0, sha256: sha, observations: [] });
  dupA.observations.push(makeObs(dupA, 'p1', mismatch('#FF0000', 20)));
  dupB.observations.push(makeObs(dupB, 'p1', mismatch('#FF0000', 20)));
  const dupResult = fusePartLocations(model, [dupA, dupB]);
  assert.equal(partOf(dupResult, 'p1').independentViews, 1);
  assert.equal(partOf(dupResult, 'p1').status, 'single-view');
  assert.equal(partOf(dupResult, 'p1').colorVerdict, 'unknown', 'same SHA cannot corroborate mismatch');
  assert.equal(partOf(dupResult, 'p1').evidence.independentGroups, 1);
  assert.equal(dupResult.stats.duplicateShaViews, 2);

  // Nearly same yaw across the 0/360 wrap (350 vs 10 deg = 20 deg) -> one direction group.
  const wrapA = viewRow('wrapA', { az: 350, el: 0, observations: [] });
  const wrapB = viewRow('wrapB', { az: 10, el: 0, observations: [] });
  wrapA.observations.push(makeObs(wrapA, 'p1', consistent('#CC0000', 2)));
  wrapB.observations.push(makeObs(wrapB, 'p1', consistent('#CC0000', 2)));
  const wrapResult = fusePartLocations(model, [wrapA, wrapB]);
  assert.equal(partOf(wrapResult, 'p1').independentViews, 1);
  assert.equal(partOf(wrapResult, 'p1').colorVerdict, 'unknown', 'near-same yaw cannot corroborate consistency');
  assert.equal(wrapResult.actions[0].code, 'single-view-corroboration-retake');

  // Roll-only variation on the same view direction is never independent.
  const rollA = viewRow('rollA', { az: 0, el: 0, roll: 0, observations: [] });
  const rollB = viewRow('rollB', { az: 0, el: 0, roll: 90, observations: [] });
  rollA.observations.push(makeObs(rollA, 'p1', mismatch('#FF0000', 20)));
  rollB.observations.push(makeObs(rollB, 'p1', mismatch('#FF0000', 20)));
  const rollResult = fusePartLocations(model, [rollA, rollB]);
  assert.equal(partOf(rollResult, 'p1').independentViews, 1);
  assert.equal(partOf(rollResult, 'p1').colorVerdict, 'unknown');
  assert.equal(rollResult.actions[0].code, 'single-view-mismatch-retake');

  // Exact pole: azimuth is meaningless at el=90; near-pole views also collapse together.
  const poleA = viewRow('poleA', { az: 0, el: 90, observations: [] });
  const poleB = viewRow('poleB', { az: 180, el: 90, observations: [] });
  poleA.observations.push(makeObs(poleA, 'p1', consistent('#CC0000', 2)));
  poleB.observations.push(makeObs(poleB, 'p1', consistent('#CC0000', 2)));
  const poleResult = fusePartLocations(model, [poleA, poleB]);
  assert.equal(partOf(poleResult, 'p1').independentViews, 1);
  assert.equal(partOf(poleResult, 'p1').colorVerdict, 'unknown');

  const nearPoleA = viewRow('nearPoleA', { az: 0, el: 88, observations: [] });
  const nearPoleB = viewRow('nearPoleB', { az: 180, el: 88, observations: [] });
  nearPoleA.observations.push(makeObs(nearPoleA, 'p1', mismatch('#FF0000', 20)));
  nearPoleB.observations.push(makeObs(nearPoleB, 'p1', mismatch('#FF0000', 20)));
  const nearPoleResult = fusePartLocations(model, [nearPoleA, nearPoleB]);
  assert.equal(partOf(nearPoleResult, 'p1').independentViews, 1);

  // True opposing views (180 deg apart) are independent.
  const oppA = viewRow('oppA', { az: 0, el: 0, observations: [] });
  const oppB = viewRow('oppB', { az: 180, el: 0, observations: [] });
  oppA.observations.push(makeObs(oppA, 'p1', mismatch('#FF0000', 20)));
  oppB.observations.push(makeObs(oppB, 'p1', mismatch('#FF0000', 20)));
  const oppResult = fusePartLocations(model, [oppA, oppB]);
  assert.equal(partOf(oppResult, 'p1').independentViews, 2);
  assert.equal(partOf(oppResult, 'p1').status, 'multi-view');
  assert.equal(partOf(oppResult, 'p1').colorVerdict, 'mismatch');
});

test('C04 corroboration thresholds separate one-off mismatch, repeated support and conflicting colors', () => {
  const model = { parts: [modelPart('p1')] };

  // One independent mismatch is only a retake signal, not a corroborated mismatch.
  const single = viewRow('single', { az: 0, el: 0, observations: [] });
  single.observations.push(makeObs(single, 'p1', mismatch('#FF0000', 20)));
  const singleResult = fusePartLocations(model, [single]);
  const singlePart = partOf(singleResult, 'p1');
  assert.equal(singlePart.status, 'single-view');
  assert.equal(singlePart.colorVerdict, 'unknown');
  assert.equal(singlePart.evidence.mismatchGroups, 1);
  assert.equal(singleResult.actions.length, 1);
  assert.equal(singleResult.actions[0].code, 'single-view-mismatch-retake');
  assertActionShape(singleResult.actions[0]);

  // Repeated independent mismatch with the same observed color is repeated support.
  const repViews = [0, 90, 180].map((az) => {
    const v = viewRow(`rep${az}`, { az, el: 0, observations: [] });
    v.observations.push(makeObs(v, 'p1', mismatch('#FF0000', 20)));
    return v;
  });
  const repResult = fusePartLocations(model, repViews);
  const repPart = partOf(repResult, 'p1');
  assert.equal(repPart.status, 'multi-view');
  assert.equal(repPart.colorVerdict, 'mismatch');
  assert.equal(repPart.evidence.mismatchGroups, 3);
  assert.equal(repResult.actions[0].code, 'corroborated-mismatch-review');
  assertActionShape(repResult.actions[0]);

  // Two independent mismatches with clearly different observed colors conflict.
  const diffA = viewRow('diffA', { az: 0, el: 0, observations: [] });
  const diffB = viewRow('diffB', { az: 180, el: 0, observations: [] });
  diffA.observations.push(makeObs(diffA, 'p1', mismatch('#FF0000', 20)));
  diffB.observations.push(makeObs(diffB, 'p1', mismatch('#0000FF', 20)));
  const diffResult = fusePartLocations(model, [diffA, diffB]);
  assert.equal(partOf(diffResult, 'p1').colorVerdict, 'conflict');
  assert.equal(partOf(diffResult, 'p1').evidence.mismatchGroups, 2);
  assert.equal(diffResult.actions[0].code, 'color-conflict-review');
  assertActionShape(diffResult.actions[0]);

  // Consistent + mismatch across independent views conflict.
  const mixA = viewRow('mixA', { az: 0, el: 0, observations: [] });
  const mixB = viewRow('mixB', { az: 180, el: 0, observations: [] });
  mixA.observations.push(makeObs(mixA, 'p1', consistent('#CC0000', 2)));
  mixB.observations.push(makeObs(mixB, 'p1', mismatch('#FF0000', 20)));
  const mixResult = fusePartLocations(model, [mixA, mixB]);
  assert.equal(partOf(mixResult, 'p1').colorVerdict, 'conflict');
  assert.equal(mixResult.actions[0].code, 'color-conflict-review');
  assert.deepEqual(mixResult.actions[0].photoIds, ['mixA', 'mixB']);

  // Same direction (near-coincident) with conflicting verdicts must not hide ambiguity even though it is one view.
  const sameDirA = viewRow('sameDirA', { az: 0, el: 0, observations: [] });
  const sameDirB = viewRow('sameDirB', { az: 5, el: 0, observations: [] });
  sameDirA.observations.push(makeObs(sameDirA, 'p1', consistent('#CC0000', 2)));
  sameDirB.observations.push(makeObs(sameDirB, 'p1', mismatch('#FF0000', 20)));
  const sameDirResult = fusePartLocations(model, [sameDirA, sameDirB]);
  assert.equal(partOf(sameDirResult, 'p1').independentViews, 1);
  assert.equal(partOf(sameDirResult, 'p1').colorVerdict, 'conflict');
  assert.equal(sameDirResult.actions[0].code, 'color-conflict-review');

  // Two independent consistent views corroborate consistency; one consistent plus one unknown does not.
  const consA = viewRow('consA', { az: 0, el: 0, observations: [] });
  const consB = viewRow('consB', { az: 180, el: 0, observations: [] });
  consA.observations.push(makeObs(consA, 'p1', consistent('#CC0000', 2)));
  consB.observations.push(makeObs(consB, 'p1', consistent('#CE0000', 2)));
  const consResult = fusePartLocations(model, [consA, consB]);
  assert.equal(partOf(consResult, 'p1').colorVerdict, 'consistent');
  assert.deepEqual(consResult.actions, [], 'corroborated consistency requires no retake signal');

  const unkA = viewRow('unkA', { az: 0, el: 0, observations: [] });
  const unkB = viewRow('unkB', { az: 180, el: 0, observations: [] });
  unkA.observations.push(makeObs(unkA, 'p1', consistent('#CC0000', 2)));
  unkB.observations.push(makeObs(unkB, 'p1')); // unknown verdict
  const unkResult = fusePartLocations(model, [unkA, unkB]);
  assert.equal(partOf(unkResult, 'p1').status, 'multi-view');
  assert.equal(partOf(unkResult, 'p1').colorVerdict, 'unknown');
  assert.deepEqual(unkResult.actions, []);
});

test('C05 uncertain, degraded, zero-foreground and invalid observations receive no credit', () => {
  const model = { parts: [modelPart('pu'), modelPart('pd'), modelPart('pz'), modelPart('pf')] };

  const uncertainView = viewRow('uncertain', { status: 'uncertain', observations: [] });
  uncertainView.observations.push(makeObs(uncertainView, 'pu', consistent('#CC0000', 2)));

  const degradedView = viewRow('degraded', { degraded: true, observations: [] });
  degradedView.observations.push(makeObs(degradedView, 'pd', mismatch('#FF0000', 20)));

  const zeroOwner = viewRow('zeroOwner', { observations: [] });
  zeroOwner.observations.push(makeObs(zeroOwner, 'pz', mismatch('#FF0000', 20), { ownerPixels: 0 }));
  const zeroCoverage = viewRow('zeroCoverage', { observations: [] });
  zeroCoverage.observations.push(makeObs(zeroCoverage, 'pz', consistent('#CC0000', 2), { coverage: 0 }));

  const emptySample = viewRow('emptySample', { observations: [] });
  emptySample.observations.push(makeObs(emptySample, 'pf', consistent('#CC0000', 2), { samplePixels: 0 }));

  // D shape: uncertain registration rows carry an explicit empty observations array.
  const uncertainEmpty = viewRow('uncertainEmpty', { status: 'uncertain', observations: [] });

  const result = fusePartLocations(model, [uncertainView, degradedView, zeroOwner, zeroCoverage, emptySample, uncertainEmpty]);
  assert.equal(result.ok, true);
  assert.equal(result.stats.views, 6);
  assert.equal(result.warnings.some((w) => w.photoId === 'uncertainEmpty'), false);
  assert.equal(result.errors.length, 0);
  for (const id of ['pu', 'pd', 'pz']) {
    const p = partOf(result, id);
    assert.equal(p.status, 'unobserved', `${id} must not get view credit`);
    assert.equal(p.independentViews, 0);
    assert.equal(p.colorVerdict, 'unknown');
    assert.ok(p.observations.length > 0);
    assert.ok(p.observations.every((o) => o.usable === false));
  }
  assert.ok(partOf(result, 'pu').observations[0].blockers.includes('view-uncertain'));
  assert.ok(partOf(result, 'pd').observations[0].blockers.includes('view-degraded'));
  assert.ok(partOf(result, 'pz').observations.every((o) => o.blockers.includes('zero-foreground')));
  assert.ok(result.warnings.some((w) => w.code === 'view-degraded'));

  // Location can still be usable while empty sample pixels deny the color claim.
  const pf = partOf(result, 'pf');
  assert.equal(pf.status, 'single-view');
  assert.equal(pf.independentViews, 1);
  assert.equal(pf.colorVerdict, 'unknown');
  assert.equal(pf.observations[0].usable, true);
  assert.equal(pf.observations[0].colorVerdict, 'unknown');
  assert.ok(result.warnings.some((w) => w.code === 'observation-color-sample-unsupported'));

  assert.ok(result.stats.blockedObservations >= 4);
  assert.ok(result.actions.every((a) => ['unobserved-retake', 'single-view-corroboration-retake'].includes(a.code)));
});

test('C06 corrupt pose, rectNorm, sample rect, hash, kind and status abstain; identity claims are ignored', () => {
  const model = {
    parts: [modelPart('p1'), modelPart('p2'), modelPart('p3'), modelPart('p4'), modelPart('p5')],
  };

  // Identity claim is ignored; single view still only single-view, never identity accepted.
  const idView = viewRow('idView', { observations: [] });
  idView.observations.push(makeObs(idView, 'p1', { ...consistent('#CC0000', 2), identityAccepted: true }));

  // Corrupt observation rectNorm -> abstained, no attachment/credit.
  const rectView = viewRow('rectView', { observations: [] });
  rectView.observations.push(makeObs(rectView, 'p2', mismatch('#FF0000', 20), { rectNorm: [0.9, 0.2, 0.3, 0.2] }));

  // Observation pose differs from registration pose -> abstained.
  const poseView = viewRow('poseView', { az: 0, el: 0, observations: [] });
  poseView.observations.push(makeObs(poseView, 'p3', mismatch('#FF0000', 20), { pose: { az: 90, el: 0, roll: 0 } }));

  // Observation hash differs from view hash -> abstained.
  const hashView = viewRow('hashView', { observations: [] });
  hashView.observations.push(makeObs(hashView, 'p4', mismatch('#FF0000', 20), { sha256: hash64('other') }));

  // sampleRect outside rectNorm: location usable, color claim downgraded to unknown.
  const sampleView = viewRow('sampleView', { observations: [] });
  sampleView.observations.push(makeObs(sampleView, 'p5', consistent('#CC0000', 2), { sampleRectNorm: [0.5, 0.5, 0.2, 0.2] }));

  // Invalid view kind/status/pose/hash all abstain without throwing.
  const badKind = viewRow('badKind', { kind: 'detail', observations: [] });
  badKind.observations.push(makeObs(badKind, 'p1', mismatch('#FF0000', 20)));
  const badStatus = viewRow('badStatus', { status: 'weird', observations: [] });
  badStatus.observations.push(makeObs(badStatus, 'p1', mismatch('#FF0000', 20)));
  const badPose = viewRow('badPose', { el: 200, observations: [] });
  badPose.observations.push(makeObs(badPose, 'p1', mismatch('#FF0000', 20), { pose: { az: 0, el: 0, roll: 0 } }));
  const badSha = viewRow('badSha', { sha256: hash64('upper').toUpperCase(), observations: [] });
  badSha.observations.push(makeObs(badSha, 'p1', mismatch('#FF0000', 20)));

  const views = [idView, rectView, poseView, hashView, sampleView, badKind, badStatus, badPose, badSha];
  const before = JSON.stringify(views);
  const result = fusePartLocations(model, views);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(JSON.stringify(views), before, 'inputs are not mutated');

  const p1 = partOf(result, 'p1');
  assert.equal(p1.status, 'single-view');
  assert.equal(p1.independentViews, 1, 'corrupt views do not add independent views');
  assert.equal(p1.colorVerdict, 'unknown');
  assert.ok(p1.observations.every((o) => o.identityAccepted === false));
  assert.ok(result.warnings.some((w) => w.code === 'observation-identity-claim-ignored' && w.partId === 'p1'));

  for (const id of ['p2', 'p3', 'p4']) {
    const p = partOf(result, id);
    assert.equal(p.status, 'unobserved');
    assert.equal(p.independentViews, 0);
    assert.deepEqual(p.observations, []);
  }
  const p5 = partOf(result, 'p5');
  assert.equal(p5.status, 'single-view');
  assert.equal(p5.colorVerdict, 'unknown');
  assert.equal(p5.observations[0].usable, true);
  assert.equal(p5.observations[0].colorVerdict, 'unknown');

  const warningCodes = new Set(result.warnings.map((w) => w.code));
  for (const code of [
    'view-kind-unsupported',
    'view-status-invalid',
    'view-pose-invalid',
    'view-sha256-invalid',
    'observation-rect-invalid',
    'observation-pose-mismatch',
    'observation-sha256-mismatch',
    'observation-sample-rect-outside',
  ]) {
    assert.ok(warningCodes.has(code), `missing warning ${code}`);
  }
  assert.ok(result.stats.ignoredObservations >= 3);
});

test('C07 one-off mismatches never corroborate across same-number instances; missing data gets meaningful directions', () => {
  const model = {
    parts: [
      modelPart('p1', { part: '3001', color: 4, at: [0, 0, 0] }),
      modelPart('p2', { part: '3001', color: 4, at: [0, 0, 0] }),
      modelPart('pEast', { part: '3002', color: 1, at: [4, 0, 0] }),
      modelPart('pFront', { part: '3003', color: 1, at: [0, 0, 4] }),
    ],
  };
  const a = viewRow('a', { az: 0, el: 0, observations: [] });
  const b = viewRow('b', { az: 180, el: 0, observations: [] });
  a.observations.push(makeObs(a, 'p1', mismatch('#FF0000', 20)));
  b.observations.push(makeObs(b, 'p2', mismatch('#FF0000', 20)));

  const result = fusePartLocations(model, [a, b]);
  const p1 = partOf(result, 'p1');
  const p2 = partOf(result, 'p2');
  assert.equal(p1.status, 'single-view');
  assert.equal(p2.status, 'single-view');
  assert.equal(p1.colorVerdict, 'unknown');
  assert.equal(p2.colorVerdict, 'unknown', 'two same-number instances must not corroborate each other');
  assert.equal(result.parts.filter((p) => p.status === 'multi-view').length, 0);

  const pEast = partOf(result, 'pEast');
  const pFront = partOf(result, 'pFront');
  assert.equal(pEast.status, 'unobserved');
  assert.equal(pFront.status, 'unobserved');
  const eastAction = result.actions.find((x) => x.partId === 'pEast');
  const frontAction = result.actions.find((x) => x.partId === 'pFront');
  assert.ok(eastAction && frontAction);
  assert.equal(eastAction.code, 'unobserved-retake');
  assert.equal(frontAction.code, 'unobserved-retake');
  assertActionShape(eastAction);
  assertActionShape(frontAction);

  // Model coordinates place +x part toward az~90 and +z part toward az~0 (hypothesis directions, not claims).
  const eastPrimary = eastAction.directions[0];
  const frontPrimary = frontAction.directions[0];
  assert.ok(Math.abs(angleBetween(directionVec(eastPrimary.az, eastPrimary.el), directionVec(90, 0))) <= 45 + 1e-6);
  assert.ok(Math.abs(angleBetween(directionVec(frontPrimary.az, frontPrimary.el), directionVec(0, 0))) <= 45 + 1e-6);
  assert.notDeepEqual(eastAction.directions.map((d) => `${d.az}/${d.el}`), frontAction.directions.map((d) => `${d.az}/${d.el}`));

  // Retake directions must be independent from existing usable view directions.
  const single = result.actions.find((x) => x.partId === 'p1');
  assert.equal(single.code, 'single-view-mismatch-retake');
  const existingVec = directionVec(0, 0);
  for (const dir of single.directions) {
    assert.ok(angleBetween(directionVec(dir.az, dir.el), existingVec) >= 20, 'one-off mismatch retake must suggest a different angle');
  }
  assert.ok(single.photoIds.includes('a'));
  assert.equal(new Set(single.photoIds).size, single.photoIds.length);

  // No duplicate/redundant action rows and deterministic priority ordering.
  assert.equal(result.actions.length, 4);
  const keys = result.actions.map((x) => `${x.partId}:${x.code}`);
  assert.equal(new Set(keys).size, keys.length);
  for (let i = 1; i < result.actions.length; i++) {
    const prev = result.actions[i - 1];
    const cur = result.actions[i];
    assert.ok(prev.priority <= cur.priority, 'actions sorted by priority');
  }
});

test('C08 output is deterministic, inputs stay immutable, and no private/volatile data leaks', () => {
  const model = {
    parts: [
      modelPart('p1', { at: [0, 0, 0], status: 'confirmed' }),
      modelPart('p2', { at: [2, 1, 0], rot: 180, up: '+z' }),
      modelPart('p3', { at: [0, 3, 2], status: 'uncertain' }),
    ],
  };
  const v1 = viewRow('v1', { az: 0, el: 15, observations: [] });
  const v2 = viewRow('v2', { az: 170, el: 25, roll: 90, observations: [] });
  const v3 = viewRow('v3', { status: 'uncertain', observations: [] });
  v1.observations.push(makeObs(v1, 'p1', mismatch('#FF0000', 20)), makeObs(v1, 'p2', consistent('#00AA00', 3)));
  v2.observations.push(makeObs(v2, 'p1', mismatch('#FF0000', 20)), makeObs(v2, 'p3', mismatch('#00AA00', 18)));
  v3.observations.push(makeObs(v3, 'p2', mismatch('#FF0000', 20)));

  const views = [v1, v2, v3];
  const snapshot = JSON.stringify({ model, views });
  deepFreeze(model);
  deepFreeze(views);
  const first = fusePartLocations(model, views);
  const second = fusePartLocations(model, views);
  assert.equal(JSON.stringify({ model, views }), snapshot, 'frozen inputs unchanged');
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  // JSON-safe round trip: no undefined/NaN/Infinity/Date/Map leaks.
  const roundTrip = JSON.parse(JSON.stringify(first));
  assert.deepEqual(roundTrip, first);
  assert.equal(typeof first.stats.duplicateShaViews, 'number');

  const p1 = partOf(first, 'p1');
  assert.equal(p1.status, 'multi-view');
  assert.equal(p1.colorVerdict, 'mismatch');
  assert.equal(p1.inputStatus, 'confirmed');
  const p2 = partOf(first, 'p2');
  assert.equal(p2.status, 'single-view');
  assert.equal(p2.colorVerdict, 'unknown');
  assert.equal(p2.observations.length, 2);
  assert.equal(p2.observations[0].usable, true);
  assert.equal(p2.observations[1].usable, false);
  assert.ok(p2.observations[1].blockers.includes('view-uncertain'));
  assert.equal(p2.observations[0].partId, 'p2');
  assert.equal(p2.observations[0].photoId, 'v1');
  assert.equal(p2.observations[0].sha256, v1.sha256);
  assert.equal(p2.observations[1].photoId, 'v3');
  const p3 = partOf(first, 'p3');
  assert.equal(p3.status, 'single-view');
  assert.equal(p3.colorVerdict, 'unknown');
  assert.equal(p3.inputStatus, 'uncertain');
  assert.equal(first.stats.parts, 3);
  assert.equal(first.stats.multiView, 1);
  assert.equal(first.stats.singleView, 2);
  assert.equal(first.stats.unobserved, 0);
  assert.equal(first.stats.mismatch, 1);
  assert.equal(first.stats.consistent, 0);
  assert.equal(first.stats.unknown, 2);
  assert.equal(first.stats.observations, 5);
  assert.equal(first.stats.usableObservations, 4);
  assert.equal(first.stats.blockedObservations, 1);
  assert.equal(first.stats.thresholds.minIndependentViews, 2);
  assert.equal(first.stats.thresholds.viewSameDirectionDeg, 20);
  assert.equal(first.stats.thresholds.colorConflictDeltaE, 16);
  assert.equal(first.stats.thresholds.requirePositiveCoverage, true);

  for (const action of first.actions) assertActionShape(action);
  assert.doesNotMatch(JSON.stringify(first), /[A-Za-z]:\\\\|\/home\/|\/Users\//);
});
