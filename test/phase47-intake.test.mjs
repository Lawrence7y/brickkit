// Phase 47D：独立实物双人盲录准入与只读委托评分回归。
// 只用公开 dev 元数据、空白模板与 os.tmpdir 中的构造协议夹具；不读照片/留出/账本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { scoreCollection, buildPredictionCases } from '../tools/structure-collection.mjs';
import { loadDefaultCatalog } from '../tools/eval-gt.mjs';
import { auditIntake, computeEvidenceDigest, createIntakeTemplate, inspectIntake } from '../tools/structure-intake.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/structure-intake.mjs');
const PREDICT_CLI = path.join(ROOT, 'tools/structure-collection.mjs');
const DEV_DATASET = path.join(ROOT, 'bench/fixtures/dataset.dev.v1.json');
const TEMPLATE_FILE = path.join(ROOT, 'bench/fixtures/structure-intake.template.json');
const FIXTURE_SOURCE = 'protocol-fixture-manual-labels';
const AUDIT_SCHEMA = 'brickkit-structure-intake-audit/1';

const runCli = (args, cli = CLI) => spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: 'utf8' });
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((key) => [key, canonical(v[key])]));
  return v;
}
const stableDigest = (v) => sha256(Buffer.from(JSON.stringify(canonical(v))));
const codes = (report) => [...new Set((report.errors || []).map((error) => error.code))];
const writeJson = (dir, name, value) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
  return file;
};
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((name) => {
  const file = path.join(dir, name);
  return [name, sha256(fs.readFileSync(file))];
}));
const noPathLeak = (stdout, dir) => !stdout.includes(dir.split(path.sep).join('/')) && !stdout.includes(dir);

function photo(id) {
  return {
    id,
    file: `${id}.png`,
    kind: 'exterior',
    role: 'appearance',
    azimuth: 0,
    elevation: 0,
    roll: 0,
    sha256: sha256(Buffer.from(id)),
    maskReviewed: true,
  };
}

function fixtureObject(over = {}) {
  return {
    objectId: 'obj-1',
    familyId: 'fam-1',
    sourceType: 'constructed-fixture',
    split: 'dev',
    photos: [photo('p0'), photo('p1'), photo('p2')],
    truth: { level: 'part-bom', source: FIXTURE_SOURCE },
    expectedDims: { xStuds: 2, zStuds: 4, yPlates: 3 },
    scaleReferenceNote: '1×2 标尺同框照',
    ...over,
  };
}

function fixtureDataset(objects = [fixtureObject()], id = 'dataset.phase47.fixture') {
  return { schema: DATASET_SCHEMA, id, objects };
}

function makeModel() {
  const catalog = loadDefaultCatalog();
  const builder = createBuilder({ catalog, meta: { name: 'phase47-intake-fixture', front: '+z' } });
  builder.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  builder.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  builder.add('3004', 4, { id: 'b', on: 'deck', stud: 8, step: 2 });
  builder.add('3005', 14, { id: 'c', on: 'deck', stud: 24, step: 2 });
  const model = builder.model();
  recompute(model, catalog);
  return model;
}

function setup(t, object = fixtureObject()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase47-intake-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataset = fixtureDataset([object]);
  const datasetPath = writeJson(dir, 'dataset.json', dataset);
  const model = makeModel();
  const modelPath = writeJson(dir, 'model.json', model);
  const modelSha = sha256(fs.readFileSync(modelPath));
  const predicted = buildPredictionCases({
    manifest: dataset, objectId: object.objectId, model, modelSha256: modelSha, catalog: loadDefaultCatalog(),
  });
  assert.equal(predicted.ok, true, JSON.stringify(predicted.errors));
  const predictionsPath = writeJson(dir, 'predicted.json', predicted);
  return { dir, dataset, datasetPath, model, modelPath, modelSha, predicted, predictionsPath };
}

function blankRecord(over = {}) {
  return {
    ...structuredClone(createIntakeTemplate()),
    recordId: 'rec-a',
    counterAlias: 'counter-a',
    objectId: 'obj-1',
    batchId: 'fam-1',
    source: FIXTURE_SOURCE,
    evidence: { refs: [], digest: '' },
    truth: { ...structuredClone(createIntakeTemplate().truth), annotatedAt: '2026-12-18' },
    ...over,
  };
}

function withEvidence(record, ids, objectId = record.objectId, batchId = record.batchId) {
  const refs = ids.map((id) => ({ photoId: id, sha256: sha256(Buffer.from(id)) }));
  return {
    ...record,
    objectId,
    batchId,
    evidence: { refs, digest: computeEvidenceDigest({ objectId, batchId, refs }) },
  };
}

