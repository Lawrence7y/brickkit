// S03 独立评测数据框架回归：字段校验 / 分组泄漏 / 优化器可见范围 / 覆盖率 / 留出兜底 /
// 默认开发夹具完整性。
//
// 重点不是「跑通」，而是把这几条产品语义钉死：
//   1) 留出照片与真值细节不进入优化器（optimizerView 必须拒绝 holdout）；
//   2) 同一实物的外观/拆解/说明书同在 familyId 下，换机位/换色不得跨集合（family-split-leak）；
//   3) 合成基准不得标成真实照片（synthetic-labeled-real-photo）；
//   4) 真实数据不足时明确输出 real-data-pending，不许假装有数据。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  DATASET_SCHEMA, SOURCE_TYPES, SPLITS, TRUTH_LEVELS,
  validateDataset, detectGroupLeakage, optimizerView, summarizeCoverage, assertNoHoldoutLeak,
} from '../src/core/optimize/dataset.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_REL = 'bench/fixtures/dataset.dev.v1.json';
const readFixture = () => JSON.parse(fs.readFileSync(path.join(ROOT, FIXTURE_REL), 'utf8'));

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

// 照片默认**不写** split：让它继承对象级分组。若默认写死 'dev'，留出对象里的照片
// 会全部变成 object-split-conflict，掩盖真正要测的泄漏码。
const photo = (over = {}) => ({
  id: 'p0',
  file: 'fixtures/p0.png',
  kind: 'exterior',
  azimuth: 0,
  elevation: 0,
  roll: 0,
  poseSource: 'measured',
  sha256: SHA_A,
  maskReviewed: true,
  role: 'appearance',
  ...over,
});

const object = (over = {}) => ({
  objectId: 'obj-1',
  familyId: 'fam-1',
  sourceType: 'real-photo',
  capturedAt: '2026-11-17',
  split: 'dev',
  note: '内联测试对象',
  photos: [photo()],
  truth: { level: 'part-bom', source: 'manual-count' },
  ...over,
});

const dataset = (objects, over = {}) => ({
  schema: DATASET_SCHEMA,
  id: 'dataset.test',
  note: '测试用内联清单',
  createdAt: '2026-11-17',
  objects,
  ...over,
});

const codes = (list) => list.map((item) => item.code);
const hasCode = (list, code) => codes(list).includes(code);

/** 只断言「指定 code 必须出现」，避免被同一条负例的其它 error 干扰 */
const expectError = (manifest, code) => {
  const result = validateDataset(manifest);
  assert.equal(result.ok, false, `期望 ${code} 阻断，但校验通过了`);
  assert.ok(hasCode(result.errors, code), `缺少 error code ${code}，实际为 ${JSON.stringify(codes(result.errors))}`);
  return result;
};

const expectWarning = (manifest, code) => {
  const result = validateDataset(manifest);
  assert.ok(hasCode(result.warnings, code), `缺少 warning code ${code}，实际为 ${JSON.stringify(codes(result.warnings))}`);
  return result;
};

// ---------------------------------------------------------------- 常量与基础契约

test('常量：schema/sourceType/split/truthLevel 取值不可与文档漂移', () => {
  assert.equal(DATASET_SCHEMA, 'brickkit-eval-dataset/1');
  assert.deepEqual([...SOURCE_TYPES], ['real-photo', 'real-manual', 'synthetic-render', 'constructed-fixture']);
  assert.deepEqual([...SPLITS], ['dev', 'holdout']);
  assert.deepEqual([...TRUTH_LEVELS], ['none', 'appearance-only', 'part-bom', 'connection-graph', 'physical-build']);
});

