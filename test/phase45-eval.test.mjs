// Phase 45D 独立件级评测：真实证据分层、缺/多件、重复件配对、位姿分层、来源防泄漏与只读性。
// 全部输入在 os.tmpdir 中构造；不触碰正式 dev/holdout 夹具、照片、账本或旧评测器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { collectionTemplate, evaluateStructureParts } from '../tools/eval-structure-parts.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/eval-structure-parts.mjs');
const CASES_SCHEMA = 'brickkit-structure-parts-cases/1';
const FIXTURE_SOURCE = 'protocol-fixture-manual-labels';
const REAL_SOURCE = 'manual-count-from-physical-object';

const photo = () => ({ id: 'p0', file: 'p0.png', kind: 'top', azimuth: 0, elevation: 88, role: 'appearance' });

function object(over = {}) {
  return {
    objectId: 'obj-1',
    familyId: 'fam-1',
    sourceType: 'constructed-fixture',
    split: 'dev',
    photos: [photo()],
    truth: { level: 'part-bom', source: FIXTURE_SOURCE },
    ...over,
  };
}

function dataset(objects, id = 'dataset.p45d.test') {
  return { schema: DATASET_SCHEMA, id, objects };
}

function cases(list) {
  return { schema: CASES_SCHEMA, cases: list };
}

function caseFor(over = {}) {
  return {
    objectId: 'obj-1',
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [] },
    prediction: { source: 'candidate-fixture', items: [] },
    ...over,
  };
}

function runCli(args, cwd = ROOT) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function snapshot(dir) {
  const result = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    result[name] = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  }
  return result;
}

const codes = (report) => [...new Set(report.errors.map((error) => error.code))];

test('--template 输出采集模板：字段齐全且无硬编码样例答案', () => {
  const result = runCli(['--template']);
  assert.equal(result.status, 0, result.stderr);
  const template = JSON.parse(result.stdout);
  assert.equal(template.schema, CASES_SCHEMA);
  assert.equal(template.cases[0].objectId, '<dataset objectId>');
  assert.deepEqual(template.cases[0].truth.items, []);
  assert.equal(template.cases[0].truth.annotator, '<annotator>');
  assert.ok(template._instructions.some((line) => line.includes('holdout')));
  assert.equal(collectionTemplate().schema, CASES_SCHEMA);
});

test('合成正反例：重复件只配一次，缺件/多件/错色/替换诊断不改 TP/FP/FN', () => {
  const manifest = dataset([object()]);
  const input = cases([caseFor({
    truth: {
      level: 'part-bom',
      source: FIXTURE_SOURCE,
      items: [
        { partNo: '3001', color: 4, count: 2 },
        { partNo: '3004', color: 14, count: 1 },
      ],
    },
    prediction: {
      source: 'candidate-fixture',
      items: [
        { partNo: '3001', color: 4, count: 1 },
        { partNo: '3004', color: 5, count: 1 },
        { partNo: '3622', color: 5, count: 1 },
      ],
    },
  })]);
  const report = evaluateStructureParts({ manifest, cases: input, fixtureMode: true });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  const item = report.cases[0];
  assert.equal(item.evidence.realEvidence, false, 'fixture 分数不能冒充真实实物证据');
  assert.equal(item.evidence.fixtureMode, true);

  assert.deepEqual(
    { tp: item.metrics.partNo.tp, fp: item.metrics.partNo.fp, fn: item.metrics.partNo.fn },
    { tp: 2, fp: 1, fn: 1 },
  );
  assert.equal(item.metrics.partNo.precision, 0.6667);
  assert.equal(item.metrics.partNo.recall, 0.6667);
  assert.equal(item.metrics.partNo.f1, 0.6667);
  assert.deepEqual(
    { tp: item.metrics.partNoColor.tp, fp: item.metrics.partNoColor.fp, fn: item.metrics.partNoColor.fn },
    { tp: 1, fp: 2, fn: 2 },
  );

  const dupe = item.diagnostics.duplicatePairing.strict.duplicateKeys
    .find((entry) => entry.partNo === '3001');
  assert.deepEqual(dupe, { partNo: '3001', color: 4, truthCount: 2, predCount: 1, paired: 1 });
  assert.equal(item.diagnostics.duplicatePairing.strict.noDuplicatePairing, true);
  assert.equal(item.diagnostics.missingCount, 2);
  assert.equal(item.diagnostics.extraCount, 2);
  assert.ok(item.diagnostics.colorOnlyMismatch.some((entry) => entry.partNo === '3004' && entry.diagnosticOnly));
  assert.ok(item.diagnostics.substitutionCandidates.some((entry) => entry.extraPartNo === '3622' && entry.diagnosticOnly));
  assert.equal(item.scoreable.color, true);
  assert.equal(item.scoreable.pose, false);
  assert.ok(item.unscoreable.some((entry) => entry.code === 'pose-truth-not-declared'));
});