function recordPair(items = [
  { partNo: '3004', color: 4, count: 2 },
  { partNo: '3005', color: 14, count: 1 },
  { partNo: '3035', color: 1, count: 1 },
], overA = {}, overB = {}) {
  const a = withEvidence(blankRecord({ recordId: 'rec-a', counterAlias: 'counter-a', ...overA }), ['p0', 'p1']);
  const b = withEvidence(blankRecord({ recordId: 'rec-b', counterAlias: 'counter-b', ...overB }), ['p1', 'p2']);
  a.truth.items = structuredClone(items);
  b.truth.items = structuredClone(items);
  return { a, b };
}

function auditArgs(ctx, extra = []) {
  return ['audit', '--dataset', ctx.datasetPath, '--record-a', path.join(ctx.dir, 'a.json'), '--record-b', path.join(ctx.dir, 'b.json'), ...extra];
}

function auditFiles(ctx, a, b, extra = []) {
  const aPath = writeJson(ctx.dir, 'a.json', a);
  const bPath = writeJson(ctx.dir, 'b.json', b);
  const result = runCli(['audit', '--dataset', ctx.datasetPath, '--record-a', aPath, '--record-b', bPath, ...extra]);
  return { result, report: JSON.parse(result.stdout) };
}

function realObject(over = {}) {
  return fixtureObject({
    sourceType: 'real-photo',
    truth: { level: 'part-bom', source: 'manual-count-from-physical-object' },
    ...over,
  });
}

test('template：CLI 与空白表文件一致且无真值、无参数', (t) => {
  const ctx = setup(t);
  const result = runCli(['template']);
  assert.equal(result.status, 0, result.stderr);
  const fromCli = JSON.parse(result.stdout);
  assert.deepEqual(fromCli, JSON.parse(fs.readFileSync(TEMPLATE_FILE, 'utf8')));
  assert.deepEqual(fromCli, createIntakeTemplate());
  assert.equal(fromCli.schema, 'brickkit-structure-intake/1');
  assert.deepEqual(fromCli.truth.items, []);
  assert.deepEqual(fromCli.evidence.refs, []);
  assert.ok(fromCli._instructions.some((line) => line.includes('哈希自洽不等于外部真实性')));
  const rejected = runCli(['template', '--dataset', ctx.datasetPath]);
  assert.equal(rejected.status, 2);
  assert.deepEqual(snapshot(ctx.dir), snapshot(ctx.dir));
});

test('inspect 公开 dev：无合格实物样本，空集与具体缺口，无照片路径', () => {
  const result = runCli(['inspect', '--dataset', DEV_DATASET]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'brickkit-structure-intake-inspect/1');
  assert.equal(report.dataset.devObjects, 3);
  assert.equal(report.dataset.holdoutObjectsExcluded, 0);
  assert.deepEqual(report.availableSamples, []);
  assert.equal(report.summary.qualifiedRealSamples, 0);
  assert.equal(report.summary.byEvidenceClass['independent-evidence'], 0);
  assert.ok(report.unavailable.some((row) => row.objectId === 'lantern-real-gt4' && row.gapCodes.includes('truth-bom-missing')));
  assert.ok(report.unavailable.some((row) => row.gapCodes.includes('mask-review-incomplete')));
  assert.ok(report.unavailable.some((row) => row.gapCodes.includes('scale-anchor-missing') || row.gapCodes.includes('scale-source-not-physical')));
  assert.match(report.status, /无合格独立实物双录样本/);
  assert.equal(result.stdout.includes('lantern-photos-gt'), false);
  assert.equal(result.stdout.includes('dataset.dev.v1.json'), false);
});

test('公开 dev 纯函数 inspect：不把外观对象当合格样本，也不报 0 分', () => {
  const manifest = JSON.parse(fs.readFileSync(DEV_DATASET, 'utf8'));
  const report = inspectIntake({ manifest });
  assert.equal(report.ok, true);
  assert.deepEqual(report.availableSamples, []);
  assert.equal(report.summary.qualifiedRealSamples, 0);
  assert.ok(report.policy.noZeroWithoutTruth);
});

