// Phase 46D：采集校验 → 严格回放预测 → 既有件级评测 的只读工作流回归。
// 只用公开 dev 元数据与 os.tmpdir 中构造的夹具；不读用户照片、正式留出、账本。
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
import { evaluateStructureParts } from '../tools/eval-structure-parts.mjs';
import { loadDefaultCatalog } from '../tools/eval-gt.mjs';
import { buildPredictionCases, scoreCollection } from '../tools/structure-collection.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/structure-collection.mjs');
const DEV_DATASET = path.join(ROOT, 'bench/fixtures/dataset.dev.v1.json');
const CASES_SCHEMA = 'brickkit-structure-parts-cases/1';
const FIXTURE_SOURCE = 'protocol-fixture-manual-labels';
const REVIEW_FORMAT = 'brickkit-review-structure/1';

const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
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

function fixtureDataset(objects = [fixtureObject()], id = 'dataset.phase46.fixture') {
  return { schema: DATASET_SCHEMA, id, objects };
}

function fixtureObject(over = {}) {
  return {
    objectId: 'obj-1',
    familyId: 'fam-1',
    sourceType: 'constructed-fixture',
    split: 'dev',
    photos: [{ id: 'p0', file: 'p0.png', kind: 'top', azimuth: 0, elevation: 88, role: 'appearance' }],
    truth: { level: 'part-bom', source: FIXTURE_SOURCE },
    ...over,
  };
}

/** Strict-valid small model with two same-part/same-color instances for duplicate tests. */
function makeModel() {
  const catalog = loadDefaultCatalog();
  const builder = createBuilder({ catalog, meta: { name: 'phase46-collection-fixture', front: '+z' } });
  builder.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  builder.add('3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 });
  builder.add('3004', 4, { id: 'b', on: 'deck', stud: 8, step: 2 });
  builder.add('3005', 14, { id: 'c', on: 'deck', stud: 24, step: 2 });
  const model = builder.model();
  recompute(model, catalog);
  return model;
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase46-collection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataset = fixtureDataset();
  const datasetPath = writeJson(dir, 'dataset.json', dataset);
  const model = makeModel();
  const modelPath = writeJson(dir, 'model.json', model);
  const modelSha = sha256(fs.readFileSync(modelPath));
  return { dir, dataset, datasetPath, model, modelPath, modelSha };
}

function reviewReport(modelSha, over = {}) {
  return {
    format: REVIEW_FORMAT,
    ok: true,
    modelSha256: modelSha,
    applied: 0,
    identityAccepted: false,
    errors: [],
    hypotheses: [
      { id: 'h-remove-a', kind: 'remove', removeIds: ['a'], addParts: [] },
      { id: 'h-remove-c', kind: 'remove', removeIds: ['c'], addParts: [] },
    ],
    ranking: {
      ranked: [
        { id: 'h-remove-a', rank: 1, support: 3, regress: 0 },
        { id: 'h-remove-c', rank: 2, support: 2, regress: 1 },
      ],
      decision: 'ambiguous',
      bestId: 'h-remove-a', // 榜首只是诊断；本工具绝不自动采用。
      reasons: [],
    },
    stats: { truncated: false },
    ...over,
  };
}

function predictArgs(ctx, extra = []) {
  return ['predict', '--dataset', ctx.datasetPath, '--object', 'obj-1', '--model', ctx.modelPath, '--model-sha', ctx.modelSha, ...extra];
}

test('template：输出既有 cases schema 的空白模板，不携带模型真值', (t) => {
  const ctx = setup(t);
  const result = runCli(['template']);
  assert.equal(result.status, 0, result.stderr);
  const template = JSON.parse(result.stdout);
  assert.equal(template.schema, CASES_SCHEMA);
  assert.deepEqual(template.cases[0].truth.items, []);
  assert.equal(template.cases[0].truth.annotator, '<annotator>');
  assert.ok(template._instructions.some((line) => line.includes('holdout')));
  assert.deepEqual(snapshot(ctx.dir), snapshot(ctx.dir));
});

test('inspect 当前公开 dev 清单：按对象给出通道、null 指标和可执行缺项', () => {
  const result = runCli(['inspect', '--dataset', DEV_DATASET]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'brickkit-structure-collection-inspect/1');
  assert.equal(report.dataset.devObjects, 3);
  assert.equal(report.dataset.holdoutObjectsExcluded, 0);
  assert.equal(report.summary.byEvidenceClass['synthetic-reference'], 2);
  assert.equal(report.summary.byEvidenceClass['real-appearance-only'], 1);
  assert.equal(report.summary.byEvidenceClass['independent-evidence'], 0);
  assert.equal(report.summary.independentPhysicalBomObjects, 0);
  assert.equal(report.summary.colorDeclaredInPublicDev, 0);
  assert.equal(report.summary.maskReview.reviewed, 10);
  assert.equal(report.summary.maskReview.unreviewed, 4);
  assert.equal(report.summary.supportedMetrics.connection, 0);
  assert.equal(report.summary.supportedMetrics.physicalBuild, 0);
  assert.match(report.status, /无独立实物逐件真值/);
  assert.equal(report.objects.length, 3);
  for (const object of report.objects) {
    assert.deepEqual(object.metrics, { partNo: null, partNoColor: null, pose: null });
    assert.equal(object.denominators.truthInstances, null);
    assert.ok(object.denominators.note.includes('分母'));
    assert.equal(object.channels.independentPhysicalBom.status, 'missing');
    assert.equal(object.channels.color.status, 'not-declared-in-public-dev');
  }
  const lantern = report.objects.find((item) => item.objectId === 'lantern-real-gt4');
  assert.deepEqual(
    { scoring: lantern.channels.maskReview.scoringPhotos, reviewed: lantern.channels.maskReview.reviewed, unreviewed: lantern.channels.maskReview.unreviewed },
    { scoring: 4, reviewed: 0, unreviewed: 4 },
  );
  assert.equal(lantern.channels.scale.status, 'missing-or-invalid');
  assert.ok(report.gaps.some((gap) => gap.objectId === 'lantern-real-gt4' && gap.code === 'truth-bom-missing'));
  assert.ok(report.gaps.some((gap) => gap.objectId === 'lantern-real-gt4' && gap.code === 'mask-review-incomplete'));
  assert.ok(report.gaps.some((gap) => gap.objectId === 'lantern-real-gt4' && gap.code === 'scale-anchor-missing'));
  assert.ok(report.gaps.every((gap) => typeof gap.nextStep === 'string' && gap.nextStep.length > 0));
  assert.equal(result.stdout.includes('lantern-photos-gt'), false, 'inspect 不读也不泄露照片路径');
});

test('predict 基线模型 → cases：严格回放后只填预测，truth 留空', (t) => {
  const ctx = setup(t);
  const result = runCli(predictArgs(ctx));
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.equal(cases.schema, CASES_SCHEMA);
  assert.equal(cases._binding.kind, 'baseline-model');
  assert.equal(cases._binding.modelSha256, ctx.modelSha);
  assert.equal(cases._binding.replay.strictErrors, 0);
  assert.equal(cases._binding.applied, 0);
  assert.equal(cases._binding.identityAccepted, false);
  assert.deepEqual(cases.cases[0].truth.items, []);
  assert.equal(cases.cases[0].prediction.derivedFromTruth, false);
  assert.deepEqual(cases.cases[0].prediction.items, [
    { partNo: '3004', color: 4, count: 2 },
    { partNo: '3005', color: 14, count: 1 },
    { partNo: '3035', color: 1, count: 1 },
  ]);
  assert.equal(cases.cases[0].prediction.items.some((item) => item.pose), false);
});

test('predict 显式 review 候选：绑定 SHA/候选，绝不采用榜首或确认身份', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const result = runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-c']));
  assert.equal(result.status, 0, result.stderr);
  const cases = JSON.parse(result.stdout);
  assert.equal(cases._binding.kind, 'review-structure-candidate');
  assert.equal(cases._binding.candidateId, 'h-remove-c');
  assert.equal(cases._binding.reviewDecision, 'ambiguous');
  assert.equal(cases._binding.ranking.included, true);
  assert.equal(cases._binding.ranking.rank, 2);
  assert.equal(cases._binding.ranking.autoTopNotUsed, true);
  assert.deepEqual(cases._binding.replay.removedIds, ['c']);
  assert.deepEqual(cases.cases[0].prediction.items, [
    { partNo: '3004', color: 4, count: 2 },
    { partNo: '3035', color: 1, count: 1 },
  ]);
  assert.equal(cases.cases[0].prediction.provenance.applied, 0);
  assert.equal(cases.cases[0].prediction.provenance.identityAccepted, false);
});

