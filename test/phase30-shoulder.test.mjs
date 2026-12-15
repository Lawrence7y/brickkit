import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeCatalogParts, partConnectors, validate } from '../src/core/core.js';
import { proposeShoulderRepairs, verifyShoulderCandidate } from '../src/core/repair/shoulder.js';
import { planRepair } from '../src/core/repair/planner.js';

const read = file => JSON.parse(fs.readFileSync(new URL('../' + file, import.meta.url)));
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const check = model => validate(model, catalog, { seamAudit: true, motionAudit: true });
function sample(x = 0) {
  const parts = [
    ['30383', 0, 0, 180], ['30383', 0, 3, 0], ['3022', 0, 1, 0], ['3020', 1, 0, 90],
    ['44302', 0, -3, 0], ['44302', 0, 5, 180],
  ].map(([part, y, z, rot], i) => ({ id: `unit${x}_${i}`, part, color: 4, at: [x, y, z], rot, step: y + 1 }));
  return { parts };
}
for (const x of [0, 17]) test(`independent upright pair, translated and renamed ${x}`, () => {
  const model = sample(x);
  const copy = structuredClone(model);
  const result = proposeShoulderRepairs(model, catalog);
  const [best] = result.candidates;
  assert.ok(best, JSON.stringify(result.diagnostics));
  assert.equal(best.source.plates.length, 1);
  assert.equal(best.source.members.length, 2);
  assert.deepEqual(check(best.model).errors, []);
  assert.deepEqual(model, copy);
  assert.ok(verifyShoulderCandidate(model, best.model, catalog, best.source));
  best.model.parts[2].at[0]++;
  assert.equal(verifyShoulderCandidate(model, best.model, catalog, best.source), false);
});
test('locks, metadata, unknown interface and budget fail closed', () => {
  const model = sample();
  const run = options => proposeShoulderRepairs(model, catalog, options);
  assert.equal(run({ maxEvaluations: 0 }).evaluations, 0);
  assert.ok(run({ maxEvaluations: 1 }).evaluations <= 1);
  assert.equal(run({ blockedIds: [model.parts[2].id] }).candidates.length, 0);
  model.parts[2].module = 'fixed';
  assert.equal(run().candidates.length, 0);
  const unknown = sample();
  const parts = { ...catalog.parts, unverified: catalog.parts['44302'] };
  for (const p of unknown.parts.slice(-2)) p.part = 'unverified';
  assert.equal(proposeShoulderRepairs(unknown, { ...catalog, parts }).candidates.length, 0);
});
test('raw side assembly stays partial with all motion declarations intact', () => {
  const model = read('test/fixtures/astra-mecha/raw/model.brick.json');
  const result = planRepair(model, catalog, { localJointRepair: true, includeModel: true });
  assert.equal(result.status, 'partial');
  assert.equal(result.model.parts.length, model.parts.length);
  assert.deepEqual(result.model.subassemblies, model.subassemblies);
  assert.deepEqual(check(result.model).errors.map(e => e.code), ['floating']);
  const step = result.steps[0].localJointRepair;
  assert.equal(step.plates.length, 2);
  // Counterfactual only. Changing a declared pivot is outside the repair contract.
  const aligned = structuredClone(result.model);
  for (const group of aligned.subassemblies) {
    const match = step.interfaces.find(m => group.parts.includes(m.anchorId));
    const anchor = aligned.parts.find(p => p.id === match.anchorId);
    const bar = partConnectors(anchor, catalog.parts[anchor.part]).studs.find(s => s.kind === 'bar');
    group.pivot = [...bar.pos];
  }
  const diagnostic = check(aligned);
  assert.deepEqual(diagnostic.errors, []);
  assert.equal(diagnostic.warnings.filter(w => w.code === 'cantilever-single-stud').length, 4);
  assert.equal(planRepair(model, catalog, { localJointRepair: true, lockedIds: step.plates.map(p => p.id) }).steps.length, 0);
  assert.equal(planRepair(model, catalog).steps.length, 0);
});
