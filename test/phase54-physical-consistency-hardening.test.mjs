// Phase 54 P54-16: physical and holdout consistency hardening — focused regressions.
//
// 全部离线、仅使用内联与 os.tmpdir() 合成/协议夹具（测后清理）；
// 不读取真实 holdout、真值、原图、实物记录、ledger、catalog 或 out/ 产物。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PHYSICAL_REASSEMBLY_SCHEMA,
  SUMMARY_SCHEMA,
  summarizeReassembly,
} from '../src/core/physical-reassembly.js';
import { evaluateFormalReadiness } from '../src/core/optimize/formal-acceptance.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
import { resolvePredictionBinding, runHoldout } from '../tools/eval-holdout.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = '2026-12-20T00:00:00.000Z';
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const HEX_C = 'c'.repeat(64);
const RUBRIC = Object.freeze({
  minPartF1: 0.8,
  minDiffScore: 0.6,
  requireStructuralGate: true,
  scaleTolerance: 0.15,
  minVolumeRatio: 0.55,
  requireTruthModel: true,
  requireScaleAnchor: true,
});
const sha256JsonOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const MANIFEST_PATH = 'bench/manifests/cottage.v1.json';
const MANIFEST_BLOB = hashFile(ROOT, MANIFEST_PATH).blob;

const makeTmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-16-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const dsSingle = (over = {}) => ({
  schema: DATASET_SCHEMA,
  id: 'ds-p54-16',
  createdAt: '2026-12-20',
  objects: [{
    objectId: 'obj-1',
    familyId: 'fam-1',
    sourceType: 'synthetic-render',
    capturedAt: '2026-12-20',
    split: 'holdout',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance' }],
    truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
    expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    scaleReferenceNote: 'p54-16 protocol fixture',
  }],
  ...over,
});

const planSingle = (familyId = 'fam-1', over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA,
  id: 'pl-p54-16',
  status: 'collected',
  families: [{
    familyId,
    plannedObjectIds: ['obj-1'],
    plannedSourceType: 'synthetic-render',
    plannedTruthLevel: 'part-bom',
    sealedBy: 'unit-test',
    sealedAt: '2026-12-20T00:00:00Z',
  }],
  ...over,
});

const predFor = (objectId = 'obj-1', digest = HEX_A, predPath = 'pred.brick.json') => ({
  objectId, declared: predPath, path: predPath, digest, source: 'pred',
});

const resultFor = (objectId = 'obj-1', familyId = 'fam-1', over = {}) => ({
  objectId,
  familyId,
  prediction: predFor(objectId),
  ok: true,
  reasons: [],
  partF1: 0.95,
  scale: { ok: true },
  diff: { score: 0.88, structuralGate: { passed: true } },
  ...over,
});

const holdoutSingle = (ds = dsSingle(), pl = planSingle(), over = {}) => ({
  schema: 'brickkit-holdout-report/1',
  verdict: 'blind-test-passed',
  runId: 'p54-16-run-1',
  dataset: { id: ds.id, path: 'ds.json', digest: sha256JsonOf(ds) },
  plan: { id: pl.id, path: 'pl.json', status: pl.status, digest: sha256JsonOf(pl) },
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC },
  rubricDigest: sha256JsonOf(RUBRIC),
  readiness: {
    state: 'collected',
    verdict: 'holdout-ready',
    holdoutObjects: ds.objects.filter((o) => o.split === 'holdout').length,
    holdoutObjectIds: ds.objects.filter((o) => o.split === 'holdout').map((o) => o.objectId),
    reasons: [],
  },
  predictions: [predFor('obj-1')],
  results: [resultFor('obj-1', 'fam-1')],
  ...over,
});

const ledgerFor = (report, ds = dsSingle(), pl = planSingle(), over = {}) => ({
  schema: 'brickkit-holdout-run/1',
  runId: report.runId,
  at: '2026-12-20T00:00:00.000Z',
  verdict: report.verdict,
  evaluation: report.evaluation,
  datasetId: report.dataset?.id,
  planId: report.plan?.id,
  datasetDigest: report.dataset?.digest,
  planDigest: report.plan?.digest,
  datasetBlob: ds,
  planBlob: pl,
  rubricDigest: report.rubricDigest,
  rubric: report.rubric,
  familyIds: [...new Set(report.results.filter((r) => r && typeof r === 'object').map((r) => r.familyId))],
  objectIds: report.results.filter((r) => r && typeof r === 'object').map((r) => r.objectId),
  results: report.results,
  ...over,
});