test('正例：合法清单通过且统计正确', () => {
  const result = validateDataset(dataset([object(), object({ objectId: 'obj-2', familyId: 'fam-2', sourceType: 'synthetic-render' })]));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.ok, true);
  assert.equal(result.stats.objects, 2);
  assert.equal(result.stats.photos, 2);
  assert.equal(result.stats.bySplit.dev.objects, 2);
  assert.equal(result.stats.bySplit.dev.photos, 2);
  assert.equal(result.stats.bySourceType['real-photo'].objects, 1);
  assert.equal(result.stats.bySourceType['synthetic-render'].objects, 1);
});

test('清单本身不是对象时也不抛错，按 schema-missing 处理', () => {
  const result = validateDataset(null);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, 'schema-missing');
  assert.equal(result.stats.objects, 0);
});

// ---------------------------------------------------------------- 逐条 error code

test('schema-missing / schema-unsupported', () => {
  expectError({ objects: [] }, 'schema-missing');
  expectError(dataset([object()], { schema: 'brickkit-eval-dataset/2' }), 'schema-unsupported');
});

test('objects-missing / object-not-array', () => {
  expectError({ schema: DATASET_SCHEMA }, 'objects-missing');
  expectError({ schema: DATASET_SCHEMA, objects: {} }, 'object-not-array');
  // 数组元素不是对象同样按 object-not-array 报，不能静默跳过
  expectError(dataset(['not-an-object']), 'object-not-array');
});

test('object-id-missing / object-id-duplicate', () => {
  expectError(dataset([object({ objectId: '' })]), 'object-id-missing');
  expectError(dataset([object(), object({ familyId: 'fam-2' })]), 'object-id-duplicate');
});

test('family-id-missing', () => {
  expectError(dataset([object({ familyId: undefined })]), 'family-id-missing');
});

test('source-type-invalid', () => {
  expectError(dataset([object({ sourceType: 'phone-photo' })]), 'source-type-invalid');
});

test('split-invalid：对象级与照片级覆盖都要报', () => {
  expectError(dataset([object({ split: 'validation' })]), 'split-invalid');
  expectError(dataset([object({ photos: [photo({ split: 'test' })] })]), 'split-invalid');
});

test('photo-id-duplicate：只在同一对象内查重', () => {
  expectError(dataset([object({ photos: [photo({ id: 'dup' }), photo({ id: 'dup', sha256: SHA_B })] })]), 'photo-id-duplicate');
  // 不同对象可以复用同名照片 id（各自命名空间）
  const ok = validateDataset(dataset([object(), object({ objectId: 'obj-2', familyId: 'fam-2' })]));
  assert.equal(ok.ok, true);
});

test('photo-file-missing：file 为空或 item 不是对象', () => {
  expectError(dataset([object({ photos: [photo({ file: '' })] })]), 'photo-file-missing');
  expectError(dataset([object({ photos: [photo({ file: undefined })] })]), 'photo-file-missing');
});

test('photo-pose-missing：azimuth/elevation 非有限数', () => {
  expectError(dataset([object({ photos: [photo({ azimuth: undefined })] })]), 'photo-pose-missing');
  expectError(dataset([object({ photos: [photo({ elevation: Number.NaN })] })]), 'photo-pose-missing');
  expectError(dataset([object({ photos: [photo({ elevation: '0' })] })]), 'photo-pose-missing');
});

test('photo-sha256-invalid：给了就必须是 64 位 hex', () => {
  expectError(dataset([object({ photos: [photo({ sha256: '058edf9d' })] })]), 'photo-sha256-invalid');
  expectError(dataset([object({ photos: [photo({ sha256: 'z'.repeat(64) })] })]), 'photo-sha256-invalid');
  // 缺省不报（合成/构造夹具允许暂未登记 hash）
  const absent = validateDataset(dataset([object({ photos: [photo({ sha256: undefined })] })]));
  assert.equal(absent.ok, true);
});

test('truth-level-invalid / truth-source-missing', () => {
  expectError(dataset([object({ truth: { level: 'exact', source: 'x' } })]), 'truth-level-invalid');
  expectError(dataset([object({ truth: { level: 'part-bom', source: '' } })]), 'truth-source-missing');
  expectError(dataset([object({ truth: undefined })]), 'truth-level-invalid');
  expectError(dataset([object({ truth: undefined })]), 'truth-source-missing');
});

