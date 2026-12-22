// Phase 54 P54-15A：正式门合成标记嵌套 / 状态 fail-closed 加固专项回归。
//
// 全部离线、只使用内联夹具（不读任何真实 holdout、真值、原图、ledger 或 out/ 产物）。
// 夹具是协议形状的控制场景，不是 realEvidence。
//
// 钉死的语义（P54-14A 窄修复）：
//   1) 嵌套在 dataset.objects[] / photos / truth、plan.families[]、holdout results[] / evaluation /
//      rubric、复拼记录里的显式合成/构造标记一律 fail closed，带稳定 reason code
//      （dataset-synthetic / plan-synthetic / holdout-report-synthetic / physical-reassembly-synthetic /
//      bench-synthetic），不再出现「顶层干净就 formal-accepted」的洞。
//   2) 合法来源值 sourceType / plannedSourceType: "synthetic-render" 不是合成标记，干净输入仍走原判。
//   3) 独立门缺失时：直接组合器仍区分 blind-test-passed 与 formal-accepted（保留文档契约），
//      不把缺门包装成 formal-accepted。
//   4) 默认 pending：仓库默认结论仍是 pending / exit 4 / identityAccepted:false / applied:0。
//   5) 有界递归：极深嵌套或超大输入不崩、不逃逸出无界遍历。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateFormalReadiness, FORMAL_ACCEPTANCE_EXIT_CODES,
} from '../src/core/optimize/formal-acceptance.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { PHYSICAL_REASSEMBLY_SCHEMA } from '../src/core/physical-reassembly.js';
import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);
const RUBRIC = Object.freeze({
  minPartF1: 0.8, minDiffScore: 0.6, requireStructuralGate: true, scaleTolerance: 0.15,
  minVolumeRatio: 0.55, requireTruthModel: true, requireScaleAnchor: true,
});

// ---------------------------------------------------------------- 夹具（合成控制形状，非真实证据）

