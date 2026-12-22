// Phase 41 B: finite multi-instance hypotheses, real connector grammar and strict replay.
// Self-contained fixtures + real merged catalog; no writes, no network, no fixtures outside this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors, snapPart } from '../src/core/connectors/matching.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { solvePartHypotheses } from '../src/core/repair/part-hypotheses.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import {
  collectHypothesisLocks,
  effectivePoseState,
  physicalPoseStateKey,
} from '../src/core/repair/part-hypotheses-candidates.js';
import { buildFixture } from '../tools/bench-corrections.mjs';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};

const model = (parts, name = 'phase41-fixture') => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name },
  parts,
  steps: parts.map((p, i) => ({ n: i + 1, title: `step ${i + 1}` })),
});

const snap = (parent, parentPart, spec, stud = 0, receptor = 0) => {
  const solved = snapPart(
    parent, catalog.parts[parentPart], stud,
    { ...spec }, catalog.parts[spec.part], receptor
  );
  return { ...solved, snap: { on: parent.id, stud, receptor } };
};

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
    const beforeKeys = new Set(Object.keys(original));
    for (const key of Object.keys(change.after)) {
      if (!beforeKeys.has(key)) assert.ok(['part', 'at', 'rootAt', 'rot', 'up', 'snot', 'snap'].includes(key));
    }
    for (const key of Object.keys(original)) {
      if (JSON.stringify(original[key]) !== JSON.stringify(change.after[key])) {
        assert.ok(['part', 'at', 'rootAt', 'rot', 'up', 'snot', 'snap'].includes(key), `forbidden change ${key}`);
      }
    }
    assert.equal(change.after.id, original.id);
    assert.equal(change.after.color, original.color);
    assert.equal(change.after.step, original.step);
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
    assert.equal(rp.up || '+y', change.after.up || '+y');
  }
  return patched;
}

function jointFixture() {
  const lower = { id: 'lower', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const upper = snap(lower, '3001', { id: 'upper', part: '3020', color: 4, step: 2, status: 'inferred' });
  const cap = snap(upper, '3020', { id: 'cap', part: '3004', color: 5, step: 3 });
  const m = model([lower, upper, cap], 'phase41-joint');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).warnings, []);
  return m;
}

function snotFixture() {
  const core = { id: 'core', part: '4733', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const sideAnchor = partConnectors(core, catalog.parts['4733']).studs.find((s) => s.dir === '+z');
  assert.ok(sideAnchor, 'fixture core must expose a real +z SNOT stud');
  const side = snap(core, '4733', { id: 'side', part: '3023', color: 4, step: 2, status: 'inferred' }, sideAnchor.index);
  const m = model([core, side], 'phase41-snot');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).warnings, []);
  return m;
}

test('41B-01 brick↔plate joint-only hypothesis: neither lower-only nor upper-only is required to be legal first', () => {
  const m = jointFixture();
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review: reviewFor(m.parts),
    maxTrials: 24,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.identityAccepted, false);
  assert.equal(result.applied, 0);
  const joint = result.hypotheses.find((h) => {
    const byId = new Map(h.changes.map((c) => [c.partId, c.after]));
    return byId.get('lower')?.part === '3020'
      && byId.get('upper')?.part === '3001'
      && JSON.stringify(byId.get('upper')?.at) === '[0,1,0]';
  });
  assert.ok(joint, 'must find simultaneous lower plate + upper brick with adjusted height');
  assert.equal(joint.changes.length, 2);
  assert.ok(Array.isArray(joint.connections));
  replay(m, joint);
  assert.equal(result.hypotheses.some((h) => h.changes.length === 1 && h.changes[0].partId === 'lower'), false);

  const tight = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review: reviewFor(m.parts),
    maxTrials: 2,
  });
  assert.ok(tight.hypotheses.some((h) => {
    const byId = new Map(h.changes.map((c) => [c.partId, c.after]));
    return byId.get('lower')?.part === '3020' && byId.get('upper')?.part === '3001';
  }), 'joint identity-changing branch must be reachable within a tiny budget');
});

