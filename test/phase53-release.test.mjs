import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  inspectFormalEvidence, parseArgs, runFormalReleaseCheck, FORMAL_RELEASE_SCHEMA,
} from '../tools/formal-release-check.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { PHYSICAL_REASSEMBLY_SCHEMA, SUMMARY_SCHEMA } from '../src/core/physical-reassembly.js';
import { evaluateFormalReadiness } from '../src/core/optimize/formal-acceptance.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

// P54-10：与 eval-holdout 的 sha256Of 同口径（对象按 JSON.stringify）；仅用于测试夹具内部自洽。
const sha256JsonOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

// P54-10：bench 报告的 manifest.blob 实时重算比对用真实 manifest 指纹（生产者同算法）。
const REAL_MANIFEST_PATH = 'bench/manifests/cottage.v1.json';
const REAL_MANIFEST_BLOB = hashFile(ROOT, REAL_MANIFEST_PATH).blob;
const RUBRIC = Object.freeze({
  minPartF1: 0.8, minDiffScore: 0.6, requireStructuralGate: true, scaleTolerance: 0.15,
  minVolumeRatio: 0.55, requireTruthModel: true, requireScaleAnchor: true,
});

const realShapedDataset = () => ({
  schema: DATASET_SCHEMA,
  id: 'ds-shape-test',
  createdAt: '2026-12-03',
  objects: [{
    objectId: 'obj-1', familyId: 'fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-03', split: 'holdout',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance' }],
    truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
    expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    scaleReferenceNote: 'unit test shape check only',
  }],
});

const realShapedPlan = () => ({
  schema: HOLDOUT_PLAN_SCHEMA,
  id: 'plan-shape-test',
  status: 'collected',
  families: [{
    familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom',
    sealedBy: 'unit-test', sealedAt: '2026-12-03T00:00:00Z',
  }],
});

// P54-10：scored holdout 报告必须绑定 dataset/plan 文件 digest；夹具的 digest 由夹具对象自算。
const datasetShape = realShapedDataset();
const planShape = realShapedPlan();
const DATASET_SHAPE_DIGEST = sha256JsonOf(datasetShape);
const PLAN_SHAPE_DIGEST = sha256JsonOf(planShape);

/** P54-10：scored holdout 报告对应的 ledger 行（合成/协议夹具，仅形状对照，不写任何真实 ledger）。 */
const realShapedLedgerEntry = (report, over = {}) => ({
  schema: 'brickkit-holdout-run/1',
  runId: report.runId,
  at: '2026-12-08T11:40:00.000Z',
  verdict: report.verdict,
  evaluation: report.evaluation,
  datasetId: report.dataset?.id ?? null,
  planId: report.plan?.id ?? null,
  datasetDigest: report.dataset?.digest ?? null,
  planDigest: report.plan?.digest ?? null,
  datasetBlob: datasetShape,
  planBlob: planShape,
  rubricDigest: report.rubricDigest,
  rubric: report.rubric,
  familyIds: ['fam-1'],
  objectIds: ['obj-1'],
  results: report.results,
  ...over,
});

const realShapedHoldoutReport = (over = {}) => ({
  schema: 'brickkit-holdout-report/1',
  verdict: 'blind-test-passed',
  // P54-10：scored 报告必须带一次性凭据 runId，并声明所依据的 dataset/plan（digest 与夹具文件自算一致）。
  runId: 'release-shape-run-1',
  dataset: { id: 'ds-shape-test', path: 'bench/fixtures/ds-shape-test.json', digest: DATASET_SHAPE_DIGEST },
  plan: { id: 'plan-shape-test', path: 'bench/fixtures/plan-shape-test.json', status: 'collected', digest: PLAN_SHAPE_DIGEST },
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC },
  rubricDigest: HEX_A,
  readiness: { state: 'collected', verdict: 'holdout-ready', holdoutObjects: 1, holdoutObjectIds: ['obj-1'], reasons: [] },
  predictions: [{ objectId: 'obj-1', declared: 'pred.brick.json', path: 'out/pred.brick.json', digest: HEX_A, source: 'pred' }],
  results: [{
    objectId: 'obj-1', familyId: 'fam-1',
    prediction: { objectId: 'obj-1', declared: 'pred.brick.json', path: 'out/pred.brick.json', digest: HEX_A, source: 'pred' },
    ok: true, reasons: [], partF1: 0.95, scale: { ok: true }, diff: { score: 0.88, structuralGate: { passed: true } },
  }],
  ...over,
});

