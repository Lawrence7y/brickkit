// Phase 54 P54-10: ledger and benchmark provenance boundary audit — focused regressions.
//
// 目的：钉死 P54-10 加入 formal-release-check 的两条来源边界（均无密钥、只读、fail closed）：
//   1) scored holdout 报告（blind-test-passed / partial-evaluation）必须有账可查：
//      报告 runId 必须在只读 ledger 里对应恰好一行 brickkit-holdout-run/1，且 verdict /
//      datasetDigest / planDigest / rubricDigest 与报告逐字一致；行内 datasetBlob / planBlob
//      必须能自算出对应 digest；报告声明的 dataset/plan digest 必须与本次实际读取的证据文件一致。
//   2) bench 报告通过内部自洽核对后，manifest.blob 还必须与仓库内 manifest 文件按生产者同算法
//      （sha1-git-blob-lf-v1）实时重算一致；文件缺失 / 非普通文件 / 漂移一律 fail closed。
//
// 边界（硬要求）：
//   · 全部证据都是本文件内联的合成/协议夹具（synthetic-shaped fixtures），只为形状对照，
//     不写任何真实 ledger / plan / dataset / out/ / 根目录散件；不读任何真值或原图；
//   · 不改变任何门槛、rubric、holdout 语义、append-only 语义；默认 formal 结论仍是 pending exit 4；
//   · 唯一读盘的真实文件是 bench/manifests/cottage.v1.json（只读，用于实时重算分支）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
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

// 与 tools/eval-holdout.mjs 的 sha256Of 同口径（对象按 JSON.stringify）；仅用于合成夹具内部自洽。
const sha256JsonOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

// ---- 合成夹具（形状对照，全部标注 synthetic/protocol 用途；不冒充真实证据）----

const datasetFixture = () => ({
  synthetic: false, // 形状夹具：不带 synthetic:true 只为走进既有的形状核对分支；本文件不把它当真实证据断言通过
  schema: DATASET_SCHEMA,
  id: 'ds-p54-provenance-fixture',
  createdAt: '2026-12-15',
  objects: [{
    objectId: 'obj-1', familyId: 'fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-15', split: 'holdout',
    photos: [{ id: 'p1', file: 'p1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance' }],
    truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
    expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    scaleReferenceNote: 'P54-10 synthetic protocol fixture only',
  }],
});

const planFixture = () => ({
  schema: HOLDOUT_PLAN_SCHEMA,
  id: 'plan-p54-provenance-fixture',
  status: 'collected',
  families: [{
    familyId: 'fam-1', plannedObjectIds: ['obj-1'], plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom',
    sealedBy: 'protocol-fixture-sealer', sealedAt: '2026-12-15T00:00:00Z',
  }],
});

const holdoutReportFixture = (over = {}) => ({
  schema: 'brickkit-holdout-report/1',
  verdict: 'blind-test-passed',
  runId: 'p54-provenance-run-1',
  dataset: { id: 'ds-p54-provenance-fixture', path: 'bench/fixtures/ds-fixture.json', digest: sha256JsonOf(datasetFixture()) },
  plan: { id: 'plan-p54-provenance-fixture', path: 'bench/fixtures/plan-fixture.json', status: 'collected', digest: sha256JsonOf(planFixture()) },
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC },
  rubricDigest: HEX_A,
  readiness: { state: 'collected', verdict: 'holdout-ready', holdoutObjects: 1, holdoutObjectIds: ['obj-1'], reasons: [] },
  predictions: [{ objectId: 'obj-1', declared: 'pred.brick.json', path: 'out/pred-fixture.brick.json', digest: HEX_A, source: 'pred' }],
  results: [{
    objectId: 'obj-1', familyId: 'fam-1',
    prediction: { objectId: 'obj-1', declared: 'pred.brick.json', path: 'out/pred-fixture.brick.json', digest: HEX_A, source: 'pred' },
    ok: true, reasons: [], partF1: 0.95, scale: { ok: true }, diff: { score: 0.88, structuralGate: { passed: true } },
  }],
  ...over,
});

const ledgerEntryFixture = (report, over = {}) => ({
  schema: 'brickkit-holdout-run/1',
  runId: report.runId,
  at: '2026-12-15T00:30:00.000Z',
  verdict: report.verdict,
  evaluation: report.evaluation,
  datasetId: report.dataset?.id ?? null,
  planId: report.plan?.id ?? null,
  datasetDigest: report.dataset?.digest ?? null,
  planDigest: report.plan?.digest ?? null,
  datasetBlob: datasetFixture(),
  planBlob: planFixture(),
  rubricDigest: report.rubricDigest,
  rubric: report.rubric,
  familyIds: ['fam-1'],
  objectIds: ['obj-1'],
  results: report.results,
  ...over,
});

// ---- A. 有分必有账（scored holdout 报告 ↔ 只读 ledger 绑定）----

