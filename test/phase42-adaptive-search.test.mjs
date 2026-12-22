// Phase 42 C: budget-adaptive candidate search on top of the Phase 41 B solver.
// Production merged catalog, createBuilder + real runPartReview fixtures,
// read-only, deterministic, no network/deps/build/writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { snapPart } from '../src/core/connectors/matching.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { solvePartHypotheses } from '../src/core/repair/part-hypotheses.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { rankPartHypotheses } from '../src/core/photos/part-hypothesis-evidence.js';
import { effectivePoseState } from '../src/core/repair/part-hypotheses-candidates.js';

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

const modelOf = (parts, name = 'phase42-fixture') => ({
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

const boxSig = (p, def) => JSON.stringify(
  partBoxes(p, def)
    .map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].map((v) => Math.round(v * 1e4) / 1e4))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
);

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
    const def = catalog.parts[change.after.part];
    assert.equal(boxSig(rp, def), boxSig(change.after, def));
    assert.equal(rp.rot ?? 0, change.after.rot ?? 0);
  }
  return patched;
}

/** Production builder fixture: 3001 base + real snapped 3004 target. */
function builderFixture() {
  const b = createBuilder({ catalog, meta: { name: 'phase42-adaptive', front: '+z' } });
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', on: 'base', stud: 0, step: 2, status: 'inferred' });
  const m = b.model();
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  return m;
}

function jointFixture() {
  const lower = { id: 'lower', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const upper = snap(lower, '3001', { id: 'upper', part: '3020', color: 4, step: 2, status: 'inferred' });
  const m = modelOf([lower, upper], 'phase42-joint');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  return m;
}

async function realReview(m) {
  const review = await runPartReview(m, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(review.ok, true);
  assert.deepEqual(review.errors, []);
  return review;
}

function partsOf(result) {
  return [...new Set(result.hypotheses.map((h) => h.changes[0].after.part))];
}

test('42C-01 adaptive=false remains byte-compatible; adaptive=true adds only stats.adaptive', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const args = { partIds: ['a'], review, maxTrials: 16 };
  const fixed = solvePartHypotheses(m, catalog, args);
  const explicitFalse = solvePartHypotheses(m, catalog, { ...args, adaptive: false });
  assert.deepEqual(explicitFalse, fixed, 'adaptive:false must be identical to omitted');
  const adaptive = solvePartHypotheses(m, catalog, { ...args, adaptive: true });
  assert.equal(adaptive.ok, true);
  assert.deepEqual(adaptive.errors, []);
  assert.equal(adaptive.applied, 0);
  assert.equal(adaptive.identityAccepted, false);
  assert.equal(adaptive.stats.adaptive.enabled, true);
  assert.ok(adaptive.stats.evaluated <= args.maxTrials);
  assert.equal(typeof adaptive.stats.truncated, 'boolean');
  // Existing stat keys are still present with their original types.
  for (const key of ['format', 'budget', 'targets', 'optionsGenerated', 'combinations',
    'evaluated', 'feasible', 'rejected', 'truncated', 'candidatesTruncated']) {
    assert.ok(Object.hasOwn(adaptive.stats, key), `missing legacy stat ${key}`);
  }
});

test('42C-02 fixed budget misses an extra legal design that adaptive finds (real review)', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const args = { partIds: ['a'], review, maxTrials: 16 };
  const fixed = solvePartHypotheses(m, catalog, args);
  const adaptive = solvePartHypotheses(m, catalog, { ...args, adaptive: true });
  assert.equal(fixed.ok, true);
  assert.equal(adaptive.ok, true);
  assert.equal(fixed.stats.evaluated <= 16, true);
  assert.equal(adaptive.stats.evaluated <= 16, true);
  assert.equal(partsOf(fixed).includes('11458'), false, 'fixed catalog cap cannot reach this design');
  const hit = adaptive.hypotheses.find((h) => h.changes[0].after.part === '11458');
  assert.ok(hit, `adaptive must find extra legal design; found ${JSON.stringify(partsOf(adaptive))}`);
  assert.equal(hit.changes[0].partId, 'a');
  replay(m, hit);
  assert.ok(adaptive.stats.adaptive.rounds.length >= 2, 'extra design must come from expanded rounds');
});