test('双录正例（无预测）：夹具协议通过但真值只来自两份盲录，指标为 null', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const { result, report } = auditFiles(ctx, a, b, ['--fixture']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(report.schema, AUDIT_SCHEMA);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.admission.eligible, true);
  assert.equal(report.admission.realEvidence, false);
  assert.equal(report.admission.fixtureMode, true);
  assert.equal(report.object.evidenceClass, 'constructed-fixture');
  assert.equal(report.channels.maskReview.status, 'complete');
  assert.equal(report.channels.scale.status, 'physical-measure');
  assert.deepEqual(report.confirmedTruth.items, a.truth.items);
  assert.equal(report.confirmedTruth.annotator, 'double-blind:counter-a+counter-b');
  assert.equal(report.scoring, null);
  assert.deepEqual(report.metrics, { partNo: null, partNoColor: null, pose: null });
  assert.ok(report.gaps.some((gap) => gap.code === 'real-photo-evidence-missing'));
});

test('双录正例（有预测）：委托 scoreCollection，绑定摘要与指标逐字段一致', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const { result, report } = auditFiles(ctx, a, b, ['--predictions', ctx.predictionsPath, '--expected-model-sha', ctx.modelSha, '--fixture']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.prediction.mode, 'delegated');
  assert.equal(report.prediction.bindingPreserved, true);
  assert.equal(report.prediction.bindingDigest, stableDigest(ctx.predicted._binding));
  assert.equal(report.scoring.ok, true);
  assert.equal(report.scoring.summary.scoredCases, 1);
  assert.equal(report.scoring.summary.realEvidenceCases, 0);
  assert.equal(report.scoring.summary.fixtureCases, 1);
  assert.deepEqual(
    { tp: report.metrics.partNo.tp, fp: report.metrics.partNo.fp, fn: report.metrics.partNo.fn },
    { tp: 4, fp: 0, fn: 0 },
  );
  const directCases = structuredClone(ctx.predicted);
  directCases.cases[0].truth = report.confirmedTruth;
  const direct = scoreCollection({ manifest: ctx.dataset, cases: directCases, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.deepEqual(report.scoring.evaluation, direct.evaluation);
  assert.ok(report.warnings.some((warning) => warning.code === 'delegated-scoring'));
});

test('重复行与非整数/非法编号/色号/限额均在展开前失败关闭', (t) => {
  const ctx = setup(t);
  const cases = [
    { items: [{ partNo: '3004', color: 4, count: 1 }, { partNo: '3004', color: 4, count: 1 }], code: 'item-key-duplicate' },
    { items: [{ partNo: '3004', color: 4, count: 1.5 }], code: 'count-invalid' },
    { items: [{ partNo: '3004', color: 4, count: 0 }], code: 'count-invalid' },
    { items: [{ partNo: '3004', color: 4, count: 1001 }], code: 'count-invalid' },
    { items: [{ partNo: '999999', color: 4, count: 1 }], code: 'part-no-invalid' },
    { items: [{ partNo: 3004, color: 4, count: 1 }], code: 'part-no-invalid' },
    { items: [{ partNo: '3004', color: 999, count: 1 }], code: 'color-invalid' },
    { items: Array.from({ length: 501 }, (_, i) => ({ partNo: '3004', color: 4, count: 1, id: i })), code: 'items-too-many' },
    { items: [{ partNo: '3004', color: 4, count: 600 }, { partNo: '3005', color: 14, count: 600 }], code: 'instances-too-many' },
  ];
  for (const { items, code } of cases) {
    const { a, b } = recordPair(items);
    const { result, report } = auditFiles(ctx, a, b, ['--fixture']);
    assert.equal(result.status, 2, `期望拒绝 ${code}`);
    assert.ok(codes(report).includes(code), `期望 ${code}，实际 ${codes(report).join(',')}`);
    assert.equal(report.scoring, null);
    assert.deepEqual(report.metrics, { partNo: null, partNoColor: null, pose: null });
  }
});

test('身份复用：同一 alias / recordId / 证据摘要都被拒绝', (t) => {
  const ctx = setup(t);
  for (const [overA, overB, code] of [
    [{ counterAlias: 'counter-x' }, { counterAlias: 'counter-x' }, 'counter-alias-reuse'],
    [{ recordId: 'rec-shared' }, { recordId: 'rec-shared' }, 'record-id-reuse'],
  ]) {
    const { a, b } = recordPair(undefined, overA, overB);
    const { result, report } = auditFiles(ctx, a, b, ['--fixture']);
    assert.equal(result.status, 2);
    assert.ok(codes(report).includes(code));
  }
  const { a, b } = recordPair();
  const same = { ...b, recordId: 'rec-b2', evidence: structuredClone(a.evidence) };
  const result2 = auditFiles(ctx, a, same, ['--fixture']);
  assert.equal(result2.result.status, 2);
  assert.ok(codes(result2.report).includes('evidence-not-independent'));
});

test('证据引用缺失、错摘要、弱引用均拒绝，哈希自洽不替代外部真实性', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const missing = structuredClone(a);
  missing.evidence = { refs: [], digest: computeEvidenceDigest({ objectId: 'obj-1', batchId: 'fam-1', refs: [] }) || '0'.repeat(64) };
  const r1 = auditFiles(ctx, missing, b, ['--fixture']);
  assert.ok(codes(r1.report).includes('evidence-refs-missing'));
  const wrongHash = structuredClone(a);
  wrongHash.evidence.digest = '0'.repeat(64);
  const r2 = auditFiles(ctx, wrongHash, b, ['--fixture']);
  assert.ok(codes(r2.report).includes('evidence-digest-mismatch'));
  const wrongRef = structuredClone(a);
  wrongRef.evidence.refs[0].sha256 = 'f'.repeat(64);
  const r3 = auditFiles(ctx, wrongRef, b, ['--fixture']);
  assert.ok(codes(r3.report).includes('evidence-ref-unverifiable'));
  assert.equal(r3.report.policy.hashIsInternalBindingOnly.includes('不证明外部真实性'), true);
});