test('synthetic-labeled-real-photo：合成基准不能冒充真实照片', () => {
  const cases = [
    object({ sourceType: 'synthetic-render', note: '这批是实拍照片' }),
    object({ sourceType: 'synthetic-render', note: 'rendered from a real-photo set' }),
    object({ sourceType: 'synthetic-render', note: 'Real Photo capture' }),
    object({ sourceType: 'synthetic-render', familyId: 'lantern-real-photo' }),
    object({ sourceType: 'synthetic-render', truth: { level: 'part-bom', source: 'real photo ground truth' } }),
  ];
  for (const [i, obj] of cases.entries()) {
    const result = expectError(dataset([obj]), 'synthetic-labeled-real-photo');
    const hit = result.errors.find((item) => item.code === 'synthetic-labeled-real-photo');
    assert.match(hit.msg, /合成基准必须标 synthetic-render，不能冒充真实照片/, `第 ${i} 条负例的 msg 必须说明理由`);
  }
  // 真实实拍对象提到「实拍」是正常的，不能误伤
  const realPhoto = validateDataset(dataset([object({ sourceType: 'real-photo', note: '实拍 4 张' })]));
  assert.equal(realPhoto.ok, true);
});

test('photos-empty', () => {
  expectError(dataset([object({ photos: [] })]), 'photos-empty');
  expectError(dataset([object({ photos: undefined })]), 'photos-empty');
});

// ---------------------------------------------------------------- warning

test('mask-not-reviewed：参与打分的 kind 未审核必须报，不参与打分的不报', () => {
  expectWarning(dataset([object({ photos: [photo({ maskReviewed: false })] })]), 'mask-not-reviewed');
  expectWarning(dataset([object({ photos: [photo({ kind: 'detail', maskReviewed: undefined })] })]), 'mask-not-reviewed');
  expectWarning(dataset([object({ photos: [photo({ kind: 'manual', maskReviewed: false })] })]), 'mask-not-reviewed');
  expectWarning(dataset([object({ photos: [photo({ kind: 'bottom', maskReviewed: false })] })]), 'mask-not-reviewed');

  const skip = validateDataset(dataset([object({ photos: [photo({ kind: 'top', maskReviewed: false })] })]));
  assert.equal(skip.ok, true);
  assert.ok(!hasCode(skip.warnings, 'mask-not-reviewed'), 'top 视图不在打分 kind 列表内，不该报');
});

test('holdout-without-truth', () => {
  const result = expectWarning(dataset([object({ split: 'holdout', truth: { level: 'none', source: '无逐件真值（待采集）' } })]), 'holdout-without-truth');
  assert.equal(result.ok, true, 'warning 不阻断');
});

test('dev-holdout-same-family：同一 familyId 跨集合既报 warning 也报泄漏', () => {
  const manifest = dataset([
    object({ objectId: 'lantern-dev', familyId: 'lantern' }),
    object({ objectId: 'lantern-holdout', familyId: 'lantern', split: 'holdout', photos: [photo({ file: 'fixtures/h.png', sha256: SHA_B })] }),
  ]);
  expectWarning(manifest, 'dev-holdout-same-family');
  assert.equal(detectGroupLeakage(manifest).leaks[0].code, 'family-split-leak');
});

// ---------------------------------------------------------------- 泄漏检查

test('family-split-leak：同一实物换机位/换色不得跨集合', () => {
  const manifest = dataset([
    object({ objectId: 'o-dev', familyId: 'lantern' }),
    object({ objectId: 'o-holdout', familyId: 'lantern', split: 'holdout', photos: [photo({ file: 'fixtures/h.png', sha256: SHA_B })] }),
  ]);
  const result = detectGroupLeakage(manifest);
  assert.equal(result.ok, false);
  assert.equal(result.leaks.length, 1);
  assert.equal(result.leaks[0].code, 'family-split-leak');
  assert.equal(result.leaks[0].objectId, 'o-holdout');
  assert.deepEqual(result.leaks[0].groups, ['o-dev', 'o-holdout']);
  assert.match(result.leaks[0].detail, /同一数据组/);
});