test('42C-03 narrow explicit alternatives are safely exhaustible in both modes', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const alts = ['3023', '11211', '11458'];
  const args = { partIds: ['a'], alternatives: { a: alts }, review, maxTrials: 24 };
  const fixed = solvePartHypotheses(m, catalog, args);
  const adaptive = solvePartHypotheses(m, catalog, { ...args, adaptive: true });
  for (const [mode, result] of [['fixed', fixed], ['adaptive', adaptive]]) {
    assert.equal(result.ok, true);
    assert.equal(result.stats.truncated, false, `${mode} must be exhaustive`);
    assert.equal(result.stats.evaluated, result.stats.combinations);
    assert.deepEqual(partsOf(result).sort(), [...alts].sort(), `${mode} must keep every named design`);
    for (const h of result.hypotheses) replay(m, h);
  }
  assert.equal(adaptive.stats.adaptive.stopReason, 'exhausted');
  assert.equal(adaptive.stats.adaptive.remainingCombinations, 0);
  assert.deepEqual(adaptive.stats.adaptive.nonExhaustiveReasons, []);
  assert.equal(adaptive.stats.adaptive.exhaustive, true);
});

test('42C-04 over-budget search abstains honestly and the flag reaches 41A ranking', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review, maxTrials: 3, adaptive: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.evaluated, 3);
  assert.equal(result.stats.truncated, true);
  assert.equal(result.stats.adaptive.stopReason, 'budget-exhausted');
  assert.ok(result.stats.adaptive.nonExhaustiveReasons.includes('trial-budget-exhausted'));
  assert.ok(result.blocked.some((b) => b.code === 'trial-budget-exhausted'));
  assert.ok(result.stats.adaptive.remainingCombinations > 0);
  const ranked = rankPartHypotheses(m, catalog, [], result.hypotheses, {
    truncated: result.stats.truncated,
  });
  assert.equal(ranked.ok, true);
  assert.equal(ranked.truncated, true, '41A must receive the solver truncation flag');
  assert.notEqual(ranked.decision, 'review-candidate', 'truncated search must never claim a unique candidate');
  assert.equal(ranked.bestId, null);
});

test('42C-05 zero budget evaluates nothing and reports honest stop reason', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review, maxTrials: 0, adaptive: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.evaluated, 0);
  assert.equal(result.hypotheses.length, 0);
  assert.equal(result.stats.truncated, true);
  assert.equal(result.stats.adaptive.stopReason, 'trial-budget-zero');
  assert.ok(result.blocked.some((b) => b.code === 'trial-budget-zero'));
  assert.ok(result.stats.adaptive.nonExhaustiveReasons.includes('trial-budget-zero'));
});

test('42C-06 explicit multi-target order and joint-only feasibility stay stable', () => {
  const m = jointFixture();
  const review = reviewFor(m.parts);
  const run = (alternatives) => solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'], alternatives, review, maxTrials: 24, adaptive: true,
  });
  const first = run({ lower: ['3020'], upper: ['3001'] });
  const reversed = run({ upper: ['3001'], lower: ['3020'] });
  assert.equal(first.ok, true);
  assert.equal(reversed.ok, true);
  assert.deepEqual(first, reversed, 'alternatives key order must not change adaptive output');
  const joint = first.hypotheses.find((h) => h.changes.length === 2
    && h.changes.some((c) => c.partId === 'lower' && c.after.part === '3020'));
  assert.ok(joint, 'joint-only branch must be reachable');
  assert.equal(first.hypotheses.some((h) => h.changes.length === 1 && h.changes[0].partId === 'lower'), false,
    'lower-only replacement stays infeasible; only a joint branch changes it');
  replay(m, joint);
  assert.ok(first.stats.evaluated <= 24);
});

