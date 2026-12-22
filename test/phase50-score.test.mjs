import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { scoreVisualParts } from '../tools/score-visual-parts.mjs';

test('scores repeated parts one-to-one and separates color identity', () => {
  const result = scoreVisualParts({
    truth: [{ partNo: '3001', color: 4 }, { partNo: '3001', color: 4 }, { partNo: '3002', color: 1 }],
    baseline: [{ partNo: '3001', color: 4 }, { partNo: '3001', color: 5 }, { partNo: '3003', color: 1 }],
    proposed: [{ partNo: '3001', color: 4 }, { partNo: '3001', color: 4 }, { partNo: '3002', color: 1 }],
  });
  assert.equal(result.baseline.partF1, 2 / 3);
  assert.equal(result.baseline.partColorF1, 1 / 3);
  assert.equal(result.baseline.wrongColorCount, 1);
  assert.deepEqual(result.baseline.missing, [{ partNo: '3002', count: 1 }]);
  assert.deepEqual(result.baseline.extra, [{ partNo: '3003', count: 1 }]);
  assert.deepEqual(result.proposed, {
    partF1: 1, partColorF1: 1, missing: [], extra: [], missingCount: 0, extraCount: 0,
    wrongColorCount: 0, denominator: { predicted: 3, truth: 3 }, tp: 3, fp: 0, fn: 0,
    partColor: { tp: 3, fp: 0, fn: 0 }, precision: 1, recall: 1,
  });
});

test('handles empty sets with eval-gt-compatible convention', () => {
  const both = scoreVisualParts({ truth: [], baseline: [], proposed: [{ partNo: 'x', color: 0 }] });
  assert.equal(both.baseline.partF1, 1);
  assert.equal(both.proposed.partF1, 0);
  assert.equal(both.proposed.fp, 1);
});

test('rejects malformed and non-finite bounded inputs', () => {
  for (const bad of [
    { truth: null, baseline: [], proposed: [] },
    { truth: [{ partNo: '', color: 1 }], baseline: [], proposed: [] },
    { truth: [{ partNo: 'x', color: Infinity }], baseline: [], proposed: [] },
    { truth: [{ partNo: 'x', color: 1.5 }], baseline: [], proposed: [] },
  ]) assert.throws(() => scoreVisualParts(bad));
});

test('does not mutate inputs and reports public dev set availability without inventing truth', () => {
  const truth = [{ partNo: '3001', color: 4 }];
  const baseline = [{ partNo: '3001', color: 4 }];
  const proposed = [];
  const before = JSON.stringify({ truth, baseline, proposed });
  const result = scoreVisualParts({ truth, baseline, proposed });
  assert.equal(JSON.stringify({ truth, baseline, proposed }), before);
  const dataset = JSON.parse(fs.readFileSync('bench/fixtures/dataset.dev.v1.json', 'utf8'));
  assert.ok(Array.isArray(dataset.objects));
  const availability = dataset.objects.map((object) => ({
    objectId: object.objectId,
    evaluable: Boolean(object.truth || object.partBom || object.model),
    reason: object.truth || object.partBom || object.model ? '公开清单含可用模型/真值字段' : '公开清单未提供逐件真值',
  }));
  assert.ok(availability.length > 0);
  assert.equal(result.proposed.fn, 1);
});
