// Phase 44 B/C: bounded adaptive search coverage, physical equivalence deferral,
// parent-child dependency pruning, adjacent multi-part joint repair, locks,
// low-budget truncation and deterministic replay.
// Production merged catalog, createBuilder + validate(STRICT_OPTS) + recompute,
// read-only, deterministic, no network/deps/build/writes outside tmpdir if any.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors, snapPart } from '../src/core/connectors/matching.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import {
  ADAPTIVE_ROUNDS,
  diversityOrderOptions,
  optionPhysicalEquivalenceKey,
} from '../src/core/repair/adaptive-part-search.js';
import { solvePartHypotheses, baselineChildStillSnaps, enumerateCombinations } from '../src/core/repair/part-hypotheses.js';
import { effectivePoseState, generateTargetOptions } from '../src/core/repair/part-hypotheses-candidates.js';
import { runPartReview } from '../src/core/photos/review-runner.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const snap = (parent, parentPart, spec, stud = 0, receptor = 0) => {
  const solved = snapPart(parent, catalog.parts[parentPart], stud, { ...spec }, catalog.parts[spec.part], receptor);
  return { ...solved, snap: { on: parent.id, stud, receptor } };
};

const modelOf = (parts, name = 'phase44-fixture') => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name },
  parts,
  steps: parts.map((p, i) => ({ n: i + 1, title: `step ${i + 1}` })),
});

const reviewFor = (parts, overrides = {}) => ({
  ok: true,
  errors: [],
  warnings: [],
  requests: [],
  parts: parts.map((p) => ({
    partId: p.id,
    part: p.part,
    candidates: [],
    status: p.status || 'inferred',
    locked: false,
    protected: false,
    confirmedLock: false,
    effectiveLocked: false,
    identityAccepted: false,
    ...(overrides[p.id] || {}),
  })),
});

const physSig = (p) => {
  const def = catalog.parts[p.part];
  const boxes = partBoxes(p, def)
    .map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].map((v) => Math.round(v * 1e4) / 1e4))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const conn = partConnectors(p, def);
  const studs = (conn.studs || []).map((s) => [...s.pos, s.axis, s.kind]).sort();
  const rec = (conn.receptors || []).map((r) => [...r.pos, r.axis, r.kind]).sort();
  return JSON.stringify({ boxes, studs, rec });
};

