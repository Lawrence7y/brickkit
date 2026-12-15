import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePartVisual } from '../src/core/photos/part-visual.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import * as visibility from '../src/core/repair/visibility.js';

// A 6×6 base plate plus a small 1×2 mark lets a controlled perturbation stay
// inside the global silhouette fit, so per-part attribution is actually tested
// (instead of collapsing the whole view into "unknown" for every case).
const catalog = {
  colors: { '4': { hex: '#B40000' }, '2': { hex: '#00852B' }, '15': { hex: '#F4F4F4' } },
  parts: {
    plate: { size: [6, 6], h: 1, kind: 'plate' },
    rect: { size: [8, 2], h: 1, kind: 'plate' },
    mark: { size: [2, 1], h: 1, kind: 'plate' },
    tiny: { size: [1, 1], h: 1, kind: 'plate' },
  },
};
const base = { parts: [
  { id: 'base', part: 'plate', color: 15, at: [0, 0, 0], rot: 0 },
  { id: 'mark', part: 'mark', color: 4, at: [1, 1, 1], rot: 0 },
] };

function photo(model = base, camera = { azimuth: 0, elevation: 0, roll: 0 }, extra = {}) {
  const f = projectModelBoxesOrtho(model, catalog, {
    az: camera.azimuth, el: camera.elevation, roll: camera.roll,
    w: 128, h: 128, pad: 0.08, shading: false, ...extra,
  });
  return { rgba: f.rgba, photoMask: f.mask, w: f.w, h: f.h, camera };
}
function evalAgainst(candidate, observed = photo(), camera = observed.camera, maskEvidence = null) {
  return evaluatePartVisual(candidate, catalog, { ...observed, camera, maskEvidence });
}
function row(report, id) { return report.parts.find((p) => p.id === id); }

test('baseline: single global pose, unique-owner pixels and consistent evidence', () => {
  const r = evalAgainst(base);
  assert.equal(r.status, 'evaluated');
  assert.equal(r.alignment.method, 'one-global-scale-translation-with-declared-roll');
  assert.equal(r.alignment.rollApplied, 0);
  assert.deepEqual(r.pose, { az: 0, el: 0, roll: 0, resolution: [128, 128], pad: 0.08 });
  assert.ok(r.alignment.silhouetteIoU > 0.95);
  assert.equal(r.ownerSource.startsWith('T4 projectVisibleOwners'), true);
  assert.equal(r.coverage.judgeableRatio, 1);
  for (const part of r.parts) {
    assert.equal(part.visiblePixels, part.evidence.uniqueOwnerPixels, 'visible pixels must be owner pixels');
    assert.equal(part.status, 'consistent');
    assert.deepEqual(part.unknown, []);
  }
  assert.equal(typeof visibility.projectVisibleOwners, 'function');
});

test('controlled color replacement is a colour mismatch on the replaced part only', () => {
  const changed = structuredClone(base); changed.parts[1].color = 2;
  const r = evalAgainst(changed);
  assert.equal(row(r, 'mark').color, 'mismatch');
  assert.equal(row(r, 'mark').status, 'mismatch');
  assert.equal(row(r, 'base').status, 'consistent');
  assert.ok(row(r, 'mark').colorDistance > 72);
});

test('controlled position shift keeps one global fit and blames the moved part', () => {
  const moved = structuredClone(base); moved.parts[1].at[0] += 1;
  const r = evalAgainst(moved);
  assert.equal(r.alignment.gate.passed, true);
  assert.ok(r.alignment.silhouetteIoU >= 0.55 && r.alignment.silhouetteIoU < 0.95);
  assert.equal(row(r, 'mark').geometry, 'mismatch');
  assert.equal(row(r, 'mark').status, 'mismatch');
  assert.equal(row(r, 'base').status, 'consistent');
});

test('asymmetric rotation under a top view is never claimed consistent; a symmetric control stays consistent', () => {
  const top = photo(base, { azimuth: 0, elevation: 89.9, roll: 0 });
  const rotated = structuredClone(base); rotated.parts[1].rot = 90;
  const r = evalAgainst(rotated, top);
  assert.notEqual(row(r, 'mark').status, 'consistent');
  assert.equal(row(r, 'base').status, 'consistent');

  const withTiny = structuredClone(base);
  withTiny.parts.push({ id: 'sym', part: 'tiny', color: 2, at: [4, 1, 4], rot: 0 });
  const topTiny = photo(withTiny, { azimuth: 0, elevation: 89.9, roll: 0 });
  const spun = structuredClone(withTiny); spun.parts[2].rot = 90;
  const rs = evalAgainst(spun, topTiny);
  assert.equal(row(rs, 'sym').status, 'consistent', 'a 1×1 symmetric part must not be flagged for a 90° spin');
});