test('串对象与实物批次错配：两份盲录必须同一公开 dev 对象同一 familyId', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const other = withEvidence({ ...b, recordId: 'rec-c', counterAlias: 'counter-c' }, ['p1', 'p2'], 'obj-2', 'fam-1');
  const r1 = auditFiles(ctx, a, other, ['--fixture']);
  assert.equal(r1.result.status, 2);
  assert.ok(codes(r1.report).includes('blind-object-conflict'));
  const wrongBatch = withEvidence({ ...b, recordId: 'rec-c', counterAlias: 'counter-c' }, ['p1', 'p2'], 'obj-1', 'fam-other');
  const r2 = auditFiles(ctx, a, wrongBatch, ['--fixture']);
  assert.equal(r2.result.status, 2);
  assert.ok(codes(r2.report).includes('batch-conflict'));
});

test('双录分歧：逐件多重集、等级与位姿声明不一致都不能互相消除', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const changed = structuredClone(b);
  changed.truth.items[0].count = 1;
  const r1 = auditFiles(ctx, a, changed, ['--fixture']);
  assert.equal(r1.result.status, 2);
  assert.ok(codes(r1.report).includes('items-disagree'));
  assert.equal(r1.report.consensus.matched, false);
  assert.equal(r1.report.scoring, null);
  const levelB = structuredClone(b);
  levelB.truth.level = 'connection-graph';
  const r2 = auditFiles(ctx, a, levelB, ['--fixture']);
  assert.ok(codes(r2.report).includes('blind-metadata-conflict'));
  const poseB = structuredClone(b);
  poseB.truth.poseVerified = true;
  const r3 = auditFiles(ctx, a, poseB, ['--fixture']);
  assert.ok(codes(r3.report).includes('pose-conflict'));
});

test('来源绕过：夹具默认拒绝，外观/模型推导来源与合成对象不能升级', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const noFlag = auditFiles(ctx, a, b);
  assert.equal(noFlag.result.status, 2);
  assert.ok(codes(noFlag.report).includes('fixture-flag-required'));
  const modelDerived = recordPair(undefined, { source: 'manual-count-from-reconstructed-model' }, { source: 'manual-count-from-reconstructed-model' });
  const bypass = auditFiles(ctx, modelDerived.a, modelDerived.b, ['--fixture']);
  assert.ok(codes(bypass.report).includes('model-derived-source'));
  assert.ok(codes(bypass.report).includes('truth-source-mismatch'));

  const devManifest = JSON.parse(fs.readFileSync(DEV_DATASET, 'utf8'));
  const devPath = writeJson(ctx.dir, 'dev.json', devManifest);
  const lanternA = withEvidence(blankRecord({ objectId: 'lantern-real-gt4', batchId: 'lantern', source: 'manual-count-from-physical-object' }), ['lantern_gt_top_ortho', 'lantern_gt_base_ortho'], 'lantern-real-gt4', 'lantern');
  const lanternB = withEvidence(blankRecord({ recordId: 'rec-b', counterAlias: 'counter-b', objectId: 'lantern-real-gt4', batchId: 'lantern', source: 'manual-count-from-physical-object' }), ['lantern_gt_base_ortho', 'lantern_gt_side_flat_1'], 'lantern-real-gt4', 'lantern');
  lanternA.truth.items = [{ partNo: '3004', color: 4, count: 1 }];
  lanternB.truth.items = structuredClone(lanternA.truth.items);
  const aPath = writeJson(ctx.dir, 'lantern-a.json', lanternA);
  const bPath = writeJson(ctx.dir, 'lantern-b.json', lanternB);
  const real = runCli(['audit', '--dataset', devPath, '--record-a', aPath, '--record-b', bPath]);
  const realReport = JSON.parse(real.stdout);
  assert.equal(real.status, 2);
  assert.ok(codes(realReport).includes('independent-evidence-missing'));
  assert.ok(codes(realReport).includes('mask-review-incomplete'));
  assert.ok(codes(realReport).includes('scale-source-not-physical'));
  assert.deepEqual(realReport.metrics, { partNo: null, partNoColor: null, pose: null });
});