test('41B-02 slope orientation hypotheses use real snapPart rotations and replay cleanly', () => {
  const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const slp = snap(base, '3001', { id: 'slp', part: '3039', color: 4, step: 2, status: 'inferred' });
  const m = model([base, slp], 'phase41-slope');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['slp'],
    alternatives: { slp: ['3039'] },
    review: reviewFor(m.parts),
    maxTrials: 24,
  });
  assert.equal(result.ok, true);
  const rotated = result.hypotheses.filter((h) => h.changes[0].after.part === '3039' && h.changes[0].after.rot !== 0);
  assert.ok(rotated.some((h) => h.changes[0].after.rot === 90));
  assert.ok(rotated.some((h) => h.changes[0].after.rot === 180));
  for (const h of rotated.slice(0, 2)) replay(m, h);
});

test('41B-03 SNOT side mount: compatible bottom socket feasible, clip/hole-only design rejected', () => {
  const m = snotFixture();
  const feasible = solvePartHypotheses(m, catalog, {
    partIds: ['side'], alternatives: { side: ['3024'] }, review: reviewFor(m.parts), maxTrials: 24,
  });
  assert.equal(feasible.ok, true);
  const sideMount = feasible.hypotheses.find((h) => h.changes[0].after.part === '3024' && h.changes[0].after.up === '+z');
  assert.ok(sideMount, 'a real bottom socket must be accepted on the SNOT side stud');
  replay(m, sideMount);

  const incompatible = solvePartHypotheses(m, catalog, {
    partIds: ['side'], alternatives: { side: ['18654'] }, review: reviewFor(m.parts), maxTrials: 24,
  });
  assert.equal(incompatible.hypotheses.some((h) => h.changes[0].after.part === '18654'), false,
    'hole-only technic part cannot accept a side stud');
});

test('41B-04 review/confirmed/userFact locks and mechanisms fail closed', () => {
  const m = jointFixture();
  const lockedReview = reviewFor(m.parts, { lower: { locked: true, effectiveLocked: true, lockReason: 'user lock' } });
  const locked = solvePartHypotheses(m, catalog, {
    partIds: ['lower'], alternatives: { lower: ['3020'] }, review: lockedReview, maxTrials: 24,
  });
  assert.equal(locked.ok, true);
  assert.equal(locked.hypotheses.length, 0);
  assert.ok(locked.blocked.some((b) => b.code === 'target-locked' && b.partId === 'lower'));

  const confirmed = solvePartHypotheses(m, catalog, {
    partIds: ['upper'],
    alternatives: { upper: ['3020'] },
    review: reviewFor(m.parts),
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'keep-upper', partIds: ['upper'] }] },
    maxTrials: 24,
  });
  assert.equal(confirmed.hypotheses.length, 0);
  assert.ok(confirmed.blocked.some((b) => b.code === 'target-locked' && b.partId === 'upper'));

  const missing = solvePartHypotheses(m, catalog, { partIds: ['lower'], alternatives: { lower: ['3020'] } });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.code === 'review-required'));

  const mech = cloneModel(m);
  mech.mechanisms = [{ id: 'hinge', parts: ['upper'], type: 'hinge' }];
  const mechResult = solvePartHypotheses(mech, catalog, {
    partIds: ['upper'], alternatives: { upper: ['3020'] }, review: reviewFor(mech.parts), maxTrials: 24,
  });
  assert.equal(mechResult.hypotheses.length, 0);
  assert.equal(mechResult.ok, false);
  assert.ok(mechResult.errors.some((e) => e.code === 'baseline-invalid'));
});

function cloneModel(m) { return JSON.parse(JSON.stringify(m)); }

test('41B-05 frozen non-target connection endpoints cannot be altered', () => {
  const m = jointFixture();
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['lower'],
    alternatives: { lower: ['3020'] },
    review: reviewFor(m.parts, { upper: { status: 'confirmed', confirmedLock: true, effectiveLocked: true } }),
    maxTrials: 24,
  });
  assert.equal(result.ok, true);
  assert.equal(result.hypotheses.some((h) => h.changes.some((c) => c.partId === 'lower' && c.after.part === '3020')), false);
  assert.ok(result.blocked.length > 0);
});