test('predict 失败关闭：错 SHA / 未知候选 / 未验证来源 / 模型 SHA 与 review 不一致', (t) => {
  const ctx = setup(t);
  const badSha = runCli(predictArgs(ctx).map((value, index) => (value === ctx.modelSha ? '0'.repeat(64) : value)));
  assert.equal(badSha.status, 2);
  assert.ok(codes(JSON.parse(badSha.stdout)).includes('model-sha-mismatch'));
  assert.equal(noPathLeak(badSha.stdout, ctx.dir), true);

  const unknownPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const unknown = runCli(predictArgs(ctx, ['--review', unknownPath, '--candidate', 'missing']));
  assert.equal(unknown.status, 2);
  assert.ok(codes(JSON.parse(unknown.stdout)).includes('candidate-unknown'));

  const unverifiedPath = writeJson(ctx.dir, 'review-unverified.json', reviewReport(ctx.modelSha, { ok: false }));
  const unverified = runCli(predictArgs(ctx, ['--review', unverifiedPath, '--candidate', 'h-remove-a']));
  assert.equal(unverified.status, 2);
  assert.ok(codes(JSON.parse(unverified.stdout)).includes('review-report-unverified'));

  const wrongReviewShaPath = writeJson(ctx.dir, 'review-wrongsha.json', reviewReport('f'.repeat(64)));
  const wrongSha = runCli(predictArgs(ctx, ['--review', wrongReviewShaPath, '--candidate', 'h-remove-a']));
  assert.equal(wrongSha.status, 2);
  assert.ok(codes(JSON.parse(wrongSha.stdout)).includes('review-model-sha-mismatch'));

  const writebackPath = writeJson(ctx.dir, 'review-writeback.json', reviewReport(ctx.modelSha, { applied: 1 }));
  const writeback = runCli(predictArgs(ctx, ['--review', writebackPath, '--candidate', 'h-remove-a']));
  assert.equal(writeback.status, 2);
  assert.ok(codes(JSON.parse(writeback.stdout)).includes('review-writeback-detected'));

  const missingCandidate = runCli(predictArgs(ctx, ['--review', unknownPath]));
  assert.equal(missingCandidate.status, 2);
  assert.ok(codes(JSON.parse(missingCandidate.stdout)).includes('candidate-required'));
});