const benchOk = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run',
  manifest: { path: MANIFEST_PATH, blob: MANIFEST_BLOB, id: 'cottage.v1', expectationDigest: HEX_A },
  runtime: { startedAt: '2026-12-20T00:00:00.000Z', finishedAt: '2026-12-20T00:01:00.000Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  ...over,
});

const physRecord = (over = {}) => ({
  schema: PHYSICAL_REASSEMBLY_SCHEMA,
  id: 'phys-p54-16-1',
  objectId: 'obj-1',
  familyId: 'fam-1',
  modelDigest: HEX_A,
  bookletDigest: HEX_B,
  reassemblerAlias: 'tester-01',
  startedAt: '2020-01-01T00:00:00.000Z',
  finishedAt: '2020-01-01T01:00:00.000Z',
  result: 'passed',
  steps: [{ step: 1, label: 'base', checked: true, checkedAt: '2020-01-01T00:10:00.000Z' }],
  observations: '',
  createdAt: '2020-01-01T00:00:00.000Z',
  identityAccepted: false,
  applied: 0,
  ...over,
});

const allReasons = (r) => (r.blockedBy || []).flatMap((b) => (Array.isArray(b) ? b : b.reasons || []));

const dsMulti = (families = ['fam-1', 'fam-2']) => {
  const base = dsSingle().objects[0];
  return {
    ...dsSingle(),
    id: 'ds-p54-16-multi',
    objects: [
      { ...base, objectId: 'obj-1', familyId: families[0] },
      { ...base, objectId: 'obj-2', familyId: families[1], photos: [{ ...base.photos[0], id: 'p2', file: 'p2.png', sha256: HEX_C }] },
    ],
  };
};

const planMulti = (ds) => {
  const byFamily = new Map();
  for (const o of ds.objects) {
    if (!byFamily.has(o.familyId)) byFamily.set(o.familyId, []);
    byFamily.get(o.familyId).push(o.objectId);
  }
  return {
    schema: HOLDOUT_PLAN_SCHEMA,
    id: 'pl-p54-16-multi',
    status: 'collected',
    families: [...byFamily.entries()].map(([familyId, plannedObjectIds]) => ({
      familyId,
      plannedObjectIds,
      plannedSourceType: 'synthetic-render',
      plannedTruthLevel: 'part-bom',
      sealedBy: 'unit-test',
      sealedAt: '2026-12-20T00:00:00Z',
    })),
  };
};

const holdoutMulti = (ds, pl, over = {}) => ({
  ...holdoutSingle(ds, pl),
  predictions: ds.objects.map((o) => predFor(o.objectId, HEX_A, `${o.objectId}.brick.json`)),
  results: ds.objects.map((o) => resultFor(o.objectId, o.familyId, {
    prediction: predFor(o.objectId, HEX_A, `${o.objectId}.brick.json`),
  })),
  ...over,
});

// ---------------------------------------------------------------- 1. Duplicate / ambiguous holdout objectId