const realShapedBenchRun = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run',
  // P54-10：manifest.blob 必须与仓库内真实 manifest 文件实时重算一致（过期/漂移 → fail closed）。
  manifest: { path: REAL_MANIFEST_PATH, blob: REAL_MANIFEST_BLOB, id: 'cottage.v1', expectationDigest: HEX_A },
  runtime: { startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }, { name: 'diff', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  ...over,
});

const realShapedBetaCheck = (over = {}) => ({
  dir: 'out/beta',
  ok: true,
  counts: { pass: 19, fail: 0, skip: 0 },
  checks: [{ id: 'static', status: 'pass', detail: 'ok' }],
  failures: [],
  ...over,
});

const realShapedBuildManifest = (over = {}) => ({
  format: 'brickkit-beta-build/1',
  tool: 'tools/build-beta.mjs',
  assets: { 'models/cottage.brick.json': { validation: { ok: true } } },
  ...over,
});

const realShapedCatalogCli = (over = {}) => ({
  ok: true, total: 4714, verified: 4714, missing: 0, hardErrors: [], ...over,
});

const realShapedTests = (over = {}) => ({
  format: 'brickkit-test-evidence/1',
  command: 'node --test --test-concurrency=2',
  exitCode: 0,
  ok: true,
  counts: { pass: 10, fail: 0, skip: 0 },
  error: null,
  ...over,
});

const realShapedPhysicalRecord = (over = {}) => ({
  schema: PHYSICAL_REASSEMBLY_SCHEMA,
  id: 'reassembly-0001',
  objectId: 'obj-1',
  familyId: 'fam-1',
  modelDigest: HEX_A,
  bookletDigest: HEX_B,
  reassemblerAlias: 'tester-01',
  startedAt: '2020-01-01T00:00:00.000Z',
  finishedAt: '2020-01-01T01:00:00.000Z',
  result: 'passed',
  steps: [{ step: 1, label: 'base', checked: true, checkedAt: '2020-01-01T00:10:00.000Z' }],
  observations: 'checked',
  createdAt: '2020-01-01T00:00:00.000Z',
  identityAccepted: false,
  applied: 0,
  ...over,
});

const physicalRecordFor = (objectId, familyId, id, over = {}) => realShapedPhysicalRecord({
  id,
  objectId,
  familyId,
  ...over,
});

const twoObjectDataset = () => {
  const first = realShapedDataset().objects[0];
  return {
    schema: DATASET_SCHEMA,
    id: 'ds-shape-test-multi',
    createdAt: '2026-12-03',
    objects: [
      first,
      {
        ...first,
        objectId: 'obj-2',
        familyId: 'fam-2',
        photos: [{ ...first.photos[0], sha256: HEX_B }],
      },
    ],
  };
};

const twoObjectPlan = () => ({
  schema: HOLDOUT_PLAN_SCHEMA,
  id: 'plan-shape-test-multi',
  status: 'collected',
  families: [
    ...realShapedPlan().families,
    {
      familyId: 'fam-2',
      plannedObjectIds: ['obj-2'],
      plannedSourceType: 'synthetic-render',
      plannedTruthLevel: 'part-bom',
      sealedBy: 'unit-test',
      sealedAt: '2026-12-03T00:00:00Z',
    },
  ],
});

