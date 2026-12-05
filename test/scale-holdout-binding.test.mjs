// P3：尺度锚（expectedDims）→ scale gate → 各入口绑定的回归（对应 plan Task 2 + Task 5，
// 以及 docs/superpowers/specs/2026-12-03-auto-scale-holdout-design.md §5.2.2 / §6.2）。
//
// 钉死的语义：
//   1) dataset 的 `expectedDims` 必须是**严格形状**：三轴齐全且 > 0，否则 error；
//      半截锚点会让 evaluateScaleGate 静默 skipped，被读成「尺度没问题」。
//   2) photo-loop 的 `--dataset --object-id` 必须能读到对象的 expectedDims（不传 --expected-dims 时），
//      并且必须硬拦 holdout 对象 —— 那条链会反复 diff，进去一次盲测就废了。
//   3) 默认 dev 夹具的锚必须与冻结基准 manifest 的 expectation.scale 一致（不能各写一份）。
//   4) photo-loop 状态汇总必须把 scale 传进 nextActions（有锚且失败 → 给出「补锚/改尺寸」动作）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA, validateDataset } from '../src/core/optimize/dataset.js';
import { summarizeScaleAnchors, holdoutReadiness, HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { evaluateScaleGate, normalizeDims } from '../src/core/convert/scale-gate.js';
import { parseArgs } from '../tools/photo-loop/cli-args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const photo = (id = 'p1', over = {}) => ({
  id, file: `photos/${id}.png`, kind: 'exterior', azimuth: 0, elevation: 0,
  roll: 0, poseSource: 'measured', sha256: 'a'.repeat(64), maskReviewed: true, role: 'appearance', ...over,
});
const object = (over = {}) => ({
  objectId: 'obj-1', familyId: 'fam-1', sourceType: 'real-photo', capturedAt: '2026-12-03',
  split: 'dev', photos: [photo()], truth: { level: 'part-bom', source: 'counted' }, ...over,
});
const dataset = (objects, over = {}) => ({ schema: DATASET_SCHEMA, id: 'ds', createdAt: '2026-12-03', objects, ...over });

// ---------------------------------------------------------------- dataset 侧的形状校验

test('expectedDims 非法必须报 expected-dims-invalid，且不改变既有统计', () => {
  const cases = [
    { xStuds: 10, zStuds: 10 },                                  // 缺轴
    { xStuds: 10, zStuds: 10, yPlates: 0 },                      // 非正
    { xStuds: '10', zStuds: 10, yPlates: 36 },                   // 字符串
    { xStuds: 10, zStuds: 10, yPlates: Number.NaN },             // NaN
    [],
    '10x10x36',
  ];
  for (const bad of cases) {
    const r = validateDataset(dataset([object({ expectedDims: bad })]));
    assert.equal(r.ok, false, `expectedDims=${JSON.stringify(bad)} 必须被拒`);
    assert.ok(r.errors.some((e) => e.code === 'expected-dims-invalid'), `${JSON.stringify(bad)} 缺 expected-dims-invalid`);
    assert.equal(r.stats.objects, 1, '统计口径不因字段非法而变化');
    assert.equal(r.stats.photos, 1);
  }
});

test('expectedDims 合法时不产生任何 warning（不改变既有清单的 warnings 集合）', () => {
  const r = validateDataset(dataset([object({
    expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    scaleReferenceNote: '1×2 标尺同框照',
  })]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
});

test('不写 expectedDims 是合法的（真实对象可能尚未量尺）', () => {
  const r = validateDataset(dataset([object()]));
  assert.equal(r.ok, true);
  assert.deepEqual(r.warnings, []);
  assert.equal(normalizeDims(undefined), null);
});

test('scaleReferenceNote 不被当成必需字段：写了更好，没写不阻断（provenance 如实标 undocumented）', () => {
  const withNote = validateDataset(dataset([object({ expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 }, scaleReferenceNote: 'known model' })]));
  assert.equal(withNote.ok, true);
  const without = validateDataset(dataset([object({ expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 } })]));
  assert.equal(without.ok, true, '缺来源说明不是 error：它只影响可追溯性，不影响尺度判定');
  const anchors = summarizeScaleAnchors(dataset([object({ expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 } })]));
  assert.equal(anchors.objects[0].provenance, 'undocumented');
  assert.equal(anchors.undocumented, 1);
});