test('弱证据：真实来源但掩膜未复核/合成尺度不通过分层闸门', (t) => {
  const weakMask = setup(t, realObject({ photos: [photo('p0'), photo('p1'), photo('p2')].map((p) => ({ ...p, maskReviewed: false })) }));
  const { a, b } = recordPair(undefined, { source: 'manual-count-from-physical-object' }, { source: 'manual-count-from-physical-object' });
  const r1 = auditFiles(weakMask, a, b);
  assert.equal(r1.result.status, 2);
  assert.ok(codes(r1.report).includes('mask-review-incomplete'));
  assert.equal(r1.report.eligibility.maskReviewed, false);
  const weakScale = setup(t, realObject({ scaleReferenceNote: 'synthetic-render-of-known-model' }));
  const r2 = auditFiles(weakScale, a, b);
  assert.ok(codes(r2.report).includes('scale-source-not-physical'));
  assert.equal(r2.report.eligibility.physicalScale, false);
});

test('分层资格：连接/拼搭/位姿需要等级与独立证据，不能凭布尔值升级', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  a.layers.connection = true;
  b.layers.connection = true;
  const r1 = auditFiles(ctx, a, b, ['--fixture']);
  assert.ok(codes(r1.report).includes('connection-tier-insufficient'));
  const { a: a2, b: b2 } = recordPair();
  a2.layers.physicalBuild = true;
  b2.layers.physicalBuild = true;
  const r2 = auditFiles(ctx, a2, b2, ['--fixture']);
  assert.ok(codes(r2.report).includes('physical-build-tier-insufficient'));
  const { a: a3, b: b3 } = recordPair();
  a3.truth.poseVerified = true;
  b3.truth.poseVerified = true;
  const r3 = auditFiles(ctx, a3, b3, ['--fixture']);
  assert.ok(codes(r3.report).includes('pose-tier-insufficient'));
  const { a: a4, b: b4 } = recordPair();
  a4.truth.poseVerified = true;
  b4.truth.poseVerified = true;
  const r4 = auditFiles(ctx, a4, b4, ['--predictions', ctx.predictionsPath, '--fixture']);
  assert.ok(codes(r4.report).includes('pose-prediction-unavailable'));
});

test('预测绑定篡改：对象/SHA/候选摘要/预测项/真值污染都拒绝评分', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const mutations = [
    { change: (c) => { c._binding.objectId = 'other'; c.cases[0].prediction.provenance.objectId = 'other'; }, code: 'prediction-binding-mismatch' },
    { change: (c) => { c.cases[0].prediction.items[0].count = 23; }, code: 'prediction-digest-mismatch' },
    { change: (c) => { c.cases[0].prediction.provenance.datasetId = 'other'; }, code: 'binding-dataset-id-mismatch' },
    { change: (c) => { c.cases[0].truth.items = [{ partNo: '3622', color: 4, count: 9 }]; }, code: 'prediction-truth-pollution' },
  ];
  for (const { change, code } of mutations) {
    const altered = structuredClone(ctx.predicted);
    change(altered);
    const path = writeJson(ctx.dir, 'altered.json', altered);
    const aPath = writeJson(ctx.dir, 'a.json', a);
    const bPath = writeJson(ctx.dir, 'b.json', b);
    const explicit = runCli(['audit', '--dataset', ctx.datasetPath, '--record-a', aPath, '--record-b', bPath, '--predictions', path, '--fixture']);
    assert.equal(explicit.status, 2);
    const report = JSON.parse(explicit.stdout);
    assert.ok(codes(report).includes(code), `期望 ${code}，实际 ${codes(report).join(',')}`);
    assert.equal(report.scoring, null, `${code}: ${JSON.stringify(codes(report))}`);
    assert.deepEqual(report.metrics, { partNo: null, partNoColor: null, pose: null });
  }
  const wrongSha = runCli(['audit', '--dataset', ctx.datasetPath, '--record-a', writeJson(ctx.dir, 'a.json', a), '--record-b', writeJson(ctx.dir, 'b.json', b), '--predictions', ctx.predictionsPath, '--expected-model-sha', '0'.repeat(64), '--fixture']);
  assert.equal(wrongSha.status, 2);
  assert.ok(codes(JSON.parse(wrongSha.stdout)).includes('model-sha-mismatch'));
});