test('formal release defaults to pending and keeps identity safe', () => {
  const report = inspectFormalEvidence();
  assert.equal(report.schema, FORMAL_RELEASE_SCHEMA);
  assert.equal(report.verdict, 'pending');
  assert.equal(report.exitCode, 4);
  assert.equal(report.identityAccepted, false);
  assert.equal(report.applied, 0);
  assert.equal(report.gates['blind-test-passed'].status, 'pending');
  assert.equal(report.gates['physical-reassembly-passed'].status, 'pending');
  assert.equal(report.gates['beta-package'].status, 'pending');
  assert.equal(report.gates['bench-passed'].status, 'pending');
});

test('partial evaluation remains separate from blind-test-passed', () => {
  const report = inspectFormalEvidence({ holdoutReport: 'missing.json' });
  assert.equal(report.gates['partial-evaluation'].status, 'none');
  assert.equal(report.gates['blind-test-passed'].status, 'pending');

  const partialReport = realShapedHoldoutReport({
    verdict: 'partial-evaluation',
    evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] },
    results: [{
      objectId: 'obj-1', familyId: 'fam-1',
      prediction: { objectId: 'obj-1', declared: 'pred.brick.json', path: 'out/pred.brick.json', digest: HEX_A, source: 'pred' },
      ok: true, reasons: [], partF1: 0.95, scale: { ok: true }, diff: { score: null, skipped: 'no-diff' },
    }],
  });
  const partial = inspectFormalEvidence({
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    holdoutReport: partialReport,
    ledger: [realShapedLedgerEntry(partialReport)],
  });
  assert.equal(partial.gates['partial-evaluation'].status, 'reported');
  assert.equal(partial.gates['blind-test-passed'].status, 'pending');
  assert.equal(partial.verdict, 'pending');
  assert.equal(partial.exitCode, 4);
});

test('synthetic evidence cannot satisfy a production gate', () => {
  const report = inspectFormalEvidence({
    betaReport: { status: 'bench-passed', synthetic: true },
    holdoutReport: { status: 'blind-test-passed', synthetic: true },
    physicalReport: { status: 'physical-reassembly-passed', synthetic: true },
    buildManifest: { status: 'passed' },
    catalogReport: { status: 'passed' },
    testsReport: { status: 'passed' },
  });
  assert.notEqual(report.verdict, 'release-ready');
  assert.equal(report.gates['blind-test-passed'].status, 'failed');
  assert.equal(report.gates['beta-package'].status, 'failed');
  assert.equal(report.gates['physical-reassembly-passed'].status, 'failed');
  assert.equal(report.gates['build-and-catalog'].status, 'failed');
  assert.equal(report.gates.tests.status, 'failed');
});

test('forged minimal JSON payloads cannot produce release-ready or exit 0', () => {
  const forged = inspectFormalEvidence({
    betaReport: { verdict: 'ok' },
    benchReport: { status: 'bench-passed' },
    buildManifest: { verdict: 'ok' },
    catalogReport: { verdict: 'ok' },
    testsReport: { verdict: 'ok' },
    holdoutReport: { status: 'blind-test-passed' },
    physicalReport: { verdict: 'ok' },
  });
  assert.equal(forged.verdict, 'release-blocked');
  assert.equal(forged.exitCode, 1);
  assert.notEqual(forged.exitCode, 0);
  for (const key of ['bench-passed', 'beta-package', 'build-and-catalog', 'tests', 'blind-test-passed', 'physical-reassembly-passed']) {
    assert.equal(forged.gates[key].status, 'failed', `${key} must reject forged stub`);
  }

  const verdictOkHoldout = inspectFormalEvidence({
    holdoutReport: { verdict: 'ok' },
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
  });
  assert.equal(verdictOkHoldout.verdict, 'release-blocked');
  assert.equal(verdictOkHoldout.exitCode, 1);
  assert.equal(verdictOkHoldout.gates['blind-test-passed'].status, 'failed');
});