test('P54-10: a scored holdout report with no ledger at all fails closed (holdout-ledger-required)', () => {
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: holdoutReportFixture(),
    // 故意不给 ledger：协议要求每次已完成评估都追加恰好一行账，有分无账即来源缺失。
  });
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-required'));
  assert.equal(r.verdict, 'release-blocked');
  assert.equal(r.exitCode, 1);
});

test('P54-10: a scored holdout report without runId fails closed (holdout-report-run-id-missing)', () => {
  const report = holdoutReportFixture({ runId: undefined });
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: report,
    ledger: [ledgerEntryFixture(report)],
  });
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('holdout-report-run-id-missing'));
  assert.equal(r.exitCode, 1);
});

test('P54-10: a scored holdout report whose runId has no ledger row fails closed (holdout-report-run-not-in-ledger)', () => {
  const report = holdoutReportFixture({ runId: 'p54-provenance-run-other' });
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: report,
    ledger: [ledgerEntryFixture(holdoutReportFixture())], // 账里只有另一个 runId
  });
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('holdout-report-run-not-in-ledger'));
});

test('P54-10: report and ledger row must agree on verdict and dataset/plan/rubric digests', () => {
  const report = holdoutReportFixture();
  const base = ledgerEntryFixture(report);
  const cases = [
    ['holdout-report-ledger-verdict-mismatch', { verdict: 'partial-evaluation' }],
    ['holdout-report-ledger-datasetDigest-mismatch', { datasetDigest: HEX_B }],
    ['holdout-report-ledger-planDigest-mismatch', { planDigest: HEX_B }],
    ['holdout-report-ledger-rubricDigest-mismatch', { rubricDigest: HEX_B }],
  ];
  for (const [code, over] of cases) {
    const r = inspectFormalEvidence({
      dataset: datasetFixture(),
      plan: planFixture(),
      holdoutReport: report,
      ledger: [{ ...base, ...over }],
    });
    assert.equal(r.gates['blind-test-passed'].status, 'failed', code);
    assert.ok(r.gates['blind-test-passed'].reasonCodes.includes(code), `${code}: ${JSON.stringify(r.gates['blind-test-passed'].reasonCodes)}`);
  }
});

test('P54-10: a ledger row whose snapshot blob does not reproduce its digest fails closed (holdout-ledger-digest-inconsistent)', () => {
  const report = holdoutReportFixture();
  const base = ledgerEntryFixture(report);
  // 手写行最常见内部矛盾：改了 blob 忘了改 digest。
  const tampered = { ...base, datasetBlob: { ...datasetFixture(), id: 'ds-tampered' } };
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: report,
    ledger: [tampered],
  });
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('holdout-ledger-digest-inconsistent'));
});

test('P54-10: report dataset/plan digests must match the evidence files read by this gate', () => {
  const report = holdoutReportFixture();
  const entry = ledgerEntryFixture(report);
  // 报告指着另一版 dataset（digest 对不上本次读取的证据文件）。
  const otherDataset = { ...datasetFixture(), id: 'ds-other-version' };
  const r = inspectFormalEvidence({
    dataset: otherDataset,
    plan: planFixture(),
    holdoutReport: report,
    ledger: [entry],
  });
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.gates['blind-test-passed'].reasonCodes.includes('holdout-report-dataset-digest-mismatch'));
  assert.ok(r.blockedBy.includes('holdout-report-dataset-digest-mismatch'));

  const report2 = holdoutReportFixture({ plan: { ...report.plan, digest: HEX_B } });
  const r2 = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: report2,
    ledger: [ledgerEntryFixture({ ...report, plan: { ...report.plan, digest: HEX_B } })],
  });
  assert.ok(r2.gates['blind-test-passed'].reasonCodes.includes('holdout-report-plan-digest-mismatch'));
});

test('P54-10: a fully consistent scored report + matching ledger row passes the provenance boundary', () => {
  const report = holdoutReportFixture();
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: planFixture(),
    holdoutReport: report,
    ledger: [ledgerEntryFixture(report)],
  });
  assert.equal(r.gates['blind-test-passed'].status, 'passed');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

test('P54-10: pending (holdout-not-collected) reports stay exempt from the ledger binding', () => {
  const pendingReport = holdoutReportFixture({
    verdict: 'holdout-not-collected',
    pendingReasons: ['holdout-plan-status-declared'],
    results: [],
  });
  const r = inspectFormalEvidence({
    dataset: datasetFixture(),
    plan: { ...planFixture(), status: 'declared' },
    holdoutReport: pendingReport,
    // 没有 ledger：pending 报告不携带分数，不需要账。
  });
  assert.notEqual(r.gates['blind-test-passed'].status, 'failed');
});

// ---- B. bench 报告 ↔ 当前 manifest 文件内容的实时绑定 ----

const benchFixture = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run',
  manifest: {
    path: 'bench/manifests/cottage.v1.json',
    blob: hashFile(ROOT, 'bench/manifests/cottage.v1.json').blob,
    id: 'cottage.v1',
    expectationDigest: HEX_A,
  },
  runtime: { startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }, { name: 'diff', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  ...over,
});

