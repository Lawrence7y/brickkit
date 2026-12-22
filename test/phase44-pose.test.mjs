// Phase 44 A: geometry-driven frozen-anchor compatibility and bounded pose
// coverage for part hypotheses. Uses the production catalog, builder, real
// connector solver and strict physical solver. Read-only, deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, recompute, validate } from '../src/core/core.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { solvePartHypotheses } from '../src/core/repair/part-hypotheses.js';
import {
  CANDIDATE_LIMITS,
  PART_HYPOTHESIS_CANDIDATES_FORMAT,
  candidatePartNumbers,
  collectHypothesisLocks,
  effectivePoseState,
  generateTargetOptions,
  hypothesisGeometrySupported,
  physicalPoseStateKey,
  stableValueKey,
} from '../src/core/repair/part-hypotheses-candidates.js';
import {
  anchorPairEvidence,
  footprintSignature,
  frozenAnchorCompatible,
  frozenAnchorsPreserved,
  parentAnchorKeys,
  snapAnchorFields,
} from '../src/core/repair/part-hypotheses-anchors.js';
import {
  LOCK_SOURCE,
  isPureSnapDependencyLock,
  lockSourcesOf,
  recordLockSource,
} from '../src/core/repair/part-hypotheses-locks.js';
import { getDef } from '../src/core/repair/group-geometry.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const deckDef = () => getDef(catalog, '3035');
const poseOf = (part) => ({
  part: part?.part,
  at: part?.at,
  rot: part?.rot ?? 0,
  up: part?.up ?? '+y',
  snot: part?.snot ?? 0,
  snap: part?.snap ?? null,
});
const samePose = (a, b) => stableValueKey(poseOf(a)) === stableValueKey(poseOf(b));

/** Replica of the Phase 43 slope fixture: deck + two rails + two candidate posts. */
function slopeModel({ deckAt = [0, 0, 0], deckRot = 0, stud = 24, postRot } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'phase44-pose', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: deckAt, rot: deckRot, step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add('3004', 4, {
    id: 'postB', on: 'deck', stud, step: 2,
    ...(postRot === undefined ? {} : { rot: postRot }),
  });
  const model = b.model();
  assert.equal(validate(model, catalog, STRICT_OPTS).ok, true, 'phase44 baseline must be valid');
  return model;
}

/** Recompute the hidden truth exactly like the benchmark's truthFromBaseline. */
function truthFor(model, targetId, partNo) {
  const truth = clone(model);
  truth.parts.find((p) => p.id === targetId).part = partNo;
  recompute(truth, catalog);
  assert.equal(validate(truth, catalog, STRICT_OPTS).ok, true, 'truth fixture must be valid');
  return truth;
}