test('protocol-fixture markers without synthetic:true cannot pass blind-test-passed', () => {
  const cases = [
    realShapedHoldoutReport({ evidenceClass: 'protocol-fixture' }),
    realShapedHoldoutReport({ fixtureKind: 'protocol-fixture' }),
    realShapedHoldoutReport({ realEvidence: false }),
    realShapedHoldoutReport({ fixture: true }),
    realShapedHoldoutReport({ runId: 'phase54-fixture-01' }),
  ];
  for (const holdoutReport of cases) {
    const r = inspectFormalEvidence({ dataset: realShapedDataset(), plan: realShapedPlan(), holdoutReport });
    assert.equal(r.verdict, 'release-blocked');
    assert.equal(r.exitCode, 1);
    assert.equal(r.gates['blind-test-passed'].status, 'failed');
  }
});

test('relaxed rubric, partial masquerading, and standalone blind-test-passed fail closed', () => {
  const relaxed = inspectFormalEvidence({
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    holdoutReport: realShapedHoldoutReport({ rubric: { ...RUBRIC, minPartF1: 0.1 } }),
  });
  assert.equal(relaxed.gates['blind-test-passed'].status, 'failed');
  assert.equal(relaxed.exitCode, 1);

  const partialMasquerade = inspectFormalEvidence({
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    holdoutReport: realShapedHoldoutReport({ evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] } }),
  });
  assert.equal(partialMasquerade.gates['blind-test-passed'].status, 'failed');
  assert.equal(partialMasquerade.exitCode, 1);

  const standalone = inspectFormalEvidence({ holdoutReport: realShapedHoldoutReport() });
  assert.equal(standalone.gates['blind-test-passed'].status, 'failed');
  assert.equal(standalone.exitCode, 1);
});

test('real producer shapes pass their distinct gates and betaReport stays separate from bench-passed', () => {
  const betaOnly = inspectFormalEvidence({ betaReport: realShapedBetaCheck() });
  assert.equal(betaOnly.gates['beta-package'].status, 'passed');
  assert.equal(betaOnly.gates['bench-passed'].status, 'pending');
  assert.equal(betaOnly.verdict, 'pending');
  assert.equal(betaOnly.exitCode, 4);

  const wrongBeta = inspectFormalEvidence({ betaReport: realShapedBenchRun() });
  assert.equal(wrongBeta.gates['beta-package'].status, 'failed');
  assert.equal(wrongBeta.gates['bench-passed'].status, 'pending');
  assert.ok(wrongBeta.gates['beta-package'].reasonCodes.includes('beta-report-schema-mismatch'));

  const subsetBench = inspectFormalEvidence({ benchReport: realShapedBenchRun({ requested: { only: ['hash'], fast: true, record: false } }) });
  assert.equal(subsetBench.gates['bench-passed'].status, 'failed');

  const fullReport = realShapedHoldoutReport();
  const full = inspectFormalEvidence({
    betaReport: realShapedBetaCheck(),
    benchReport: realShapedBenchRun(),
    buildManifest: realShapedBuildManifest(),
    catalogReport: realShapedCatalogCli(),
    testsReport: realShapedTests(),
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    holdoutReport: fullReport,
    ledger: [realShapedLedgerEntry(fullReport)],
    physicalReport: realShapedPhysicalRecord(),
  });
  assert.equal(full.verdict, 'release-ready');
  assert.equal(full.exitCode, 0);
  assert.equal(full.identityAccepted, false);
  assert.equal(full.applied, 0);
  assert.equal(full.gates['bench-passed'].status, 'passed');
  assert.equal(full.gates['beta-package'].status, 'passed');
  assert.equal(full.gates['build-and-catalog'].status, 'passed');
  assert.equal(full.gates.tests.status, 'passed');
  assert.equal(full.gates['blind-test-passed'].status, 'passed');
  assert.equal(full.gates['physical-reassembly-passed'].status, 'passed');
});