const photo = (id = 'p1', over = {}) => ({
  id, file: `bench/fixtures/synthetic-photos/${id}.png`, kind: 'exterior', azimuth: 0, elevation: 0, roll: 0,
  poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance', ...over,
});
const devObject = (over = {}) => ({
  objectId: 'dev-obj-1', familyId: 'dev-fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-03',
  split: 'dev', photos: [photo('p-dev', { sha256: 'c'.repeat(64) })],
  truth: { level: 'appearance-only', source: 'visual-only' }, ...over,
});
const holdoutObject = (over = {}) => ({
  objectId: 'hold-obj-1', familyId: 'hold-fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-03',
  split: 'holdout', photos: [photo('p-hold', { sha256: 'd'.repeat(64) })],
  truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
  expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 }, scaleReferenceNote: 'synthetic dims', ...over,
});
const dataset = (objects, over = {}) => ({ schema: DATASET_SCHEMA, id: 'dataset.p54-15a', createdAt: '2026-12-03', objects, ...over });
const familyOf = (o, over = {}) => ({
  familyId: o.familyId, plannedObjectIds: [o.objectId], plannedSourceType: 'synthetic-render',
  plannedTruthLevel: 'part-bom', sealedBy: 'sealer', sealedAt: '2026-12-03T00:00:00Z', ...over,
});
const collectedPlan = (objects, over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, id: 'plan.p54-15a', status: 'collected',
  families: objects.map((o) => familyOf(o)), ...over,
});
const declaredPlan = (over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, id: 'plan.p54-15a.declared', status: 'declared', families: [], ...over,
});
const blindReport = (over = {}) => ({
  schema: 'brickkit-holdout-report/1', verdict: 'blind-test-passed',
  evaluation: { diffEnabled: true, scope: 'full', missingGates: [] },
  rubric: { ...RUBRIC }, rubricDigest: HEX_A,
  readiness: { state: 'collected', verdict: 'holdout-ready', holdoutObjects: 1, holdoutObjectIds: ['hold-obj-1'], reasons: [] },
  predictions: [{ objectId: 'hold-obj-1', declared: 'preds/obj.brick.json', path: 'out/obj.brick.json', digest: HEX_A, source: 'pred' }],
  results: [{
    objectId: 'hold-obj-1', familyId: 'hold-fam-1',
    prediction: { objectId: 'hold-obj-1', declared: 'preds/obj.brick.json', path: 'out/obj.brick.json', digest: HEX_A, source: 'pred' },
    ok: true, reasons: [], partF1: 1, scale: { ok: true }, diff: { score: 0.95, structuralGate: { passed: true } },
  }],
  ...over,
});
const benchRunOk = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run', schemaVersion: '1.0', id: 'cottage.v1-run', runId: 'cottage.v1-run',
  manifest: { path: 'bench/manifests/cottage.v1.json', blob: HEX_B, id: 'cottage.v1', expectationDigest: HEX_A },
  runtime: { startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }, { name: 'diff', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] }, ...over,
});
const reassemblyPassedRecord = (over = {}) => ({
  schema: PHYSICAL_REASSEMBLY_SCHEMA, id: 'reassembly-obj-1-pass', objectId: 'hold-obj-1', familyId: 'hold-fam-1',
  modelDigest: HEX_A, bookletDigest: HEX_B, reassemblerAlias: 'tester-01',
  startedAt: '2026-12-15T10:00:00Z', finishedAt: '2026-12-15T11:30:00Z', result: 'passed',
  steps: [{ step: 1, label: 'foundation', checked: true, checkedAt: '2026-12-15T10:10:00Z' }],
  observations: 'all steps checked', createdAt: '2026-12-15T09:59:00Z', identityAccepted: false, applied: 0, ...over,
});
const collectedInputs = (over = {}) => {
  const objects = [holdoutObject(), devObject()];
  return {
    dataset: dataset(objects),
    plan: collectedPlan([holdoutObject()]),
    ledger: [],
    benchReports: [benchRunOk()],
    physicalReports: [reassemblyPassedRecord()],
    options: { holdoutReport: blindReport(), now: '2026-12-20T00:00:00Z' },
    ...over,
  };
};
const blockedCodes = (r) => [...new Set((r.blockedBy || []).map((b) => b.code))].sort();
const allReasons = (r) => (r.blockedBy || []).flatMap((b) => b.reasons || []);

// ---------------------------------------------------------------- A. 嵌套合成标记 fail closed