async function reviewFor(model) {
  const review = await runPartReview(model, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(review.ok, true);
  assert.deepEqual(review.errors, []);
  return review;
}

function generationFor(model, targetId, alternatives, locks = new Map()) {
  const target = model.parts.find((p) => p.id === targetId);
  const baseDef = getDef(catalog, target.part);
  const blocked = [];
  const pool = [];
  const options = generateTargetOptions({
    model, catalog, target, baseDef,
    explicitAlternatives: alternatives,
    targetParentId: null,
    optionsByTarget: new Map(),
    blocked,
    locks,
    collectPool: pool,
  });
  return { target, baseDef, blocked, pool, options };
}

test('Phase 43 slope fixture: protected deck keeps the truth 3039 full pose as a candidate', async () => {
  const model = slopeModel();
  const truth = truthFor(model, 'postB', '3039');
  const truthPost = truth.parts.find((p) => p.id === 'postB');
  const review = await reviewFor(model);
  const deckRow = review.parts.find((row) => row.partId === 'deck');
  assert.equal(deckRow.effectiveLocked, true, 'real review protects the shared base');
  const locks = collectHypothesisLocks(model, review, undefined).locked;
  assert.equal(locks.has('deck'), true, 'dependency-protected parent stays locked');

  const snapshot = JSON.stringify(model);
  const first = generationFor(model, 'postB', ['3004', '3039', '3023'], locks);
  const second = generationFor(model, 'postB', ['3004', '3039', '3023'], locks);
  assert.equal(JSON.stringify(model), snapshot, 'candidate generation must not mutate the model');
  assert.deepEqual(first.options, second.options, 'candidate generation must be deterministic');
  assert.deepEqual(first.blocked, second.blocked, 'blocked diagnostics must be deterministic');

  assert.ok(first.options.length <= CANDIDATE_LIMITS.maxOptionsPerTarget,
    'selection stays within the bounded per-target quota');
  assert.ok(first.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'),
    'options that would remove/redirect a frozen anchor are still disclosed as prefiltered');

  const truthOption = first.options.find((o) => o.partNo === '3039' && samePose(o.after, truthPost));
  assert.ok(truthOption, 'the truth 3039 with at/rot/up/snap must enter the candidate options');
  assert.equal(truthOption.source, 'explicit');

  const target = first.target;
  const deck = model.parts.find((p) => p.id === 'deck');
  const baselineAnchors = parentAnchorKeys(target, first.baseDef, deck, deckDef());
  const truthAnchors = parentAnchorKeys(truthOption.after, getDef(catalog, '3039'), deck, deckDef());
  assert.equal(frozenAnchorsPreserved(baselineAnchors, truthAnchors), true,
    'every baseline parent endpoint must remain matched by the wider candidate footprint');
  assert.ok(truthAnchors.length > baselineAnchors.length,
    'the wider footprint naturally adds real parent contacts; this is the geometry-driven change');
  assert.deepEqual(snapAnchorFields(truthOption.after.snap), snapAnchorFields(target.snap),
    'the declared frozen snap anchor itself is preserved');

  for (const option of first.options) {
    if (option.key === 'baseline') continue;
    const parent = model.parts.find((p) => p.id === option.after.snap?.on) || null;
    const parentDef = parent && getDef(catalog, parent.part);
    if (parent && parentDef && locks.has(parent.id)) {
      const before = parentAnchorKeys(target, first.baseDef, parent, parentDef);
      const after = parentAnchorKeys(option.after, getDef(catalog, option.partNo), parent, parentDef);
      assert.equal(frozenAnchorsPreserved(before, after), true,
        `option ${option.partNo} at ${JSON.stringify(option.after.at)} must keep frozen anchors`);
      assert.deepEqual(snapAnchorFields(option.after.snap), snapAnchorFields(target.snap),
        `option ${option.partNo} must keep the frozen declared anchor`);
    }
  }

  const solved = solvePartHypotheses(model, catalog, {
    partIds: ['postB'],
    alternatives: { postB: ['3004', '3039', '3023'] },
    review,
    maxTrials: 24,
  });
  assert.equal(solved.ok, true);
  assert.equal(solved.applied, 0);
  assert.equal(solved.identityAccepted, false);
  assert.equal(solved.stats.truncated, false);
  const feasibleTruth = solved.hypotheses.find((h) => h.changes.length === 1
    && h.changes[0].partId === 'postB'
    && h.changes[0].after.part === '3039'
    && samePose(h.changes[0].after, truthPost));
  assert.ok(feasibleTruth, 'truth full pose (part, at, rot, up, snap) must be a physically feasible hypothesis');
  assert.equal(JSON.stringify(model), snapshot, 'solving must not mutate the model');
});

test('Generalized counterexample: different coordinates and orientation still expose the truth pose', async () => {
  // Different deck position/rotation, different anchor stud, and a rotated post.
  const model = slopeModel({ deckAt: [2, 0, 1], deckRot: 90, stud: 24, postRot: 180 });
  const truth = truthFor(model, 'postB', '3039');
  const truthPost = truth.parts.find((p) => p.id === 'postB');
  const baselinePost = model.parts.find((p) => p.id === 'postB');
  assert.notDeepEqual(truthPost.at, baselinePost.at,
    'wider footprint at the same snap anchor occupies a different coordinate');
  assert.equal(truthPost.rot, 180, 'generalized fixture uses a non-zero orientation');

  const review = await reviewFor(model);
  const locks = collectHypothesisLocks(model, review, undefined).locked;
  assert.equal(locks.has('deck'), true);
  const generated = generationFor(model, 'postB', ['3004', '3039', '3023'], locks);
  const truthOption = generated.options.find((o) => o.partNo === '3039' && samePose(o.after, truthPost));
  assert.ok(truthOption, 'generalized truth pose must be generated without hard-coded coordinates');
  assert.equal(truthOption.after.up, truthPost.up ?? '+y');
  assert.deepEqual(truthOption.after.snap, truthPost.snap);

  const solved = solvePartHypotheses(model, catalog, {
    partIds: ['postB'],
    alternatives: { postB: ['3004', '3039', '3023'] },
    review,
    maxTrials: 24,
  });
  assert.equal(solved.ok, true);
  const hit = solved.hypotheses.find((h) => h.changes[0].after.part === '3039'
    && samePose(h.changes[0].after, truthPost));
  assert.ok(hit, 'generalized full pose must be feasible, not merely the part number');
});

test('Same part number coverage: bounded, deterministic orientations, anchors and boundary contacts', () => {
  const model = slopeModel();
  const target = model.parts.find((p) => p.id === 'postB');
  const baseDef = getDef(catalog, target.part);
  const deck = model.parts.find((p) => p.id === 'deck');
  const deckConn = partConnectors(deck, deckDef());
  const studPos = (index) => deckConn.studs.find((s) => s.index === index)?.pos;
  const xs = deckConn.studs.map((s) => s.pos[0]);
  const zs = deckConn.studs.map((s) => s.pos[2]);
  const boundary = (index) => {
    const pos = studPos(index);
    if (!pos) return false;
    return pos[0] === Math.min(...xs) || pos[0] === Math.max(...xs)
      || pos[2] === Math.min(...zs) || pos[2] === Math.max(...zs);
  };

  const snapshot = JSON.stringify(model);
  const a = generationFor(model, 'postB', ['3039'], new Map());
  const b = generationFor(model, 'postB', ['3039'], new Map());
  assert.equal(JSON.stringify(model), snapshot, 'unlocked generation must stay read-only');
  assert.deepEqual(a.options, b.options, 'unlocked generation stays deterministic');
  assert.ok(a.options.length <= CANDIDATE_LIMITS.maxOptionsPerTarget, 'selected options stay bounded');
  const designCount = candidatePartNumbers(catalog, target, baseDef, ['3039'], null, CANDIDATE_LIMITS).length;
  const rawBound = designCount * (1 + 2 * CANDIDATE_LIMITS.maxParentAnchors * CANDIDATE_LIMITS.maxPosesPerDesign);
  assert.ok(a.pool.length <= rawBound, 'enumeration is bounded by the declared generation limits');
  assert.ok(a.pool.length > a.options.length, 'raw geometry pool is bounded by limits; selection trims it');
  const tightBlocked = [];
  const tightOptions = generateTargetOptions({
    model, catalog, target, baseDef, explicitAlternatives: ['3039'], targetParentId: null,
    optionsByTarget: new Map(), blocked: tightBlocked, locks: new Map(),
    limits: { ...CANDIDATE_LIMITS, maxOptionsPerTarget: 3 },
  });
  assert.ok(tightOptions.length <= 3, 'tight per-target cap is honored');
  assert.ok(tightBlocked.some((b) => b.code === 'candidate-options-truncated' && b.omitted > 0),
    'clipped branches are disclosed as an honest truncation diagnostic');
  assert.equal(tightOptions[0].key, 'baseline', 'baseline option stays available under truncation');

  const selected3039 = a.options.filter((o) => o.partNo === '3039');
  assert.ok(selected3039.length >= 2, 'same candidate part number must cover more than one pose');
  const rots = new Set(selected3039.map((o) => o.after.rot ?? 0));
  const studs = new Set(selected3039.map((o) => o.after.snap?.stud));
  const ats = new Set(selected3039.map((o) => JSON.stringify(o.after.at)));
  assert.ok(rots.size >= 2, 'same part number must cover different orientations');
  assert.ok(studs.size >= 2, 'same part number must cover different parent anchors');
  assert.ok(ats.size >= 2, 'same part number must cover different shifted positions');
  assert.ok(selected3039.some((o) => boundary(o.after.snap?.stud)),
    'selected coverage includes a parent boundary anchor, not only interior studs');
  for (const option of selected3039) {
    assert.equal(option.partNo, '3039');
    assert.ok(Array.isArray(option.after.at) && option.after.at.every(Number.isFinite));
    assert.ok(['+y', ...['+x', '-x', '+z', '-z', '-y']].includes(option.after.up ?? '+y'));
    assert.ok(option.after.snap && typeof option.after.snap.on === 'string');
  }
});

test('Locks stay fail-closed: locked targets and lost parent anchors are still rejected', async () => {
  const model = slopeModel();
  const review = await reviewFor(model);
  const target = model.parts.find((p) => p.id === 'postB');
  const baseDef = getDef(catalog, target.part);
  const deck = model.parts.find((p) => p.id === 'deck');
  const locks = collectHypothesisLocks(model, review, undefined).locked;

  // A wider candidate no longer fits a narrower baseline footprint: losing any
  // baseline parent endpoint must remain a hard frozen-anchor rejection.
  const wide = slopeModel();
  const widePost = wide.parts.find((p) => p.id === 'postB');
  widePost.part = '3039';
  recompute(wide, catalog);
  assert.equal(validate(wide, catalog, STRICT_OPTS).ok, true);
  const wideBaseDef = getDef(catalog, widePost.part);
  const wideDeck = wide.parts.find((p) => p.id === 'deck');
  const wideReview = await reviewFor(wide);
  const wideLocks = collectHypothesisLocks(wide, wideReview, undefined).locked;
  assert.equal(isPureSnapDependencyLock(wideLocks, 'deck'), true,
    'wide fixture still has pure structured snap-dependency lock');
  const wideBlocked = [];
  const wideOptions = generateTargetOptions({
    model: wide, catalog, target: widePost, baseDef: wideBaseDef,
    explicitAlternatives: ['3004'],
    targetParentId: null, optionsByTarget: new Map(), blocked: wideBlocked,
    locks: wideLocks,
  });
  const dropped = wideOptions.find((o) => o.partNo === '3004');
  assert.equal(dropped, undefined, 'dropping a baseline parent anchor must not be emitted');
  assert.ok(wideBlocked.some((b) => b.code === 'frozen-anchor-prefiltered'));
  const wideBaselineAnchors = parentAnchorKeys(widePost, wideBaseDef, wideDeck, deckDef());
  const narrowedModel = clone(wide);
  narrowedModel.parts.find((p) => p.id === 'postB').part = '3004';
  recompute(narrowedModel, catalog);
  const narrowedAnchors = parentAnchorKeys(
    narrowedModel.parts.find((p) => p.id === 'postB'), getDef(catalog, '3004'), wideDeck, deckDef()
  );
  assert.equal(frozenAnchorsPreserved(wideBaselineAnchors, narrowedAnchors), false,
    'narrowing the footprint removes real parent anchors');

  // Locked target authorization is unchanged: no trial swap is even generated.
  const lockedReview = clone(review);
  const row = lockedReview.parts.find((r) => r.partId === 'postB');
  row.locked = true;
  row.effectiveLocked = true;
  row.lockReason = 'phase44 lock';
  const locked = solvePartHypotheses(model, catalog, {
    partIds: ['postB'],
    alternatives: { postB: ['3039'] },
    review: lockedReview,
    maxTrials: 24,
  });
  assert.equal(locked.ok, true);
  assert.equal(locked.stats.evaluated, 0);
  assert.equal(locked.hypotheses.length, 0);
  assert.ok(locked.blocked.some((b) => b.code === 'target-locked' && b.partId === 'postB'));

  // Legacy module API and constants remain intact.
  assert.equal(PART_HYPOTHESIS_CANDIDATES_FORMAT, 'brickkit-part-hypothesis-candidates/1');
  assert.deepEqual(CANDIDATE_LIMITS, {
    maxPartNumbers: 8,
    maxOptionsPerTarget: 12,
    maxParentAnchors: 10,
    maxPosesPerDesign: 4,
    perKindCap: 2,
  });
  assert.equal(typeof candidatePartNumbers, 'function');
  assert.equal(typeof effectivePoseState, 'function');
  assert.equal(typeof physicalPoseStateKey, 'function');
  assert.equal(typeof hypothesisGeometrySupported, 'function');
  const base = wide.parts.find((p) => p.id === 'deck');
  assert.equal(locks.has('deck'), true);
  assert.ok(base && wideDeck);
});

test('Frozen-anchor exception is gated by pure structured snap-dependency provenance', async () => {
  const base = slopeModel();
  const truth = truthFor(base, 'postB', '3039');
  const truthPost = truth.parts.find((p) => p.id === 'postB');
  const pureReview = await reviewFor(base);
  const pureLocks = collectHypothesisLocks(base, pureReview, undefined).locked;
  assert.equal(isPureSnapDependencyLock(pureLocks, 'deck'), true);
  assert.deepEqual(lockSourcesOf(pureLocks, 'deck'), [LOCK_SOURCE.SNAP_PARENT]);
  const pureSolved = solvePartHypotheses(base, catalog, {
    partIds: ['postB'], alternatives: { postB: ['3039'] }, review: pureReview, maxTrials: 24,
  });
  assert.equal(pureSolved.ok, true);
  const pureTruthHyp = pureSolved.hypotheses.find((h) => samePose(h.changes[0].after, truthPost));
  assert.ok(pureTruthHyp,
    'positive control: the exact same 3039 case passes only for pure snap dependency protection');
  const pureTarget = base.parts.find((p) => p.id === 'postB');
  const pureDeck = base.parts.find((p) => p.id === 'deck');
  const pureBaseEv = anchorPairEvidence(pureTarget, getDef(catalog, pureTarget.part), pureDeck, deckDef());
  const pureCandEv = anchorPairEvidence(pureTruthHyp.changes[0].after, getDef(catalog, '3039'), pureDeck, deckDef());
  assert.equal(frozenAnchorsPreserved(pureBaseEv.anchors, pureCandEv.anchors), true);
  assert.ok(pureCandEv.anchors.length > pureBaseEv.anchors.length,
    'the exception is used for genuinely added real parent contacts only');

  const assertStrictCase = async (label, model, options = {}) => {
    assert.equal(validate(model, catalog, STRICT_OPTS).ok, true, `${label}: baseline must be valid`);
    const review = options.review ?? await reviewFor(model);
    const locks = collectHypothesisLocks(model, review, options.observations).locked;
    const sources = lockSourcesOf(locks, 'deck');
    assert.ok(sources.length > 0, `${label}: structured provenance exists`);
    assert.equal(isPureSnapDependencyLock(locks, 'deck'), false,
      `${label}: deck lock must not be classified as pure snap dependency`);
    assert.ok(sources.some((source) => source !== LOCK_SOURCE.SNAP_PARENT),
      `${label}: a strict structured source must be present`);
    const solved = solvePartHypotheses(model, catalog, {
      partIds: ['postB'], alternatives: { postB: ['3039'] }, review, maxTrials: 24,
      ...(options.observations ? { observations: options.observations } : {}),
    });
    assert.equal(solved.ok, true, `${label}: solver remains operational`);
    assert.equal(solved.applied, 0, label);
    assert.equal(solved.identityAccepted, false, label);
    assert.equal(solved.hypotheses.some((h) => samePose(h.changes[0].after, truthPost)), false,
      `${label}: truth wider footprint must not be accepted when provenance is not pure snap dependency`);
    const strictTarget = model.parts.find((p) => p.id === 'postB');
    const strictDeck = model.parts.find((p) => p.id === 'deck');
    const strictBaselineEv = anchorPairEvidence(strictTarget, getDef(catalog, strictTarget.part), strictDeck, deckDef());
    for (const h of solved.hypotheses) {
      const change = h.changes.find((c) => c.partId === 'postB') || h.changes[0];
      const candidateEv = anchorPairEvidence(change.after, getDef(catalog, change.after.part), strictDeck, deckDef());
      assert.equal(candidateEv?.signature, strictBaselineEv?.signature,
        `${label}: strict lock keeps the original exact matched-pair list requirement`);
    }
    assert.ok(solved.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'),
      `${label}: strict rejection is disclosed`);
    return { locks, solved };
  };

  const manualReview = clone(pureReview);
  const manualRow = manualReview.parts.find((row) => row.partId === 'deck');
  manualRow.locked = true;
  manualRow.effectiveLocked = true;
  manualRow.lockReason = 'manual review lock';
  await assertStrictCase('manual review lock', base, { review: manualReview });

  const cases = [
    ['manual raw locked', (m) => { m.parts.find((p) => p.id === 'deck').locked = true; }],
    ['status confirmed', (m) => { m.parts.find((p) => p.id === 'deck').status = 'confirmed'; }],
    ['explicit protectedPartIds', (m) => { m.protectedPartIds = ['deck']; }],
    ['module member protection', (m) => { m.modules = [{ id: 'm1', parts: ['deck'] }]; }],
    ['mount parent protection', (m) => { m.parts.find((p) => p.id === 'railW').mount = 'deck'; }],
    ['subassemblyAnchor protection', (m) => { m.parts.find((p) => p.id === 'railW').subassemblyAnchor = 'deck'; }],
    ['stacked explicit + module', (m) => { m.protectedPartIds = ['deck']; m.modules = [{ id: 'm1', parts: ['deck'] }]; }],
  ];
  for (const [label, mutate] of cases) {
    const model = slopeModel();
    mutate(model);
    await assertStrictCase(label, model);
  }

  // A valid removable mechanism on deck adds the mechanism lock source while
  // leaving the target postB itself free for trial swaps.
  const mech = slopeModel();
  mech.mechanisms = [{ id: 'm1', type: 'removable', parts: ['deck'], offset: [0, 0, 2] }];
  assert.equal(validate(mech, catalog, STRICT_OPTS).ok, true);
  const mechReview = await reviewFor(mech);
  const mechLocks = collectHypothesisLocks(mech, mechReview, undefined).locked;
  assert.ok(lockSourcesOf(mechLocks, 'deck').includes(LOCK_SOURCE.MECHANISM));
  assert.equal(isPureSnapDependencyLock(mechLocks, 'deck'), false);
  const mechSolved = solvePartHypotheses(mech, catalog, {
    partIds: ['postB'], alternatives: { postB: ['3039'] }, review: mechReview, maxTrials: 24,
  });
  assert.equal(mechSolved.ok, true);
  assert.equal(mechSolved.hypotheses.some((h) => samePose(h.changes[0].after, truthPost)), false,
    'mechanism protection on the locked parent forbids the wider footprint exception');
  assert.ok(mechSolved.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'));

  // User-confirmed observation lock on the parent is strict.
  const observations = { lockedFacts: [{ authority: 'user-confirmed', key: 'lock-deck', partIds: ['deck'] }] };
  const obsLocks = collectHypothesisLocks(base, pureReview, observations).locked;
  assert.ok(lockSourcesOf(obsLocks, 'deck').includes(LOCK_SOURCE.USER_CONFIRMED));
  assert.equal(isPureSnapDependencyLock(obsLocks, 'deck'), false);
  await assertStrictCase('user-confirmed observation lock', base, { observations });

  // Unknown/unstructured review provenance falls back to strict.
  const strippedReview = clone(pureReview);
  delete strippedReview.parts.find((row) => row.partId === 'deck').lockSources;
  const stripped = await assertStrictCase('unstructured review protection', base, { review: strippedReview });
  assert.ok(lockSourcesOf(stripped.locks, 'deck').includes(LOCK_SOURCE.REVIEW_PROTECTED_UNKNOWN));

  // A malformed provenance list must fail closed as a whole, not filter bad
  // entries into a seemingly valid pure snap dependency.
  const malformedReview = clone(pureReview);
  malformedReview.parts.find((row) => row.partId === 'deck').lockSources = ['snap-parent', null];
  const malformed = await assertStrictCase('malformed lockSources array', base, { review: malformedReview });
  assert.ok(lockSourcesOf(malformed.locks, 'deck').includes(LOCK_SOURCE.REVIEW_PROTECTED_UNKNOWN));
  const emptySourcesReview = clone(pureReview);
  emptySourcesReview.parts.find((row) => row.partId === 'deck').lockSources = [];
  const emptySources = await assertStrictCase('empty lockSources array', base, { review: emptySourcesReview });
  assert.ok(lockSourcesOf(emptySources.locks, 'deck').includes(LOCK_SOURCE.REVIEW_PROTECTED_UNKNOWN));

  // A baseline.locked=true stacked declaration is also a strict lock source.
  const baselineLockedReview = clone(pureReview);
  const baselineLockedRow = baselineLockedReview.parts.find((row) => row.partId === 'deck');
  baselineLockedRow.baseline.locked = true;
  const baselineLocked = await assertStrictCase('baseline.locked stacked review', base, { review: baselineLockedReview });
  assert.ok(lockSourcesOf(baselineLocked.locks, 'deck').includes(LOCK_SOURCE.REVIEW_MANUAL_OR_CONFIRMED));

  // Active field constraints are globally strict even when the only lock
  // source recorded before the field guard is pure snap dependency.
  const digest = 'a'.repeat(64);
  const fieldConstraints = {
    format: 'brickkit-field-constraints/1',
    modelSha256: digest,
    entries: [{
      partId: 'postB', authority: 'user-confirmed',
      confirmed: ['color', 'connection', 'mechanism'], search: ['identity'],
    }],
  };
  const fieldSolved = solvePartHypotheses(base, catalog, {
    partIds: ['postB'], alternatives: { postB: ['3039'] }, review: pureReview,
    fieldConstraints, modelSha256: digest, maxTrials: 24,
  });
  assert.equal(fieldSolved.ok, true);
  assert.equal(fieldSolved.applied, 0);
  assert.equal(fieldSolved.identityAccepted, false);
  assert.equal(fieldSolved.hypotheses.some((h) => samePose(h.changes[0].after, truthPost)), false,
    'field constraints disable the snap-dependency footprint exception');
  assert.ok(fieldSolved.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'
    || b.code === 'field-constraints-blocked'));

  // Support declarations carry the structured support source, not a message parse.
  for (const [label, mutate] of [
    ['restSupports', (m) => { m.restSupports = [{ id: 's', parts: ['deck'] }]; }],
    ['groundSupports', (m) => { m.groundSupports = [{ part: 'deck' }]; }],
    ['assemblyAccess', (m) => { m.assemblyAccess = [{ step: 1, parts: ['deck'] }]; }],
  ]) {
    const model = slopeModel();
    mutate(model);
    const lr = collectHypothesisLocks(model, undefined, undefined);
    assert.equal(lr.ok, true, label);
    assert.ok(lockSourcesOf(lr.locked, 'deck').includes(LOCK_SOURCE.SUPPORT), label);
    assert.equal(isPureSnapDependencyLock(lr.locked, 'deck'), false, label);
  }
});

test('Frozen-anchor compatibility rejects changed anchor, lost endpoints, same footprint, non-parent and no extra contact', async () => {
  const entryOnly = new Map();
  recordLockSource(entryOnly, 'deck', LOCK_SOURCE.SNAP_PARENT);
  assert.equal(isPureSnapDependencyLock(entryOnly, 'deck'), false,
    'provenance without an actual lock entry cannot be a pure lock');
  entryOnly.set('deck', 'synthetic lock');
  assert.equal(isPureSnapDependencyLock(entryOnly, 'deck'), true,
    'an actual entry plus only snap-parent provenance is pure');
  assert.equal(isPureSnapDependencyLock(new Map(), 'deck'), false);

  const model = slopeModel();
  const target = model.parts.find((p) => p.id === 'postB');
  const baseDef = getDef(catalog, target.part);
  const deck = model.parts.find((p) => p.id === 'deck');
  const truth = truthFor(model, 'postB', '3039');
  const truthPost = truth.parts.find((p) => p.id === 'postB');
  const def39 = getDef(catalog, '3039');
  const pureLocks = new Map([['deck', 'pure test lock']]);
  const actualPureLocks = collectHypothesisLocks(model, undefined, undefined).locked;
  // No review => metadata absent => provenance unknown => strict model.
  assert.equal(isPureSnapDependencyLock(actualPureLocks, 'deck'), false);

  const baseEv = anchorPairEvidence(target, baseDef, deck, deckDef());
  const candEv = anchorPairEvidence(truthPost, def39, deck, deckDef());
  const check = (overrides = {}) => frozenAnchorCompatible({
    locks: actualPureLocks,
    parentId: 'deck',
    baselineTarget: target,
    baselineTargetDef: baseDef,
    candidateTarget: truthPost,
    candidateTargetDef: def39,
    baselineParent: deck,
    candidateParent: deck,
    baselineEvidence: baseEv,
    candidateEvidence: candEv,
    ...overrides,
  });
  // actualPureLocks has no provenance, so even a geometry-valid candidate is strict.
  assert.equal(check(), false, 'map without structured provenance cannot relax');
  // Legacy exact full-pair equality remains allowed even for strict locks.
  assert.equal(frozenAnchorCompatible({
    locks: pureLocks, parentId: 'deck', baselineTarget: target, baselineTargetDef: baseDef,
    candidateTarget: truthPost, candidateTargetDef: def39,
    baselineParent: deck, candidateParent: deck,
    baselineEvidence: baseEv, candidateEvidence: baseEv,
  }), true, 'exact legacy pair equality is always accepted');

  // With a real pure provenance, verify every necessary condition in turn.
  const resolved = await reviewFor(model);
  const locks = collectHypothesisLocks(model, resolved, undefined).locked;
  assert.equal(isPureSnapDependencyLock(locks, 'deck'), true);
  assert.notEqual(footprintSignature(baseDef), footprintSignature(def39),
    'the allowed exception fixture really has different footprints');
  const pureCheck = (overrides = {}) => frozenAnchorCompatible({
    locks, parentId: 'deck', baselineTarget: target, baselineTargetDef: baseDef,
    candidateTarget: truthPost, candidateTargetDef: def39,
    baselineParent: deck, candidateParent: deck,
    baselineEvidence: baseEv, candidateEvidence: candEv, ...overrides,
  });
  assert.equal(pureCheck(), true, 'pure snap dependency + wide footprint + new real contacts is the only allowed exception');
  assert.equal(pureCheck({ candidateTargetDef: baseDef }), false, 'same footprint must be strict');
  assert.equal(pureCheck({ candidateEvidence: { ...candEv, anchors: baseEv.anchors, signature: candEv.signature } }), false,
    'no added parent contact must be strict');
  assert.equal(pureCheck({ candidateEvidence: { ...candEv, anchors: candEv.anchors.slice(1) } }), false,
    'losing a baseline parent endpoint must be strict');
  assert.equal(pureCheck({ candidateParent: { ...deck, at: [1, 0, 0] } }), false,
    'changed parent must be strict');
  assert.equal(pureCheck({ baselineTarget: { ...target, snap: { ...target.snap, on: 'railW' } } }), false,
    'a non-parent locked neighbour cannot use the exception');
  assert.equal(pureCheck({ candidateTarget: { ...truthPost, snap: { ...truthPost.snap, stud: 20 } } }), false,
    'changed declared anchor must be strict');
  assert.equal(pureCheck({ candidateTarget: { ...truthPost, snap: { ...truthPost.snap, receptor: 1 } } }), false,
    'changed declared receptor anchor must be strict');
  assert.equal(pureCheck({ locks: new Map([['deck', 'unknown']]) }), false,
    'unknown lock origin cannot relax');
  // A pure-snap locked parent with no extra real contact keeps old exact rule.
  assert.equal(pureCheck({ candidateEvidence: { ...baseEv, signature: candEv.signature } }), false,
    'same parent anchors and no extra endpoint must not use the exception');
});

test('Anchor helper validates unverifiable connectors fail-closed', () => {
  const model = slopeModel();
  const target = model.parts.find((p) => p.id === 'postB');
  const deck = model.parts.find((p) => p.id === 'deck');
  const baseDef = getDef(catalog, target.part);
  assert.equal(parentAnchorKeys(target, baseDef, deck, deckDef()).length > 0, true);
  assert.equal(parentAnchorKeys(target, null, deck, deckDef()), null);
  assert.equal(frozenAnchorsPreserved(null, []), null);
  assert.equal(frozenAnchorsPreserved(['x'], null), null);
  assert.equal(snapAnchorFields(undefined), null);
  const anchors = parentAnchorKeys(target, baseDef, deck, deckDef());
  assert.equal(frozenAnchorsPreserved(anchors, anchors), true);
});