test('catalog verification.json shape passes and bare status stubs fail closed', () => {
  const verificationJson = {
    summary: { total: 4714, verified: 4714, missing: 0, hardErrors: [] },
    missing: [],
    results: [],
  };
  const ok = inspectFormalEvidence({ buildManifest: realShapedBuildManifest(), catalogReport: verificationJson });
  assert.equal(ok.gates['build-and-catalog'].status, 'passed');

  const bareStubs = inspectFormalEvidence({
    buildManifest: { status: 'passed' },
    catalogReport: { status: 'passed' },
    testsReport: { status: 'passed' },
  });
  assert.equal(bareStubs.gates['build-and-catalog'].status, 'failed');
  assert.equal(bareStubs.gates.tests.status, 'failed');
  assert.equal(bareStubs.exitCode, 1);
});

test('physical summary stays pending without dataset, fails unmatched with dataset, and blocks contradictory readiness', () => {
  const summary = {
    schema: SUMMARY_SCHEMA,
    ok: true,
    recordCount: 1,
    invalidCount: 0,
    passedCount: 1,
    byResult: { planned: 0, 'in-progress': 0, passed: 1, failed: 0, blocked: 0 },
    readiness: { state: 'passed', passed: true, passedCount: 1 },
    records: [{ index: 0, ok: true, result: 'passed', objectId: 'obj-1', familyId: 'fam-1', stepCount: 1, errorCodes: [] }],
  };
  const noDataset = inspectFormalEvidence({ physicalReport: summary });
  assert.equal(noDataset.gates['physical-reassembly-passed'].status, 'pending');

  const withDataset = inspectFormalEvidence({ dataset: realShapedDataset(), plan: realShapedPlan(), physicalReport: summary });
  assert.equal(withDataset.gates['physical-reassembly-passed'].status, 'failed');

  const contradictory = evaluateFormalReadiness({
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    ledger: [],
    benchReports: [],
    physicalReports: [],
    options: { physicalSummary: { ...summary, readiness: { state: 'not-collected', passed: false, passedCount: 0 } } },
  });
  assert.notEqual(contradictory.gates['physical-reassembly-passed'].status, 'passed');
});

test('multiple physical records align to a multi-object dataset', () => {
  const dataset = twoObjectDataset();
  const plan = twoObjectPlan();
  const records = [
    physicalRecordFor('obj-1', 'fam-1', 'reassembly-0001'),
    physicalRecordFor('obj-2', 'fam-2', 'reassembly-0002'),
  ];
  const r = inspectFormalEvidence({ dataset, plan, physicalReport: records });
  const gate = r.gates['physical-reassembly-passed'];
  assert.equal(gate.status, 'passed');
  assert.equal(r.gates['blind-test-passed'].status, 'pending');
  assert.equal(r.verdict, 'pending');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);

  const single = inspectFormalEvidence({
    dataset: realShapedDataset(),
    plan: realShapedPlan(),
    physicalReport: physicalRecordFor('obj-1', 'fam-1', 'reassembly-0001'),
  });
  assert.equal(single.gates['physical-reassembly-passed'].status, 'passed');
});

test('P54-12: physical alignment is a joint (objectId, familyId) binding, not familyId OR objectId', () => {
  const dataset = twoObjectDataset();
  const plan = twoObjectPlan();

  // 同一 objectId 配上另一对象的 familyId：旧 OR 规则会放行；现在必须失败关闭。
  const crossObject = inspectFormalEvidence({
    dataset,
    plan,
    physicalReport: [
      physicalRecordFor('obj-1', 'fam-2', 'reassembly-0001'),
      physicalRecordFor('obj-2', 'fam-2', 'reassembly-0002'),
    ],
  });
  const cross = crossObject.gates['physical-reassembly-passed'];
  assert.equal(cross.status, 'failed');
  assert.ok(cross.reasonCodes.includes('physical-reassembly-identity-conflict'));
  assert.ok(cross.reasonCodes.includes('physical-reassembly-objects-missing'));

  // 完全合法的逐对象联合命中仍通过。
  const valid = inspectFormalEvidence({
    dataset,
    plan,
    physicalReport: [
      physicalRecordFor('obj-1', 'fam-1', 'reassembly-0001'),
      physicalRecordFor('obj-2', 'fam-2', 'reassembly-0002'),
    ],
  });
  assert.equal(valid.gates['physical-reassembly-passed'].status, 'passed');
});