test('41B-06 fieldConstraints freeze position: only identity search is allowed', () => {
  const base = { id: 'base', part: '3005', color: 1, at: [0, 0, 0], step: 1 };
  const upper = { id: 'upper', part: '3005', color: 4, at: [0, 3, 0], step: 2, status: 'inferred', snap: { on: 'base', stud: 0, receptor: 0 } };
  const m = model([base, upper], 'phase41-field');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  const digest = 'a'.repeat(64);
  const fieldConstraints = {
    format: 'brickkit-field-constraints/1',
    modelSha256: digest,
    entries: [{
      partId: 'upper',
      authority: 'user-confirmed',
      confirmed: ['color', 'connection', 'mechanism'],
      search: ['identity'],
    }],
  };
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['upper'],
    alternatives: { upper: ['3005'] },
    review: reviewFor(m.parts),
    modelSha256: digest,
    fieldConstraints,
    maxTrials: 24,
  });
  assert.equal(result.ok, true);
  for (const h of result.hypotheses) {
    const after = h.changes[0].after;
    assert.deepEqual(after.at, upper.at);
    assert.deepEqual(after.snap, upper.snap);
    assert.equal(after.rot ?? 0, upper.rot ?? 0);
    assert.equal(after.up || '+y', upper.up || '+y');
    replay(m, h);
  }
});

test('41B-07 budgets, truncation, deterministic replay and read-only inputs', () => {
  const m = jointFixture();
  const review = reviewFor(m.parts);
  const before = JSON.stringify({ m, review });
  const zero = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'], alternatives: { lower: ['3020'], upper: ['3001'] }, review, maxTrials: 0,
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.hypotheses.length, 0);
  assert.equal(zero.stats.truncated, true);
  assert.ok(zero.blocked.some((b) => b.code === 'trial-budget-zero'));

  const one = solvePartHypotheses(m, catalog, {
    partIds: ['lower', 'upper'], alternatives: { lower: ['3020'], upper: ['3001'] }, review, maxTrials: 1,
  });
  assert.equal(one.stats.evaluated, 1);
  assert.equal(one.stats.truncated, true);
  assert.ok(one.stats.evaluated <= 1);

  const args = {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review,
    maxTrials: 24,
  };
  const a = solvePartHypotheses(m, catalog, args);
  const b = solvePartHypotheses(m, catalog, args);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify({ m, review }), before, 'inputs must remain byte-identical');
  for (const h of a.hypotheses) replay(m, h);
});


function canonicalFixture(design) {
  const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const a = snap(base, '3001', { id: 'a', part: design, color: 4, step: 2, status: 'inferred' });
  const m = model([base, a], 'phase41-canonical');
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).errors, []);
  assert.deepEqual(validate(m, catalog, STRICT_OPTS).warnings, []);
  return m;
}

test('41B-08 explicit canonical alternatives are not crowded out by same-part pose variants', () => {
  const pairs = [['3020', '3001'], ['3004', '3023'], ['3005', '3024'], ['3003', '3039'], ['3039', '3003']];
  for (const [design, alternative] of pairs) {
    const m = canonicalFixture(design);
    const result = solvePartHypotheses(m, catalog, {
      partIds: ['a'],
      alternatives: { a: [alternative] },
      review: reviewFor(m.parts),
      maxTrials: 100,
    });
    assert.equal(result.ok, true, `explicit ${design}→${alternative} must be input-valid`);
    const named = result.hypotheses.filter((h) => h.changes[0].after.part === alternative);
    assert.ok(named.length > 0, `explicit ${design}→${alternative} must yield the named real alternative`);
    for (const h of named.slice(0, 2)) replay(m, h);
  }
});

test('41B-09 auto catalog families cover canonical brick↔plate and flat brick↔same-footprint slope', () => {
  const cases = [
    ['3020', 'brick'],
    ['3004', 'plate'],
    ['3005', 'plate'],
    ['3003', 'slope'],
    ['3039', 'brick'],
  ];
  for (const [design, expectedKind] of cases) {
    const m = canonicalFixture(design);
    const result = solvePartHypotheses(m, catalog, {
      partIds: ['a'], review: reviewFor(m.parts), maxTrials: 100,
    });
    assert.equal(result.ok, true);
    const hit = result.hypotheses.find((h) => {
      const def = catalog.parts[h.changes[0].after.part];
      return def && def.kind === expectedKind;
    });
    assert.ok(hit, `auto ${design} must cover a ${expectedKind} family alternative`);
    replay(m, hit);
  }
});

