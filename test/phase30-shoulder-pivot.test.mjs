import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeCatalogParts } from '../src/core/core.js';
import { diagnosePivots } from '../src/core/repair/pivot-check.js';
import { runCli } from '../tools/plan-repair.mjs';

const read = path => JSON.parse(fs.readFileSync(new URL('../' + path, import.meta.url)));
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
function sample(x = 0) {
  const parts = [
    { id: 'holder', part: '44301', at: [x, 0, 0], rot: 0, step: 1, color: 14 },
    { id: 'leaf', part: '44302', at: [x, 0, 3], rot: 180, step: 1, color: 1 },
  ];
  const joint = { id: 'fold', parts: ['leaf'], pivot: [x + 0.5, 1.5, 2.5], axis: [1, 0, 0], restAngle: -20 };
  return { parts, subassemblies: [joint] };
}

test('axis offset converts plates to studs, ignores along-axis displacement and retains locks', () => {
  const model = sample(12);
  model.subassemblies[0].pivot[0] += 1;
  const copy = structuredClone(model);
  const report = diagnosePivots(model, catalog, { lockedIds: ['holder'] });
  assert.deepEqual(model, copy);
  const [row] = report.groups;
  assert.equal(row.decision, 'reject');
  assert.ok(Math.abs(row.axes[0].offsetStuds - 0.2) < 1e-8);
  assert.deepEqual(row.alignedPivot, [12.5, 1, 2.5]);
  assert.ok(row.reasons.includes('locked'));
  assert.ok(row.reasons.includes('no-declared-range'));
  assert.equal(row.rigidGroups[0].supportEdgeCount, 1);
  assert.ok(row.reasons.includes('no-independent-support'));
  assert.equal(row.aligned.checks[0].samples.at(-1).angle, -20);
  assert.equal(row.aligned.checks[0].samples[0].angle, 0);
});

test('a geometric clone with unknown family is never a proven hinge', () => {
  const model = sample();
  model.parts[0].part = 'unknown';
  const [row] = diagnosePivots(model, { ...catalog, parts: { ...catalog.parts, unknown: catalog.parts['44301'] } }).groups;
  assert.ok(row.reasons.includes('unverified-interface'));
  assert.equal(row.axes.length, 0);
  assert.equal(row.aligned, undefined);
});

test('mechanism checks both endpoints of declared travel and rejects single support even without a seam warning', () => {
  const original = sample();
  const model = { parts: original.parts, mechanisms: [{ ...original.subassemblies[0], type: 'hinge', range: [-55, 30] }] };
  const [row] = diagnosePivots(model, catalog).groups;
  assert.ok(row.reasons.includes('no-independent-support'));
  for (const pose of [row.original, row.aligned]) {
    const range = pose.checks.find(c => c.kind === 'declared-range');
    assert.equal(range.samples[0].angle, -55);
    assert.equal(range.samples.at(-1).angle, 30);
    assert.equal(range.complete, true);
  }
  const limited = diagnosePivots(model, catalog, { maxSamples: 0 });
  assert.equal(limited.samples, 0);
  assert.ok(limited.groups[0].reasons.includes('sample-budget'));
});

test('CLI inspects the planned model without changing the partial repair', () => {
  const file = 'test/fixtures/astra-mecha/raw/model.brick.json';
  const result = runCli([file, '--local-joint-repair', '--pivot-check', '--json'], { catalog });
  assert.equal(result.exitCode, 1, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.status, 'partial');
  assert.equal(plan.model, undefined);
  assert.equal(plan.pivotCheck.groups.length, 4);
  assert.equal(plan.pivotCheck.added.length, 4);
  assert.deepEqual(plan.pivotCheck.aligned.errors, []);
  for (const row of plan.pivotCheck.groups) {
    assert.equal(row.decision, 'reject');
    assert.equal(row.original.rest.hingeEdgeCount, 0);
    assert.equal(row.aligned.rest.hingeEdgeCount, 1);
    assert.equal(row.newIssues[0].code, 'cantilever-single-stud');
    assert.equal(row.aligned.checks[0].samples.length, 10);
    assert.ok(row.aligned.checks[0].samples.every(s => s.hingeEdgeCount === 1 && !s.errors.length));
  }
});
