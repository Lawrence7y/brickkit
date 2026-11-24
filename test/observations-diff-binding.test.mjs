import test from 'node:test';
import assert from 'node:assert/strict';
import { checkObservations, OBS_FORMAT } from '../src/core/observations.js';
import { modelFingerprint } from '../src/core/diff-provenance.js';

const cat = { parts: {}, colors: {} };
const model = { format: 'brickbuild', version: '0.2', parts: [{ id: 'a', part: '3001', color: 4, at: [0, 0, 0] }] };
const obs = { format: OBS_FORMAT, photos: [{ id: 'front' }], inventory: [
  { feature: '红砖', part: '3001', color: 4, count: 1, evidence: ['front'] },
], decisions: [{ topic: '侧臂位置', evidence: ['front'], status: 'proven' }] };
const goodRow = { id: 'front', score: 0.7, silhouetteIoU: 0.8, peripheralIoU: 0.7, positionSim: 0.8, structureSim: 0.6, colorSim: 0.6, degraded: false };
const report = (row, input = model) => ({ provenance: { model: modelFingerprint(input) }, photos: [row] });
const check = (r) => checkObservations(obs, model, cat, { diffReport: r });

test('匹配的报告保留BOM与证据判定，且不修改输入', () => {
  const r = report(goodRow);
  const before = JSON.stringify({ r, model, obs });
  const result = check(r);
  assert.equal(result.ok, true);
  assert.equal(result.stats.diffBinding, 'matched');
  assert.deepEqual(result.errors, []);
  assert.equal(JSON.stringify({ r, model, obs }), before);
});

for (const [name, patch] of [
  ['轮廓失配', { silhouetteIoU: 0.53 }],
  ['外围失配', { peripheralIoU: 0.41 }],
  ['手性失配', { chiralMismatch: true }],
]) {
  test(`均分达标但${name}仍否决观察与定案`, () => {
    const result = check(report({ ...goodRow, ...patch }));
    assert.equal(result.ok, false);
    assert.equal(result.errors.filter(e => e.code === 'obs-poisoned-evidence').length, 2);
  });
}

test('退化掩膜不作为零件假设被证伪的依据', () => {
  const result = check(report({ ...goodRow, score: 0.2, peripheralIoU: 0.1, degraded: true }));
  assert.equal(result.stats.poisonedHypotheses, 0);
  assert.equal(result.ok, true);
});

test('旧模型报告拒绝用于当前模型，不能把旧失配误归因于当前零件', () => {
  const old = structuredClone(model); old.parts[0].at[0] = 3;
  const result = check(report({ ...goodRow, score: 0.2 }, old));
  assert.equal(result.ok, false);
  assert.equal(result.stats.diffBinding, 'mismatch');
  assert.equal(result.stats.poisonedHypotheses, 0);
  assert.deepEqual(result.errors.map(e => e.code), ['obs-diff-model-mismatch']);
});

test('报告声称含绑定但字段缺失时明确拒绝', () => {
  const result = check({ provenance: {}, photos: [goodRow] });
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'obs-diff-model-mismatch');
});

test('历史无绑定报告保持兼容，并明确标记未绑定', () => {
  const result = check({ photos: [{ ...goodRow, score: 0.2 }] });
  assert.equal(result.stats.diffBinding, 'legacy-unbound');
  assert.equal(result.stats.poisonedHypotheses, 2);
  assert.equal(result.ok, false);
});