test('score 完整临时协议 fixture：重复件/错色诊断与既有评测器逐字段一致', (t) => {
  const ctx = setup(t);
  const cases = {
    schema: CASES_SCHEMA,
    cases: [{
      objectId: 'obj-1',
      truth: {
        level: 'part-bom', source: FIXTURE_SOURCE,
        items: [
          { partNo: '3004', color: 4, count: 2 },
          { partNo: '3004', color: 14, count: 1 },
          { partNo: '3005', color: 14, count: 1 },
        ],
      },
      prediction: {
        source: 'candidate-fixture', derivedFromTruth: false,
        items: [
          { partNo: '3004', color: 4, count: 1 },
          { partNo: '3004', color: 5, count: 1 },
          { partNo: '3622', color: 5, count: 1 },
          { partNo: '3004', color: 4, count: 1 },
        ],
      },
    }],
  };
  const casesPath = writeJson(ctx.dir, 'cases.json', cases);
  const result = runCli(['score', '--dataset', ctx.datasetPath, '--cases', casesPath, '--fixture']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.sourceGate.fixtureMode, true);
  assert.equal(report.evaluation.cases[0].evidence.fixtureMode, true);
  const item = report.evaluation.cases[0];
  assert.deepEqual(
    { tp: item.metrics.partNo.tp, fp: item.metrics.partNo.fp, fn: item.metrics.partNo.fn },
    { tp: 3, fp: 1, fn: 1 },
  );
  assert.deepEqual(
    { tp: item.metrics.partNoColor.tp, fp: item.metrics.partNoColor.fp, fn: item.metrics.partNoColor.fn },
    { tp: 2, fp: 2, fn: 2 },
  );
  const dupe = item.diagnostics.duplicatePairing.strict.duplicateKeys.find((entry) => entry.partNo === '3004' && entry.color === 4);
  assert.deepEqual(dupe, { partNo: '3004', color: 4, truthCount: 2, predCount: 2, paired: 2 });
  assert.ok(item.diagnostics.colorOnlyMismatch.some((entry) => entry.partNo === '3004' && entry.truthColor === 14 && entry.diagnosticOnly));
  assert.equal(item.evidence.realEvidence, false);

  const direct = evaluateStructureParts({ manifest: ctx.dataset, cases, fixtureMode: true });
  assert.deepEqual(report.evaluation, direct, '必须委托既有 evaluateStructureParts，不得另算指标');
});

test('score 证据闸门：无真值/合成参考不得升级为实物分，来源模式分离', (t) => {
  const ctx = setup(t);
  const predicted = JSON.parse(runCli(predictArgs(ctx)).stdout);
  predicted.cases[0].truth.source = FIXTURE_SOURCE;
  const casesPath = writeJson(ctx.dir, 'predicted.json', predicted);
  const blank = runCli(['score', '--dataset', ctx.datasetPath, '--cases', casesPath, '--fixture']);
  assert.equal(blank.status, 0, blank.stderr);
  const blankReport = JSON.parse(blank.stdout);
  assert.equal(blankReport.summary.fixtureCases, 1);
  assert.equal(blankReport.summary.realEvidenceCases, 0);
  assert.equal(blankReport.evaluation.cases[0].evidence.realEvidence, false);
  assert.ok(blankReport.evaluation.cases[0].warnings.some((warning) => warning.code === 'truth-items-empty-fixture'));

  const noFlag = runCli(['score', '--dataset', ctx.datasetPath, '--cases', casesPath]);
  assert.equal(noFlag.status, 2);
  assert.ok(codes(JSON.parse(noFlag.stdout)).includes('fixture-flag-required'));

  const manifest = JSON.parse(fs.readFileSync(DEV_DATASET, 'utf8'));
  const realCases = { schema: CASES_SCHEMA, cases: [{
    objectId: 'lantern-real-gt4',
    truth: { level: 'appearance-only', source: 'manual-photo-set-without-part-bom', items: [] },
    prediction: { source: 'candidate-fixture', items: [{ partNo: '3004', color: 4 }] },
  }] };
  const realCasesPath = writeJson(ctx.dir, 'real-cases.json', realCases);
  const real = runCli(['score', '--dataset', DEV_DATASET, '--cases', realCasesPath]);
  assert.equal(real.status, 2);
  const realReport = JSON.parse(real.stdout);
  assert.equal(realReport.summary.scoredCases, 0);
  assert.ok(codes(realReport).includes('independent-evidence-missing'));
  assert.ok(codes(realReport).includes('truth-per-part-missing'));
  assert.deepEqual(realReport.metricsUnavailable?.partNo, null);
  assert.equal(JSON.stringify(realReport).includes('lantern-photos-gt'), false);

  const syntheticCases = { schema: CASES_SCHEMA, cases: [{
    objectId: 'cottage-synthetic-01',
    truth: { level: 'part-bom', source: 'synthetic-render-of-known-model', items: [{ partNo: '3004', color: 4 }] },
    prediction: { source: 'candidate-fixture', items: [{ partNo: '3004', color: 4 }] },
  }] };
  const syntheticCasesPath = writeJson(ctx.dir, 'synthetic-cases.json', syntheticCases);
  const synthetic = scoreCollection({ manifest, cases: syntheticCases });
  assert.equal(synthetic.ok, false);
  assert.ok(codes(synthetic).includes('independent-evidence-missing'));
  assert.equal(synthetic.summary.scoredCases, 0);

  const fixtureOnReal = runCli(['score', '--dataset', DEV_DATASET, '--cases', realCasesPath, '--fixture']);
  assert.equal(fixtureOnReal.status, 2);
  assert.ok(codes(JSON.parse(fixtureOnReal.stdout)).includes('fixture-source-mismatch'));
});