test('P54-16.1: duplicate holdout objectId cannot use last-row-wins to pass', () => {
  const ds = dsSingle();
  const pl = planSingle();
  const cases = [
    [
      resultFor('obj-1', 'fam-1', { ok: false, reasons: ['fail'], partF1: 0.1, scale: { ok: false }, diff: { score: 0.1, structuralGate: { passed: false } } }),
      resultFor('obj-1', 'fam-1'),
    ],
    [resultFor('obj-1', 'fam-1'), resultFor('obj-1', 'fam-1')],
    [resultFor('obj-1', 'fam-1'), null],
  ];
  for (const results of cases) {
    const hr = holdoutSingle(ds, pl, { results });
    const core = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hr } });
    assert.equal(core.verdict, 'holdout-blocked');
    assert.equal(core.exitCode, 1);
    assert.equal(core.identityAccepted, false);
    assert.equal(core.applied, 0);
    const rel = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFor(hr, ds, pl)], benchReport: benchOk(), physicalReport: [physRecord()] });
    assert.equal(rel.gates['blind-test-passed'].status, 'failed');
    assert.equal(rel.exitCode, 1);
  }

  // Duplicate predictions[] entries and extra predictions[] fail closed.
  const dupPred = holdoutSingle(ds, pl, { predictions: [predFor('obj-1'), predFor('obj-1', HEX_B)] });
  const rDupPred = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: dupPred } });
  assert.equal(rDupPred.verdict, 'holdout-blocked');
  assert.ok(allReasons(rDupPred).includes('prediction-binding-duplicate'));

  const extraPred = holdoutSingle(ds, pl, { predictions: [predFor('obj-1'), predFor('obj-extra')] });
  const rExtraPred = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: extraPred } });
  assert.equal(rExtraPred.verdict, 'holdout-blocked');
  assert.ok(allReasons(rExtraPred).includes('holdout-predictions-extra-objects'));

  // resolvePredictionBinding rejects duplicate objectIds directly.
  const dupBinding = resolvePredictionBinding({ holdoutObjects: [{ objectId: 'obj-1' }, { objectId: 'obj-1' }], predPath: 'x.json' });
  assert.equal(dupBinding.ok, false);
  assert.equal(dupBinding.blockedBy.code, 'pred-mapping-duplicate-objects');
});

// ---------------------------------------------------------------- 2. Non-object / null structuralGate

test('P54-16.2: null or non-object structuralGate fails closed on scored holdout reports', () => {
  const ds = dsSingle();
  const pl = planSingle();
  for (const sg of [undefined, null, false, true, 'ok', 1, []]) {
    const hr = holdoutSingle(ds, pl, {
      results: [resultFor('obj-1', 'fam-1', { diff: { score: 0.88, structuralGate: sg } })],
    });
    const core = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hr } });
    assert.equal(core.verdict, 'holdout-blocked', `structuralGate=${JSON.stringify(sg)}`);
    assert.equal(core.exitCode, 1);
    assert.ok(allReasons(core).includes('structural-gate-missing'), `structuralGate=${JSON.stringify(sg)}: ${allReasons(core)}`);
  }

  // diff.skipped in full mode must fail closed.
  const skippedInFull = holdoutSingle(ds, pl, {
    results: [resultFor('obj-1', 'fam-1', { diff: { score: null, skipped: 'no-diff' } })],
  });
  const rSkipped = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: skippedInFull } });
  assert.equal(rSkipped.verdict, 'holdout-blocked');
  assert.ok(allReasons(rSkipped).includes('diff-gate-skipped'));
});

// ---------------------------------------------------------------- 3. plan / dataset / holdout result familyId mismatch

test('P54-16.3: plan/dataset and holdout result familyId mismatches fail closed', async (t) => {
  const ds = dsSingle();
  const badPlan = planSingle('fam-plan-wrong');
  const hrPlan = holdoutSingle(ds, badPlan);
  const corePlan = evaluateFormalReadiness({ dataset: ds, plan: badPlan, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hrPlan } });
  assert.equal(corePlan.verdict, 'holdout-blocked');
  assert.equal(corePlan.exitCode, 1);
  assert.ok(allReasons(corePlan).includes('holdout-plan-family-object-mismatch'));

  const relPlan = inspectFormalEvidence({ dataset: ds, plan: badPlan, holdoutReport: hrPlan, ledger: [ledgerFor(hrPlan, ds, badPlan)], benchReport: benchOk(), physicalReport: [physRecord()] });
  assert.equal(relPlan.verdict, 'release-blocked');
  assert.equal(relPlan.exitCode, 1);
  assert.ok(relPlan.blockedBy.includes('plan-blocked'));

  const goodPlan = planSingle('fam-1');
  for (const wrongFam of ['fam-result-wrong', null, '']) {
    const hrRes = holdoutSingle(ds, goodPlan, { results: [resultFor('obj-1', wrongFam)] });
    const coreRes = evaluateFormalReadiness({ dataset: ds, plan: goodPlan, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hrRes } });
    assert.equal(coreRes.verdict, 'holdout-blocked', `result.familyId=${JSON.stringify(wrongFam)}`);
    assert.equal(coreRes.exitCode, 1);
    assert.ok(allReasons(coreRes).includes('holdout-result-family-mismatch'));
  }

  // eval-holdout runHoldout blocks plan/dataset familyId mismatch before reading truth or writing ledger.
  const tmp = makeTmp(t);
  const dsFile = path.join(tmp, 'ds.json');
  const plFile = path.join(tmp, 'pl.json');
  const ledgerFile = path.join(tmp, 'ledger.jsonl');
  const reportFile = path.join(tmp, 'report.json');
  fs.writeFileSync(dsFile, JSON.stringify(ds), 'utf8');
  fs.writeFileSync(plFile, JSON.stringify(badPlan), 'utf8');
  const out = await runHoldout({
    datasetPath: dsFile,
    planPath: plFile,
    predPath: 'unused.brick.json',
    runId: 'p54-16-mismatch-run',
    reportPath: reportFile,
    ledgerPath: ledgerFile,
    benchDir: path.join(tmp, 'no-benches'),
  });
  assert.equal(out.exitCode, 2);
  assert.equal(out.report.verdict, 'holdout-invalid-plan');
  assert.equal(out.report.blockedBy.code, 'holdout-plan-family-object-mismatch');
  assert.equal(fs.existsSync(ledgerFile), false);
});

