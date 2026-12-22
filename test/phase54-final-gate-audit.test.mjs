// Phase 54 P54-11: final formal gate adversarial audit — focused regressions.
//
// 全部离线、只使用内联夹具与 os.tmpdir() 临时目录（测后清理）；
// 不写仓库 out/、catalog、holdout、ledger、reconstructions 或根目录散件；不读任何真值/原图。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
import { evaluateFormalReadiness } from '../src/core/optimize/formal-acceptance.js';
import { runFormalEvidenceSnapshot } from '../tools/formal-evidence-snapshot.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { PHYSICAL_REASSEMBLY_SCHEMA } from '../src/core/physical-reassembly.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const RUBRIC = Object.freeze({
  minPartF1: 0.8, minDiffScore: 0.6, requireStructuralGate: true, scaleTolerance: 0.15,
  minVolumeRatio: 0.55, requireTruthModel: true, requireScaleAnchor: true,
});
const sha256JsonOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
const MANIFEST_PATH = 'bench/manifests/cottage.v1.json';
const MANIFEST_BLOB = hashFile(ROOT, MANIFEST_PATH).blob;

const dsFixture = (over = {}) => ({
  schema: DATASET_SCHEMA, id: 'ds-p54-11', createdAt: '2026-12-20',
  objects: [{
    objectId: 'obj-1', familyId: 'fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-20', split: 'holdout',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance' }],
    truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
    expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 }, scaleReferenceNote: 'p54-11 unit fixture',
  }],
  ...over,
});

const planFixture = (over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, id: 'pl-p54-11', status: 'collected',
  families: [{
    familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom',
    sealedBy: 'unit-test', sealedAt: '2026-12-20T00:00:00Z',
  }],
  ...over,
});

const holdoutFixture = (ds = dsFixture(), pl = planFixture(), over = {}) => ({
  schema: 'brickkit-holdout-report/1', verdict: 'blind-test-passed', runId: 'p54-11-run-1',
  dataset: { id: ds.id, path: 'ds.json', digest: sha256JsonOf(ds) },
  plan: { id: pl.id, path: 'pl.json', status: pl.status, digest: sha256JsonOf(pl) },
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC }, rubricDigest: sha256JsonOf(RUBRIC),
  readiness: { state: 'collected', verdict: 'holdout-ready', holdoutObjects: 1, holdoutObjectIds: ['obj-1'], reasons: [] },
  predictions: [{ objectId: 'obj-1', declared: 'pred.brick.json', path: 'pred.brick.json', digest: HEX_A, source: 'pred' }],
  results: [{
    objectId: 'obj-1', familyId: 'fam-1',
    prediction: { objectId: 'obj-1', declared: 'pred.brick.json', path: 'pred.brick.json', digest: HEX_A, source: 'pred' },
    ok: true, reasons: [], partF1: 0.95, scale: { ok: true }, diff: { score: 0.88, structuralGate: { passed: true } },
  }],
  ...over,
});

const ledgerFixture = (report, ds = dsFixture(), pl = planFixture(), over = {}) => ({
  schema: 'brickkit-holdout-run/1', runId: report.runId, at: '2026-12-20T00:00:00.000Z',
  verdict: report.verdict, evaluation: report.evaluation,
  datasetId: report.dataset?.id, planId: report.plan?.id,
  datasetDigest: report.dataset?.digest, planDigest: report.plan?.digest,
  datasetBlob: ds, planBlob: pl,
  rubricDigest: report.rubricDigest, rubric: report.rubric,
  familyIds: ['fam-1'], objectIds: ['obj-1'], results: report.results,
  ...over,
});

const benchFixture = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run',
  manifest: { path: MANIFEST_PATH, blob: MANIFEST_BLOB, id: 'cottage.v1', expectationDigest: HEX_A },
  runtime: { startedAt: '2026-12-20T00:00:00.000Z', finishedAt: '2026-12-20T00:01:00.000Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  ...over,
});