test('duplicate-photo-hash-across-splits：同一张图不能既当开发素材又当留出题', () => {
  const manifest = dataset([
    object({ objectId: 'o-dev', familyId: 'fam-a', photos: [photo({ id: 'dev-photo', sha256: SHA_A })] }),
    object({ objectId: 'o-holdout', familyId: 'fam-b', split: 'holdout', photos: [photo({ id: 'holdout-photo', sha256: SHA_A.toUpperCase() })] }),
  ]);
  const result = detectGroupLeakage(manifest);
  assert.equal(result.ok, false);
  const leak = result.leaks.find((item) => item.code === 'duplicate-photo-hash-across-splits');
  assert.ok(leak, `期望 duplicate-photo-hash-across-splits，实际 ${JSON.stringify(codes(result.leaks))}`);
  assert.deepEqual(leak.groups.sort(), ['o-dev/dev-photo', 'o-holdout/holdout-photo']);
  assert.match(leak.detail, /sha256/);
});

test('object-split-conflict：对象级 dev 但照片被标成 holdout', () => {
  const manifest = dataset([object({
    objectId: 'o-1',
    photos: [photo({ id: 'appearance-dev' }), photo({ id: 'appearance-holdout', split: 'holdout', sha256: SHA_B })],
  })]);
  const result = detectGroupLeakage(manifest);
  assert.equal(result.ok, false);
  const leak = result.leaks.find((item) => item.code === 'object-split-conflict');
  assert.ok(leak);
  assert.equal(leak.objectId, 'o-1');
  assert.match(leak.detail, /同一实物的照片不能跨集合/);
});

test('object-split-conflict：同一 objectId 被登记到两个集合', () => {
  const manifest = dataset([
    object({ objectId: 'dup', familyId: 'fam-a' }),
    object({ objectId: 'dup', familyId: 'fam-b', split: 'holdout', photos: [photo({ file: 'fixtures/h.png', sha256: SHA_B })] }),
  ]);
  const result = detectGroupLeakage(manifest);
  assert.ok(result.leaks.some((item) => item.code === 'object-split-conflict'));
});