test('空预测与空真值：分母与空集策略显式输出，不伪造 0 分', () => {
  const manifest = dataset([object()]);
  const missingOnly = cases([caseFor({
    truth: {
      level: 'part-bom', source: FIXTURE_SOURCE,
      items: [{ partNo: '3001', color: 4 }, { partNo: '3004', color: 14 }],
    },
    prediction: { source: 'candidate-fixture', items: [] },
  })]);
  const missingReport = evaluateStructureParts({ manifest, cases: missingOnly, fixtureMode: true });
  assert.equal(missingReport.ok, true, JSON.stringify(missingReport.errors));
  const missing = missingReport.cases[0];
  assert.deepEqual(
    { tp: missing.metrics.partNo.tp, fp: missing.metrics.partNo.fp, fn: missing.metrics.partNo.fn },
    { tp: 0, fp: 0, fn: 2 },
  );
  assert.equal(missing.metrics.partNo.precision, 0);
  assert.equal(missing.metrics.partNo.recall, 0);
  assert.deepEqual(missing.denominators.partNo, { prediction: 0, truth: 2 });
  assert.equal(missing.diagnostics.missingCount, 2);
  assert.equal(missingReport.emptySetPolicy.predictionEmptyOnly.includes('FN=truth'), true);

  const extraOnly = cases([caseFor({
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [] },
    prediction: { source: 'candidate-fixture', items: [{ partNo: '3622', color: 5 }] },
  })]);
  const extraReport = evaluateStructureParts({ manifest, cases: extraOnly, fixtureMode: true });
  assert.equal(extraReport.ok, true, JSON.stringify(extraReport.errors));
  assert.ok(extraReport.cases[0].warnings.some((warning) => warning.code === 'truth-items-empty-fixture'));
  const extra = extraReport.cases[0].metrics.partNo;
  assert.deepEqual({ tp: extra.tp, fp: extra.fp, fn: extra.fn }, { tp: 0, fp: 1, fn: 0 });
  assert.equal(extraReport.emptySetPolicy.truthEmptyOnly.includes('FP=prediction'), true);
});

test('结构诊断按实例数守恒：重复错色、不等数量、无色单侧缺件都不丢', () => {
  const manifest = dataset([object()]);

  const duplicateColor = evaluateStructureParts({
    manifest,
    cases: cases([caseFor({
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4, count: 3 }] },
      prediction: { source: 'candidate-fixture', items: [{ partNo: '3001', color: 14, count: 2 }] },
    })]),
    fixtureMode: true,
  });
  assert.equal(duplicateColor.ok, true, JSON.stringify(duplicateColor.errors));
  const colorItem = duplicateColor.cases[0];
  assert.deepEqual(colorItem.diagnostics.colorOnlyMismatch, [
    { partNo: '3001', truthColor: 4, predColor: 14, count: 2, diagnosticOnly: true },
  ]);
  assert.ok(colorItem.diagnostics.substitutionCandidates.some(
    (item) => item.missingPartNo === '3001' && item.missingCount === 1 && item.pairedCount === 0));
  assert.deepEqual(colorItem.diagnostics.diagnosticPairing.conservation, {
    missingCount: 3, accountedMissing: 3, extraCount: 2, accountedExtra: 2, conserved: true,
  });

  const unequal = evaluateStructureParts({
    manifest,
    cases: cases([caseFor({
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [
        { partNo: '3001', color: 4, count: 2 }, { partNo: '3004', color: 14, count: 1 },
      ] },
      prediction: { source: 'candidate-fixture', items: [
        { partNo: '3001', color: 14, count: 3 }, { partNo: '3622', color: 5, count: 2 },
      ] },
    })]),
    fixtureMode: true,
  });
  assert.equal(unequal.ok, true, JSON.stringify(unequal.errors));
  const unequalDiag = unequal.cases[0].diagnostics;
  assert.deepEqual(unequalDiag.colorOnlyMismatch, [
    { partNo: '3001', truthColor: 4, predColor: 14, count: 2, diagnosticOnly: true },
  ]);
  assert.ok(unequalDiag.substitutionCandidates.some((item) => item.missingPartNo === '3004'));
  assert.ok(unequalDiag.substitutionCandidates.some((item) => item.extraPartNo === '3622' && item.extraCount > 0));
  assert.equal(unequalDiag.diagnosticPairing.conservation.conserved, true);

  const noColor = evaluateStructureParts({
    manifest,
    cases: cases([caseFor({
      truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [
        { partNo: '3001', count: 2 }, { partNo: '3004', count: 1 },
      ] },
      prediction: { source: 'candidate-fixture', items: [{ partNo: '3622', count: 1 }] },
    })]),
    fixtureMode: true,
  });
  assert.equal(noColor.ok, true, JSON.stringify(noColor.errors));
  assert.equal(noColor.cases[0].scoreable.color, false);
  const diag = noColor.cases[0].diagnostics;
  assert.ok(diag.substitutionCandidates.some((item) => item.missingPartNo === '3001' && item.missingCount > 0));
  assert.ok(diag.substitutionCandidates.some((item) => item.missingPartNo === '3004' && item.missingCount > 0));
  assert.ok(diag.substitutionCandidates.some((item) => item.extraPartNo === '3622' && item.extraCount > 0));
  assert.equal(diag.diagnosticPairing.conservation.conserved, true);
});