test('42C-07 locks, frozen endpoints and mechanisms stay fail-closed under adaptive', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const locked = clone(review);
  locked.parts.find((row) => row.partId === 'a').locked = true;
  locked.parts.find((row) => row.partId === 'a').effectiveLocked = true;
  const lockedResult = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review: locked, maxTrials: 24, adaptive: true,
  });
  assert.equal(lockedResult.ok, true);
  assert.equal(lockedResult.stats.evaluated, 0);
  assert.equal(lockedResult.hypotheses.length, 0);
  assert.ok(lockedResult.blocked.some((b) => b.code === 'target-locked'));

  const jm = jointFixture();
  const frozen = solvePartHypotheses(jm, catalog, {
    partIds: ['lower'],
    alternatives: { lower: ['3020'] },
    review: reviewFor(jm.parts, { upper: { status: 'confirmed', confirmedLock: true, effectiveLocked: true } }),
    maxTrials: 24,
    adaptive: true,
  });
  assert.equal(frozen.ok, true);
  assert.equal(frozen.hypotheses.some((h) => h.changes.some((c) => c.partId === 'lower' && c.after.part === '3020')), false,
    'frozen non-target connection endpoint must still reject');
});

test('42C-08 determinism, input immutability, bounded budgets and no no-op hypotheses', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const before = JSON.stringify({ m, review });
  for (const budget of [0, 1, 5, 16, 24, 100]) {
    const args = { partIds: ['a'], review, maxTrials: budget, adaptive: true };
    const a = solvePartHypotheses(m, catalog, args);
    const b = solvePartHypotheses(m, catalog, args);
    assert.deepEqual(a, b, `budget ${budget} must be deterministic`);
    assert.ok(a.stats.evaluated <= budget, `budget ${budget} must not be exceeded`);
    assert.ok(a.stats.adaptive.rounds.length <= 3);
    const basePart = m.parts.find((p) => p.id === 'a');
    const signatures = new Set();
    for (const h of a.hypotheses) {
      const after = h.changes[0].after;
      assert.notDeepEqual(effectivePoseState(after), effectivePoseState(basePart), 'no 41A effective-pose no-op');
      const signature = JSON.stringify([after.part, after.at, after.rot ?? 0, after.up || '+y', after.snap ?? null]);
      assert.equal(signatures.has(signature), false, 'duplicate valid candidate');
      signatures.add(signature);
    }
  }
  assert.equal(JSON.stringify({ m, review }), before, 'inputs must remain byte-identical');
});

test('42C-09 exact budget exhaustion on repeated explicit candidates is not truncated', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const alts = ['3023', '11211', '11458'];
  const run = (maxTrials) => solvePartHypotheses(m, catalog, {
    partIds: ['a'], alternatives: { a: alts }, review, maxTrials, adaptive: true,
  });
  const exact = run(3);
  assert.equal(exact.stats.evaluated, 3);
  assert.equal(exact.stats.combinations, 3);
  assert.equal(exact.stats.adaptive.remainingCombinations, 0);
  assert.equal(exact.stats.truncated, false, 'exactly exhausting three unique branches must not claim truncation');
  assert.equal(exact.stats.adaptive.stopReason, 'exhausted');
  assert.equal(exact.stats.adaptive.exhaustive, true);
  assert.deepEqual(exact.stats.adaptive.nonExhaustiveReasons, []);
  const partial = run(2);
  assert.equal(partial.stats.evaluated, 2);
  assert.equal(partial.stats.adaptive.remainingCombinations, 1);
  assert.equal(partial.stats.truncated, true);
  assert.equal(partial.stats.adaptive.stopReason, 'budget-exhausted');
  const spare = run(6);
  assert.equal(spare.stats.evaluated, 3, 'later repeated rounds must not recharge budget');
  assert.equal(spare.stats.adaptive.remainingCombinations, 0);
  assert.equal(spare.stats.truncated, false);
});

test('42C-10 transient seed quota is cleared when later rounds cover all explicit branches', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const alts = ['3023', '11211', '11458', '2877', '30136', '98283'];
  for (const maxTrials of [6, 16, 24]) {
    const r = solvePartHypotheses(m, catalog, {
      partIds: ['a'], alternatives: { a: alts }, review, maxTrials, adaptive: true,
    });
    assert.equal(r.ok, true);
    assert.equal(r.stats.evaluated, 6);
    assert.equal(r.stats.combinations, 6);
    assert.equal(r.stats.adaptive.remainingCombinations, 0);
    assert.equal(r.stats.truncated, false, `budget ${maxTrials}: covered seed quota must not linger`);
    assert.equal(r.stats.candidatesTruncated, 0);
    assert.equal(r.stats.adaptive.exhaustive, true);
    assert.deepEqual(r.stats.adaptive.nonExhaustiveReasons, []);
    assert.equal(r.blocked.some((b) => b.code === 'candidate-options-truncated'), false);
    assert.deepEqual(partsOf(r).sort(), [...alts].sort());
    for (const h of r.hypotheses) replay(m, h);
  }
});