test('score 绑定校验：错配 object / model SHA / candidate 一律拒绝', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const predicted = JSON.parse(runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-c'])).stdout);
  predicted.cases[0].truth = { level: 'part-bom', source: FIXTURE_SOURCE, items: predicted.cases[0].prediction.items.map((item) => ({ partNo: item.partNo, color: item.color, count: item.count })) };
  const correctPath = writeJson(ctx.dir, 'correct.json', predicted);
  const correct = runCli(['score', '--dataset', ctx.datasetPath, '--cases', correctPath, '--expected-model-sha', ctx.modelSha, '--fixture']);
  assert.equal(correct.status, 0, correct.stderr);

  const wrongObject = structuredClone(predicted);
  wrongObject.cases[0].objectId = 'other';
  wrongObject.cases[0].prediction.provenance.objectId = 'obj-1';
  const wrongObjectPath = writeJson(ctx.dir, 'wrong-object.json', wrongObject);
  const objectResult = runCli(['score', '--dataset', ctx.datasetPath, '--cases', wrongObjectPath, '--fixture']);
  assert.equal(objectResult.status, 2);
  assert.ok(codes(JSON.parse(objectResult.stdout)).includes('prediction-binding-mismatch'));

  const wrongSha = runCli(['score', '--dataset', ctx.datasetPath, '--cases', correctPath, '--expected-model-sha', '0'.repeat(64), '--fixture']);
  assert.equal(wrongSha.status, 2);
  assert.ok(codes(JSON.parse(wrongSha.stdout)).includes('model-sha-mismatch'));

  const noCandidate = structuredClone(predicted);
  noCandidate.cases[0].prediction.provenance.candidateId = null;
  const noCandidatePath = writeJson(ctx.dir, 'no-candidate.json', noCandidate);
  const candidateResult = runCli(['score', '--dataset', ctx.datasetPath, '--cases', noCandidatePath, '--fixture']);
  assert.equal(candidateResult.status, 2);
  assert.ok(codes(JSON.parse(candidateResult.stdout)).includes('candidate-binding-missing'));
});

test('留出拒绝：inspect 排除内容，predict/score 拒绝 holdout 对象', (t) => {
  const ctx = setup(t);
  const mixed = fixtureDataset([
    fixtureObject(),
    fixtureObject({ objectId: 'hold-1', familyId: 'hold-family', split: 'holdout' }),
  ]);
  const mixedPath = writeJson(ctx.dir, 'mixed.json', mixed);
  const inspected = runCli(['inspect', '--dataset', mixedPath]);
  assert.equal(inspected.status, 0, inspected.stderr);
  const report = JSON.parse(inspected.stdout);
  assert.equal(report.dataset.holdoutObjectsExcluded, 1);
  assert.equal(report.objects.length, 1);
  assert.equal(report.objects[0].objectId, 'obj-1');

  const holdPredict = runCli([
    'predict', '--dataset', mixedPath, '--object', 'hold-1',
    '--model', ctx.modelPath, '--model-sha', ctx.modelSha,
  ]);
  assert.equal(holdPredict.status, 2);
  assert.ok(codes(JSON.parse(holdPredict.stdout)).includes('holdout-not-allowed'));

  const cases = { schema: CASES_SCHEMA, cases: [{
    objectId: 'hold-1',
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [] },
    prediction: { source: 'candidate-fixture', items: [] },
  }] };
  const casesPath = writeJson(ctx.dir, 'holdout-cases.json', cases);
  const holdScore = runCli(['score', '--dataset', mixedPath, '--cases', casesPath, '--fixture']);
  assert.equal(holdScore.status, 2);
  assert.ok(codes(JSON.parse(holdScore.stdout)).includes('holdout-not-allowed'));
});

test('只读：inspect/predict/score 前后临时输入集合与内容哈希不变，输出不含本地路径', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const predicted = JSON.parse(runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-a'])).stdout);
  const casesPath = writeJson(ctx.dir, 'cases.json', predicted);
  const before = snapshot(ctx.dir);
  const outputs = [
    runCli(['inspect', '--dataset', ctx.datasetPath]),
    runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-a'])),
    runCli(['score', '--dataset', ctx.datasetPath, '--cases', casesPath, '--fixture']),
  ];
  assert.deepEqual(snapshot(ctx.dir), before);
  assert.equal(Object.keys(before).length, 4);
  for (const output of outputs) assert.equal(noPathLeak(output.stdout, ctx.dir), true);
  assert.equal(JSON.parse(outputs[1].stdout).cases[0].prediction.items.length, 3);
});