// ---------------------------------------------------------------- 4. Conflicting physical statuses

test('P54-16.4: passed physical record cannot override failed, blocked, in-progress, or planned records', () => {
  const ds = dsSingle();
  const pl = planSingle();
  const hr = holdoutSingle(ds, pl);
  const cases = [
    ['failed', 'failed', { id: 'phys-2', result: 'failed', observations: 'step failed' }],
    ['blocked', 'blocked', { id: 'phys-2', result: 'blocked', observations: 'missing part' }],
    ['in-progress', 'in-progress', { id: 'phys-2', result: 'in-progress', finishedAt: null }],
    ['planned', 'in-progress', { id: 'phys-2', result: 'planned', startedAt: null, finishedAt: null }],
  ];
  for (const [label, expectedSummaryState, patch] of cases) {
    const records = [physRecord(), physRecord(patch)];
    const sum = summarizeReassembly({ records, now: NOW });
    assert.equal(sum.readiness.state, expectedSummaryState, label);
    assert.equal(sum.readiness.passed, false, label);
    assert.equal(sum.statusConflicts.length, 1, label);
    assert.equal(sum.statusConflicts[0].effectiveResult, label, label);

    const core = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: records, options: { holdoutReport: hr } });
    assert.equal(core.gates['physical-reassembly-passed'].status, 'blocked', label);
    assert.ok(core.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-status-conflict'), label);
    assert.notEqual(core.verdict, 'formal-accepted', label);

    const rel = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFor(hr, ds, pl)], benchReport: benchOk(), physicalReport: records });
    assert.equal(rel.gates['physical-reassembly-passed'].status, 'failed', label);
    assert.equal(rel.verdict, 'release-blocked', label);
    assert.equal(rel.exitCode, 1, label);
  }
});

// ---------------------------------------------------------------- 5. Duplicate physical record.id