test('multi-record physical input fails closed on gaps, invalid rows, duplicates, and mixed formats', () => {
  const dataset = twoObjectDataset();
  const plan = twoObjectPlan();
  const recordA = physicalRecordFor('obj-1', 'fam-1', 'reassembly-0001');
  const recordB = physicalRecordFor('obj-2', 'fam-2', 'reassembly-0002');

  const missingObject = inspectFormalEvidence({ dataset, plan, physicalReport: [recordA] });
  assert.equal(missingObject.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(missingObject.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-objects-missing'));

  const invalidMixed = inspectFormalEvidence({
    dataset,
    plan,
    physicalReport: [recordA, physicalRecordFor('obj-2', 'fam-2', 'reassembly-0002', {
      steps: [{ step: 1, label: 'base', checked: false }],
    })],
  });
  assert.equal(invalidMixed.gates['physical-reassembly-passed'].status, 'failed');

  const duplicateId = inspectFormalEvidence({ dataset, plan, physicalReport: [recordA, recordA] });
  assert.equal(duplicateId.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(duplicateId.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-duplicate'));

  const summaryOnly = {
    schema: SUMMARY_SCHEMA,
    ok: true,
    recordCount: 1,
    invalidCount: 0,
    passedCount: 1,
    byResult: { planned: 0, 'in-progress': 0, passed: 1, failed: 0, blocked: 0 },
    readiness: { state: 'passed', passed: true, passedCount: 1 },
    records: [{ index: 0, ok: true, result: 'passed', objectId: 'obj-1', familyId: 'fam-1', stepCount: 1, errorCodes: [] }],
  };
  const mixedSummary = inspectFormalEvidence({ dataset, plan, physicalReport: [recordA, summaryOnly] });
  assert.equal(mixedSummary.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(mixedSummary.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-mixed-summary'));

  const container = inspectFormalEvidence({ dataset, plan, physicalReport: { records: [recordA, recordB] } });
  assert.equal(container.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(container.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-schema-invalid'));
});

test('parseArgs allows repeated physical reports only for the physical flag', () => {
  const parsed = parseArgs(['--physical-report', 'a.json', '--physical-report', 'b.json']);
  assert.equal(parsed.errors.length, 0);
  assert.deepEqual(parsed.physicalReport, ['a.json', 'b.json']);
  assert.ok(parseArgs(['--dataset', 'a.json', '--dataset', 'b.json']).errors.length > 0);
});

test('corrupt JSON files and corrupt ledger fail closed instead of downgrading to pending', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-phase54-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const corruptHoldout = path.join(dir, 'corrupt-holdout.json');
  const corruptLedger = path.join(dir, 'corrupt-ledger.jsonl');
  fs.writeFileSync(corruptHoldout, '{not valid json', 'utf8');
  fs.writeFileSync(corruptLedger, '{bad line\n', 'utf8');

  const r = inspectFormalEvidence({ holdoutReport: corruptHoldout, ledger: corruptLedger });
  assert.equal(r.verdict, 'release-blocked');
  assert.equal(r.exitCode, 1);
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('evidence-json-corrupt'));
  assert.ok(r.blockedBy.includes('ledger:ledger-corrupt'));
});

test('parseArgs and runFormalReleaseCheck reject unknown, missing-value, and duplicate flags', () => {
  assert.ok(parseArgs(['--bogus']).errors.length > 0);
  assert.ok(parseArgs(['--bench-report']).errors.length > 0);
  assert.ok(parseArgs(['--json', '--json']).errors.length > 0);
  assert.ok(parseArgs(['--help', '--json']).errors.length > 0);
  assert.equal(runFormalReleaseCheck(['--bogus']), 2);
});

test('four acceptance dimensions are separately represented', () => {
  const report = inspectFormalEvidence();
  for (const key of ['bench-passed', 'partial-evaluation', 'blind-test-passed', 'physical-reassembly-passed']) {
    assert.ok(report.gates[key]);
  }
});

test('P54-9c: bench report manifest binding must be internally consistent (missing/invalid blob, id-path mismatch, digest conflict fail closed)', () => {
  const ok = inspectFormalEvidence({ benchReport: realShapedBenchRun() });
  assert.equal(ok.gates['bench-passed'].status, 'passed');

  // 缺 manifest 绑定（无 path/blob）→ bench 门 failed（既有 bench-manifest-missing 已拦，fail closed）
  const noBinding = inspectFormalEvidence({ benchReport: realShapedBenchRun({ manifest: { id: 'cottage.v1' } }) });
  assert.equal(noBinding.gates['bench-passed'].status, 'failed');
  assert.ok(noBinding.gates['bench-passed'].reasonCodes.includes('bench-manifest-missing'));

  // blob 缺字段/非字符串 → bench-binding-missing（本轮的内部绑定核对）
  const noBlob = inspectFormalEvidence({ benchReport: realShapedBenchRun({ manifest: { path: 'bench/manifests/cottage.v1.json', id: 'cottage.v1' } }) });
  assert.equal(noBlob.gates['bench-passed'].status, 'failed');
  assert.ok(noBlob.gates['bench-passed'].reasonCodes.includes('bench-binding-missing'));

  // blob 不是 git blob 长度 hex（伪造/损坏）→ bench-binding-blob-invalid
  const badBlob = inspectFormalEvidence({ benchReport: realShapedBenchRun({ manifest: { path: 'bench/manifests/cottage.v1.json', blob: 'not-a-blob', id: 'cottage.v1', expectationDigest: HEX_A } }) });
  assert.equal(badBlob.gates['bench-passed'].status, 'failed');
  assert.ok(badBlob.gates['bench-passed'].reasonCodes.includes('bench-binding-blob-invalid'));

  // 声明 id 与绑定路径不一致（把 A 的 run 说成 B 的基准）→ bench-binding-id-path-mismatch
  const mismatch = inspectFormalEvidence({ benchReport: realShapedBenchRun({ manifest: { path: 'bench/manifests/cottage.v1.json', blob: HEX_B, id: 'mecha.v1', expectationDigest: HEX_A } }) });
  assert.equal(mismatch.gates['bench-passed'].status, 'failed');
  assert.ok(mismatch.gates['bench-passed'].reasonCodes.includes('bench-binding-id-path-mismatch'));

  // verdict 自带的 manifestDigest 与 manifest.blob / expectationDigest 都对不上 → bench-binding-digest-inconsistent
  const conflict = inspectFormalEvidence({ benchReport: realShapedBenchRun({ verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [], manifestDigest: 'c'.repeat(64) } }) });
  assert.equal(conflict.gates['bench-passed'].status, 'failed');
  assert.ok(conflict.gates['bench-passed'].reasonCodes.includes('bench-binding-digest-inconsistent'));

  // 合理报告（verdict.manifestDigest 命中 manifest.blob）仍可通过
  const consistent = inspectFormalEvidence({ benchReport: realShapedBenchRun({ verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [], manifestDigest: REAL_MANIFEST_BLOB } }) });
  assert.equal(consistent.gates['bench-passed'].status, 'passed');
});