test('位姿真值独立分层：physical-build + 人工位姿证据才评分；错误位姿不冒充件号错误', () => {
  const pose = (x) => ({ at: [x, 0, 0], rot: 0, up: '+y', snot: 0 });
  const physicalTruth = {
    level: 'physical-build', source: REAL_SOURCE,
    annotator: 'manual-annotator', annotatedAt: '2026-12-18',
  };
  const good = object({
    objectId: 'pose-good', familyId: 'pose-good-f', sourceType: 'real-photo',
    truth: physicalTruth,
  });
  const bad = object({
    objectId: 'pose-bad', familyId: 'pose-bad-f', sourceType: 'real-photo',
    truth: physicalTruth,
  });
  const manifest = dataset([good, bad]);
  const poseEvidence = {
    verified: true,
    source: 'manual-pose-from-physical-object',
    annotator: 'manual-annotator',
    annotatedAt: '2026-12-18',
  };
  const truth = {
    level: 'physical-build', source: REAL_SOURCE, poseVerified: true, poseEvidence,
    annotator: 'manual-annotator', annotatedAt: '2026-12-18',
    items: [
      { partNo: '3001', color: 4, pose: pose(0) },
      { partNo: '3004', color: 14, pose: pose(4) },
    ],
  };
  const input = cases([
    {
      objectId: 'pose-good', truth,
      prediction: { source: 'candidate-good', items: truth.items.map((item) => ({ ...item, pose: { ...item.pose, at: [...item.pose.at] } })) },
    },
    {
      objectId: 'pose-bad', truth,
      prediction: {
        source: 'candidate-bad',
        items: [
          { partNo: '3001', color: 4, pose: pose(0) },
          { partNo: '3004', color: 14, pose: pose(9) },
        ],
      },
    },
  ]);
  const report = evaluateStructureParts({ manifest, cases: input });
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.summary.realEvidenceCases, 2);
  const [goodItem, badItem] = report.cases;
  assert.equal(goodItem.scoreable.pose, true);
  assert.equal(goodItem.metrics.pose.exactPoseAccuracy, 1);
  assert.equal(goodItem.metrics.partNo.f1, 1);
  assert.equal(badItem.scoreable.pose, true);
  assert.ok(badItem.metrics.pose.exactPoseAccuracy < 1);
  assert.equal(badItem.metrics.partNo.f1, 1, '位姿错不等于件号错，两个通道必须分开');
  assert.deepEqual(goodItem.evidence.poseEvidence, poseEvidence);

  const insufficient = evaluateStructureParts({
    manifest: dataset([object({
      objectId: 'pose-part-bom', familyId: 'pose-part-bom-f', sourceType: 'real-photo',
      truth: { level: 'part-bom', source: REAL_SOURCE },
    })]),
    cases: cases([{
      objectId: 'pose-part-bom',
      truth: { ...truth, level: 'part-bom' },
      prediction: { source: 'candidate-good', items: truth.items },
    }]),
  });
  assert.equal(insufficient.ok, false);
  assert.ok(codes(insufficient).includes('pose-level-insufficient'));
  assert.equal(insufficient.summary.scoredCases, 0, 'part-bom + poseVerified 不能升级成位姿评分');
});