const physFixture = (over = {}) => ({
  schema: PHYSICAL_REASSEMBLY_SCHEMA, id: 'phys-p54-11-1', objectId: 'obj-1', familyId: 'fam-1',
  modelDigest: HEX_A, bookletDigest: HEX_B, reassemblerAlias: 'tester-01',
  startedAt: '2020-01-01T00:00:00.000Z', finishedAt: '2020-01-01T01:00:00.000Z',
  result: 'passed', steps: [{ step: 1, label: 'base', checked: true }], observations: '',
  createdAt: '2020-01-01T00:00:00.000Z', identityAccepted: false, applied: 0,
  ...over,
});

const makeTmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('P54-11a: collected plan paired with holdout-not-collected report fails closed in formal-acceptance', () => {
  const r = evaluateFormalReadiness({
    dataset: dsFixture(),
    plan: planFixture(),
    ledger: [],
    benchReports: [benchFixture()],
    physicalReports: [physFixture()],
    options: { holdoutReport: { schema: 'brickkit-holdout-report/1', verdict: 'holdout-not-collected' } },
  });
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.ok(r.blockedBy.some((b) => b.code === 'holdout-report-not-collected-state'));
});

test('P54-11b: bench report with only skipped stages fails closed (bench-stages-none-passed)', () => {
  const r = inspectFormalEvidence({
    benchReport: benchFixture({ stages: [{ name: 'hash', kind: 'gate', status: 'skipped' }] }),
  });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.ok(r.gates['bench-passed'].reasonCodes.includes('bench-stages-none-passed'));
});

test('P54-11c: contradictory beta, catalog, tests, and bench digest reports fail closed', () => {
  const beta = inspectFormalEvidence({
    betaReport: {
      dir: 'out/beta', ok: true, counts: { pass: 1, fail: 0, skip: 0 },
      checks: [{ id: 'static', status: 'fail', detail: 'boom' }], failures: [],
    },
  });
  assert.equal(beta.gates['beta-package'].status, 'failed');
  assert.ok(beta.gates['beta-package'].reasonCodes.includes('beta-report-inconsistent'));

  const catalog = inspectFormalEvidence({
    buildManifest: { format: 'brickkit-beta-build/1', tool: 'tools/build-beta.mjs', assets: { a: { validation: { ok: true } } } },
    catalogReport: { ok: false, summary: { total: 1, verified: 1, missing: 0, hardErrors: [] }, missing: [], results: [{ part: '3001', ok: false }] },
  });
  assert.equal(catalog.gates['build-and-catalog'].status, 'failed');
  assert.ok(catalog.gates['build-and-catalog'].reasonCodes.includes('catalog-report-failed'));

  const tests = inspectFormalEvidence({
    testsReport: {
      format: 'brickkit-test-evidence/1', command: 'node --test', exitCode: 0, ok: true,
      counts: { pass: 2, fail: 0, skip: 0 }, error: null, identityAccepted: true, applied: 1,
    },
  });
  assert.equal(tests.gates.tests.status, 'failed');
  assert.ok(tests.gates.tests.reasonCodes.includes('tests-report-inconsistent'));

  const benchBadDigest = inspectFormalEvidence({
    benchReport: benchFixture({
      manifest: { path: MANIFEST_PATH, blob: MANIFEST_BLOB, id: 'cottage.v1', expectationDigest: 'not-hex' },
      verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [], manifestDigest: 'not-hex' },
    }),
  });
  assert.equal(benchBadDigest.gates['bench-passed'].status, 'failed');
  assert.ok(benchBadDigest.gates['bench-passed'].reasonCodes.includes('bench-binding-digest-inconsistent'));
});