test('留出对象一律拒绝，且报告不泄露留出对象 id 或本地路径', (t) => {
  const ctx = setup(t, fixtureObject());
  const holdoutPhotos = ['h0', 'h1', 'h2'].map((id) => ({ ...photo(id), id, file: `${id}.png`, sha256: sha256(Buffer.from(id)) }));
  const mixed = fixtureDataset([
    fixtureObject(),
    fixtureObject({ objectId: 'holdout-secret', familyId: 'hold-family', split: 'holdout', photos: holdoutPhotos }),
  ]);
  const mixedPath = writeJson(ctx.dir, 'mixed.json', mixed);
  const held = withEvidence(blankRecord({ objectId: 'holdout-secret', batchId: 'hold-family' }), ['p0', 'p1'], 'holdout-secret', 'hold-family');
  const other = withEvidence(blankRecord({ recordId: 'rec-b', counterAlias: 'counter-b', objectId: 'holdout-secret', batchId: 'hold-family' }), ['p1', 'p2'], 'holdout-secret', 'hold-family');
  held.truth.items = [{ partNo: '3004', color: 4, count: 1 }];
  other.truth.items = structuredClone(held.truth.items);
  const aPath = writeJson(ctx.dir, 'a.json', held);
  const bPath = writeJson(ctx.dir, 'b.json', other);
  const result = runCli(['audit', '--dataset', mixedPath, '--record-a', aPath, '--record-b', bPath, '--fixture']);
  assert.equal(result.status, 2);
  const report = JSON.parse(result.stdout);
  assert.ok(codes(report).includes('holdout-not-allowed'));
  assert.equal(report.object, null);
  assert.equal(report.dataset.holdoutObjectsExcluded, 1);
  assert.equal(result.stdout.includes('holdout-secret'), false);
  assert.equal(noPathLeak(result.stdout, ctx.dir), true);
});

test('只读：audit/inspect 前后临时输入哈希不变；CLI 参数边界生效', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const aPath = writeJson(ctx.dir, 'a.json', a);
  const bPath = writeJson(ctx.dir, 'b.json', b);
  const before = snapshot(ctx.dir);
  const outputs = [
    runCli(['inspect', '--dataset', ctx.datasetPath]),
    runCli(['audit', '--dataset', ctx.datasetPath, '--record-a', aPath, '--record-b', bPath, '--fixture']),
    runCli(['audit', '--dataset', ctx.datasetPath, '--record-a', aPath, '--record-b', bPath, '--predictions', ctx.predictionsPath, '--fixture']),
  ];
  assert.deepEqual(snapshot(ctx.dir), before);
  assert.equal(Object.keys(before).length, 5);
  for (const output of outputs) assert.equal(noPathLeak(output.stdout, ctx.dir), true);
  for (const args of [
    ['audit', '--dataset', ctx.datasetPath, '--record-a', aPath],
    ['audit', '--dataset', ctx.datasetPath, '--record-a', aPath, '--record-b', bPath, '--model', ctx.modelPath],
    ['inspect', '--dataset', ctx.datasetPath, '--fixture'],
  ]) {
    const invalid = runCli(args);
    assert.equal(invalid.status, 2, args.join(' '));
  }
});

test('纯函数入口：不修改输入对象，弱输入不输出有效分数', (t) => {
  const ctx = setup(t);
  const { a, b } = recordPair();
  const beforeA = JSON.stringify(a);
  const beforeB = JSON.stringify(b);
  const beforePredicted = JSON.stringify(ctx.predicted);
  const report = auditIntake({ manifest: ctx.dataset, recordA: a, recordB: b, predictions: ctx.predicted, fixtureMode: true });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(JSON.stringify(a), beforeA);
  assert.equal(JSON.stringify(b), beforeB);
  assert.equal(JSON.stringify(ctx.predicted), beforePredicted);
  const rejected = auditIntake({ manifest: ctx.dataset, recordA: {}, recordB: {}, fixtureMode: true });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.scoring, null);
  assert.deepEqual(rejected.metrics, { partNo: null, partNoColor: null, pose: null });
});