test('expectedDims 与 scale gate 口径一致：8×8×29 对 8×8×29 必须通过', () => {
  const gate = evaluateScaleGate({
    reconstructed: { xStuds: 8, zStuds: 8, yPlates: 29 },
    expected: { xStuds: 8, zStuds: 8, yPlates: 29 },
  });
  assert.equal(gate.ok, true);
  assert.equal(gate.volumeRatio, 1);
});

// ---------------------------------------------------------------- 默认 dev 夹具的锚

test('默认 dev 夹具：已知合成模型必须带 expectedDims，且与冻结基准 manifest 的 expectation.scale 逐字一致', () => {
  const fixture = readJSON('bench/fixtures/dataset.dev.v1.json');
  const byId = new Map(fixture.objects.map((o) => [o.objectId, o]));

  const pairs = [
    ['cottage-synthetic-01', 'bench/manifests/cottage.v1.json'],
    ['mecha-synthetic-01', 'bench/manifests/mecha.v1.json'],
  ];
  for (const [objectId, manifestRel] of pairs) {
    const obj = byId.get(objectId);
    assert.ok(obj, `夹具缺对象 ${objectId}`);
    assert.deepEqual(normalizeDims(obj.expectedDims), readJSON(manifestRel).expectation.scale.expected,
      `${objectId} 的 expectedDims 必须与 ${manifestRel} 的 expectation.scale.expected 相同（两处不能各写一份）`);
    assert.equal(typeof obj.scaleReferenceNote, 'string');
    assert.match(obj.scaleReferenceNote, /synthetic-render-of-known-model/, '合成对象的来源必须点名真值模型');
    assert.match(obj.scaleReferenceNote, new RegExp(obj.truth.modelPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }

  // 真实实拍对象（lantern）：仓库里没有「同框 1×2 标尺 + 人工核验」的尺度证据，
  // 因此**不得**凭已有印象填 10×10×36 —— 那会把未核验的尺寸写进清单当成真值。
  const lantern = byId.get('lantern-real-gt4');
  assert.equal(lantern.sourceType, 'real-photo');
  assert.equal(lantern.expectedDims, undefined, '真实实拍对象没有标尺证据前不得写 expectedDims');
  assert.equal(lantern.scaleReferenceNote, undefined);
});

test('默认 dev 夹具：锚统计如实报出 2/3 有锚、1 个缺锚', () => {
  const anchors = summarizeScaleAnchors(readJSON('bench/fixtures/dataset.dev.v1.json'));
  assert.equal(anchors.total, 3);
  assert.equal(anchors.withExpectedDims, 2);
  assert.equal(anchors.withoutExpectedDims, 1);
  assert.equal(anchors.undocumented, 0, '两个合成对象的来源都已写明');
  const missing = anchors.objects.filter((r) => !r.hasExpectedDims);
  assert.deepEqual(missing.map((r) => r.objectId), ['lantern-real-gt4']);
});

// ---------------------------------------------------------------- photo-loop 绑定

test('photo-loop --dataset --object-id 把对象 expectedDims 注入 scale gate 输入', () => {
  const opts = parseArgs(['s1', 'validate', '--dataset', 'bench/fixtures/dataset.dev.v1.json', '--object-id', 'mecha-synthetic-01']);
  assert.deepEqual(opts.expectedDims, { xStuds: 12, zStuds: 6, yPlates: 29 });
  assert.equal(opts.dataset, 'bench/fixtures/dataset.dev.v1.json');
  assert.equal(opts.objectId, 'mecha-synthetic-01');
});

test('photo-loop：显式 --expected-dims 优先于 dataset（用户声明可以覆盖清单锚）', () => {
  const opts = parseArgs([
    's1', 'validate',
    '--dataset', 'bench/fixtures/dataset.dev.v1.json', '--object-id', 'mecha-synthetic-01',
    '--expected-dims', '12x6x30',
  ]);
  assert.deepEqual(opts.expectedDims, { xStuds: 12, zStuds: 6, yPlates: 30 });
});

test('photo-loop：dataset 对象没有 expectedDims 时 expectedDims 保持 null（不猜）', () => {
  const opts = parseArgs(['s1', 'validate', '--dataset', 'bench/fixtures/dataset.dev.v1.json', '--object-id', 'lantern-real-gt4']);
  assert.equal(opts.expectedDims, null);
});

test('photo-loop：holdout 对象必须被硬拦（PhotoLoopError code=holdout-exposed, status 2）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pl-holdout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'ds.json');
  fs.writeFileSync(dsPath, JSON.stringify(dataset([object({
    objectId: 'hold-1', familyId: 'fam-h', split: 'holdout',
    truth: { level: 'part-bom', source: 'c', modelPath: 'truth/hold-1.brick.json' },
  })])));
  assert.throws(
    () => parseArgs(['s1', 'validate', '--dataset', dsPath, '--object-id', 'hold-1']),
    (err) => err.code === 'holdout-exposed' && err.status === 2 && /eval-holdout/.test(err.message),
  );
});

test('photo-loop：--dataset 与 --object-id 必须成对出现，清单里找不到对象直接拒绝', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pl-pair-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'ds.json');
  fs.writeFileSync(dsPath, JSON.stringify(dataset([object()])));

  assert.throws(() => parseArgs(['s1', 'validate', '--dataset', dsPath]), (err) => err.code === 'dataset-object-id-missing' && err.status === 2);
  assert.throws(() => parseArgs(['s1', 'validate', '--object-id', 'obj-1']), (err) => err.code === 'object-id-dataset-missing' && err.status === 2);
  assert.throws(() => parseArgs(['s1', 'validate', '--dataset', dsPath, '--object-id', 'nope']), (err) => err.code === 'dataset-object-not-found' && err.status === 2);
});