test('P54-11d: synthetic markers on dataset, plan, or matched ledger entry block release-ready', () => {
  const sds = dsFixture({ synthetic: true });
  const spl = planFixture({ evidenceClass: 'protocol-fixture' });
  const r1 = holdoutFixture(sds, spl);
  const res1 = inspectFormalEvidence({ dataset: sds, plan: spl, holdoutReport: r1, ledger: [ledgerFixture(r1, sds, spl)] });
  assert.equal(res1.verdict, 'release-blocked');
  assert.equal(res1.exitCode, 1);
  assert.ok(res1.blockedBy.includes('dataset-synthetic'));
  assert.ok(res1.blockedBy.includes('plan-synthetic'));

  const ds = dsFixture();
  const pl = planFixture();
  const r2 = holdoutFixture(ds, pl);
  const res2 = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: r2, ledger: [ledgerFixture(r2, ds, pl, { synthetic: true })] });
  assert.equal(res2.verdict, 'release-blocked');
  assert.equal(res2.exitCode, 1);
  assert.ok(res2.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-synthetic'));
});

test('P54-11e: ledger provenance requires snapshot blobs and matching results/objectIds/familyIds', () => {
  const ds = dsFixture();
  const pl = planFixture();
  const hr = holdoutFixture(ds, pl);

  const noBlobs = ledgerFixture(hr, ds, pl);
  delete noBlobs.datasetBlob;
  delete noBlobs.planBlob;
  const rNoBlobs = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [noBlobs] });
  assert.equal(rNoBlobs.gates['blind-test-passed'].status, 'failed');
  assert.ok(rNoBlobs.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-blob-missing'));

  const badResult = ledgerFixture(hr, ds, pl, { results: [{ objectId: 'obj-1', familyId: 'fam-1', ok: false }] });
  const rBadResult = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [badResult] });
  assert.equal(rBadResult.gates['blind-test-passed'].status, 'failed');
  assert.ok(rBadResult.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-result-failed'));

  const badIds = ledgerFixture(hr, ds, pl, { objectIds: ['other-obj'], familyIds: ['other-fam'] });
  const rBadIds = inspectFormalEvidence({ dataset: ds, plan: pl, holdoutReport: hr, ledger: [badIds] });
  assert.equal(rBadIds.gates['blind-test-passed'].status, 'failed');
  assert.ok(rBadIds.gates['blind-test-passed'].reasonCodes.includes('holdout-report-ledger-objects-mismatch'));
  assert.ok(rBadIds.gates['blind-test-passed'].reasonCodes.includes('holdout-report-ledger-families-mismatch'));
});

test('P54-11f: snapshot redacts absolute --test-exec paths and rejects conflicting JS API test options', (t) => {
  const tmp = makeTmp(t);
  const conflict = runFormalEvidenceSnapshot({
    out: path.join(tmp, 'conflict'),
    skipCatalog: true,
    testExec: 'node -v',
    testFiles: ['a.test.mjs'],
  });
  assert.equal(conflict.exitCode, 2);
  assert.equal(conflict.error.code, 'conflicting-test-options');

  const secretScript = path.join(tmp, 'secret-dir-p54-11', 'run.mjs');
  fs.mkdirSync(path.dirname(secretScript), { recursive: true });
  fs.writeFileSync(secretScript, "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0\\n# cancelled 0\\n# todo 0\\n');\n", 'utf8');
  const snapDir = path.join(tmp, 'snap');
  const res = runFormalEvidenceSnapshot({
    out: snapDir,
    skipCatalog: true,
    testExec: `${process.execPath} ${secretScript}`,
    check: true,
  });
  assert.equal(res.exitCode, 0);
  const te = fs.readFileSync(path.join(snapDir, 'test-evidence.json'), 'utf8');
  assert.equal(te.includes('secret-dir-p54-11'), false, 'test-evidence.json must redact absolute command path');
  assert.equal(te.includes('<redacted-path>'), true);
});