test('fixture 位姿正例与不符来源反例：不抛异常且错误结构化', () => {
  const pose = (x) => ({ at: [x, 0, 0], rot: 0, up: '+y', snot: 0 });
  const part = (x) => ({ partNo: '3001', color: 4, pose: pose(x) });
  const fixtureTruth = { level: 'physical-build', source: FIXTURE_SOURCE };
  const manifest = dataset([
    object({ objectId: 'fixture-pose-ok', familyId: 'fixture-pose-ok-f', truth: fixtureTruth }),
    object({ objectId: 'fixture-pose-bad-source', familyId: 'fixture-pose-bad-source-f', truth: fixtureTruth }),
  ]);
  const poseEvidenceOf = (source) => ({
    source, verified: true, annotator: 'fixture', annotatedAt: '2026-12-18',
  });
  const input = cases([
    {
      objectId: 'fixture-pose-ok',
      truth: {
        level: 'physical-build', source: FIXTURE_SOURCE, poseVerified: true,
        poseEvidence: poseEvidenceOf(FIXTURE_SOURCE), items: [part(0)],
      },
      prediction: { source: 'generated-test', items: [part(0)] },
    },
    {
      objectId: 'fixture-pose-bad-source',
      truth: {
        level: 'physical-build', source: FIXTURE_SOURCE, poseVerified: true,
        poseEvidence: poseEvidenceOf('manual-pose-from-physical-object'), items: [part(0)],
      },
      prediction: { source: 'generated-test', items: [part(0)] },
    },
  ]);
  assert.doesNotThrow(() => evaluateStructureParts({ manifest, cases: input, fixtureMode: true }));
  const report = evaluateStructureParts({ manifest, cases: input, fixtureMode: true });
  assert.equal(report.summary.scoredCases, 1);
  const ok = report.cases[0];
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.evidence.realEvidence, false);
  assert.equal(ok.evidence.fixtureMode, true);
  assert.ok(ok.metrics.pose);
  assert.equal(ok.metrics.pose.exactPoseAccuracy, 1);
  assert.deepEqual(ok.evidence.poseEvidence, poseEvidenceOf(FIXTURE_SOURCE));

  const bad = report.cases[1];
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((error) => error.code === 'pose-evidence-source-invalid'));
  assert.equal(bad.metrics, undefined);
});

test('标注元数据格式：清单与 sidecar 同为占位或无效日期也必须拒绝', () => {
  const placeholderMeta = { level: 'part-bom', source: REAL_SOURCE, annotator: '<annotator>', annotatedAt: '2026-12-18' };
  const invalidDateMeta = { level: 'part-bom', source: REAL_SOURCE, annotator: 'manual-annotator', annotatedAt: '2026-13-99' };
  const manifest = dataset([
    object({
      objectId: 'meta-placeholder', familyId: 'meta-placeholder-f',
      sourceType: 'real-photo', truth: placeholderMeta,
    }),
    object({
      objectId: 'meta-invalid-date', familyId: 'meta-invalid-date-f',
      sourceType: 'real-photo', truth: invalidDateMeta,
    }),
  ]);
  const metaCase = (objectId, truth) => ({
    objectId,
    truth: { ...truth, items: [{ partNo: '3001', color: 4 }] },
    prediction: { source: `candidate-${objectId}`, items: [{ partNo: '3001', color: 4 }] },
  });
  const report = evaluateStructureParts({
    manifest,
    cases: cases([metaCase('meta-placeholder', placeholderMeta), metaCase('meta-invalid-date', invalidDateMeta)]),
  });
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes('annotation-metadata-invalid'));
  assert.equal(report.summary.scoredCases, 0);
  for (const item of report.cases) assert.equal(item.ok, false);
});