test('P54-15A-a: dataset.object 顶层 synthetic 标记 → dataset-synthetic；同份 plan 带标记 → 两个门都如实报告', () => {
  const fixed = collectedInputs();
  fixed.dataset = dataset([holdoutObject({ synthetic: true }), devObject()]);
  fixed.plan = collectedPlan([holdoutObject()], { families: [familyOf(holdoutObject(), { synthetic: true })] });
  const r = evaluateFormalReadiness(fixed);
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.ok(blockedCodes(r).includes('dataset-synthetic'), JSON.stringify(blockedCodes(r)));
  assert.ok(blockedCodes(r).includes('plan-synthetic'), JSON.stringify(blockedCodes(r)));
  assert.equal(r.gates.dataset.status, 'blocked');
  assert.equal(r.gates.plan.status, 'blocked');
  assert.deepEqual(r.gates.dataset.syntheticMarkers, ['objects[0]:synthetic']);
  assert.notEqual(r.verdict, 'formal-accepted');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

test('P54-15A-b: 嵌套在 dataset.objects[].photos[] / truth 里的显式标记同样 dataset-synthetic', () => {
  const withPhoto = collectedInputs();
  withPhoto.dataset = dataset([holdoutObject({ photos: [photo('p-hold', { sha256: 'd'.repeat(64), synthetic: true })] }), devObject()]);
  const rPhoto = evaluateFormalReadiness(withPhoto);
  assert.equal(rPhoto.verdict, 'holdout-blocked');
  assert.equal(rPhoto.exitCode, 1);
  assert.ok(blockedCodes(rPhoto).includes('dataset-synthetic'));

  const withTruth = collectedInputs();
  withTruth.dataset = dataset([holdoutObject({ truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json', fixture: true } }), devObject()]);
  const rTruth = evaluateFormalReadiness(withTruth);
  assert.equal(rTruth.verdict, 'holdout-blocked');
  assert.ok(blockedCodes(rTruth).includes('dataset-synthetic'));
  // 标记只看显式字段名/固定词，不回显自由文本值
  assert.equal(JSON.stringify(rTruth).includes('cottage.brick.json'), false);
});

test('P54-15A-c: plan.families[] 行里嵌套的 constructed/evidenceClass 标记 → plan-synthetic', () => {
  for (const familyPatch of [{ constructed: true }, { evidenceClass: 'constructed-fixture' }, { meta: { evidenceClass: 'protocol-fixture' } }]) {
    const fixed = collectedInputs();
    fixed.plan = collectedPlan([holdoutObject()], { families: [familyOf(holdoutObject(), familyPatch)] });
    const r = evaluateFormalReadiness(fixed);
    assert.equal(r.verdict, 'holdout-blocked', JSON.stringify(familyPatch));
    assert.equal(r.exitCode, 1);
    assert.ok(blockedCodes(r).includes('plan-synthetic'), JSON.stringify(blockedCodes(r)));
    assert.notEqual(r.verdict, 'formal-accepted');
  }
});

test('P54-15A-d: holdout results[] / evaluation / rubric 嵌套的显式标记 → holdout-report-synthetic', () => {
  const variants = [
    blindReport({ results: [{ ...blindReport().results[0], synthetic: true }] }),
    blindReport({ results: [{ ...blindReport().results[0], diff: { score: 0.95, structuralGate: { passed: true }, fixture: true } }] }),
    blindReport({ evaluation: { diffEnabled: true, scope: 'full', missingGates: [], evidenceClass: 'protocol-fixture' } }),
    blindReport({ rubric: { ...RUBRIC, synthetic: true } }),
  ];
  for (const report of variants) {
    const fixed = collectedInputs();
    fixed.options = { holdoutReport: report, now: '2026-12-20T00:00:00Z' };
    const r = evaluateFormalReadiness(fixed);
    assert.equal(r.verdict, 'holdout-blocked');
    assert.equal(r.exitCode, 1);
    assert.ok(blockedCodes(r).includes('holdout-blocked'));
    assert.ok(allReasons(r).includes('holdout-report-synthetic'), JSON.stringify(allReasons(r)));
    assert.notEqual(r.verdict, 'formal-accepted');
  }
});

test('P54-15A-e: bench stage / manifest 与复拼记录嵌套标记 → 对应门 blocked，不能 formal-accepted', () => {
  const benchBad = collectedInputs({ benchReports: [benchRunOk({ stages: [{ name: 'hash', kind: 'gate', status: 'passed', synthetic: true }] })] });
  const rb = evaluateFormalReadiness(benchBad);
  assert.equal(rb.gates['bench-passed'].status, 'blocked');
  assert.notEqual(rb.verdict, 'formal-accepted');
  assert.equal(rb.verdict, 'blind-test-passed');

  const physBad = collectedInputs({ physicalReports: [reassemblyPassedRecord({ synthetic: true })] });
  const rp = evaluateFormalReadiness(physBad);
  assert.equal(rp.gates['physical-reassembly-passed'].status, 'blocked');
  assert.ok(rp.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-synthetic'));
  assert.notEqual(rp.verdict, 'formal-accepted');
});

// ---------------------------------------------------------------- B. sourceType: synthetic-render 是合法来源值

test('P54-15A-f: sourceType / plannedSourceType 为 synthetic-render 的干净输入仍按原判，不被当合成标记', () => {
  const r = evaluateFormalReadiness(collectedInputs());
  assert.equal(r.verdict, 'formal-accepted');
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.blockedBy, []);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);

  // dataset 顶层带 named legacy 字段但 sourceType 合法 → 不是标记
  const noteOnly = collectedInputs();
  noteOnly.dataset = dataset([holdoutObject({ note: 'synthetic-render source is legitimate' }), devObject()]);
  const rn = evaluateFormalReadiness(noteOnly);
  assert.equal(rn.verdict, 'formal-accepted');
});

// ---------------------------------------------------------------- C. 缺独立门：区分 blind-test-passed 与 formal-accepted

test('P54-15A-g: bench 缺失 / physical 缺失时直接组合器给 blind-test-passed（非 formal-accepted），并列 missingGates', () => {
  const noBench = evaluateFormalReadiness(collectedInputs({ benchReports: [] }));
  assert.equal(noBench.verdict, 'blind-test-passed');
  assert.equal(noBench.exitCode, 0);
  assert.equal(noBench.exitCode, FORMAL_ACCEPTANCE_EXIT_CODES['blind-test-passed']);
  assert.ok(noBench.missingGates.includes('bench-passed'));
  assert.notEqual(noBench.verdict, 'formal-accepted');

  const noPhys = evaluateFormalReadiness(collectedInputs({ physicalReports: [] }));
  assert.equal(noPhys.verdict, 'blind-test-passed');
  assert.ok(noPhys.missingGates.includes('physical-reassembly-passed'));
  assert.notEqual(noPhys.verdict, 'formal-accepted');

  const neither = evaluateFormalReadiness(collectedInputs({ benchReports: [], physicalReports: [] }));
  assert.equal(neither.verdict, 'blind-test-passed');
  assert.ok(neither.missingGates.includes('bench-passed'));
  assert.ok(neither.missingGates.includes('physical-reassembly-passed'));
  assert.notEqual(neither.verdict, 'formal-accepted');
  assert.equal(neither.identityAccepted, false);
  assert.equal(neither.applied, 0);

  // 四个维度仍分列：blind-test-passed 门 passed ≠ formal-accepted
  assert.equal(noBench.gates['blind-test-passed'].status, 'passed');
  assert.equal(noBench.gates['bench-passed'].status, 'missing');
  assert.equal(noBench.gates['physical-reassembly-passed'].status, 'passed');
});

// ---------------------------------------------------------------- D. 默认 pending

test('P54-15A-h: 仓库默认 formal 结论仍 pending / exit 4 / identityAccepted:false / applied:0', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.ok(r.missingGates.includes('bench-passed'));
});

test('P54-15A-i: 空 declared plan + 干净 dev 形状 → holdout-not-collected exit 4（不是失败也不是通过）', () => {
  const r = evaluateFormalReadiness({
    dataset: dataset([devObject()]),
    plan: declaredPlan(),
    ledger: [],
    benchReports: [benchRunOk()],
    physicalReports: [],
  });
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

// ---------------------------------------------------------------- E. 有界递归 / 防御

test('P54-15A-j: 循环引用 / 极深嵌套 / 不可克隆对象不崩，判定仍 fail closed 或按已读字段走', () => {
  // 循环引用
  const cyclic = collectedInputs();
  cyclic.dataset.self = cyclic.dataset;
  assert.doesNotThrow(() => evaluateFormalReadiness(cyclic));

  // 极深嵌套（超过有界扫描上限）→ 不死循环、结果确定
  let deep = { synthetic: true };
  for (let i = 0; i < 64; i += 1) deep = { n: deep };
  const fixed = collectedInputs();
  fixed.dataset = dataset([holdoutObject({ extra: deep }), devObject()]);
  const a = evaluateFormalReadiness(fixed);
  const b = evaluateFormalReadiness(fixed);
  assert.equal(JSON.stringify(a), JSON.stringify(b), '同输入结果确定');

  // Map/Set 等不可读字段不崩
  const weird = collectedInputs();
  weird.benchReports = [new Map([['k', 'v']]), benchRunOk()];
  assert.doesNotThrow(() => evaluateFormalReadiness(weird));
});