test('truth-in-holdout-exposed：留出真值文件同时被 dev 引用（需人工确认）', () => {
  const manifest = dataset([
    object({ objectId: 'o-dev', familyId: 'fam-a', truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/shared.brick.json' } }),
    object({
      objectId: 'o-holdout',
      familyId: 'fam-b',
      split: 'holdout',
      photos: [photo({ file: 'fixtures/h.png', sha256: SHA_B })],
      truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/shared.brick.json' },
    }),
  ]);
  const result = detectGroupLeakage(manifest);
  assert.equal(result.ok, false);
  const leak = result.leaks.find((item) => item.code === 'truth-in-holdout-exposed');
  assert.ok(leak, `期望 truth-in-holdout-exposed，实际 ${JSON.stringify(codes(result.leaks))}`);
  assert.deepEqual(leak.groups, ['examples/shared.brick.json']);
  assert.match(leak.detail, /人工确认/);
});

test('无泄漏清单：ok 为 true 且 leaks 为空', () => {
  const result = detectGroupLeakage(dataset([
    object({ objectId: 'o-1', familyId: 'fam-a' }),
    object({ objectId: 'o-2', familyId: 'fam-b', sourceType: 'synthetic-render', photos: [photo({ file: 'fixtures/b.png', sha256: SHA_B })] }),
  ]));
  assert.equal(result.ok, true);
  assert.deepEqual(result.leaks, []);
});

// ---------------------------------------------------------------- 优化器可见范围

test('optimizerView：只给 appearance + dev，manual/exploded/留出照片全部扣留', () => {
  const manifest = dataset([object({
    objectId: 'o-1',
    photos: [
      photo({ id: 'look-1', role: 'appearance' }),
      photo({ id: 'look-2', role: 'appearance', sha256: SHA_B }),
      photo({ id: 'exploded-1', role: 'exploded', file: 'fixtures/e.png' }),
      photo({ id: 'manual-1', role: 'manual', kind: 'manual', file: 'fixtures/m.png' }),
      photo({ id: 'detail-1', role: 'detail', kind: 'detail', file: 'fixtures/d.png' }),
      photo({ id: 'holdout-look', role: 'appearance', split: 'holdout', file: 'fixtures/h.png' }),
    ],
  })]);

  const view = optimizerView(manifest, { objectId: 'o-1', split: 'dev' });
  assert.equal(view.ok, true);
  assert.deepEqual(view.photos.map((item) => item.id), ['look-1', 'look-2']);
  // 硬约束：任何 manual / exploded 照片都不能出现在优化器可见集合里
  assert.deepEqual(view.photos.filter((item) => item.role !== 'appearance'), []);
  assert.equal(view.withheld.count, 4);
  assert.deepEqual(view.withheld.ids.sort(), ['detail-1', 'exploded-1', 'holdout-look', 'manual-1']);
});

test('optimizerView：dev 有真值时透出精简真值（不含 modelPath 等细节）', () => {
  const manifest = dataset([object({
    objectId: 'o-1',
    truth: { level: 'connection-graph', source: 'manual-connection-map', modelPath: 'examples/o1.brick.json', photos: ['x'] },
  })]);
  const view = optimizerView(manifest, { objectId: 'o-1', split: 'dev' });
  assert.deepEqual(view.truth, { level: 'connection-graph', source: 'manual-connection-map' });
  assert.equal(Object.hasOwn(view.truth, 'modelPath'), false);
});

test('optimizerView：dev 但 truth.level 为 none 时不给真值', () => {
  const view = optimizerView(dataset([object({ truth: { level: 'none', source: '无逐件真值（待采集）' } })]), { objectId: 'obj-1' });
  assert.equal(view.ok, true);
  assert.equal(view.truth, null);
});

test('optimizerView：留出对象以 dev 身份请求被拒绝（split-mismatch）', () => {
  const manifest = dataset([object({
    objectId: 'o-holdout',
    split: 'holdout',
    photos: [photo({ id: 'h-1', file: 'fixtures/h.png' })],
    truth: { level: 'part-bom', source: 'leaked-count' },
  })]);
  const view = optimizerView(manifest, { objectId: 'o-holdout', split: 'dev' });
  assert.equal(view.ok, false);
  assert.deepEqual(view.reasons, ['split-mismatch']);
  assert.deepEqual(view.photos, []);
  assert.equal(view.truth, null, '留出真值不能借任何路径透出');
  assert.equal(view.withheld.count, 1);
});

test('optimizerView：以 holdout 身份请求留出对象也不暴露（holdout-not-exposed）', () => {
  const manifest = dataset([object({ objectId: 'o-holdout', split: 'holdout', photos: [photo({ id: 'h-1', file: 'fixtures/h.png' })], truth: { level: 'part-bom', source: 'x' } })]);
  const view = optimizerView(manifest, { objectId: 'o-holdout', split: 'holdout' });
  assert.equal(view.ok, false);
  assert.deepEqual(view.reasons, ['holdout-not-exposed']);
  assert.deepEqual(view.photos, []);
  assert.equal(view.truth, null);
  assert.deepEqual(view.withheld.ids, ['h-1']);
});

test('optimizerView：对象不存在 / 无 appearance 照片', () => {
  const missing = optimizerView(dataset([object()]), { objectId: 'nope' });
  assert.deepEqual(missing.reasons, ['object-not-found']);
  assert.equal(missing.truth, null);
  assert.equal(missing.withheld.count, 0);

  const noAppearance = optimizerView(dataset([object({ photos: [photo({ role: 'manual', kind: 'manual' })] })]), { objectId: 'obj-1' });
  assert.equal(noAppearance.ok, true);
  assert.deepEqual(noAppearance.reasons, ['no-appearance-photos']);
  assert.deepEqual(noAppearance.photos, []);
  assert.equal(noAppearance.withheld.count, 1);
});

// ---------------------------------------------------------------- 覆盖率

test('summarizeCoverage：只有合成基准时必须报 real-data-pending 及具体缺项', () => {
  const coverage = summarizeCoverage(dataset([
    object({ objectId: 's1', familyId: 'fam-a', sourceType: 'synthetic-render' }),
    object({ objectId: 's2', familyId: 'fam-b', sourceType: 'constructed-fixture', truth: { level: 'none', source: '构造夹具无真值' } }),
  ]));
  assert.equal(coverage.realDataPending, true);
  assert.equal(coverage.objects, 2);
  assert.equal(coverage.photos, 2);
  assert.equal(coverage.holdoutObjects, 0);
  assert.equal(coverage.bySourceType['synthetic-render'].objects, 1);
  assert.equal(coverage.bySourceType['real-manual'].objects, 0);
  assert.equal(coverage.byTruthLevel.none.objects, 1);
  assert.equal(coverage.byTruthLevel['part-bom'].objects, 1);
  const reasons = coverage.realDataPendingReasons.join('\n');
  assert.match(reasons, /缺少真实实拍/);
  assert.match(reasons, /缺少留出（holdout）对象/);
  assert.match(reasons, /缺少 physical-build 级真值/);
  assert.match(reasons, /缺少真实说明书/);
});

test('summarizeCoverage：有真实实拍 + 留出 + physical-build 时不再 pending', () => {
  const coverage = summarizeCoverage(dataset([
    object({ objectId: 'r-dev', familyId: 'fam-a' }),
    object({
      objectId: 'r-holdout',
      familyId: 'fam-b',
      sourceType: 'real-manual',
      split: 'holdout',
      photos: [photo({ file: 'fixtures/h.png', sha256: SHA_B })],
      truth: { level: 'physical-build', source: '人工拼搭复核' },
    }),
  ]));
  assert.equal(coverage.realDataPending, false);
  assert.equal(coverage.holdoutObjects, 1);
  assert.equal(coverage.bySplit.holdout.objects, 1);
  assert.equal(coverage.byTruthLevel['physical-build'].objects, 1);
  assert.ok(!coverage.realDataPendingReasons.some((reason) => reason.includes('缺少真实实拍')));
  assert.ok(!coverage.realDataPendingReasons.some((reason) => reason.includes('缺少留出（holdout）对象')));
  assert.deepEqual(coverage.realDataPendingReasons, [], 'real-photo + real-manual + holdout + physical-build 都齐了，不应再有缺项');
});

// ---------------------------------------------------------------- 留出兜底

test('assertNoHoldoutLeak：正例（只暴露 dev 照片）', () => {
  const manifest = dataset([
    object({ objectId: 'o-dev', familyId: 'fam-a', photos: [photo({ id: 'dev-1' }), photo({ id: 'dev-2', sha256: SHA_B })] }),
    object({ objectId: 'o-holdout', familyId: 'fam-b', split: 'holdout', photos: [photo({ id: 'hold-1', file: 'fixtures/h.png' })] }),
  ]);
  const result = assertNoHoldoutLeak(manifest, ['dev-1', 'dev-2']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('assertNoHoldoutLeak：反例（暴露了留出照片，含照片级 split 覆盖）', () => {
  const manifest = dataset([object({
    objectId: 'o-dev',
    photos: [photo({ id: 'dev-1' }), photo({ id: 'sneaky-holdout', split: 'holdout', sha256: SHA_B })],
  })]);
  const result = assertNoHoldoutLeak(manifest, ['dev-1', 'sneaky-holdout']);
  assert.equal(result.ok, false);
  assert.deepEqual(result.violations, [{ code: 'holdout-photo-exposed', photoId: 'sneaky-holdout' }]);
});

test('assertNoHoldoutLeak：对象级 holdout 的照片即使没写 split 也算留出', () => {
  const manifest = dataset([object({ objectId: 'o-holdout', split: 'holdout', photos: [photo({ id: 'inherit-holdout', split: undefined, file: 'fixtures/h.png' })] })]);
  const result = assertNoHoldoutLeak(manifest, ['inherit-holdout', 'unknown-id']);
  assert.deepEqual(result.violations.map((item) => item.photoId), ['inherit-holdout']);
});

// ---------------------------------------------------------------- 默认开发夹具

test('默认开发夹具：结构合法、无泄漏、能通过 --strict 闸门', () => {
  const manifest = readFixture();
  assert.equal(manifest.schema, DATASET_SCHEMA);
  assert.equal(manifest.id, 'dataset.dev.v1');

  const validation = validateDataset(manifest);
  assert.deepEqual(validation.errors, [], `夹具不应有 error：${JSON.stringify(validation.errors)}`);
  assert.equal(validation.ok, true);

  const leakage = detectGroupLeakage(manifest);
  assert.deepEqual(leakage.leaks, [], `夹具不应有泄漏：${JSON.stringify(leakage.leaks)}`);
  assert.equal(leakage.ok, true);

  // 只登记 dev：留出集尚未采集，这是已知状态，不是遗漏
  assert.equal(validation.stats.bySplit.holdout.objects, 0);
  assert.ok(validation.stats.objects >= 3);
});

test('默认开发夹具：登记的每个文件真实存在且 sha256 与清单一致', () => {
  const manifest = readFixture();
  let checked = 0;
  for (const obj of manifest.objects) {
    for (const p of obj.photos) {
      const abs = path.join(ROOT, p.file);
      assert.ok(fs.existsSync(abs), `夹具文件不存在：${p.file}（${obj.objectId}/${p.id}）`);
      const actual = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
      assert.equal(actual, p.sha256, `sha256 与清单不一致：${p.file}`);
      checked += 1;
    }
  }
  assert.equal(checked, 14, '登记的照片总数应为 14（cottage 5 + mecha 5 + lantern 4）');
});

test('默认开发夹具：三条登记对象的分组、来源与真值等级符合预期', () => {
  const byId = new Map(readFixture().objects.map((obj) => [obj.objectId, obj]));
  assert.deepEqual([...byId.keys()].sort(), ['cottage-synthetic-01', 'lantern-real-gt4', 'mecha-synthetic-01']);

  assert.equal(byId.get('cottage-synthetic-01').sourceType, 'synthetic-render');
  assert.equal(byId.get('cottage-synthetic-01').truth.level, 'part-bom');
  assert.equal(byId.get('cottage-synthetic-01').truth.modelPath, 'examples/cottage.brick.json');
  assert.equal(byId.get('cottage-synthetic-01').photos.length, 5);

  assert.equal(byId.get('mecha-synthetic-01').sourceType, 'synthetic-render');
  assert.equal(byId.get('mecha-synthetic-01').truth.modelPath, 'examples/mecha.brick.json');
  assert.equal(byId.get('mecha-synthetic-01').photos.length, 5);

  const lantern = byId.get('lantern-real-gt4');
  assert.equal(lantern.sourceType, 'real-photo');
  assert.equal(lantern.split, 'dev');
  assert.equal(lantern.truth.level, 'appearance-only');
  assert.match(lantern.truth.source, /without-part-bom/);
  assert.match(lantern.truth.note, /无逐件真值/);
  assert.equal(lantern.photos.length, 4);
  assert.ok(lantern.photos.every((p) => p.role === 'appearance' && p.split === 'dev'));
});

test('默认开发夹具：覆盖率能跑、真实实拍已登记、待补齐项如实报出', () => {
  const coverage = summarizeCoverage(readFixture());
  assert.equal(coverage.realDataPending, false, '已有 real-photo 对象，不应声称连真实实拍都没有');
  assert.equal(coverage.objects, 3);
  assert.equal(coverage.photos, 14);
  assert.equal(coverage.holdoutObjects, 0);
  const reasons = coverage.realDataPendingReasons.join('\n');
  assert.match(reasons, /缺少留出（holdout）对象/);
  assert.match(reasons, /缺少 physical-build 级真值/);
});

test('默认开发夹具：优化器视图不暴露留出内容，真值只给精简版', () => {
  const manifest = readFixture();
  const view = optimizerView(manifest, { objectId: 'lantern-real-gt4', split: 'dev' });
  assert.equal(view.ok, true);
  assert.equal(view.photos.length, 4);
  assert.deepEqual(view.truth, { level: 'appearance-only', source: 'manual-photo-set-without-part-bom' });
  // 优化器可见照片字段白名单：不能夹带 note 等自由文本（那里会有真值线索）
  for (const p of view.photos) {
    assert.equal(Object.hasOwn(p, 'note'), false);
    assert.equal(p.role, 'appearance');
  }
});

// ---------------------------------------------------------------- P3：尺寸锚与诚实告警

test('P3 expectedDims 非法必须报错，合法时不改变既有统计', () => {
  const bad = expectError(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10 } })]), 'expected-dims-invalid');
  assert.equal(bad.stats.objects, 1);
  assert.equal(bad.stats.photos, 1);
  const good = validateDataset(dataset([object({ expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 } })]));
  assert.equal(good.ok, true);
  assert.deepEqual(good.warnings, []);
});