test('photo-loop：清单里 expectedDims 非法时拒绝（不拿半截锚点去量）', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pl-bad-dims-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsPath = path.join(dir, 'ds.json');
  // 绕过 validateDataset 直接写非法尺寸，模拟手工编辑过的清单
  fs.writeFileSync(dsPath, JSON.stringify(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10 } })])));
  assert.throws(
    () => parseArgs(['s1', 'validate', '--dataset', dsPath, '--object-id', 'obj-1']),
    (err) => err.code === 'dataset-expected-dims-invalid' && err.status === 2,
  );
});

test('photo-loop：清单不可读 → dataset-unreadable（exit 2），不静默忽略', () => {
  assert.throws(
    () => parseArgs(['s1', 'validate', '--dataset', 'bench/fixtures/does-not-exist.json', '--object-id', 'x']),
    (err) => err.code === 'dataset-unreadable' && err.status === 2,
  );
});

// ---------------------------------------------------------------- holdout 与尺度锚的联动

test('holdout readiness 的 scoringCapabilities.scale 只由 holdout 对象的 expectedDims 决定', () => {
  const declared = {
    schema: HOLDOUT_PLAN_SCHEMA, status: 'declared',
    families: [{
      familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'real-photo',
      plannedTruthLevel: 'part-bom', sealedBy: 'c', sealedAt: '2026-12-03T00:00:00Z',
    }],
  };
  const withoutDims = holdoutReadiness(dataset([object({
    objectId: 'obj-1', familyId: 'fam-1', split: 'holdout',
    truth: { level: 'part-bom', source: 'c', modelPath: 'truth/obj-1.brick.json' },
  })]), declared);
  assert.equal(withoutDims.scoringCapabilities.scale, false, 'holdout 对象没有锚 → 不许宣称可判尺度');

  const withDims = holdoutReadiness(dataset([object({
    objectId: 'obj-1', familyId: 'fam-1', split: 'holdout',
    expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: { level: 'part-bom', source: 'c', modelPath: 'truth/obj-1.brick.json' },
  })]), declared);
  assert.equal(withDims.scoringCapabilities.scale, true);
  // dev 对象有锚不影响 holdout 能力判定
  assert.equal(withoutDims.scaleAnchors.withExpectedDims, 0);
});

test('dev 对象的 expectedDims 不进 optimizerView（尺度真值对优化器不可见）', async () => {
  const { optimizerView } = await import('../src/core/optimize/dataset.js');
  const view = optimizerView(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 } })]), { objectId: 'obj-1' });
  assert.equal(view.ok, true);
  assert.equal(Object.hasOwn(view, 'expectedDims'), false);
  for (const p of view.photos) assert.equal(Object.hasOwn(p, 'expectedDims'), false);
});