test('missing part makes the view unjudgeable instead of falsely consistent', () => {
  // The photo was taken before the mark existed: its silhouette is shorter, so
  // the single global fit must fail closed instead of blaming individual parts.
  const observed = photo({ parts: [base.parts[0]] });
  const r = evalAgainst(base, observed);
  assert.equal(r.status, 'unknown');
  assert.equal(r.counts.consistent, 0);
  assert.equal(r.counts.mismatch, 0);
  const reasons = r.parts.flatMap((p) => p.unknown);
  assert.ok(reasons.includes('camera-or-global-alignment-mismatch'));
  assert.equal(r.coverage.judgeable, 0);
});

test('model-internal occlusion gives the covered part zero owners and keeps it unknown', () => {
  const front = { parts: [
    { id: 'back', part: 'mark', color: 4, at: [1, 1, 1], rot: 0 },
    { id: 'front', part: 'mark', color: 2, at: [1, 1, 2], rot: 0 },
  ] };
  const r = evalAgainst(front, photo(front));
  assert.equal(row(r, 'back').evidence.uniqueOwnerPixels, 0);
  assert.equal(row(r, 'back').status, 'unknown');
  assert.ok(row(r, 'back').unknown.includes('insufficient-unique-owner-pixels'));
  assert.equal(row(r, 'front').status, 'consistent');
  assert.equal(r.coverage.judgeable, 1);
});

test('co-planar depth ties stay unknown and are never guessed', () => {
  const ties = { parts: [
    { id: 't1', part: 'mark', color: 4, at: [1, 1, 1], rot: 0 },
    { id: 't2', part: 'mark', color: 2, at: [1, 1, 1], rot: 0 },
  ] };
  const r = evalAgainst(ties, photo(ties));
  for (const id of ['t1', 't2']) {
    assert.equal(row(r, id).status, 'unknown');
    assert.ok(row(r, id).unknown.includes('ambiguous-depth-ties'));
  }
  assert.equal(r.coverage.judgeable, 0);
});

test('wrong manifest camera is reported as unknown, not as a bag of part errors', () => {
  // A 4:1 bar read through the wrong azimuth cannot match under one global fit.
  const bar = { parts: [{ id: 'bar', part: 'rect', color: 15, at: [0, 0, 0], rot: 0 }] };
  const observed = photo(bar, { azimuth: 90, elevation: 0, roll: 0 });
  const r = evalAgainst(bar, observed, { azimuth: 0, elevation: 0, roll: 0 });
  assert.equal(r.status, 'unknown');
  assert.equal(r.alignment.gate.passed, false);
  assert.ok(r.parts.every((p) => p.status === 'unknown' && p.unknown.includes('camera-or-global-alignment-mismatch')));
});

test('declared roll is applied once; a wrong roll fails closed', () => {
  const rolled = photo(base, { azimuth: 0, elevation: 0, roll: 12 });
  const good = evalAgainst(base, rolled, { azimuth: 0, elevation: 0, roll: 12 });
  assert.ok(good.alignment.silhouetteIoU > 0.9);
  assert.equal(row(good, 'mark').status, 'consistent');
  const bad = evalAgainst(base, rolled, { azimuth: 0, elevation: 0, roll: 0 });
  assert.equal(bad.alignment.gate.passed, false);
  assert.equal(bad.status, 'unknown');
});

test('mask evidence provenance gates the run and unknown reasons stay explicit', () => {
  const unreviewed = evalAgainst(base, photo(), undefined, {
    source: 'external-mask-png', verification: 'dual-sha256-verified', valid: true, reviewed: false, degraded: true,
  });
  assert.equal(unreviewed.status, 'unknown');
  assert.ok(unreviewed.parts.every((p) => p.unknown.includes('foreground-mask-unreviewed-or-degraded')));
  assert.equal(unreviewed.maskProvenance.reviewed, false);

  const rejected = evalAgainst(base, photo(), undefined, {
    source: 'external-mask-png', verification: 'rejected', valid: false, reviewed: true, degraded: true,
  });
  assert.equal(rejected.status, 'unknown');
  assert.ok(rejected.parts.every((p) => p.unknown.includes('foreground-mask-invalid') && p.unknown.includes('foreground-mask-verification-failed')));
});