test('P54-10: a bench report whose manifest.blob matches the live manifest passes', () => {
  const r = inspectFormalEvidence({ benchReport: benchFixture() });
  assert.equal(r.gates['bench-passed'].status, 'passed',
    JSON.stringify(r.gates['bench-passed'].reasonCodes ?? []));
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
});

test('P54-10: a bench report with a drifted manifest.blob fails closed (bench-manifest-blob-drift)', () => {
  const drifted = benchFixture({ manifest: { ...benchFixture().manifest, blob: HEX_A.slice(0, 40) } });
  const r = inspectFormalEvidence({ benchReport: drifted });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.ok(r.gates['bench-passed'].reasonCodes.includes('bench-manifest-blob-drift'),
    JSON.stringify(r.gates['bench-passed'].reasonCodes ?? []));
});

test('P54-10: a bench report pointing at a missing manifest file fails closed (bench-manifest-file-missing)', () => {
  // 路径主干仍须叫 cottage.v1（否则先撞 P54-9c 的 id-path 自洽检查，轮不到实时重算）。
  const missing = benchFixture({ manifest: { ...benchFixture().manifest, path: 'bench/manifests/missing/cottage.v1.json' } });
  const r = inspectFormalEvidence({ benchReport: missing });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.ok(r.gates['bench-passed'].reasonCodes.includes('bench-manifest-file-missing'));
});

// ---- B2. P54-10 后续：manifest.path 必须是仓库相对路径（外部/绝对/逃逸路径在读盘前拒绝）----

test('P54-10: an absolute external manifest path is rejected before any file read (bench-manifest-path-invalid)', (t) => {
  // 临时外部目录里放一份「内容与仓库 manifest 不同、甚至无法解析」的文件：若检查器真的
  // 读了它，只会得到 drift/unreadable 类 code；拿到 path-invalid 即证明拒绝发生在读盘/哈希之前。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p54-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const external = path.join(dir, 'cottage.v1.json');
  fs.writeFileSync(external, 'this is not even JSON', 'utf8');

  const r = inspectFormalEvidence({
    benchReport: benchFixture({ manifest: { ...benchFixture().manifest, path: external } }),
  });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.ok(r.gates['bench-passed'].reasonCodes.includes('bench-manifest-path-invalid'),
    JSON.stringify(r.gates['bench-passed'].reasonCodes ?? []));
  for (const notExpected of ['bench-manifest-blob-drift', 'bench-manifest-file-missing', 'bench-manifest-unreadable', 'bench-manifest-not-file']) {
    assert.equal(r.gates['bench-passed'].reasonCodes.includes(notExpected), false,
      `不得在读盘后才发现问题：${notExpected}`);
  }
});

test('P54-10: a `..` traversal manifest path escaping the repo is rejected before hashing (bench-manifest-path-invalid)', () => {
  // ../ 逃逸路径解析后落在仓库外：必须在哈希之前拒绝（目标是仓库内不存在的文件，
  // 若先读盘会得到 file-missing 而不是 path-invalid）。
  const traversal = benchFixture({ manifest: { ...benchFixture().manifest, path: '../outside/cottage.v1.json' } });
  const r = inspectFormalEvidence({ benchReport: traversal });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.ok(r.gates['bench-passed'].reasonCodes.includes('bench-manifest-path-invalid'),
    JSON.stringify(r.gates['bench-passed'].reasonCodes ?? []));
  assert.equal(r.gates['bench-passed'].reasonCodes.includes('bench-manifest-file-missing'), false);

  // 混合分隔符的嵌套逃逸同样拒绝。
  const nested = benchFixture({ manifest: { ...benchFixture().manifest, path: 'bench/manifests/../../secrets/cottage.v1.json' } });
  const r2 = inspectFormalEvidence({ benchReport: nested });
  assert.ok(r2.gates['bench-passed'].reasonCodes.includes('bench-manifest-path-invalid'));
});

test('P54-10: a repository-relative manifest path still passes the live check after the path boundary', () => {
  // 回归：路径边界不误伤生产者的仓库相对路径。
  const r = inspectFormalEvidence({ benchReport: benchFixture() });
  assert.equal(r.gates['bench-passed'].status, 'passed',
    JSON.stringify(r.gates['bench-passed'].reasonCodes ?? []));
});

// ---- C. 默认结论与身份字段不变 ----

test('P54-10: default formal result remains pending/exit 4 with identityAccepted:false and applied:0', () => {
  const d = inspectFormalEvidence();
  assert.equal(d.verdict, 'pending');
  assert.equal(d.exitCode, 4);
  assert.equal(d.identityAccepted, false);
  assert.equal(d.applied, 0);
  assert.equal(fs.existsSync(path.join(ROOT, 'out', 'p54-provenance.json')), false, '不产生任何 out/ 文件');
});