test('42C-11 catalog hard cap stays honest and is counted once in automatic mode', async () => {
  const m = builderFixture();
  const review = await realReview(m);
  const exact = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review, maxTrials: 16, adaptive: true,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.stats.truncated, true);
  assert.equal(exact.stats.candidatesTruncated, 90, '102 catalog designs minus 12 finally covered = 90');
  assert.equal(exact.stats.adaptive.catalogCoverage[0].full, 102);
  assert.equal(exact.stats.adaptive.catalogCoverage[0].covered, 12);
  assert.equal(exact.stats.adaptive.catalogCoverage[0].omitted, 90);
  assert.equal(exact.stats.adaptive.exhaustive, false);
  assert.ok(exact.stats.adaptive.nonExhaustiveReasons.includes('candidate-families-truncated'));
  assert.equal(exact.stats.adaptive.stopReason, 'hard-cap', 'unresolved catalog cap must stop as hard-cap');
  const catalogBlocked = exact.blocked.filter((b) => b.code === 'candidate-families-truncated');
  assert.equal(catalogBlocked.length, 1);
  assert.equal(catalogBlocked[0].partId, 'a');
  assert.equal(catalogBlocked[0].omitted, 90);
  assert.ok(exact.blocked.some((b) => b.code === 'frozen-anchor-prefiltered'), 'non-truncation diagnostics must survive');
  assert.ok(exact.stats.adaptive.rounds.every((round) => round.exclusions
    .every((entry) => Number.isInteger(entry.omitted) && typeof entry.msg === 'string')),
  'round logs must expose readable omitted counts, not internal keys');
  assert.ok(exact.stats.adaptive.partNumbersCovered > 0);
  assert.ok(exact.stats.adaptive.rounds.some((round) => round.round === 'seed'));
  const tiny = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review, maxTrials: 2, adaptive: true,
  });
  assert.equal(tiny.stats.evaluated, 2);
  assert.equal(tiny.stats.truncated, true, 'seed-only budget must not clear real truncation');
  assert.equal(tiny.stats.candidatesTruncated, 98);
  assert.ok(tiny.stats.adaptive.remainingCombinations > 0);
  assert.equal(tiny.stats.adaptive.stopReason, 'budget-exhausted');
  const zero = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review, maxTrials: 0, adaptive: true,
  });
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.stats.truncated, true);
  assert.equal(zero.stats.candidatesTruncated, 98);
  assert.equal(zero.stats.adaptive.stopReason, 'trial-budget-zero');
});

test('42C-12 multi-target catalog truncation is counted per instance and never merged', async () => {
  const m = jointFixture();
  const review = reviewFor(m.parts);
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'], review, maxTrials: 16, adaptive: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.truncated, true);
  const coverage = result.stats.adaptive.catalogCoverage;
  assert.equal(coverage.length, 2);
  assert.deepEqual(coverage.map((row) => row.partId), ['lower', 'upper']);
  for (const row of coverage) {
    assert.equal(row.full, 76);
    assert.equal(row.covered, 12);
    assert.equal(row.omitted, 64);
  }
  assert.equal(result.stats.candidatesTruncated, 128, '64 omitted designs per target, not 1 and not 144');
  const catalogBlocked = result.blocked.filter((b) => b.code === 'candidate-families-truncated');
  assert.equal(catalogBlocked.length, 2);
  assert.deepEqual(catalogBlocked.map((b) => [b.partId, b.omitted]), [['lower', 64], ['upper', 64]]);
  assert.ok(result.stats.adaptive.rounds.every((round) => round.exclusions
    .every((entry) => typeof entry.msg === 'string' && entry.msg.length > 8 && !entry.msg.startsWith('['))),
  'exclusions must be readable, not raw JSON keys');
  assert.equal(result.stats.adaptive.stopReason, 'budget-exhausted');
  assert.equal(result.stats.evaluated <= 16, true);
});
