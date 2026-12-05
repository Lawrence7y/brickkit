import test from 'node:test';
import assert from 'node:assert/strict';
import { proposeParts } from '../src/core/convert/vlm/propose-parts.js';

const CAT = {
  parts: {
    '3941': { kind: 'round', size: [2, 2], h: 3 },
    '3037': { kind: 'slope', size: [4, 2], h: 3 },
    '4733': { kind: 'snot', size: [1, 1], h: 3 },
  },
};

const base = {
  format: 'brickbuild-observations',
  version: '2.0',
  photos: [{ id: 'p1' }],
  inventory: [],
};

test('inventory proposals use catalog parts and retain catalog-missing warnings', () => {
  const result = proposeParts({
    ...base,
    inventory: [{ feature: 'round', part: ['3941', '99999'], color: 72, count: [1, 1], evidence: ['p1'] }],
  }, CAT);
  assert.ok(result.proposals.some((proposal) => proposal.part === '3941'));
  assert.ok(result.warnings.some((warning) => warning.code === 'catalog-missing' && warning.part === '99999'));
});

test('surface hints map known parts and preserve unknown hints as shape hints', () => {
  const result = proposeParts({
    ...base,
    surfaces: [{ id: 'roof-left', kind: 'slope', rot: 90, region: { x: [0, 8], y: [18, 27], z: 0 }, partHints: ['3037', '00000'] }],
  }, CAT);
  assert.ok(result.proposals.some((proposal) => proposal.part === '3037' && proposal.source === 'surface'));
  assert.ok(result.shapeHints.some((hint) => hint.kind === 'slope' && hint.rot === 90 && hint.partHints.includes('00000')));
});

test('proposal order is deterministic for identical observations', () => {
  const observations = {
    ...base,
    inventory: [{ feature: 'core', part: ['4733'], color: 4, count: [1, 1] }],
    surfaces: [{ id: 's', kind: 'slope', partHints: ['3037'] }],
  };
  const first = proposeParts(observations, CAT);
  const second = proposeParts(observations, CAT);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});
