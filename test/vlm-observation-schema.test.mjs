import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OBSERVATION_SURFACE_KINDS,
  OBSERVATION_CAVITY_KINDS,
  validateObservationSet,
} from '../src/core/convert/vlm/observation-schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, name), 'utf8'));

const base = {
  format: 'brickbuild-observations',
  version: '2.0',
  photos: [{ id: 'p1' }],
  inventory: [],
};

test('observations v2 accepts the contract and scalar region planes', () => {
  const result = validateObservationSet({
    ...base,
    surfaces: [{ id: 'roof-left', kind: 'slope', region: { x: [0, 8], y: [18, 27], z: 0 }, evidence: ['p1'] }],
    cavities: [{ id: 'door', kind: 'through-hole', region: { x: [3, 6], y: [0, 18], z: 7 } }],
    assemblies: [{ id: 'armor', faces: '+z', up: '+z', snot: 0, evidence: ['p1'] }],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(OBSERVATION_SURFACE_KINDS, ['slope', 'cslope', 'round', 'tile', 'plate', 'arch', 'step', 'box']);
  assert.deepEqual(OBSERVATION_CAVITY_KINDS, ['through-hole', 'recess', 'hollow']);
});

test('v2 reports dedicated errors for region shape, non-integer and reversed ranges', () => {
  const malformed = validateObservationSet({
    ...base,
    surfaces: [{ id: 'bad', kind: 'box', region: { x: [0, 0], y: [0.5, 2], z: [1] } }],
  });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some((e) => e.code === 'obs-region-order'));
  assert.ok(malformed.errors.some((e) => e.code === 'obs-region-non-integer'));
  assert.ok(malformed.errors.some((e) => e.code === 'obs-region-invalid'));
});

test('v2 validates surface, cavity, up and snot enums', () => {
  const result = validateObservationSet({
    ...base,
    surfaces: [{ id: 'x', kind: 'unknown', region: { x: [0, 1] } }],
    cavities: [{ id: 'y', kind: 'unknown' }],
    assemblies: [
      { id: 'a', up: 'north' },
      { id: 'b', up: '+x', snot: 1.5 },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'obs-surface-kind'));
  assert.ok(result.errors.some((e) => e.code === 'obs-cavity-kind'));
  assert.ok(result.errors.some((e) => e.code === 'obs-assembly-up'));
  assert.ok(result.errors.some((e) => e.code === 'obs-snot-invalid'));
});

test('unknown evidence is a warning with a stable code', () => {
  const result = validateObservationSet({
    ...base,
    surfaces: [{ id: 's', kind: 'tile', evidence: ['missing-photo'] }],
  });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'obs-evidence-unknown'));
});

test('legacy v1 observations remain accepted, including the real manifests', () => {
  for (const file of ['examples/mecha.observations.json', 'examples/lantern.observations.v10.json']) {
    const result = validateObservationSet(readJson(file));
    assert.equal(result.ok, true, `${file}: ${JSON.stringify(result)}`);
  }
});

test('legacy format failures retain obs-format', () => {
  const result = validateObservationSet({ format: 'brickbuild', version: '2.0' });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === 'obs-format'));
});