test('外观真值与未审实物来源不能升级为件级评分；模型推导来源被拒绝', () => {
  const appearanceObject = object({
    objectId: 'appearance', familyId: 'appearance-f', sourceType: 'real-photo',
    truth: { level: 'appearance-only', source: 'manual-photo-set-without-part-bom' },
  });
  const derivedObject = object({
    objectId: 'derived', familyId: 'derived-f', sourceType: 'real-photo',
    truth: { level: 'part-bom', source: 'reconstructed-from-model' },
  });
  const manifest = dataset([appearanceObject, derivedObject]);
  const input = cases([
    caseFor({
      objectId: 'appearance',
      truth: { level: 'appearance-only', source: 'manual-photo-set-without-part-bom', items: [] },
    }),
    caseFor({
      objectId: 'derived',
      truth: { level: 'part-bom', source: 'reconstructed-from-model', items: [{ partNo: '3001', color: 4 }] },
    }),
  ]);
  const report = evaluateStructureParts({ manifest, cases: input });
  assert.equal(report.ok, false);
  assert.equal(report.summary.scoredCases, 0);
  assert.ok(codes(report).includes('truth-per-part-missing'));
  assert.ok(codes(report).includes('independent-evidence-missing'));
  for (const item of report.cases) assert.equal(item.ok, false);
});

test('无效输入失败关闭：未知件号、count、重复实例、来源/标志畸形、schema 错', () => {
  const fixtureObject = (id) => object({ objectId: id, familyId: `${id}-f` });
  const realObject = (id, truthOver = {}) => object({
    objectId: id, familyId: `${id}-f`, sourceType: 'real-photo',
    truth: { level: 'part-bom', source: REAL_SOURCE, ...truthOver },
  });
  const fixtureCase = (objectId, over = {}) => caseFor({
    objectId,
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [] },
    prediction: { source: 'candidate-fixture', items: [] },
    ...over,
  });
  const manifest = dataset([
    fixtureObject('obj-unknown'),
    fixtureObject('obj-count'),
    fixtureObject('obj-dup-instance'),
    fixtureObject('obj-derived'),
    fixtureObject('obj-same-source'),
    fixtureObject('obj-no-source'),
    fixtureObject('obj-placeholder'),
    fixtureObject('obj-bad-flag'),
    realObject('obj-trim'),
    realObject('obj-meta-conflict', { annotator: 'declared-annotator', annotatedAt: '2026-12-18' }),
  ]);
  const input = cases([
    fixtureCase('obj-unknown', { truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '99999', color: 4 }] } }),
    fixtureCase('obj-count', { truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4, count: 0 }] } }),
    fixtureCase('obj-dup-instance', { truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4, instanceId: 'same' }, { partNo: '3004', color: 14, instanceId: 'same' }] } }),
    fixtureCase('obj-derived', { prediction: { source: 'candidate', derivedFromTruth: true, items: [] } }),
    fixtureCase('obj-same-source', { prediction: { source: FIXTURE_SOURCE, items: [] } }),
    fixtureCase('obj-no-source', { prediction: { source: '   ', items: [] } }),
    fixtureCase('obj-placeholder', { prediction: { source: '<candidate>', items: [] } }),
    fixtureCase('obj-bad-flag', { prediction: { source: 'candidate', derivedFromTruth: 'false', items: [] } }),
    {
      objectId: 'obj-trim',
      truth: { level: 'part-bom', source: REAL_SOURCE, annotator: 'annotator', annotatedAt: '2026-12-18', items: [{ partNo: '3001', color: 4 }] },
      prediction: { source: `  ${REAL_SOURCE}  `, items: [{ partNo: '3001', color: 4 }] },
    },
    {
      objectId: 'obj-meta-conflict',
      truth: { level: 'part-bom', source: REAL_SOURCE, annotator: 'other-annotator', annotatedAt: '2026-12-19', items: [{ partNo: '3001', color: 4 }] },
      prediction: { source: 'candidate', items: [{ partNo: '3001', color: 4 }] },
    },
  ]);
  const report = evaluateStructureParts({ manifest, cases: input, fixtureMode: true });
  assert.equal(report.ok, false);
  assert.equal(report.summary.scoredCases, 0);
  for (const code of [
    'part-no-unknown', 'count-invalid', 'instance-id-duplicate',
    'prediction-derived-flag-invalid', 'same-source-leak-suspected',
    'prediction-source-missing', 'prediction-source-placeholder',
    'annotation-metadata-conflict',
  ]) assert.ok(codes(report).includes(code), `缺少失败码 ${code}`);

  const badSchema = evaluateStructureParts({ manifest, cases: { schema: 'wrong', cases: [] } });
  assert.ok(codes(badSchema).includes('cases-schema-invalid'));
  assert.equal(badSchema.summary, undefined);
});