test('P54-16.5: duplicate physical record.id fails closed across summary, core, and release check', (t) => {
  const ds = dsSingle();
  const pl = planSingle();
  const hr = holdoutSingle(ds, pl);
  const recA = physRecord({ id: 'dup-phys-1' });
  const recB = physRecord({ id: 'dup-phys-1', objectId: 'obj-1', familyId: 'fam-1' });

  const sum = summarizeReassembly({ records: [recA, recB], now: NOW });
  assert.equal(sum.ok, false);
  assert.equal(sum.readiness.state, 'invalid');
  assert.equal(sum.readiness.passed, false);
  assert.equal(sum.readiness.reason, 'physical-reassembly-duplicate-id');
  assert.deepEqual(sum.duplicateIds, ['dup-phys-1']);

  const core = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [recA, recB], options: { holdoutReport: hr } });
  assert.equal(core.gates['physical-reassembly-passed'].status, 'blocked');
  assert.ok(core.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-duplicate-id'));
  assert.notEqual(core.verdict, 'formal-accepted');

  // Caller-provided summary containing duplicateIds or duplicate records[].id also fails closed.
  const spoofSummary = {
    schema: SUMMARY_SCHEMA,
    ok: true,
    recordCount: 2,
    invalidCount: 0,
    passedCount: 2,
    byResult: { planned: 0, 'in-progress': 0, passed: 2, failed: 0, blocked: 0 },
    readiness: { state: 'passed', passed: true, passedCount: 2 },
    records: [
      { index: 0, id: 'dup-phys-1', ok: true, result: 'passed', objectId: 'obj-1', familyId: 'fam-1', stepCount: 1, errorCodes: [] },
      { index: 1, id: 'dup-phys-1', ok: true, result: 'passed', objectId: 'obj-1', familyId: 'fam-1', stepCount: 1, errorCodes: [] },
    ],
  };
  const relSummary = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFor(hr, ds, pl)], benchReport: benchOk(), physicalReport: spoofSummary });
  assert.equal(relSummary.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(relSummary.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-duplicate'));

  // Inline duplicate record.id and Windows case-variant file paths fail closed.
  const relInline = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFor(hr, ds, pl)], benchReport: benchOk(), physicalReport: [recA, recB] });
  assert.equal(relInline.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(relInline.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-duplicate'));

  if (process.platform === 'win32') {
    const tmp = makeTmp(t);
    const f1 = path.join(tmp, 'rec.json');
    const f2 = path.join(tmp, 'REC.json');
    fs.writeFileSync(f1, JSON.stringify(physRecord({ id: '' })), 'utf8');
    const relCase = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFor(hr, ds, pl)], benchReport: benchOk(), physicalReport: [f1, f2] });
    assert.equal(relCase.gates['physical-reassembly-passed'].status, 'failed');
    assert.ok(relCase.gates['physical-reassembly-passed'].reasonCodes.includes('physical-report-duplicate'));
  }
});

// ---------------------------------------------------------------- 6. rubricDigest, single-object binding, cross-run family mismatch

test('P54-16.6: missing rubricDigest, single-object prediction binding, and cross-run family reuse fail closed', () => {
  const ds = dsSingle();
  const pl = planSingle();

  // 6a) missing / invalid rubricDigest
  const noDigest = holdoutSingle(ds, pl);
  delete noDigest.rubricDigest;
  const rNoDigest = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: noDigest } });
  assert.equal(rNoDigest.verdict, 'holdout-blocked');
  assert.ok(allReasons(rNoDigest).includes('rubric-digest-missing'));

  const badDigest = holdoutSingle(ds, pl, { rubricDigest: 'not-a-sha256' });
  const rBadDigest = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: badDigest } });
  assert.equal(rBadDigest.verdict, 'holdout-blocked');
  assert.ok(allReasons(rBadDigest).includes('rubric-digest-invalid'));

  // 6b) single-object prediction binding must be present and complete
  const singlePredCases = [
    ['missing-predictions', { predictions: [] }, 'prediction-binding-missing'],
    ['missing-result-prediction', { results: [resultFor('obj-1', 'fam-1', { prediction: null })] }, 'prediction-binding-missing'],
    ['empty-digest', { predictions: [predFor('obj-1', '')], results: [resultFor('obj-1', 'fam-1', { prediction: predFor('obj-1', '') })] }, 'prediction-digest-mismatch'],
    ['empty-path', { predictions: [predFor('obj-1', HEX_A, '')], results: [resultFor('obj-1', 'fam-1', { prediction: predFor('obj-1', HEX_A, '') })] }, 'prediction-path-mismatch'],
  ];
  for (const [label, patch, code] of singlePredCases) {
    const hr = holdoutSingle(ds, pl, patch);
    const core = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hr } });
    assert.equal(core.verdict, 'holdout-blocked', label);
    assert.ok(allReasons(core).includes(code), `${label}: ${JSON.stringify(allReasons(core))}`);
  }

  // 6c) cross-run family reuse and swapped (objectId, familyId) pairs in ledger
  const hrValid = holdoutSingle(ds, pl);
  const olderRun = ledgerFor(hrValid, ds, pl, { runId: 'older-run', verdict: 'blind-test-failed' });
  const coreCross = evaluateFormalReadiness({ dataset: ds, plan: pl, ledger: [olderRun, ledgerFor(hrValid, ds, pl)], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hrValid } });
  assert.equal(coreCross.verdict, 'holdout-blocked');
  assert.ok(allReasons(coreCross).includes('holdout-ledger-family-reused'));

  const relCross = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hrValid, ledger: [olderRun, ledgerFor(hrValid, ds, pl)], benchReport: benchOk(), physicalReport: [physRecord()] });
  assert.equal(relCross.gates['blind-test-passed'].status, 'failed');
  assert.ok(relCross.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-family-reused'));

  const dsm = dsMulti();
  const plm = planMulti(dsm);
  const hrm = holdoutMulti(dsm, plm);
  const swappedLedger = ledgerFor(hrm, dsm, plm, {
    results: [
      resultFor('obj-1', 'fam-2', { prediction: predFor('obj-1', HEX_A, 'obj-1.brick.json') }),
      resultFor('obj-2', 'fam-1', { prediction: predFor('obj-2', HEX_A, 'obj-2.brick.json') }),
    ],
  });
  const relSwap = inspectFormalEvidence({ dataset: dsm, plan: plm, holdoutReport: hrm, ledger: [swappedLedger], benchReport: benchOk(), physicalReport: [physRecord({ id: 'p1', objectId: 'obj-1', familyId: 'fam-1' }), physRecord({ id: 'p2', objectId: 'obj-2', familyId: 'fam-2' })] });
  assert.equal(relSwap.gates['blind-test-passed'].status, 'failed');
  assert.ok(relSwap.gates['blind-test-passed'].reasonCodes.includes('holdout-report-ledger-pair-mismatch'));
});