test('公开 dev 预测工具仍可用：双录工具不改动 Phase46 绑定生成', (t) => {
  const ctx = setup(t);
  const result = runCli(['predict', '--dataset', ctx.datasetPath, '--object', 'obj-1', '--model', ctx.modelPath, '--model-sha', ctx.modelSha], PREDICT_CLI);
  assert.equal(result.status, 0, result.stderr);
  const predicted = JSON.parse(result.stdout);
  assert.equal(predicted._binding.kind, 'baseline-model');
  assert.equal(predicted._binding.applied, 0);
  assert.equal(predicted._binding.identityAccepted, false);
  assert.deepEqual(predicted.cases[0].truth.items, []);
  assert.equal(JSON.stringify(predicted).includes(ctx.dir), false);
});

// ── 47D 复核补正：只追加，不改上面的原始断言 ──

function setRefs(record, ids, object) {
  const refs = ids.map((id) => ({ photoId: id, sha256: object.photos.find((p) => p.id === id).sha256 }));
  record.evidence = { refs, digest: computeEvidenceDigest({ objectId: record.objectId, batchId: record.batchId, refs }) };
  return record;
}

function posePair(mutateA = () => {}, mutateB = () => {}) {
  const object = realObject({ truth: { level: 'physical-build', source: 'manual-count-from-physical-object' } });
  const manifest = fixtureDataset([object]);
  const { a, b } = recordPair([{ partNo: '3004', color: 4, count: 1 }]);
  for (const rec of [a, b]) {
    rec.source = object.truth.source;
    rec.truth.level = 'physical-build';
    rec.layers.connection = true;
    rec.layers.physicalBuild = true;
    rec.truth.poseVerified = true;
    rec.truth.poseEvidence = {
      verified: true, source: 'manual-pose-from-physical-object', annotator: 'checker', annotatedAt: '2026-12-18',
    };
    rec.truth.items[0].pose = { at: [0, 0, 0], rot: 0, up: '+y' };
  }
  mutateA(a);
  mutateB(b);
  return { manifest, a, b };
}

test('复核1：有效逐件位姿在两份盲录与 A/B 交换中保留， eligibility.pose 不虚报', () => {
  const { manifest, a, b } = posePair();
  const report = auditIntake({ manifest, recordA: a, recordB: b });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.eligibility.pose, true);
  assert.deepEqual(report.confirmedTruth.items[0].pose, { at: [0, 0, 0], rot: 0, up: '+y' });
  assert.equal(report.confirmedTruth.poseVerified, true);
  const swapped = auditIntake({ manifest, recordA: b, recordB: a });
  assert.equal(swapped.ok, true, JSON.stringify(swapped.errors));
  assert.equal(swapped.eligibility.pose, true);
  assert.deepEqual(swapped.confirmedTruth.items[0].pose, { at: [0, 0, 0], rot: 0, up: '+y' });
  assert.equal(JSON.stringify(swapped).includes('D:/example/'), false);
});

test('复核1：位姿分歧/缺失/无效/重复件/未声明都失败关闭，无确认无评分', () => {
  const cases = [
    ['位姿位置分歧', () => {}, (rec) => { rec.truth.items[0].pose.at[0] = 5; }, 'items-pose-disagree'],
    ['B 缺逐件位姿', () => {}, (rec) => { delete rec.truth.items[0].pose; }, 'truth-pose-missing'],
    ['位姿形状非法', (rec) => { rec.truth.items[0].pose.rot = '0'; }, () => {}, 'item-pose-invalid'],
    ['重复件携带 pose', (rec) => { rec.truth.items[0].count = 2; }, () => {}, 'item-pose-invalid'],
    ['未声明却有 pose', (rec) => { rec.truth.poseVerified = false; }, (rec) => { rec.truth.poseVerified = false; }, 'pose-field-without-declaration'],
    ['B 缺位姿证据', () => {}, (rec) => { delete rec.truth.poseEvidence; }, 'pose-evidence-missing'],
    ['同键两行不同位姿', (rec) => {
      rec.truth.items = [
        { partNo: '3004', color: 4, count: 1, pose: { at: [0, 0, 0], rot: 0, up: '+y' } },
        { partNo: '3004', color: 4, count: 1, pose: { at: [5, 0, 0], rot: 0, up: '+y' } },
      ];
    }, () => {}, 'item-key-duplicate'],
  ];
  for (const [label, mutateA, mutateB, code] of cases) {
    const { manifest, a, b } = posePair(mutateA, mutateB);
    const report = auditIntake({ manifest, recordA: a, recordB: b });
    assert.equal(report.ok, false, `${label} 必须拒绝`);
    assert.ok(codes(report).includes(code), `${label} 期望 ${code}，实际 ${codes(report).join(',')}`);
    assert.equal(report.eligibility.pose, false, `${label} 的 pose 资格必须为 false`);
    assert.equal(report.confirmedTruth, null, `${label} 不得确认真值`);
    assert.equal(report.scoring, null, `${label} 不得评分`);
  }
});