test('重复 objectId 只计一次分母：重复 case 被拒且不进入汇总', () => {
  const manifest = dataset([object()]);
  const one = caseFor({
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4 }] },
    prediction: { source: 'candidate-fixture', items: [{ partNo: '3001', color: 4 }] },
  });
  const report = evaluateStructureParts({ manifest, cases: cases([one, { ...one }]), fixtureMode: true });
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes('case-object-id-duplicate'));
  assert.equal(report.summary.cases, 2);
  assert.equal(report.summary.scoredCases, 1);
  assert.equal(report.summary.rejectedCases, 1);
  assert.equal(report.summary.fixtureCases, 1);
  assert.equal(report.summary.totalTP, 1);
  assert.ok(report.cases[1].errors.some((error) => error.code === 'case-object-id-duplicate'));
  assert.equal(report.cases[1].metrics, undefined);
});

test('实例总数上限在展开前失败关闭：不构造巨大对象', () => {
  const manifest = dataset([object()]);
  const overCap = cases([caseFor({
    truth: {
      level: 'part-bom', source: FIXTURE_SOURCE,
      items: [{ partNo: '3001', color: 4, count: 600 }, { partNo: '3004', color: 14, count: 600 }],
    },
  })]);
  const report = evaluateStructureParts({ manifest, cases: overCap, fixtureMode: true });
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes('instances-per-case-too-many'));
  assert.equal(report.summary.scoredCases, 0);
  assert.equal(report.cases[0].metrics, undefined);
});

test('分组与来源闸门：holdout、同族泄漏、fixture 未开旗标均被拒绝', () => {
  const holdoutManifest = dataset([object({ split: 'holdout' })]);
  const holdoutReport = evaluateStructureParts({
    manifest: holdoutManifest,
    cases: cases([caseFor()]),
    fixtureMode: true,
  });
  assert.ok(codes(holdoutReport).includes('holdout-not-allowed'));

  const leakManifest = dataset([
    object({ objectId: 'dev-1', familyId: 'same-family', split: 'dev' }),
    object({ objectId: 'hold-1', familyId: 'same-family', split: 'holdout' }),
  ]);
  const leakReport = evaluateStructureParts({ manifest: leakManifest, cases: cases([]), fixtureMode: true });
  assert.equal(leakReport.ok, false);
  assert.ok(codes(leakReport).some((code) => code.startsWith('dataset:family-split-leak')));

  const fixtureManifest = dataset([object()]);
  const fixtureInput = cases([caseFor({
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4 }] },
  })]);
  const withoutFlag = evaluateStructureParts({ manifest: fixtureManifest, cases: fixtureInput });
  assert.ok(codes(withoutFlag).includes('independent-evidence-missing'));
  assert.equal(withoutFlag.summary.scoredCases, 0);
});

test('CLI 只读：运行前后输入文件集合与内容哈希不变，输出无本地绝对路径', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase45d-readonly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const datasetPath = writeJson(dir, 'dataset.json', dataset([object()]));
  const casesPath = writeJson(dir, 'cases.json', cases([caseFor({
    truth: { level: 'part-bom', source: FIXTURE_SOURCE, items: [{ partNo: '3001', color: 4, count: 2 }] },
    prediction: { source: 'candidate-fixture', items: [{ partNo: '3001', color: 4, count: 1 }] },
  })]));
  const before = snapshot(dir);
  const result = runCli(['--dataset', datasetPath, '--cases', casesPath, '--fixture']);
  const after = snapshot(dir);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout.slice(0, 800)}`);
  assert.deepEqual(after, before, '工具不得写入、覆盖或新建任何文件');
  assert.equal(Object.keys(after).length, 2);
  assert.equal(result.stdout.includes(dir.split(path.sep).join('/')), false);
  const report = JSON.parse(result.stdout);
  assert.deepEqual({ tp: report.cases[0].metrics.partNo.tp, fn: report.cases[0].metrics.partNo.fn }, { tp: 1, fn: 1 });
});

test('CLI 无效 JSON 失败关闭：exit 2 且不回显本地路径', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase45d-invalid-'));
  try {
    fs.writeFileSync(path.join(dir, 'bad.json'), '{not-json');
    const result = runCli(['--dataset', path.join(dir, 'bad.json'), '--cases', path.join(dir, 'bad.json')]);
    assert.equal(result.status, 2);
    assert.ok(result.stdout.includes('input-unreadable'));
    assert.equal(result.stdout.includes(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