function replay(base, hyp) {
  assert.equal(hyp.identityAccepted, undefined);
  const patched = clone(base);
  for (const change of hyp.changes) {
    const original = patched.parts.find((p) => p.id === change.partId);
    assert.ok(original, `missing original ${change.partId}`);
    for (const key of Object.keys(original)) {
      if (JSON.stringify(original[key]) !== JSON.stringify(change.after[key])) {
        assert.ok(['part', 'at', 'rootAt', 'rot', 'up', 'snot', 'snap'].includes(key), `forbidden change ${key}`);
      }
    }
    assert.equal(change.after.id, original.id);
    patched.parts[patched.parts.indexOf(original)] = clone(change.after);
  }
  const report = validate(patched, catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `strict replay failed: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  const replayed = recompute(clone(patched), catalog);
  for (const change of hyp.changes) {
    const rp = replayed.parts.find((p) => p.id === change.partId);
    assert.equal(physSig(rp), physSig(change.after));
    assert.equal(rp.rot ?? 0, change.after.rot ?? 0);
    assert.equal(rp.up || '+y', change.after.up || '+y');
  }
  return patched;
}

function retakeBenchFixture(aPart, bPart) {
  const b = createBuilder({ catalog, meta: { name: 'phase44-bench', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 });
  b.add(aPart, 4, { id: 'postA', on: 'deck', stud: 12, step: 2 });
  b.add(bPart, 4, { id: 'postB', on: 'deck', stud: 24, step: 2 });
  const m = b.model();
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  return m;
}

function parentChildFixture() {
  const b = createBuilder({ catalog, meta: { name: 'phase44-pc', front: '+z' } });
  b.add('3001', 1, { id: 'lower', at: [0, 0, 0], step: 1 });
  b.add('3020', 4, { id: 'upper', on: 'lower', stud: 0, step: 2 });
  const m = b.model();
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  return m;
}

function bridgeFixture() {
  const b = createBuilder({ catalog, meta: { name: 'phase44-bridge', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'postB', on: 'deck', stud: 2, step: 2 });
  b.add('3001', 14, { id: 'bridge', on: 'postA', stud: 0, step: 3 });
  const m = b.model();
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  return m;
}

test('44B-01 brickPlateAuto and slopeAutoUnlocated use full maxTrials=24 budget cleanly and disclose honest truncation', async () => {
  // brickPlateAuto: baseline postB=3023, truth postB=3004
  const mBP = retakeBenchFixture('3004', '3023');
  const revBP = await runPartReview(mBP, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  const resBP = solvePartHypotheses(mBP, catalog, {
    partIds: ['postB'], review: revBP, maxTrials: 24, adaptive: true,
  });
  assert.equal(resBP.ok, true);
  assert.equal(resBP.applied, 0);
  assert.equal(resBP.identityAccepted, false);
  assert.equal(resBP.stats.evaluated, 24, 'must utilize full 24-trial budget instead of stopping at 12');
  assert.equal(resBP.stats.adaptive.rounds.at(-1)?.budgetLeft, 0);
  const physBP = new Set(resBP.hypotheses.map((h) => physSig(h.changes[0].after)));
  assert.ok(physBP.size >= 21, `expected >= 21 unique physical geometries, got ${physBP.size}`);
  assert.ok(resBP.hypotheses.some((h) => h.changes[0].after.part === '3004'), 'truth 3004 must be found');
  assert.equal(resBP.stats.truncated, true, 'must keep honest truncation on 102-member catalog');
  assert.ok(resBP.stats.candidatesTruncated > 0);
  assert.equal(resBP.stats.adaptive.exhaustive, false);
  for (const h of resBP.hypotheses) replay(mBP, h);

  // slopeAutoUnlocated: baseline postB=3004 ([2,1]), same-footprint search expands unique families & kinds,
  // while cross-footprint truth 3298 ([2,3]) remains an honest sameSize boundary outside part-hypotheses.js.
  const mSL = retakeBenchFixture('3004', '3004');
  const revSL = await runPartReview(mSL, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  const resSL = solvePartHypotheses(mSL, catalog, {
    partIds: ['postB'], review: revSL, maxTrials: 24, adaptive: true,
  });
  assert.equal(resSL.ok, true);
  assert.equal(resSL.stats.evaluated, 24, 'must utilize full 24-trial budget instead of stopping at 11');
  assert.equal(resSL.stats.feasible, 24);
  const physSL = new Set(resSL.hypotheses.map((h) => physSig(h.changes[0].after)));
  assert.ok(physSL.size >= 21, `expected >= 21 unique physical geometries, got ${physSL.size}`);
  const kindsSL = new Set(resSL.hypotheses.map((h) => catalog.parts[h.changes[0].after.part]?.kind));
  assert.ok(kindsSL.size >= 7, `expected >= 7 distinct catalog kinds, got ${JSON.stringify([...kindsSL])}`);
  assert.equal(resSL.applied, 0);
  assert.equal(resSL.identityAccepted, false);
  assert.equal(resSL.stats.truncated, true);
  assert.ok(resSL.stats.candidatesTruncated > 0);
  assert.equal(resSL.hypotheses.some((h) => JSON.stringify(effectivePoseState(h.changes[0].after))
    === JSON.stringify(effectivePoseState(mSL.parts.find((p) => p.id === 'postB')))), false);
  for (const h of resSL.hypotheses) replay(mSL, h);
});

test('44B-02 world-space physical equivalence defers catalog aliases and symmetric rotations', () => {
  const mk = (partNo, rot = 0, snapStud = 0, snapRec = 0) => ({
    key: `${partNo}-${rot}-${snapStud}-${snapRec}`,
    partNo,
    source: 'catalog-family',
    designRank: partNo === '3004' ? 1 : 2,
    poseRank: rot === 0 ? 0 : 1,
    shift: 0,
    score: partNo === '3004' ? 0 : 1,
    dependsOn: null,
    after: {
      id: 'p', part: partNo, color: 1,
      at: [0, 1, 0], rot, up: '+y', snot: 0,
      snap: { on: 'deck', stud: snapStud, receptor: snapRec },
    },
  });
  const brickA = mk('3004', 0);
  const brickAlias1 = mk('3065', 0); // identical brick boxes + connectors
  const brickAlias2 = mk('3134', 0); // identical brick boxes + connectors
  const brickRot180 = mk('3004', 180); // world-identical to brickA at same center/orientation!
  const distinctSlope = mk('3048a', 0);
  assert.equal(optionPhysicalEquivalenceKey(brickA, catalog), optionPhysicalEquivalenceKey(brickAlias1, catalog));
  assert.equal(optionPhysicalEquivalenceKey(brickA, catalog), optionPhysicalEquivalenceKey(brickAlias2, catalog));
  assert.equal(optionPhysicalEquivalenceKey(brickA, catalog), optionPhysicalEquivalenceKey(brickRot180, catalog));
  assert.notEqual(optionPhysicalEquivalenceKey(brickA, catalog), optionPhysicalEquivalenceKey(distinctSlope, catalog));

  const ordered = diversityOrderOptions([brickA, brickAlias1, brickRot180, distinctSlope, brickAlias2], catalog);
  const idxSlope = ordered.indexOf(distinctSlope);
  const idxAlias1 = ordered.indexOf(brickAlias1);
  const idxRot180 = ordered.indexOf(brickRot180);
  assert.ok(idxSlope < idxAlias1, 'distinct geometry slope must precede catalog alias');
  assert.ok(idxSlope < idxRot180, 'distinct geometry slope must precede symmetric 180-deg rotation');

  // Narrow explicit aliases remain cleanly exhaustible when budget >= unique branches
  const b = createBuilder({ catalog, meta: { name: 'alias-explicit', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3023', 4, { id: 'a', on: 'base', stud: 0, step: 2 });
  const m = b.model();
  const res = solvePartHypotheses(m, catalog, {
    partIds: ['a'],
    alternatives: { a: ['3004', '3065', '3134'] },
    review: reviewFor(m.parts, { base: { locked: true, effectiveLocked: true, lockReason: 'locked' } }),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.stats.truncated, false);
  const found = new Set(res.hypotheses.map((h) => h.changes[0].after.part));
  assert.deepEqual([...found].sort(), ['3004', '3065', '3134']);
});

test('44C-01 parent-child dependency prunes incompatible baseline/snaps while preserving valid baselines and finding joint repairs', () => {
  const m = parentChildFixture();
  const review = reviewFor(m.parts);

  // Automatic multi-target search at budgets 8, 16, 24
  for (const maxTrials of [8, 16, 24]) {
    const res = solvePartHypotheses(m, catalog, {
      partIds: ['lower', 'upper'],
      review,
      maxTrials,
      adaptive: true,
    });
    assert.equal(res.ok, true);
    assert.ok(res.stats.evaluated <= maxTrials);
    assert.ok(res.stats.adaptive.prefiltered.incompatibleChildBaseline > 0,
      `budget ${maxTrials}: must prune incompatible parent-child pairs`);
    const joint = res.hypotheses.filter((h) => h.changes.length === 2);
    const single = res.hypotheses.filter((h) => h.changes.length === 1);
    assert.ok(joint.length >= 3, `budget ${maxTrials}: expected >= 3 valid joint fixes, got ${joint.length}`);
    assert.ok(single.length >= 2, `budget ${maxTrials}: expected >= 2 valid single fixes, got ${single.length}`);
    for (const h of res.hypotheses) replay(m, h);
  }

  // Compatible upper:baseline MUST NOT be pruned when parent change preserves stud height/position (e.g. 3004 -> 11211)
  const b = createBuilder({ catalog, meta: { name: 'compat-parent', front: '+z' } });
  b.add('3001', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 'lower', on: 'deck', stud: 0, step: 2 });
  b.add('3023', 4, { id: 'upper', on: 'lower', stud: 0, step: 3 });
  const mCompat = b.model();
  const compatRes = solvePartHypotheses(mCompat, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['11211'], upper: ['3004'] },
    review: reviewFor(mCompat.parts),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(compatRes.ok, true);
  assert.ok(compatRes.hypotheses.some((h) => h.changes.length === 1
    && h.changes[0].partId === 'lower' && h.changes[0].after.part === '11211'),
  'lower=11211 keeps stud height, so single-target change leaving upper at baseline must stay allowed');
  assert.ok(compatRes.hypotheses.some((h) => h.changes.length === 2
    && h.changes.some((c) => c.partId === 'lower' && c.after.part === '11211')
    && h.changes.some((c) => c.partId === 'upper' && c.after.part === '3004')),
  'joint branch on lower=11211 + upper=3004 must also be allowed');
  for (const h of compatRes.hypotheses) replay(mCompat, h);
});

test('44C-02 adjacent two-part sibling and three-part bridge joint repair across low budgets', () => {
  const mSib = retakeBenchFixture('3004', '3004');
  const revSib = reviewFor(mSib.parts);
  for (const maxTrials of [8, 16, 24]) {
    const res = solvePartHypotheses(mSib, catalog, {
      partIds: ['postA', 'postB'],
      review: revSib,
      maxTrials,
      adaptive: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.stats.evaluated, maxTrials);
    assert.equal(res.stats.feasible, maxTrials);
    const joint = res.hypotheses.filter((h) => h.changes.length === 2);
    const singleA = res.hypotheses.filter((h) => h.changes.length === 1 && h.changes[0].partId === 'postA');
    const singleB = res.hypotheses.filter((h) => h.changes.length === 1 && h.changes[0].partId === 'postB');
    assert.ok(joint.length >= 2, `siblings(${maxTrials}): must cover joint pairs`);
    assert.ok(singleA.length >= 1 && singleB.length >= 1,
      `siblings(${maxTrials}): must interleave single-target fixes for both siblings`);
    const phys = new Set(res.hypotheses.map((h) => JSON.stringify(h.changes.map((c) => [c.partId, physSig(c.after)]))));
    assert.equal(phys.size, res.hypotheses.length, `siblings(${maxTrials}): zero wasted equivalent duplicates`);
    for (const h of res.hypotheses) replay(mSib, h);
  }

  // 3-part bridge where dropping postA+postB from brick(h=3) to plate(h=1) requires simultaneous bridge height shift (y=4 -> y=2)
  const mBr = bridgeFixture();
  const resBr = solvePartHypotheses(mBr, catalog, {
    partIds: ['postA', 'postB', 'bridge'],
    alternatives: { postA: ['3023'], postB: ['3023'], bridge: ['3020'] },
    review: reviewFor(mBr.parts),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(resBr.ok, true);
  const threeWay = resBr.hypotheses.find((h) => {
    if (h.changes.length !== 3) return false;
    const byId = new Map(h.changes.map((c) => [c.partId, c.after]));
    return byId.get('postA')?.part === '3023'
      && byId.get('postB')?.part === '3023'
      && byId.get('bridge')?.part === '3020'
      && JSON.stringify(byId.get('bridge')?.at) === '[0,2,0]';
  });
  assert.ok(threeWay, 'must discover simultaneous 3-part postA:3023 + postB:3023 + bridge:3020@[0,2,0] fix');
  replay(mBr, threeWay);
});

test('44B-03 real SNOT side attachment preserves compatible side sockets and rejects invalid hole/clip designs', () => {
  const core = { id: 'core', part: '4733', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const sideStud = partConnectors(core, catalog.parts['4733']).studs.find((s) => s.dir === '+z');
  assert.ok(sideStud);
  const side = snap(core, '4733', { id: 'side', part: '3023', color: 4, step: 2, status: 'inferred' }, sideStud.index);
  const m = modelOf([core, side], 'phase44-snot');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);

  const res = solvePartHypotheses(m, catalog, {
    partIds: ['core', 'side'],
    alternatives: { core: ['4070'], side: ['3024', '3069b', '18654'] },
    review: reviewFor(m.parts),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(res.ok, true);
  assert.ok(res.hypotheses.some((h) => h.changes.some((c) => c.partId === 'side' && c.after.part === '3024' && c.after.up === '+z')));
  assert.equal(res.hypotheses.some((h) => h.changes.some((c) => c.after.part === '18654')), false,
    'hole-only 18654 must be rejected on side stud');
  for (const h of res.hypotheses) replay(m, h);
});

test('44B-04 locks, frozen non-target endpoints, fieldConstraints and mechanisms fail closed in multi-target adaptive mode', () => {
  const m = parentChildFixture();
  // 1. Review lock + lockedFacts on one of multiple targets blocks only/always the locked target
  const revLocked = reviewFor(m.parts, { lower: { locked: true, effectiveLocked: true, lockReason: 'reviewed' } });
  const r1 = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review: revLocked,
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(r1.ok, true);
  assert.ok(r1.blocked.some((b) => b.code === 'target-locked' && b.partId === 'lower'));
  assert.equal(r1.hypotheses.some((h) => h.changes.some((c) => c.partId === 'lower')), false);
  for (const h of r1.hypotheses) replay(m, h);

  // 2. observations.lockedFacts protects upper
  const r2 = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review: reviewFor(m.parts),
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'freeze-upper', partIds: ['upper'] }] },
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(r2.ok, true);
  assert.ok(r2.blocked.some((b) => b.code === 'target-locked' && b.partId === 'upper'));
  assert.equal(r2.hypotheses.some((h) => h.changes.some((c) => c.partId === 'lower' && c.after.part === '3020')), false,
    'cannot drop lower when attached upper is locked');

  // 3. fieldConstraints freeze pose/snap while allowing same-anchor identity check
  const b = createBuilder({ catalog, meta: { name: 'fc-lock', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'post', on: 'base', stud: 0, step: 2 });
  const mFc = b.model();
  const sha = 'b'.repeat(64);
  const r3 = solvePartHypotheses(mFc, catalog, {
    partIds: ['post'],
    review: reviewFor(mFc.parts),
    modelSha256: sha,
    fieldConstraints: {
      format: 'brickkit-field-constraints/1',
      modelSha256: sha,
      entries: [{
        partId: 'post',
        authority: 'user-confirmed',
        confirmed: ['color', 'connection', 'mechanism'],
        search: ['identity'],
      }],
    },
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.applied, 0);
  assert.equal(r3.identityAccepted, false);
  const postBefore = mFc.parts.find((p) => p.id === 'post');
  for (const h of r3.hypotheses) {
    assert.deepEqual(h.changes[0].after.at, postBefore.at);
    assert.deepEqual(h.changes[0].after.snap, postBefore.snap);
    replay(mFc, h);
  }
});

test('44B-05 low-budget truncation and prefilter counters are honest and bounded across 0..24', () => {
  const m = retakeBenchFixture('3004', '3023');
  const rev = reviewFor(m.parts);
  for (const maxTrials of [0, 1, 2, 4, 8, 16, 24]) {
    const res = solvePartHypotheses(m, catalog, {
      partIds: ['postB'], review: rev, maxTrials, adaptive: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.applied, 0);
    assert.equal(res.identityAccepted, false);
    assert.ok(res.stats.evaluated <= maxTrials, `budget ${maxTrials} exceeded: ${res.stats.evaluated}`);
    assert.equal(res.stats.truncated, true, `auto 102-part catalog at maxTrials=${maxTrials} must disclose truncated=true`);
    assert.ok(res.stats.candidatesTruncated > 0);
    assert.equal(res.stats.adaptive.exhaustive, false);
    assert.ok(Number.isInteger(res.stats.adaptive.prefiltered.noOp) && res.stats.adaptive.prefiltered.noOp >= 0);
    assert.ok(Number.isInteger(res.stats.adaptive.prefiltered.frozen) && res.stats.adaptive.prefiltered.frozen >= 0);
    assert.ok(Number.isInteger(res.stats.adaptive.prefiltered.incompatibleChildBaseline));
    if (maxTrials === 0) {
      assert.equal(res.stats.evaluated, 0);
      assert.equal(res.stats.adaptive.stopReason, 'trial-budget-zero');
    } else {
      assert.ok(['budget-exhausted', 'hard-cap'].includes(res.stats.adaptive.stopReason));
      assert.ok(res.stats.adaptive.remainingCombinations > 0);
    }
  }
});

test('44B-06 determinism, permutation invariance, input immutability and legacy adaptive=false compatibility', () => {
  const m = parentChildFixture();
  const rev = reviewFor(m.parts);
  const snapshot = JSON.stringify({ m, rev });

  // adaptive=false equals omitted
  const legacyOmitted = solvePartHypotheses(m, catalog, { partIds: ['lower', 'upper'], review: rev, maxTrials: 16 });
  const legacyFalse = solvePartHypotheses(m, catalog, { partIds: ['lower', 'upper'], review: rev, maxTrials: 16, adaptive: false });
  assert.deepEqual(legacyOmitted, legacyFalse);

  // Adaptive permutation invariance & determinism across budgets
  for (const maxTrials of [4, 16, 24]) {
    const a = solvePartHypotheses(m, catalog, {
      partIds: ['lower', 'upper'],
      alternatives: { lower: ['3020', '3039'], upper: ['3001', '3004'] },
      review: rev,
      maxTrials,
      adaptive: true,
    });
    const b = solvePartHypotheses(m, catalog, {
      partIds: ['upper', 'lower'],
      alternatives: { upper: ['3001', '3004'], lower: ['3020', '3039'] },
      review: rev,
      maxTrials,
      adaptive: true,
    });
    assert.deepEqual(a, b, `maxTrials=${maxTrials}: target permutation changed output`);
    for (const h of a.hypotheses) {
      assert.equal(h.changes.some((c) => JSON.stringify(effectivePoseState(c.after)) === JSON.stringify(effectivePoseState(m.parts.find((p) => p.id === c.partId)))), false);
    }
  }
  assert.equal(JSON.stringify({ m, rev }), snapshot, 'inputs must stay byte-identical');
});

test('44C-03 baselineChildStillSnaps handles omitted indices, under flip, along bar-clip, and avoids double-counting pruned branches', () => {
  // 1. Omitted stud/receptor indices ({ snap: { on: 'lower' } }) aligned with mounts.recompute
  const bOmit = createBuilder({ catalog, meta: { name: 'omit-snap', front: '+z' } });
  bOmit.add('3004', 1, { id: 'lower', at: [0, 0, 0], step: 1 });
  bOmit.add('3023', 4, { id: 'upper', at: [0, 3, 0], step: 2 });
  const mOmit = bOmit.model();
  mOmit.parts[1].snap = { on: 'lower' }; // stud & receptor deliberately omitted -> default 0
  delete mOmit.parts[1].snap.stud;
  delete mOmit.parts[1].snap.receptor;
  assert.deepEqual(validate(mOmit, catalog, STRICT_OPTS).errors, []);

  assert.equal(baselineChildStillSnaps({ ...mOmit.parts[0], part: '11211' }, mOmit.parts[1], catalog), true,
    'same-height 11211 preserves omitted-index stud=0 snap');
  assert.equal(baselineChildStillSnaps({ ...mOmit.parts[0], part: '3020' }, mOmit.parts[1], catalog), false,
    'plate 3020 lowers stud=0 and breaks baseline upper height');
  // Partial explicit index (stud without receptor) is left to strict validation rather than mis-pruned
  assert.equal(baselineChildStillSnaps({ ...mOmit.parts[0], part: '3020' },
    { ...mOmit.parts[1], snap: { on: 'lower', stud: 0 } }, catalog), true);

  const rOmit = solvePartHypotheses(mOmit, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['11211', '3020'], upper: ['3023', '3004'] },
    review: reviewFor(mOmit.parts),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(rOmit.ok, true);
  assert.ok(rOmit.hypotheses.some((h) => h.changes.length === 1
    && h.changes[0].partId === 'lower' && h.changes[0].after.part === '11211'),
  'compatible omitted-index lower=11211 keeps upper at baseline');
  assert.ok(rOmit.stats.adaptive.prefiltered.incompatibleChildBaseline > 0);
  // Compatible option truncation count must never double-count broken incompatibleChildBaseline branches:
  // verify directly on seed round that raw generateTargetOptions omitted count exceeds post-filter omitted by exact pruned count.
  const bSmall = createBuilder({ catalog, meta: { name: 'small-pc', front: '+z' } });
  bSmall.add('3005', 1, { id: 'lower', at: [0, 0, 0], step: 1 });
  bSmall.add('3024', 4, { id: 'upper', on: 'lower', stud: 0, step: 2 });
  const mSmall = bSmall.model();
  const seedCfg = ADAPTIVE_ROUNDS[0];
  const lowerPool = [];
  const lowerOpts = generateTargetOptions({
    model: mSmall, catalog, target: mSmall.parts[0], baseDef: catalog.parts['3005'],
    explicitAlternatives: ['3024'], targetParentId: null, optionsByTarget: new Map(), blocked: [], locks: new Map(),
    limits: seedCfg, collectPool: lowerPool,
  });
  const seedLowerOpts = [lowerOpts[0], ...diversityOrderOptions(lowerPool, catalog)].slice(0, seedCfg.maxOptionsPerTarget);
  const rawUpperPool = [];
  const rawUpperBlocked = [];
  generateTargetOptions({
    model: mSmall, catalog, target: mSmall.parts[1], baseDef: catalog.parts['3024'],
    explicitAlternatives: ['3005'], targetParentId: 'lower', optionsByTarget: new Map([['lower', seedLowerOpts]]),
    blocked: rawUpperBlocked, locks: new Map(), limits: seedCfg, collectPool: rawUpperPool,
  });
  const rawTrunc = rawUpperBlocked.find((d) => d.code === 'candidate-options-truncated')?.omitted || 0;
  const lowerByKey = new Map(seedLowerOpts.map((o) => [o.key, o]));
  const compatibleUpperCount = rawUpperPool.filter((o) => {
    const pOpt = o.dependsOn?.lower ? lowerByKey.get(o.dependsOn.lower) : null;
    return !pOpt || o.after?.snap?.on !== 'lower' || baselineChildStillSnaps(pOpt.after, o.after, catalog);
  }).length;
  const prunedInSeed = rawUpperPool.length - compatibleUpperCount;
  assert.ok(prunedInSeed > 0, 'seed raw pool contains broken samePosition child branches');

  const rSmall = solvePartHypotheses(mSmall, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3024'], upper: ['3005'] },
    review: reviewFor(mSmall.parts),
    maxTrials: 24,
    adaptive: true,
  });
  const seedSmallTrunc = rSmall.stats.adaptive.rounds[0].exclusions.find((e) => e.partId === 'upper' && e.code === 'candidate-options-truncated');
  assert.ok(seedSmallTrunc, 'compatible upper count still exceeds seed cap');
  assert.equal(seedSmallTrunc.omitted, compatibleUpperCount - (seedCfg.maxOptionsPerTarget - 1));
  assert.equal(seedSmallTrunc.omitted, rawTrunc - prunedInSeed,
    'candidate-options-truncated omitted count must exclude pruned incompatibleChildBaseline branches');
  for (const h of rOmit.hypotheses) replay(mOmit, h);

  // 2. Inverted snap (under: true) with omitted & explicit indices
  const bUnder = createBuilder({ catalog, meta: { name: 'under-snap', front: '+z' } });
  bUnder.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  bUnder.add('3004', 1, { id: 'pillar', on: 'deck', stud: 0, step: 2 });
  bUnder.add('3001', 1, { id: 'topBar', on: 'pillar', stud: 0, step: 3 });
  const mUnder = bUnder.model();
  const topBar = mUnder.parts.find((p) => p.id === 'topBar');
  // Also test omitted stud/receptor under=true helper semantics on stud 0/receptor 0 overhang
  const overhang = snapPart(topBar, catalog.parts['3001'], 6,
    { id: 'hang', part: '3023', color: 14, step: 4 }, catalog.parts['3023'], 0, { under: true });
  mUnder.parts.push({ ...overhang, snap: { on: 'topBar', stud: 6, receptor: 0, under: true } });
  if (Array.isArray(mUnder.steps)) mUnder.steps.push({ n: 4, title: 'step 4' });
  assert.deepEqual(validate(mUnder, catalog, STRICT_OPTS).errors, []);
  const hangPart = mUnder.parts.find((p) => p.id === 'hang');
  assert.equal(baselineChildStillSnaps(topBar, hangPart, catalog), true);
  assert.equal(baselineChildStillSnaps({ ...topBar, part: '3023' }, hangPart, catalog), false,
    '3023 has no receptor #6 under=true');
  const rUnder = solvePartHypotheses(mUnder, catalog, {
    partIds: ['topBar', 'hang'],
    alternatives: { topBar: ['3020', '3023'], hang: ['3024'] },
    review: reviewFor(mUnder.parts, {
      deck: { locked: true, effectiveLocked: true, lockReason: 'locked' },
      pillar: { locked: true, effectiveLocked: true, lockReason: 'locked' },
    }),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(rUnder.ok, true);
  assert.ok(rUnder.hypotheses.some((h) => h.changes.length === 1 && h.changes[0].partId === 'topBar'
    && h.changes[0].after.part === '3020'), 'compatible under=true topBar=3020 preserves hang baseline');
  // Omitted stud/receptor with under=true defaults to 0 on both sides
  const hangOmittedAt = snapPart(topBar, catalog.parts['3001'], 0,
    { id: 'h0', part: '3023' }, catalog.parts['3023'], 0, { under: true });
  assert.equal(baselineChildStillSnaps(topBar, { ...hangOmittedAt, snap: { on: 'topBar', under: true } }, catalog), true);
  assert.equal(baselineChildStillSnaps({ ...topBar, at: [0, 5, 0] },
    { ...hangOmittedAt, snap: { on: 'topBar', under: true } }, catalog), false,
  'omitted under=true detects parent height shift');
  for (const h of rUnder.hypotheses) replay(mUnder, h);

  // 3. Bar-clip along offset alignment
  const deckBar = { id: 'deck', part: '3035', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const bar = { id: 'bar', part: '48336', color: 1, at: [0, 1, 3], rot: 0, up: '+y', snap: { on: 'deck', stud: 3, receptor: 0 }, step: 2 };
  const clipSnapped = snapPart(bar, catalog.parts['48336'], 2,
    { id: 'clip', part: '6019', color: 4, up: '+y', rot: 180, step: 3 }, catalog.parts['6019'], 1, { along: 0.5 });
  const clip = { ...clipSnapped, snap: { on: 'bar', stud: 2, receptor: 1, up: '+y', rot: 180, along: 0.5 } };
  const mAlong = modelOf([deckBar, bar, clip], 'phase44-along');
  assert.deepEqual(validate(mAlong, catalog, STRICT_OPTS).errors, []);
  assert.equal(baselineChildStillSnaps(bar, clip, catalog), true);
  assert.equal(baselineChildStillSnaps({ ...bar, part: '3005' }, clip, catalog), false,
    'non-bar 3005 breaks along=0.5 bar-clip snap');
  assert.equal(baselineChildStillSnaps(bar,
    { ...clip, snap: { ...clip.snap, along: 2.5 } }, catalog), false,
  'along exceeding bar span fails baselineChildStillSnaps cleanly');
  const rAlong = solvePartHypotheses(mAlong, catalog, {
    partIds: ['bar', 'clip'],
    alternatives: { bar: ['3005', '60478'], clip: ['61252'] },
    review: reviewFor(mAlong.parts, { deck: { locked: true, effectiveLocked: true, lockReason: 'locked' } }),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(rAlong.ok, true);
  assert.ok(rAlong.hypotheses.some((h) => h.changes.length === 1 && h.changes[0].partId === 'clip'
    && h.changes[0].after.part === '61252'), 'clip=61252 preserves valid along=0.5 bar placement');
  for (const h of rAlong.hypotheses) replay(mAlong, h);
});

test('44C-04 three independent targets at maxTrials=100 stay bounded in time/memory with clean counts and permutation invariance', () => {
  const b = createBuilder({ catalog, meta: { name: 'indep3', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: 0, step: 2 });
  b.add('3004', 4, { id: 'postB', on: 'deck', stud: 12, step: 2 });
  b.add('3004', 4, { id: 'postC', on: 'deck', stud: 24, step: 2 });
  const m = b.model();
  const rev = reviewFor(m.parts, { deck: { locked: true, effectiveLocked: true, lockReason: 'locked' } });

  const t0 = performance.now();
  const r1 = solvePartHypotheses(m, catalog, {
    partIds: ['postA', 'postB', 'postC'],
    review: rev,
    maxTrials: 100,
    adaptive: true,
  });
  const dt = performance.now() - t0;
  assert.equal(r1.ok, true);
  assert.equal(r1.applied, 0);
  assert.equal(r1.identityAccepted, false);
  assert.equal(r1.stats.evaluated, 100);
  assert.ok(r1.stats.combinations <= 2000, `must avoid 48^3 Cartesian blowup, got ${r1.stats.combinations}`);
  assert.equal(r1.stats.truncated, true);
  assert.ok(r1.stats.adaptive.nonExhaustiveReasons.includes('candidate-combinations-truncated'));
  assert.ok(r1.stats.adaptive.prefiltered.noOp > 0, 'prefiltered.noOp populated via counts object');
  assert.ok(r1.stats.adaptive.prefiltered.frozen > 0, 'prefiltered.frozen populated via counts object');
  assert.ok(r1.hypotheses.some((h) => h.changes.length === 1), 'includes single-target repairs');
  assert.ok(r1.hypotheses.some((h) => h.changes.length >= 2), 'includes multi-target repairs');
  assert.ok(dt < 20000, `expected bounded execution, got ${Math.round(dt)} ms`);
  for (const h of r1.hypotheses) replay(m, h);

  const r2 = solvePartHypotheses(m, catalog, {
    partIds: ['postC', 'postA', 'postB'],
    review: rev,
    maxTrials: 100,
    adaptive: true,
  });
  assert.deepEqual(r1, r2, 'three-target permutation invariance under bounded combination caps');
});

test('44C-05 countWalk counts only compatible baseline children when parent change breaks snap', () => {
  // Targeted counterexample: middle 'upper' target has only a baseline option
  // (no dependsOn -> depInfo null). When 'lower' changes 3004 -> 3020 the
  // baseline upper snap breaks. matchingOptionsFor must still apply
  // isOptionCompatible so countWalk does not count the impossible
  // [3020, baseline, *] branches in realizableTotal / comboTruncated.
  const b = createBuilder({ catalog, meta: { name: 'count-walk-guard', front: '+z' } });
  b.add('3004', 1, { id: 'lower', at: [0, 0, 0], step: 1 });
  b.add('3023', 4, { id: 'upper', at: [0, 3, 0], step: 2 });
  const m = b.model();
  m.parts[1].snap = { on: 'lower' }; // omitted indices, aligned with recompute
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);

  const lowerBase = m.parts[0];
  const lowerChanged = { ...lowerBase, part: '3020' };
  const upperBase = m.parts[1];
  assert.equal(baselineChildStillSnaps(lowerBase, upperBase, catalog), true);
  assert.equal(baselineChildStillSnaps(lowerChanged, upperBase, catalog), false,
    '3020 lower breaks baseline upper snap');
  const leaf = { id: 'leaf', part: '3001', color: 1, at: [0, 20, 0], step: 3 };
  const mk = (key, after) => ({ key, after, score: 0 });
  const optionsByTarget = new Map([
    ['lower', [mk('baseline', lowerBase), mk('3020', lowerChanged)]],
    ['upper', [mk('baseline', upperBase)]], // only baseline -> depInfo null
    ['leaf', [mk('baseline', leaf), mk('a', { ...leaf, part: '3002' }),
      mk('b', { ...leaf, part: '3003' }), mk('c', { ...leaf, part: '3004' })]],
  ]);
  const pruneOpts = {
    pruneBrokenChildBaseline: true,
    catalog,
    incompatibleChildBaseline: 0,
    comboTruncated: 0,
    maxCombinations: 1, // forces countRealizableCombinations (naiveProduct 8 > 1)
  };
  const combos = enumerateCombinations(['lower', 'upper', 'leaf'], optionsByTarget, pruneOpts);
  // Realizable: lower=baseline -> 3 changed-leaf options; lower=3020 breaks
  // upper snap -> 0. With maxCombinations=1 one combo is emitted, so honest
  // truncation is 3 - 1 = 2, not 6 (the pre-fix overcount of impossible branches).
  assert.equal(pruneOpts.comboTruncated, 2,
    `honest truncation must exclude incompatible baseline children, got ${pruneOpts.comboTruncated}`);
  assert.equal(pruneOpts.incompatibleChildBaseline, 1);
  assert.ok(combos.every((c) => !c.keys.startsWith('3020|')),
    'no combo may keep a baseline upper whose parent changed to 3020');
});