test('复核2：同一字节 SHA 换名/重复/重排不独立，真正独立 SHA 才准入', () => {
  const distinct = fixtureObject();
  const { a: a1, b: b1 } = recordPair([{ partNo: '3004', color: 4, count: 1 }]);
  const ok = auditIntake({ manifest: fixtureDataset([distinct]), recordA: a1, recordB: b1, fixtureMode: true });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const swapped = auditIntake({ manifest: fixtureDataset([distinct]), recordA: b1, recordB: a1, fixtureMode: true });
  assert.equal(swapped.ok, true, JSON.stringify(swapped.errors));

  const sameBytes = fixtureObject();
  sameBytes.photos[2].sha256 = sameBytes.photos[0].sha256;
  const { a: a2, b: b2 } = recordPair([{ partNo: '3004', color: 4, count: 1 }]);
  setRefs(a2, ['p0', 'p1'], sameBytes);
  setRefs(b2, ['p1', 'p2'], sameBytes);
  const same = auditIntake({ manifest: fixtureDataset([sameBytes]), recordA: a2, recordB: b2, fixtureMode: true });
  assert.equal(same.ok, false);
  assert.ok(codes(same).includes('evidence-bytes-not-independent'));

  const dup = auditIntake({
    manifest: fixtureDataset([sameBytes]),
    recordA: setRefs(structuredClone(a2), ['p0', 'p2'], sameBytes),
    recordB: setRefs(structuredClone(b2), ['p1', 'p2'], sameBytes),
    fixtureMode: true,
  });
  assert.equal(dup.ok, false);
  assert.ok(codes(dup).includes('evidence-sha-duplicate'));

  const reordered = auditIntake({
    manifest: fixtureDataset([distinct]),
    recordA: setRefs(structuredClone(a1), ['p0', 'p1'], distinct),
    recordB: setRefs(structuredClone(b1), ['p1', 'p0'], distinct),
    fixtureMode: true,
  });
  assert.equal(reordered.ok, false);
  assert.ok(codes(reordered).includes('evidence-not-independent'));
});

test('复核3：schema 缺失或错误版本均拒绝，原正例仍可准入', () => {
  const manifest = fixtureDataset([fixtureObject()]);
  const { a, b } = recordPair([{ partNo: '3004', color: 4, count: 1 }]);
  assert.equal(auditIntake({ manifest, recordA: a, recordB: b, fixtureMode: true }).ok, true);
  const wrong = structuredClone(a);
  wrong.schema = 'wrong-version';
  const wrongReport = auditIntake({ manifest, recordA: wrong, recordB: b, fixtureMode: true });
  assert.equal(wrongReport.ok, false);
  assert.ok(codes(wrongReport).includes('record-schema-invalid'));
  const missing = structuredClone(b);
  delete missing.schema;
  const missingReport = auditIntake({ manifest, recordA: a, recordB: missing, fixtureMode: true });
  assert.equal(missingReport.ok, false);
  assert.ok(codes(missingReport).includes('record-schema-invalid'));
});

test('复核4：不安全元数据拒绝且失败路径/blind 摘要不回显本地路径', () => {
  const manifest = fixtureDataset([fixtureObject()]);
  const { a, b } = recordPair([{ partNo: '3004', color: 4, count: 1 }]);
  for (const [label, mutate] of [
    ['recordId', (rec) => { rec.recordId = 'D:/example/local-identifier.json'; }],
    ['counterAlias', (rec) => { rec.counterAlias = '../counter'; }],
    ['objectId', (rec) => { rec.objectId = 'D:/example/object'; }],
  ]) {
    const bad = structuredClone(a);
    mutate(bad);
    const report = auditIntake({ manifest, recordA: bad, recordB: b, fixtureMode: true });
    assert.equal(report.ok, false, `${label} 必须拒绝`);
    assert.ok(codes(report).includes('unsafe-record-metadata'), `${label}: ${codes(report).join(',')}`);
    assert.equal(JSON.stringify(report).includes('D:/example/'), false, `${label} 不得回显路径`);
    assert.equal(report.blind[0].recordId === 'D:/example/local-identifier.json', false);
  }
});