test('41B-10 generation diagnostics are deduplicated and truncation count is disclosed', () => {
  const m = canonicalFixture('3004');
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['a'],
    alternatives: { a: ['3023'] },
    review: reviewFor(m.parts),
    maxTrials: 100,
  });
  const keys = result.blocked.map((b) => JSON.stringify([b.partId || '', b.code, b.msg]));
  assert.equal(new Set(keys).size, keys.length, 'blocked diagnostics must not repeat');
  assert.ok(result.stats.candidatesTruncated > 0, 'candidate-space truncation must be counted');
  assert.equal(result.stats.truncated, true);
  assert.ok(result.blocked.some((b) => b.code === 'candidate-options-truncated'));
});

test('41B-11 malformed or contradictory fresh review fails closed', () => {
  const m = canonicalFixture('3020');
  const withErrors = { ...reviewFor(m.parts), errors: [{ code: 'bad' }] };
  const badErrors = solvePartHypotheses(m, catalog, {
    partIds: ['a'], alternatives: { a: ['3001'] }, review: withErrors, maxTrials: 100,
  });
  assert.equal(badErrors.ok, false);
  assert.ok(badErrors.errors.some((e) => e.code === 'review-has-errors'));

  const wrongParts = reviewFor(m.parts);
  for (const row of wrongParts.parts) row.part = '99999999';
  const badParts = solvePartHypotheses(m, catalog, {
    partIds: ['a'], alternatives: { a: ['3001'] }, review: wrongParts, maxTrials: 100,
  });
  assert.equal(badParts.ok, false);
  assert.ok(badParts.errors.some((e) => e.code === 'review-part-mismatch'));

  const missingLock = reviewFor(m.parts);
  delete missingLock.parts[0].effectiveLocked;
  const badLock = solvePartHypotheses(m, catalog, {
    partIds: ['a'], alternatives: { a: ['3001'] }, review: missingLock, maxTrials: 100,
  });
  assert.equal(badLock.ok, false);
  assert.ok(badLock.errors.some((e) => e.code === 'review-lock-field-invalid'));

  const unknown = solvePartHypotheses(m, catalog, {
    partIds: ['a'], alternatives: { a: ['99999999'] }, review: reviewFor(m.parts), maxTrials: 100,
  });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((e) => e.code === 'unknown-candidate-part'));
});

test('41B-12 mechanism group members are protected and multi-target collision replay stays strict', () => {
  const m = model([{ id: 'p', part: '3005', color: 1, at: [0, 0, 0], step: 1 }], 'phase41-mech-group');
  m.mechanisms = [{ id: 'hinge', type: 'hinge', parts: [], groups: [{ id: 'g', parts: ['p'] }] }];
  const locks = collectHypothesisLocks(m, undefined, undefined).locked;
  assert.ok(locks.has('p'), 'mechanism.groups[].parts must be protected');

  const joint = jointFixture();
  const result = solvePartHypotheses(joint, catalog, {
    partIds: ['lower', 'upper'],
    alternatives: { lower: ['3020'], upper: ['3001'] },
    review: reviewFor(joint.parts),
    maxTrials: 100,
  });
  assert.equal(result.ok, true);
  const multi = result.hypotheses.filter((h) => h.changes.length === 2);
  assert.ok(multi.length > 0);
  for (const h of multi) replay(joint, h);
});