test('P54-11g: eval-holdout and formal-holdout-run reject duplicate single-value CLI flags with exit 2', (t) => {
  const tmp = makeTmp(t);
  for (const tool of ['tools/eval-holdout.mjs', 'tools/formal-holdout-run.mjs']) {
    const r1 = path.join(tmp, `${path.basename(tool)}-1.json`);
    const r2 = path.join(tmp, `${path.basename(tool)}-2.json`);
    const res = spawnSync(process.execPath, [
      tool,
      '--dataset', 'bench/fixtures/dataset.dev.v1.json',
      '--plan', 'bench/fixtures/holdout.plan.v1.json',
      '--report', r1, '--report', r2,
      '--json',
    ], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    assert.equal(res.status, 2, `${tool} must reject duplicate --report`);
    assert.equal(fs.existsSync(r1), false);
    assert.equal(fs.existsSync(r2), false);
  }
});

test('P54-11h: default formal check remains pending/exit 4 with fixed identity fields', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

// ---------------------------------------------------------------- P54-12: physical reassembly identity alignment
// 仅协议夹具（全部内联、离线、合成）：
//   · 多对象 holdout 的 objectId/familyId 对齐必须是联合绑定，不再允许「familyId OR objectId」单独命中；
//   · 矛盾 identity（同一记录的两个标识分别指向不同 holdout 对象）与共享 family 的单条覆盖都失败关闭；
//   · 合法的逐对象单记录 / 多记录对齐保持不变（status passed / pending 语义不动）。

const twoObjectDs = (familyIds = ['fam-1', 'fam-2']) => {
  const base = dsFixture().objects[0];
  return {
    ...dsFixture(),
    id: 'ds-p54-12',
    objects: [
      { ...base, objectId: 'obj-1', familyId: familyIds[0] },
      { ...base, objectId: 'obj-2', familyId: familyIds[1], photos: [{ ...base.photos[0], id: 'p2', file: 'p2.png', sha256: HEX_B }] },
    ],
  };
};

const twoObjectPlan = (ds) => {
  const byFamily = new Map();
  for (const o of ds.objects) {
    if (!byFamily.has(o.familyId)) byFamily.set(o.familyId, []);
    byFamily.get(o.familyId).push(o.objectId);
  }
  return {
    schema: HOLDOUT_PLAN_SCHEMA, id: 'pl-p54-12', status: 'collected',
    families: [...byFamily.entries()].map(([familyId, plannedObjectIds]) => ({
      familyId, plannedObjectIds, plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom',
      sealedBy: 'unit-test', sealedAt: '2026-12-20T00:00:00Z',
    })),
  };
};

const twoObjectHoldout = (ds, pl) => ({
  schema: 'brickkit-holdout-report/1', verdict: 'blind-test-passed', runId: 'p54-12-run-1',
  dataset: { id: ds.id, path: 'ds.json', digest: sha256JsonOf(ds) },
  plan: { id: pl.id, path: 'pl.json', status: pl.status, digest: sha256JsonOf(pl) },
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC }, rubricDigest: sha256JsonOf(RUBRIC),
  readiness: { state: 'collected', verdict: 'holdout-ready', holdoutObjects: ds.objects.length, holdoutObjectIds: ds.objects.map((o) => o.objectId), reasons: [] },
  predictions: ds.objects.map((o) => ({ objectId: o.objectId, declared: 'pred.brick.json', path: 'pred.brick.json', digest: HEX_A, source: 'pred' })),
  results: ds.objects.map((o) => ({
    objectId: o.objectId, familyId: o.familyId,
    prediction: { objectId: o.objectId, declared: 'pred.brick.json', path: 'pred.brick.json', digest: HEX_A, source: 'pred' },
    ok: true, reasons: [], partF1: 0.95, scale: { ok: true }, diff: { score: 0.88, structuralGate: { passed: true } },
  })),
});

const twoObjectLedger = (report, ds, pl) => ({
  ...ledgerFixture(report, ds, pl),
  familyIds: [...new Set(ds.objects.map((o) => o.familyId))],
  objectIds: ds.objects.map((o) => o.objectId),
});

const physRecord = (id, objectId, familyId) => physFixture({ id, objectId, familyId });

const twoObjectInputs = (familyIds) => {
  const ds = twoObjectDs(familyIds);
  const pl = twoObjectPlan(ds);
  const hr = twoObjectHoldout(ds, pl);
  return { dataset: ds, plan: pl, holdoutReport: hr, ledger: [twoObjectLedger(hr, ds, pl)], benchReport: benchFixture() };
};

test('P54-12a: contradictory objectId/familyId record fails closed instead of aligning via OR', () => {
  const ds = dsFixture();
  const pl = planFixture();
  const hr = holdoutFixture(ds, pl);
  const base = { dataset: ds, plan: pl, holdoutReport: hr, ledger: [ledgerFixture(hr, ds, pl)], benchReport: benchFixture() };

  const valid = inspectFormalEvidence({ ...base, physicalReport: [physFixture()] });
  assert.equal(valid.gates['physical-reassembly-passed'].status, 'passed');

  // 同一 objectId 配上别的 familyId：旧 OR 规则会因 objectId 命中而放行；现在必须失败关闭。
  const conflict = inspectFormalEvidence({ ...base, physicalReport: [physFixture({ objectId: 'obj-1', familyId: 'fam-9' })] });
  assert.equal(conflict.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(conflict.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-identity-conflict'));
  assert.notEqual(conflict.verdict, 'release-ready');
});

test('P54-12b: shared-family holdout needs one record per object; a sibling record cannot cover the family', () => {
  const base = twoObjectInputs(['fam-shared', 'fam-shared']);
  const single = inspectFormalEvidence({ ...base, physicalReport: [physRecord('p54-12-1', 'obj-1', 'fam-shared')] });
  assert.equal(single.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(single.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-objects-missing'));

  const perObject = inspectFormalEvidence({ ...base, physicalReport: [
    physRecord('p54-12-1', 'obj-1', 'fam-shared'),
    physRecord('p54-12-2', 'obj-2', 'fam-shared'),
  ] });
  assert.equal(perObject.gates['physical-reassembly-passed'].status, 'passed');
});

test('P54-12c: cross-object family match fails closed, whole-set coverage with an identity conflict fails closed, valid pairs pass', () => {
  const base = twoObjectInputs();

  // obj-2 配上 obj-1 的 family：两个标识分别命中了不同 holdout 对象 → 冲突，且 obj-2 未被覆盖。
  const cross = inspectFormalEvidence({ ...base, physicalReport: [
    physRecord('p54-12-1', 'obj-1', 'fam-1'),
    physRecord('p54-12-2', 'obj-2', 'fam-1'),
  ] });
  assert.equal(cross.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(cross.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-identity-conflict'));
  assert.ok(cross.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-objects-missing'));

  // 有效覆盖之外多一条矛盾记录：不能因覆盖已齐就放行。
  const extraConflict = inspectFormalEvidence({ ...base, physicalReport: [
    physRecord('p54-12-1', 'obj-1', 'fam-1'),
    physRecord('p54-12-2', 'obj-2', 'fam-2'),
    physRecord('p54-12-x', 'obj-1', 'fam-2'),
  ] });
  assert.equal(extraConflict.gates['physical-reassembly-passed'].status, 'failed');
  assert.ok(extraConflict.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-identity-conflict'));

  // 合法的逐对象 (objectId, familyId) 对齐保持通过。
  const valid = inspectFormalEvidence({ ...base, physicalReport: [
    physRecord('p54-12-1', 'obj-1', 'fam-1'),
    physRecord('p54-12-2', 'obj-2', 'fam-2'),
  ] });
  assert.equal(valid.gates['physical-reassembly-passed'].status, 'passed');
});

test('P54-12d: default formal check remains pending/exit 4 with identityAccepted:false and applied:0', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});