test('P3 缺 kind / sha256 必须显式告警（结论强度会因此下降，不能静默）', () => {
  const p = photo();
  delete p.kind;
  delete p.sha256;
  const r = expectWarning(dataset([object({ photos: [p] })]), 'photo-kind-missing');
  assert.ok(hasCode(r.warnings, 'leakage-check-weakened'), '缺 sha256 必须同时报泄漏检查被弱化');
  // 不是 error：缺字段不阻断登记，但下游必须知道结论变弱了
  assert.equal(r.ok, true);
});

test('P3 字段完整时不产生 kind/sha256 相关告警（避免基线噪音）', () => {
  const r = validateDataset(dataset([object()]));
  assert.equal(r.ok, true);
  assert.ok(!hasCode(r.warnings, 'photo-kind-missing'));
  assert.ok(!hasCode(r.warnings, 'leakage-check-weakened'));
});

test('P3 expectedDims null 视为未填（不报错）；字符串尺寸视为录入错误（报错）', () => {
  const nullDims = validateDataset(dataset([object({ expectedDims: null })]));
  assert.equal(nullDims.ok, true);
  const stringDims = expectError(
    dataset([object({ expectedDims: { xStuds: '10', zStuds: 10, yPlates: 36 } })]),
    'expected-dims-invalid',
  );
  assert.equal(stringDims.stats.objects, 1);
});

test('P3 默认开发夹具仍 0 error、0 泄漏，且新增 expectedDims 不带来 warning', () => {
  const manifest = readFixture();
  const validation = validateDataset(manifest);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.ok, true);
  // 既有 4 条 mask-not-reviewed（lantern 4 张未审核掩膜）保持不变；不得新增 expectedDims 相关告警
  assert.deepEqual(
    validation.warnings.map((w) => w.code).sort(),
    ['mask-not-reviewed', 'mask-not-reviewed', 'mask-not-reviewed', 'mask-not-reviewed'],
  );
  assert.deepEqual(detectGroupLeakage(manifest).leaks, []);
});