test('41B-13 real runPartReview protected-base case keeps every explicitly named design', async () => {
  const cases = [
    ['3004', ['3023', '11211']],
    ['3004', ['11211', '3023']],
    ['3003', ['3022', '3039']],
    ['3003', ['3039', '3022']],
  ];
  for (const [design, alternatives] of cases) {
    const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
    const snapped = snap(base, '3001', { id: 'a', part: design, color: 4, step: 2, status: 'inferred' });
    const m = model([base, snapped], 'phase41-real-review');
    const review = await runPartReview(m, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
    assert.equal(review.ok, true);
    assert.equal(review.errors.length, 0);
    assert.ok(review.parts.find((row) => row.partId === 'base')?.effectiveLocked === true,
      'real review must protect the base because a snaps onto it');

    const result = solvePartHypotheses(m, catalog, {
      partIds: ['a'], alternatives: { a: alternatives }, review, maxTrials: 100,
    });
    assert.equal(result.ok, true);
    const returned = [...new Set(result.hypotheses.map((h) => h.changes[0].after.part))];
    for (const partNo of alternatives) {
      assert.ok(returned.includes(partNo), `real-review case ${design} must include ${partNo}`);
    }
    assert.equal(result.stats.evaluated, 2);
    assert.equal(result.stats.truncated, false,
      'frozen-anchor prefilter must make same-anchor explicit replacements exhaustible');
    assert.equal(result.stats.candidatesTruncated, 0);
    for (const h of result.hypotheses) replay(m, h);
  }
});

test('41B-14 no-snap large-family search discloses catalog truncation', () => {
  const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const a = { id: 'a', part: '3004', color: 4, at: [0, 3, 0], step: 2, status: 'inferred' };
  const m = model([base, a], 'phase41-no-snap');
  const result = solvePartHypotheses(m, catalog, {
    partIds: ['a'], review: reviewFor(m.parts), maxTrials: 100,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stats.truncated, true);
  assert.ok(result.stats.candidatesTruncated > 0, 'catalog-family cap must be counted');
  assert.ok(result.blocked.some((b) => b.code === 'candidate-families-truncated' || b.code === 'candidate-options-truncated'));
});

test('41B-15 direct-at no-op defaults never reach 41A and auto families keep multiple representatives', async () => {
  const m = buildFixture('single', 1);
  const review = await runPartReview(m, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(review.ok, true);
  assert.equal(review.errors.length, 0);
  const target = m.parts.find((p) => p.id === 'target');
  assert.equal(target.rot, undefined, 'fixture target must exercise omitted default rot');

  const explicit = solvePartHypotheses(m, catalog, {
    partIds: ['target'], alternatives: { target: ['3022'] }, review, maxTrials: 100,
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.stats.evaluated, 1);
  assert.equal(explicit.hypotheses.length, 1);
  assert.equal(explicit.hypotheses[0].changes[0].after.part, '3022');
  assert.equal(explicit.hypotheses.some((h) => h.changes[0].after.part === target.part), false,
    'adding omitted rot/up defaults must not produce a second no-op hypothesis');
  for (const h of explicit.hypotheses) {
    const after = h.changes[0].after;
    assert.notDeepEqual(effectivePoseState(after), effectivePoseState(target));
    assert.notEqual(
      physicalPoseStateKey(after, catalog, { parts: m.parts.map((p) => (p.id === 'target' ? after : p)) }),
      physicalPoseStateKey(target, catalog, m)
    );
    replay(m, h);
  }

  const auto = solvePartHypotheses(m, catalog, { partIds: ['target'], review, maxTrials: 100 });
  assert.equal(auto.ok, true);
  const parts = new Set(auto.hypotheses.map((h) => h.changes[0].after.part));
  assert.ok(parts.has('3022'), 'auto family must include common thin plate 3022');
  assert.ok(parts.has('3039'), 'auto family must still include same-footprint slope 3039');
  for (const h of auto.hypotheses) {
    const after = h.changes[0].after;
    assert.notDeepEqual(effectivePoseState(after), effectivePoseState(target),
      'no auto hypothesis may be a 41A effective-pose no-op');
    assert.notEqual(
      physicalPoseStateKey(after, catalog, { parts: m.parts.map((p) => (p.id === 'target' ? after : p)) }),
      physicalPoseStateKey(target, catalog, m),
      'no auto hypothesis may be a physical no-op'
    );
  }
  assert.equal(auto.stats.truncated, true, 'large catalog search must keep honest truncation');
  assert.ok(auto.stats.candidatesTruncated > 0);
});