// ---------------------------------------------------------------- 7. Valid single/multi-object & determinism

test('P54-16.7: clean valid single-object and multi-object cases pass with fixed identity and deterministic output', () => {
  const ds1 = dsSingle();
  const pl1 = planSingle();
  const hr1 = holdoutSingle(ds1, pl1);
  const input1 = { dataset: ds1, plan: pl1, ledger: [ledgerFor(hr1, ds1, pl1)], benchReports: [benchOk()], physicalReports: [physRecord()], options: { holdoutReport: hr1 } };
  const snapshot = JSON.stringify(input1);
  const r1a = evaluateFormalReadiness(input1);
  const r1b = evaluateFormalReadiness(input1);
  assert.equal(JSON.stringify(input1), snapshot, 'input must not be mutated');
  assert.equal(JSON.stringify(r1a), JSON.stringify(r1b), 'output must be deterministic');
  assert.equal(r1a.verdict, 'formal-accepted');
  assert.equal(r1a.exitCode, 0);
  assert.equal(r1a.identityAccepted, false);
  assert.equal(r1a.applied, 0);

  const dsm = dsMulti(['fam-shared', 'fam-shared']);
  const plm = planMulti(dsm);
  const hrm = holdoutMulti(dsm, plm);
  const physMulti = [
    physRecord({ id: 'phys-m-1', objectId: 'obj-1', familyId: 'fam-shared' }),
    physRecord({ id: 'phys-m-2', objectId: 'obj-2', familyId: 'fam-shared' }),
  ];
  const relMulti = inspectFormalEvidence({
    dataset: dsm,
    plan: plm,
    holdoutReport: hrm,
    ledger: [ledgerFor(hrm, dsm, plm)],
    benchReport: benchOk(),
    physicalReport: physMulti,
    betaReport: { dir: 'out/beta', ok: true, counts: { pass: 1, fail: 0, skip: 0 }, checks: [{ id: 's', status: 'pass' }], failures: [] },
    buildManifest: { format: 'brickkit-beta-build/1', tool: 'tools/build-beta.mjs', assets: { a: { validation: { ok: true } } } },
    catalogReport: { ok: true, total: 1, verified: 1, missing: 0, hardErrors: [] },
    testsReport: { format: 'brickkit-test-evidence/1', command: 'node --test', exitCode: 0, ok: true, counts: { pass: 1, fail: 0, skip: 0 }, error: null },
  });
  assert.equal(relMulti.verdict, 'release-ready');
  assert.equal(relMulti.exitCode, 0);
  assert.equal(relMulti.identityAccepted, false);
  assert.equal(relMulti.applied, 0);
});

test('P54-16.8: default formal-release-check stays pending / exit 4 / identityAccepted false / applied 0', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});