test('纯函数入口：buildPredictionCases 拒绝不属于 dev 的对象且不会写回模型', (t) => {
  const ctx = setup(t);
  const before = JSON.stringify(ctx.model);
  const result = buildPredictionCases({
    manifest: ctx.dataset,
    objectId: 'unknown-object',
    model: ctx.model,
    modelSha256: ctx.modelSha,
    catalog: loadDefaultCatalog(),
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('object-not-in-dataset'));
  assert.equal(JSON.stringify(ctx.model), before);
});

// ── Phase 46D 修正来源校验：以下只追加，不修改上面的原始断言或失败证据 ──

test('新增：显式 SHA 格式与逐 case 绑定强制；删除绑定不再降级为有效评分', (t) => {
  const ctx = setup(t);
  const generated = JSON.parse(runCli(predictArgs(ctx)).stdout);
  assert.equal(generated._binding.predictionDigest.length, 64);
  const noProvenance = structuredClone(generated);
  delete noProvenance.cases[0].prediction.provenance;
  const dropped = scoreCollection({
    manifest: ctx.dataset, cases: noProvenance,
    fixtureMode: true, expectedModelSha: '0'.repeat(64),
  });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.summary, undefined);
  assert.equal(dropped.evaluation, undefined);
  assert.ok(codes(dropped).includes('binding-required'));
  assert.ok(codes(dropped).includes('model-sha-mismatch'));

  const handUnbound = {
    schema: CASES_SCHEMA,
    cases: [{
      objectId: 'obj-1',
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3004', color: 4 }] },
      prediction: { source: 'candidate-fixture', items: [{ partNo: '3004', color: 4 }] },
    }],
  };
  const missingTop = scoreCollection({ manifest: ctx.dataset, cases: handUnbound, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(missingTop.ok, false);
  assert.ok(codes(missingTop).includes('binding-top-level-missing'));

  const badFormat = scoreCollection({ manifest: ctx.dataset, cases: generated, fixtureMode: true, expectedModelSha: 'A'.repeat(64) });
  assert.equal(badFormat.ok, false);
  assert.ok(codes(badFormat).includes('model-sha-invalid'));
  const shortFormat = scoreCollection({ manifest: ctx.dataset, cases: generated, fixtureMode: true, expectedModelSha: 'abc' });
  assert.equal(shortFormat.ok, false);
  assert.ok(codes(shortFormat).includes('model-sha-invalid'));
});

test('新增：顶层/逐 case 冲突、baseline 伪候选、计数与预测项摘要篡改均拒绝', (t) => {
  const ctx = setup(t);
  const generated = JSON.parse(runCli(predictArgs(ctx)).stdout);
  const fillTruth = (value) => {
    value.cases[0].truth = {
      level: 'part-bom', source: FIXTURE_SOURCE,
      items: value.cases[0].prediction.items.map((item) => ({ partNo: item.partNo, color: item.color, count: item.count })),
    };
    return value;
  };
  const valid = fillTruth(structuredClone(generated));
  const okReport = scoreCollection({ manifest: ctx.dataset, cases: valid, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(okReport.ok, true, JSON.stringify(okReport.errors));
  assert.equal(okReport.summary.scoredCases, 1);
  assert.deepEqual(okReport.caseMetrics[0].metrics.partNo.tp, 4);

  const topObject = fillTruth(structuredClone(generated));
  topObject._binding.objectId = 'other-object';
  const topResult = scoreCollection({ manifest: ctx.dataset, cases: topObject, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(topResult.ok, false);
  assert.ok(codes(topResult).includes('binding-conflict'));
  assert.ok(codes(topResult).includes('prediction-binding-mismatch'));

  const provDataset = fillTruth(structuredClone(generated));
  provDataset.cases[0].prediction.provenance.datasetId = 'other-dataset';
  const provResult = scoreCollection({ manifest: ctx.dataset, cases: provDataset, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(provResult.ok, false);
  assert.ok(codes(provResult).includes('binding-dataset-id-mismatch'));

  const fakeCandidate = fillTruth(structuredClone(generated));
  fakeCandidate.cases[0].prediction.provenance.candidateId = 'fake';
  const fakeResult = scoreCollection({ manifest: ctx.dataset, cases: fakeCandidate, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(fakeResult.ok, false);
  assert.ok(codes(fakeResult).includes('baseline-fake-candidate'));

  const changedCount = fillTruth(structuredClone(generated));
  changedCount.cases[0].prediction.items[0].count = 23;
  const countResult = scoreCollection({ manifest: ctx.dataset, cases: changedCount, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(countResult.ok, false);
  assert.ok(codes(countResult).includes('replay-count-mismatch'));
  assert.ok(codes(countResult).includes('prediction-digest-mismatch'));

  const changedColor = fillTruth(structuredClone(generated));
  changedColor.cases[0].prediction.items[0].color = 14;
  const colorResult = scoreCollection({ manifest: ctx.dataset, cases: changedColor, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(colorResult.ok, false);
  assert.ok(codes(colorResult).includes('prediction-digest-mismatch'));

  const changedPart = fillTruth(structuredClone(generated));
  changedPart.cases[0].prediction.items[0].partNo = '3622';
  const partResult = scoreCollection({ manifest: ctx.dataset, cases: changedPart, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(partResult.ok, false);
  assert.ok(codes(partResult).includes('prediction-digest-mismatch'));
  for (const result of [topResult, provResult, fakeResult, countResult, colorResult, partResult]) {
    assert.equal(result.summary, undefined, '拒绝时不得输出有效分数');
  }
});

test('新增：非空候选替换（candidateId/reviewSha）拒绝；合法候选仅填 truth 后成功', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const generated = JSON.parse(runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-a'])).stdout);
  assert.equal(generated.cases[0].prediction.provenance.reviewSha256, sha256(fs.readFileSync(reviewPath)));
  const fillTruth = (value) => {
    value.cases[0].truth = {
      level: 'part-bom', source: FIXTURE_SOURCE,
      items: value.cases[0].prediction.items.map((item) => ({ partNo: item.partNo, color: item.color, count: item.count })),
    };
    return value;
  };
  const valid = fillTruth(structuredClone(generated));
  const okReport = scoreCollection({ manifest: ctx.dataset, cases: valid, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(okReport.ok, true, JSON.stringify(okReport.errors));
  assert.equal(okReport.summary.realEvidenceCases, 0);
  assert.equal(okReport.summary.fixtureCases, 1);

  const swapped = fillTruth(structuredClone(generated));
  swapped._binding.candidateId = 'h-remove-c';
  swapped.cases[0].prediction.provenance.candidateId = 'h-remove-c';
  const swapResult = scoreCollection({ manifest: ctx.dataset, cases: swapped, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(swapResult.ok, false);
  assert.ok(codes(swapResult).includes('prediction-digest-mismatch'));

  const swappedSha = fillTruth(structuredClone(generated));
  swappedSha._binding.reviewSha256 = 'b'.repeat(64);
  swappedSha.cases[0].prediction.provenance.reviewSha256 = 'b'.repeat(64);
  const shaResult = scoreCollection({ manifest: ctx.dataset, cases: swappedSha, fixtureMode: true, expectedModelSha: ctx.modelSha });
  assert.equal(shaResult.ok, false);
  assert.ok(codes(shaResult).includes('prediction-digest-mismatch'));
});

test('新增：无绑定手填 external case 与 fixture 来源隔离保持不变', (t) => {
  const ctx = setup(t);
  const hand = {
    schema: CASES_SCHEMA,
    cases: [{
      objectId: 'obj-1',
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3004', color: 4 }] },
      prediction: { source: 'candidate-fixture', items: [{ partNo: '3004', color: 4 }] },
    }],
  };
  const handPath = writeJson(ctx.dir, 'hand-external.json', hand);
  const ok = runCli(['score', '--dataset', ctx.datasetPath, '--cases', handPath, '--fixture']);
  assert.equal(ok.status, 0, ok.stderr);
  const okReport = JSON.parse(ok.stdout);
  assert.equal(okReport.sourceGate.bindingMode, 'external-unbound');
  assert.equal(okReport.summary.scoredCases, 1);
  assert.equal(okReport.evaluation.cases[0].evidence.realEvidence, false);
  assert.equal(okReport.evaluation.cases[0].evidence.fixtureMode, true);

  const noFlag = runCli(['score', '--dataset', ctx.datasetPath, '--cases', handPath]);
  assert.equal(noFlag.status, 2);
  assert.ok(codes(JSON.parse(noFlag.stdout)).includes('fixture-flag-required'));

  const devManifest = JSON.parse(fs.readFileSync(DEV_DATASET, 'utf8'));
  const realCases = { schema: CASES_SCHEMA, cases: [{
    objectId: 'lantern-real-gt4',
    truth: { level: 'appearance-only', source: 'manual-photo-set-without-part-bom', items: [] },
    prediction: { source: 'candidate-fixture', items: [] },
  }] };
  const realPath = writeJson(ctx.dir, 'real-no-binding.json', realCases);
  const realFixture = runCli(['score', '--dataset', DEV_DATASET, '--cases', realPath, '--fixture']);
  assert.equal(realFixture.status, 2);
  assert.ok(codes(JSON.parse(realFixture.stdout)).includes('fixture-source-mismatch'));
  assert.equal(Object.prototype.hasOwnProperty.call(devManifest, 'objects'), true);
});

test('新增：CLI 子命令拒绝越界参数；score 不再吞掉 model-sha/candidate/review', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const predicted = JSON.parse(runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-a'])).stdout);
  const casesPath = writeJson(ctx.dir, 'predicted.json', predicted);
  for (const extra of [
    ['--model-sha', ctx.modelSha],
    ['--candidate', 'h-remove-a'],
    ['--review', reviewPath],
    ['--object', 'obj-1'],
    ['--model', ctx.modelPath],
  ]) {
    const result = runCli(['score', '--dataset', ctx.datasetPath, '--cases', casesPath, '--fixture', ...extra]);
    assert.equal(result.status, 2, `score ${extra[0]} 必须用法错误`);
    assert.equal(result.stdout.includes('"scoredCases"'), false);
  }
  for (const command of [
    ['predict', '--dataset', ctx.datasetPath, '--object', 'obj-1', '--model', ctx.modelPath, '--model-sha', ctx.modelSha, '--cases', casesPath],
    ['predict', '--dataset', ctx.datasetPath, '--object', 'obj-1', '--model', ctx.modelPath, '--model-sha', ctx.modelSha, '--fixture'],
    ['inspect', '--dataset', ctx.datasetPath, '--candidate', 'x'],
    ['template', '--dataset', ctx.datasetPath],
  ]) {
    const result = runCli(command);
    assert.equal(result.status, 2, `${command[0]} 越界参数必须用法错误`);
  }
});

// ── 46D 来源祖先补漏：只追加，不改上面的原始断言 ──

test('新增：baseline 生成来源即使删除双绑定、无 expectedModelSha 也强制绑定', (t) => {
  const ctx = setup(t);
  const generated = JSON.parse(runCli(predictArgs(ctx)).stdout);
  assert.equal(generated.cases[0].prediction.source, 'structure-collection-model-replay');
  generated.cases[0].truth = {
    level: 'part-bom', source: FIXTURE_SOURCE,
    items: generated.cases[0].prediction.items.map((item) => ({ partNo: item.partNo, color: item.color, count: item.count })),
  };
  const intact = scoreCollection({ manifest: ctx.dataset, cases: structuredClone(generated), fixtureMode: true });
  assert.equal(intact.ok, true, JSON.stringify(intact.errors));
  assert.equal(intact.summary.scoredCases, 1);

  const stripped = structuredClone(generated);
  delete stripped._binding;
  delete stripped.cases[0].prediction.provenance;
  const report = scoreCollection({ manifest: ctx.dataset, cases: stripped, fixtureMode: true });
  assert.equal(report.ok, false);
  assert.equal(report.sourceGate.generatedSourceDeclared, true);
  assert.equal(report.sourceGate.bindingMode, 'generated-binding');
  assert.ok(codes(report).includes('binding-top-level-missing'));
  assert.equal(report.summary, undefined);
  assert.equal(report.evaluation, undefined);

  const padded = structuredClone(stripped);
  padded.cases[0].prediction.source = '  structure-collection-model-replay  ';
  const paddedReport = scoreCollection({ manifest: ctx.dataset, cases: padded, fixtureMode: true });
  assert.equal(paddedReport.ok, false);
  assert.equal(paddedReport.sourceGate.generatedSourceDeclared, true);
  assert.ok(codes(paddedReport).includes('binding-top-level-missing'));
});

test('新增：review 生成来源删除双绑定仍拒绝；真正外部无绑定来源继续成功', (t) => {
  const ctx = setup(t);
  const reviewPath = writeJson(ctx.dir, 'review.json', reviewReport(ctx.modelSha));
  const generated = JSON.parse(runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', 'h-remove-c'])).stdout);
  assert.equal(generated.cases[0].prediction.source, 'structure-collection-review-candidate');
  generated.cases[0].truth = {
    level: 'part-bom', source: FIXTURE_SOURCE,
    items: generated.cases[0].prediction.items.map((item) => ({ partNo: item.partNo, color: item.color, count: item.count })),
  };
  const intact = scoreCollection({ manifest: ctx.dataset, cases: structuredClone(generated), fixtureMode: true });
  assert.equal(intact.ok, true, JSON.stringify(intact.errors));
  const stripped = structuredClone(generated);
  delete stripped._binding;
  delete stripped.cases[0].prediction.provenance;
  const report = scoreCollection({ manifest: ctx.dataset, cases: stripped, fixtureMode: true });
  assert.equal(report.ok, false);
  assert.equal(report.sourceGate.generatedSourceDeclared, true);
  assert.ok(codes(report).includes('binding-top-level-missing'));
  assert.equal(report.summary, undefined);

  const external = {
    schema: CASES_SCHEMA,
    cases: [{
      objectId: 'obj-1',
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3004', color: 4 }] },
      prediction: { source: 'manual-external-candidate', items: [{ partNo: '3004', color: 4 }] },
    }],
  };
  const externalReport = scoreCollection({ manifest: ctx.dataset, cases: external, fixtureMode: true });
  assert.equal(externalReport.ok, true, JSON.stringify(externalReport.errors));
  assert.equal(externalReport.sourceGate.bindingMode, 'external-unbound');
  assert.equal(externalReport.sourceGate.generatedSourceDeclared, false);
  assert.equal(externalReport.summary.scoredCases, 1);
  assert.equal(externalReport.evaluation.cases[0].evidence.realEvidence, false);
});

// ── 46D G-4：外部 review 的生产锁/候选卫生补漏（只追加） ──

test('新增：G-4 反例在生成预测前失败关闭，合法模型基线不被误伤', (t) => {
  const ctx = setup(t);
  const catalog = loadDefaultCatalog();
  const before = JSON.stringify(ctx.model);
  const lockedModel = structuredClone(ctx.model);
  lockedModel.meta = { ...(lockedModel.meta || {}), protectedPartIds: ['a'] };
  const lockedSha = sha256(Buffer.from(JSON.stringify(lockedModel)));
  const reviewFor = (model, modelSha, candidate) => ({
    format: REVIEW_FORMAT, ok: true, modelSha256: modelSha,
    applied: 0, identityAccepted: false, errors: [], warnings: [],
    hypotheses: [candidate],
    ranking: { ranked: [{ id: candidate.id, rank: 1 }], decision: 'ambiguous', bestId: null, reasons: [] },
  });
  const attempt = (model, modelSha, candidate) => {
    const review = reviewFor(model, modelSha, candidate);
    return buildPredictionCases({
      manifest: ctx.dataset, objectId: 'obj-1', model, modelSha256: modelSha,
      review, reviewSha256: sha256(Buffer.from(JSON.stringify(review))),
      candidateId: candidate.id, catalog,
    });
  };

  const strictLock = attempt(lockedModel, lockedSha, { id: 'R-lock', kind: 'remove', removeIds: ['a'], addParts: [] });
  assert.equal(strictLock.ok, false);
  assert.ok(codes(strictLock).includes('production-locked-target'));

  const addBase = {
    id: 'n1', part: '3004', color: 4, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 3,
    snap: { on: 'deck', stud: 25, receptor: 0 },
  };
  const cases = [
    ['reused-id', { id: 'R-id', kind: 'rebuild', removeIds: ['a'], addParts: [{ ...addBase, id: 'a' }] }, ctx.model, ctx.modelSha],
    ['forbidden-fields', { id: 'R-field', kind: 'add', removeIds: [], addParts: [{ ...addBase, locked: true, confirmed: true, identityAccepted: true }] }, ctx.model, ctx.modelSha],
    ['snap-at-mismatch', { id: 'R-snap', kind: 'add', removeIds: [], addParts: [{ ...addBase, at: [0, 0, 1] }] }, ctx.model, ctx.modelSha],
    ['scope-exceeded', { id: 'R-scope', kind: 'remove', removeIds: ['a', 'b', 'c'], addParts: [] }, ctx.model, ctx.modelSha],
  ];
  const moduleModel = structuredClone(ctx.model);
  moduleModel.parts.find((part) => part.id === 'c').module = 'm1';
  moduleModel.modules = [{ id: 'm1', parts: ['c'] }];
  const moduleSha = sha256(Buffer.from(JSON.stringify(moduleModel)));
  cases.push(['module-member', { id: 'R-module', kind: 'remove', removeIds: ['c'], addParts: [] }, moduleModel, moduleSha]);
  for (const [label, candidate, model, modelSha] of cases) {
    const result = attempt(model, modelSha, candidate);
    assert.equal(result.ok, false, `${label} 必须失败关闭`);
    assert.ok(result.errors.some((error) => error.code.startsWith('production-')), `${label} 应给出生产守卫错误`);
    assert.deepEqual(result.cases, []);
  }
  assert.equal(JSON.stringify(ctx.model), before, '纯函数不得写回输入模型');
  const baseline = JSON.parse(runCli(predictArgs(ctx)).stdout);
  assert.equal(baseline.ok, true, '合法无照片基线仍可转换');
  assert.equal(baseline._binding.productionGuard, null);
});

test('新增：实际 solveStructure 生成的合法 add 候选仍可转换（纯函数与 CLI）', async (t) => {
  const { solveStructure } = await import('../src/core/repair/structure-search.js');
  const ctx = setup(t);
  const catalog = loadDefaultCatalog();
  const neutralReview = {
    ok: true, errors: [], warnings: [],
    parts: ctx.model.parts.map((part) => ({
      partId: part.id, part: part.part,
      locked: false, protected: false, confirmedLock: false,
      effectiveLocked: false, identityAccepted: false,
    })),
  };
  const solved = solveStructure(ctx.model, catalog, {
    review: neutralReview,
    hints: { anchors: [{ parentId: 'deck', stud: 16, support: 2 }] },
    maxTrials: 24, mode: 'add', partNumbers: ['3004'],
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  assert.ok(solved.hypotheses.length > 0);
  const candidate = solved.hypotheses.find((item) => item.kind === 'add');
  assert.ok(candidate, 'solveStructure 必须实际生成一条 add 候选');
  const review = {
    format: REVIEW_FORMAT, ok: true, modelSha256: ctx.modelSha,
    applied: 0, identityAccepted: false, errors: [], warnings: [],
    hypotheses: [candidate],
    ranking: { ranked: [{ id: candidate.id, rank: 1 }], decision: 'ambiguous', bestId: null, reasons: [] },
  };
  const reviewSha = sha256(Buffer.from(JSON.stringify(review)));
  const generated = buildPredictionCases({
    manifest: ctx.dataset, objectId: 'obj-1', model: ctx.model, modelSha256: ctx.modelSha,
    review, reviewSha256: reviewSha, candidateId: candidate.id, catalog,
  });
  assert.equal(generated.ok, true, JSON.stringify(generated.errors));
  assert.equal(generated._binding.productionGuard.ok, true);
  assert.equal(generated._binding.candidateId, candidate.id);
  assert.equal(generated.cases[0].prediction.items.filter((item) => item.partNo === '3004' && item.color === 1).length, 1);

  const reviewPath = writeJson(ctx.dir, 'solved-review.json', review);
  const viaCli = runCli(predictArgs(ctx, ['--review', reviewPath, '--candidate', candidate.id]));
  assert.equal(viaCli.status, 0, viaCli.stderr);
  const cliCases = JSON.parse(viaCli.stdout);
  assert.equal(cliCases._binding.productionGuard.ok, true);
  assert.equal(cliCases.cases[0].prediction.source, 'structure-collection-review-candidate');
});
