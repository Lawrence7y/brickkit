// Phase 53A：正式验收 readiness 组合器（src/core/optimize/formal-acceptance.js）专项回归。
//
// 本文件只测组合器本身：不读任何隔离真值、不写 ledger、不调用外部命令、不联网。
// 所有夹具都在内存里构造（与 test/phase40-holdout.test.mjs 同形的对象形状），
// 它们只是控制场景，不是 realEvidence。两类夹具刻意分开：
//   · blindReport() —— 带 synthetic / protocol-fixture 标记，验证「构造证据不能过正式门」；
//   · realShapedBlindReport() —— 不带标记的形状对照，仅用来验证「标记不在时怎么判」的代码路径
//     （formal-accepted / blind-test-passed 这些分支必须能被测到），它同样不是真实采集数据，
//     更不代表任何一次真实的 holdout 评估。
//
// 钉死的语义：
//   1) 当前仓库空 plan / declared → holdout-not-collected exit 4，不产分数、不读真值、不写 ledger；
//   2) 数据/泄漏/plan 自身不合法 → holdout-blocked exit 1；
//   3) 已采集但无报告 → pending exit 4；partial-evaluation 只能是 exit 3，永远不是 blind-test-passed；
//   4) benchmark 通过只算 bench-passed，与 blind-test-passed / physical-reassembly-passed 分列；
//   5) 只有所有独立门（bench + blind + physical）均 passed 才 formal-accepted (exit 0)；
//   6) 合成 / 构造夹具证据在正式门一律 blocked，不当 realEvidence；
//   7) 输入冻结（不改入参、处理循环/不可克隆对象）、输出脱敏（不回显路径/原值/真值 payload）、
//      恒为 identityAccepted:false / applied:0。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateFormalReadiness, FORMAL_ACCEPTANCE_FORMAT, FORMAL_ACCEPTANCE_EXIT, FORMAL_ACCEPTANCE_VERDICTS,
  FORMAL_ACCEPTANCE_EXIT_CODES, FORMAL_ACCEPTANCE_IDENTITY, HOLDOUT_GATES, redactText,
} from '../src/core/optimize/formal-acceptance.js';
import { DATASET_SCHEMA } from '../src/core/optimize/dataset.js';
import { HOLDOUT_PLAN_SCHEMA } from '../src/core/optimize/holdout.js';
import { PHYSICAL_REASSEMBLY_SCHEMA, summarizeReassembly } from '../src/core/physical-reassembly.js';

// ---------------------------------------------------------------- 夹具（合成，不是真实证据）

const NOW = '2026-12-20T00:00:00Z';
const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

const photo = (id = 'p1', over = {}) => ({
  id, file: `bench/fixtures/synthetic-photos/${id}.png`, kind: 'exterior', azimuth: 0, elevation: 0,
  roll: 0, poseSource: 'measured', sha256: HEX_A, maskReviewed: true, role: 'appearance', ...over,
});

const devObject = (over = {}) => ({
  objectId: 'dev-obj-1', familyId: 'dev-fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-03',
  split: 'dev', photos: [photo('p-dev', { sha256: 'c'.repeat(64) })], truth: { level: 'appearance-only', source: 'visual-only' }, ...over,
});

const holdoutObject = (over = {}) => ({
  objectId: 'hold-obj-1', familyId: 'hold-fam-1', sourceType: 'synthetic-render', capturedAt: '2026-12-03',
  split: 'holdout', photos: [photo('p-hold', { sha256: 'd'.repeat(64) })],
  truth: { level: 'part-bom', source: 'counted', modelPath: 'examples/cottage.brick.json' },
  expectedDims: { xStuds: 8, zStuds: 8, yPlates: 29 }, scaleReferenceNote: 'synthetic dims',
  ...over,
});

const dataset = (objects, over = {}) => ({ schema: DATASET_SCHEMA, id: 'dataset.synthetic.holdout', createdAt: '2026-12-03', objects, ...over });

const declaredPlan = (over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.synthetic.declared', status: 'declared', families: [], ...over,
});

const familyOf = (objectId, familyId) => ({
  familyId, plannedObjectIds: [objectId], plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom',
  sealedBy: 'synthetic-sealer', sealedAt: '2026-12-03T00:00:00Z',
});

const collectedPlan = (objects, over = {}) => ({
  schema: HOLDOUT_PLAN_SCHEMA, id: 'holdout.plan.synthetic.collected', status: 'collected',
  families: objects.map((o) => familyOf(o.objectId, o.familyId)), ...over,
});

const holdoutFixtureDataset = (objects = [holdoutObject(), devObject()]) => dataset(objects);
/** 采集方案只登记 holdout 对象（dev 对象不进 plan）。 */
const holdoutFixturePlan = (objects = [holdoutObject()]) => collectedPlan(objects.filter((o) => o.split === 'holdout'));

const RUBRIC = Object.freeze({
  minPartF1: 0.8, minDiffScore: 0.6, requireStructuralGate: true, scaleTolerance: 0.15,
  minVolumeRatio: 0.55, requireTruthModel: true, requireScaleAnchor: true,
});

/** 一份 eval-holdout 形状的 blind-test-passed 报告（协议夹具；用 synthetic 标记，只在显式显影的测试里用）。 */
const blindReport = (over = {}) => ({
  schema: 'brickkit-holdout-report/1', evidenceClass: 'protocol-fixture', synthetic: true,
  verdict: 'blind-test-passed',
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

/** 「真实」证据：不写任何 synthetic 标记，用来走 formal-accepted 全通过分支。
 *  注意：这只是形状对照（测试里的对象），不是真实采集到的数据——本测试不改任何真实 ledger / 采集包。 */
const realShapedBlindReport = (over = {}) => {
  const { evidenceClass, synthetic, ...rest } = blindReport(over);
  return {
    ...rest,
    ...over,
  };
};

const benchRunOk = (over = {}) => ({
  kind: 'brickkit-photo-benchmark-run', schemaVersion: '1.0', id: 'cottage.v1-20261208T113723Z', runId: 'cottage.v1-20261208T113723Z',
  manifest: { path: 'bench/manifests/cottage.v1.json', blob: HEX_B, id: 'cottage.v1', expectationDigest: HEX_A },
  runtime: { node: '22.22.2', platform: 'win32 x64', startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
  requested: { only: [], fast: false, record: false },
  stages: [{ name: 'hash', kind: 'gate', status: 'passed' }, { name: 'diff', kind: 'gate', status: 'passed' }],
  verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  ...over,
});

const reassemblyPassedRecord = (over = {}) => ({
  schema: PHYSICAL_REASSEMBLY_SCHEMA, id: 'reassembly-obj-1-pass', objectId: 'hold-obj-1', familyId: 'hold-fam-1',
  modelDigest: HEX_A, bookletDigest: HEX_B, reassemblerAlias: 'tester-01',
  startedAt: '2026-12-15T10:00:00Z', finishedAt: '2026-12-15T11:30:00Z', result: 'passed',
  steps: [{ step: 1, label: 'foundation', checked: true, checkedAt: '2026-12-15T10:10:00Z' }, { step: 2, label: 'walls', checked: true, checkedAt: '2026-12-15T10:50:00Z' }],
  observations: 'all steps checked', createdAt: '2026-12-15T09:59:00Z', identityAccepted: false, applied: 0,
  ...over,
});

const ledgerEntries = (...entries) => entries;

const collectedInputs = (over = {}) => {
  const objects = [holdoutObject(), devObject()];
  return {
    dataset: holdoutFixtureDataset(objects),
    plan: holdoutFixturePlan(objects),
    ledger: ledgerEntries(),
    benchReports: [benchRunOk()],
    physicalReports: [reassemblyPassedRecord()],
    options: { holdoutReport: realShapedBlindReport(), now: NOW },
    ...over,
  };
};

// ---------------------------------------------------------------- A. 默认 pending（当前仓库状态）

test('空 plan / declared：holdout-not-collected exit 4，无分数、无真值、无 ledger 写入', () => {
  const input = {
    dataset: dataset([devObject()]),
    plan: declaredPlan(),
    ledger: ledgerEntries(),
    benchReports: [benchRunOk()],
    physicalReports: [],
    options: { now: NOW },
  };
  const r = evaluateFormalReadiness(input);

  assert.equal(r.format, FORMAL_ACCEPTANCE_FORMAT);
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.equal(r.exitCode, 4);
  assert.equal(r.exitCode, FORMAL_ACCEPTANCE_EXIT.notCollected);
  assert.equal(FORMAL_ACCEPTANCE_EXIT_CODES[r.verdict], 4);
  assert.ok(FORMAL_ACCEPTANCE_VERDICTS.includes(r.verdict));

  // 门：holdout / blind 全部 pending，且明确列出所有缺失门
  assert.equal(r.gates.holdout.status, 'pending');
  assert.equal(r.gates['blind-test-passed'].status, 'pending');
  for (const gateName of ['holdout-collected', ...HOLDOUT_GATES]) {
    assert.ok(r.missingGates.includes(gateName), `missingGates 应含 ${gateName}`);
  }
  assert.ok(r.missingGates.includes('physical-reassembly-passed'));
  // plan 的原因码如实披露
  assert.ok(r.gates.holdout.reasons.includes('holdout-objects-empty'));
  assert.ok(r.gates.holdout.reasons.includes('holdout-plan-status-declared'));
  assert.equal(r.gates.plan.state, 'declared');
  assert.equal(r.gates.dataset.status, 'passed');

  // 不产分数 / 不读真值 / 不写 ledger
  assert.equal(r.facts.truthRead, false);
  assert.equal(r.facts.ledgerWrites, 0);
  assert.equal(r.facts.scoresProduced, false);
  assert.equal(r.facts.ledgerReadOnly, true);
  assert.equal(r.facts.notCollected, true);
  assert.equal(r.facts.holdoutState, 'declared');
  assert.ok(!('results' in r) || !Array.isArray(r.results), 'pending 不输出 results 数组');
  assert.equal(JSON.stringify(r).includes('partF1'), false, 'pending 报告不得出现 partF1 分数字段');
  assert.equal(JSON.stringify(r).includes('diffScore'), false, 'pending 报告不得出现 diffScore 分数字段');

  // 固定身份安全字段
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.equal(FORMAL_ACCEPTANCE_IDENTITY.identityAccepted, false);
  assert.equal(FORMAL_ACCEPTANCE_IDENTITY.applied, 0);
});

test('plan 缺失（absent）同样是 pending exit 4，不是通过也不是失败', () => {
  const r = evaluateFormalReadiness({ dataset: dataset([devObject()]), plan: null, ledger: [], benchReports: [], physicalReports: [] });
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.equal(r.exitCode, 4);
  assert.equal(r.gates.holdout.status, 'pending');
  assert.ok(r.missingGates.includes('holdout-collected'));
  assert.equal(r.gates.plan.state, 'absent');
});

test('已采集但没给 holdout 报告：pending exit 4，并且列出未评估的门', () => {
  const r = evaluateFormalReadiness(collectedInputs({ options: { now: NOW } }));
  assert.equal(r.exitCode, 4);
  assert.equal(r.verdict, 'holdout-not-collected');
  assert.ok(r.missingGates.includes('holdout-evaluated'));
  assert.ok(r.gates.holdout.reasons.includes('holdout-collected-without-report'));
  assert.equal(r.facts.scoresProduced, false);
  assert.equal(r.gates.plan.state, 'collected');
});

// ---------------------------------------------------------------- B. 阻断（数据/泄漏/plan 自身）

test('dataset 自身校验失败（非法 schema/空 photos）→ holdout-blocked exit 1', () => {
  const bad = dataset([devObject({ photos: [] })]);
  const r = evaluateFormalReadiness({ dataset: bad, plan: declaredPlan(), ledger: [], benchReports: [], physicalReports: [] });
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.equal(r.gates.dataset.status, 'blocked');
  assert.equal(r.gates.dataset.validation.ok, false);
  assert.ok(r.blockedBy.some((b) => b.code === 'dataset-blocked'));
  // 错误码可读，且脱敏：不出现路径、原值
  assert.ok(r.gates.dataset.errorCodes.includes('photos-empty'));
  assert.equal(JSON.stringify(r).includes('bench/fixtures/synthetic-photos'), false);
});

test('分组泄漏（同 familyId 跨 dev/holdout）→ holdout-blocked exit 1，泄漏码如实列出', () => {
  const leaked = dataset([
    devObject({ objectId: 'dev-obj-1', familyId: 'shared-fam', photos: [photo('p-dev', { sha256: 'e'.repeat(64) })] }),
    holdoutObject({ objectId: 'hold-obj-1', familyId: 'shared-fam' }),
  ]);
  const r = evaluateFormalReadiness({ dataset: leaked, plan: holdoutFixturePlan([holdoutObject({ objectId: 'hold-obj-1', familyId: 'shared-fam' })]), ledger: [], benchReports: [], physicalReports: [], options: { holdoutReport: realShapedBlindReport(), now: NOW } });
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.equal(r.gates.dataset.leakage.ok, false);
  assert.ok(r.gates.dataset.leakCodes.includes('family-split-leak'));
  assert.equal(r.facts.scoresProduced, false, '数据坏了的时候不出分');
});

test('plan 结构非法（bad schema / 缺 seal）→ holdout-blocked exit 1，原因码披露', () => {
  const badPlan = { ...collectedPlan([holdoutObject()]), schema: 'brickkit-holdout-plan/9', families: [{ familyId: 'hold-fam-1', plannedObjectIds: ['hold-obj-1'], plannedSourceType: 'synthetic-render', plannedTruthLevel: 'part-bom' }] };
  const r = evaluateFormalReadiness({ dataset: holdoutFixtureDataset(), plan: badPlan, ledger: [], benchReports: [], physicalReports: [] });
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.equal(r.gates.plan.status, 'blocked');
  assert.ok(r.gates.plan.errorCodes.includes('holdout-plan-schema-unsupported'));
  assert.ok(r.gates.plan.errorCodes.includes('holdout-plan-seal-missing'));
});

// ---------------------------------------------------------------- C. 已采集：partial / blind-passed

test('partial-evaluation（--no-diff）→ exit 3，绝不是 blind-test-passed，且列出缺失的 diff 门', () => {
  const partialReport = realShapedBlindReport({
    verdict: 'partial-evaluation',
    evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] },
    results: [{
      objectId: 'hold-obj-1', familyId: 'hold-fam-1',
      prediction: { objectId: 'hold-obj-1', declared: 'preds/obj.brick.json', path: 'out/obj.brick.json', digest: HEX_A, source: 'pred' },
      ok: true, reasons: [], partF1: 1, scale: { ok: true }, diff: { score: null, skipped: 'no-diff' },
    }],
  });
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: partialReport, now: NOW } }));
  assert.equal(r.verdict, 'partial-evaluation');
  assert.equal(r.exitCode, 3);
  assert.notEqual(r.verdict, 'blind-test-passed');
  assert.notEqual(r.exitCode, 0);
  assert.equal(r.gates['partial-evaluation'].status, 'reported');
  assert.equal(r.gates['blind-test-passed'].status, 'partial');
  assert.ok(r.missingGates.includes('diff'));
  assert.ok(r.missingGates.includes('structural'));
  // 结构断言：blind 门是 partial 而非 passed；holdout 层不许 scope 为 full / 不许整体判为通过。
  assert.notEqual(r.gates['blind-test-passed'].status, 'passed');
  assert.equal(r.gates.holdout.scope, 'partial');
  assert.equal(r.gates.holdout.diffEnabled, false);
  assert.deepEqual(r.gates.holdout.missingGates, ['diff']);
  assert.equal(r.gates.holdout.rubricStrict, true);
  assert.notEqual(r.verdict, 'formal-accepted');
});

test('已采集 + 完整四门达标 + bench/physical 全通过 → formal-accepted exit 0，但四结论仍分列', () => {
  const r = evaluateFormalReadiness(collectedInputs());
  assert.equal(r.verdict, 'formal-accepted');
  assert.equal(r.exitCode, 0);
  assert.equal(r.missingGates.length, 0);
  assert.equal(r.blockedBy.length, 0);
  assert.equal(r.gates['blind-test-passed'].status, 'passed');
  assert.equal(r.gates['bench-passed'].status, 'passed');
  assert.equal(r.gates['physical-reassembly-passed'].status, 'passed');
  assert.equal(r.gates['partial-evaluation'].status, 'none');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

test('blind-test-passed 单独存在（bench 缺失）→ 仍是 blind-test-passed exit 0，但 missingGates 点名 bench，不是 formal-accepted', () => {
  const r = evaluateFormalReadiness(collectedInputs({ benchReports: [] }));
  assert.equal(r.verdict, 'blind-test-passed');
  assert.equal(r.exitCode, 0);
  assert.ok(r.missingGates.includes('bench-passed'));
  assert.equal(r.gates['blind-test-passed'].status, 'passed');
  assert.equal(r.gates['bench-passed'].status, 'missing');
});

test('blind-test-passed 报告里 rubric 被放宽（minPartF1<0.8）→ blocked，不能当正式通过', () => {
  const report = realShapedBlindReport({ rubric: { ...RUBRIC, minPartF1: 0.5 } });
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: report, now: NOW } }));
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.ok(r.blockedBy[0].reasons.some((x) => /rubric|blind-test-passed/.test(x)));
});

test('报告声称 blind-test-passed 但结果是 --no-diff（scope partial）→ 不放行', () => {
  const report = realShapedBlindReport({
    evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] },
  });
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: report, now: NOW } }));
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.ok(r.blockedBy[0].reasons.includes('blind-test-passed-with-missing-gates'));
});

test('blind-test-failed → exit 1，blind 门 failed，给出脱敏对象原因码', () => {
  const report = realShapedBlindReport({
    verdict: 'blind-test-failed',
    results: [{
      objectId: 'hold-obj-1', familyId: 'hold-fam-1', ok: false, reasons: ['diffScore 0.42 < 0.6'], partF1: 0.9,
      scale: { ok: true }, diff: { score: 0.42, structuralGate: { passed: true } },
    }],
  });
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: report, now: NOW } }));
  assert.equal(r.verdict, 'blind-test-failed');
  assert.equal(r.exitCode, 1);
  assert.equal(r.gates['blind-test-passed'].status, 'failed');
  assert.ok(r.blockedBy[0].reasons.includes('blind-test-failed'));
  assert.ok(r.gates.holdout.results[0].reasonCodes.includes('object-failed'));
  assert.ok(r.gates.holdout.results[0].reasonCodes.includes('diff-gate-not-met'));
  // 逐行分数在正式门里不用于通过判定，也不把 reasons 的原文本全量回显（只保留码）
  assert.equal(JSON.stringify(r).includes('diffScore 0.42'), false);
});

test('holdout-already-consumed / holdout-invalid-plan / holdout-blocked → 均 blocked exit 1', () => {
  for (const verdict of ['holdout-already-consumed', 'holdout-invalid-plan', 'holdout-blocked']) {
    const report = realShapedBlindReport({ verdict, blockedBy: { code: verdict, reasons: ['family 已被消费：hold-fam-1'] } });
    const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: report, now: NOW } }));
    assert.equal(r.verdict, 'holdout-blocked', verdict);
    assert.equal(r.exitCode, 1, verdict);
    assert.ok(r.blockedBy[0].reasons.includes(verdict), verdict);
  }
});

// ---------------------------------------------------------------- D. 合成 / 构造夹具不充当 realEvidence

test('synthetic/protocol-fixture 的 blind 报告在正式门一律 blocked（不当 realEvidence）', () => {
  const fixture = blindReport(); // synthetic:true + evidenceClass protocol-fixture
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: fixture, now: NOW } }));
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  const blocker = r.blockedBy.find((b) => b.code === 'holdout-blocked');
  assert.ok(blocker, '应有 holdout-blocked 阻断项');
  assert.ok(blocker.reasons.includes('holdout-report-synthetic'));
  assert.equal(r.gates['blind-test-passed'].status, 'blocked');
  assert.ok(blocker.syntheticMarkers && blocker.syntheticMarkers.length > 0);
  // 不因 fixture 自己的 verdict=blind-test-passed 就放行
  assert.notEqual(r.verdict, 'formal-accepted');
  assert.notEqual(r.verdict, 'blind-test-passed');
});

test('runId 带 fixture/synthetic 字样同样识别为构造证据', () => {
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: realShapedBlindReport({ runId: 'phase53-fixture-run-1' }), now: NOW } }));
  assert.equal(r.verdict, 'holdout-blocked');
  assert.ok(r.blockedBy.find((b) => b.code === 'holdout-blocked'));
});

test('synthetic bench 报告 → bench 门 blocked；blinded 仍可通过，但整体不是 formal-accepted', () => {
  const r = evaluateFormalReadiness(collectedInputs({ benchReports: [{ ...benchRunOk(), synthetic: true }] }));
  assert.equal(r.gates['bench-passed'].status, 'blocked');
  assert.equal(r.verdict, 'blind-test-passed');
  assert.ok(r.missingGates.includes('bench-passed'));
});

test('synthetic 复拼记录 → physical 门 blocked，即便 result=passed', () => {
  const r = evaluateFormalReadiness(collectedInputs({ physicalReports: [reassemblyPassedRecord({ synthetic: true })] }));
  assert.equal(r.gates['physical-reassembly-passed'].status, 'blocked');
  assert.ok(r.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-synthetic'));
  assert.equal(r.verdict, 'blind-test-passed');
});

// ---------------------------------------------------------------- E. 四个结论分列

test('四个验收维度分开列：bench-passed / partial-evaluation / blind-test-passed / physical-reassembly-passed', () => {
  const r = evaluateFormalReadiness(collectedInputs());
  for (const key of ['bench-passed', 'partial-evaluation', 'blind-test-passed', 'physical-reassembly-passed']) {
    assert.ok(r.gates[key], `gates.${key} 必须存在`);
  }
  assert.equal(r.gates['bench-passed'].status, 'passed');
  assert.equal(r.gates['partial-evaluation'].status, 'none');
  assert.equal(r.gates['blind-test-passed'].status, 'passed');
  assert.equal(r.gates['physical-reassembly-passed'].status, 'passed');
  // bench 的声明范围：不证明盲测/尺度/物理
  assert.ok(r.gates['bench-passed'].doesNotVerify.some((s) => s.includes('盲测')));
  assert.ok(r.gates['bench-passed'].doesNotVerify.some((s) => s.includes('绝对尺度')));
});

test('bench 被降级（stage failed / 子集 run / 非 passed verdict）→ bench 门 blocked，missingGates 点名', () => {
  const basket = [
    benchRunOk({ stages: [{ name: 'diff', status: 'failed' }] }),
    benchRunOk({ requested: { only: ['hash'], fast: true, record: true } }),
    benchRunOk({ verdict: { ok: false, exitCode: 1, code: 'bench-failed', failures: ['x'] } }),
    benchRunOk({ manifest: null }),
  ];
  for (const bench of basket) {
    const r = evaluateFormalReadiness(collectedInputs({ benchReports: [bench] }));
    assert.equal(r.gates['bench-passed'].status, 'blocked');
    assert.ok(r.missingGates.includes('bench-passed'));
    assert.notEqual(r.verdict, 'formal-accepted');
  }
});

test('physical 门：无记录 = pending；in-progress / failed 记录 = pending 且逐项计数', () => {
  const none = evaluateFormalReadiness(collectedInputs({ physicalReports: [] }));
  assert.equal(none.gates['physical-reassembly-passed'].status, 'pending');
  assert.ok(none.missingGates.includes('physical-reassembly-passed'));
  assert.notEqual(none.verdict, 'formal-accepted');

  const inProgress = [reassemblyPassedRecord({
    result: 'in-progress', finishedAt: null, steps: [{ step: 1, label: 'foundation', checked: true }],
  })];
  const r = evaluateFormalReadiness(collectedInputs({ physicalReports: inProgress }));
  assert.equal(r.gates['physical-reassembly-passed'].status, 'pending');
  assert.equal(r.gates['physical-reassembly-passed'].byResult['in-progress'], 1);
  assert.ok(r.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-in-progress'));
  assert.notEqual(r.verdict, 'formal-accepted');
});

test('physical 门：记录结构非法（无逐步勾选 / 无时间 / 无签名）→ blocked，不放行', () => {
  const bad = reassemblyPassedRecord({ steps: [{ step: 1, label: 'foundation', checked: false }], reassemblerAlias: '' });
  const r = evaluateFormalReadiness(collectedInputs({ physicalReports: [bad] }));
  assert.equal(r.gates['physical-reassembly-passed'].status, 'blocked');
  assert.ok(r.gates['physical-reassembly-passed'].reasonCodes.includes('physical-reassembly-invalid'));
  assert.notEqual(r.verdict, 'formal-accepted');
});

test('physical 记录与 holdout 对象不对齐（objectId 不同）→ blocked，不算通过', () => {
  const r = evaluateFormalReadiness(collectedInputs({ physicalReports: [reassemblyPassedRecord({ objectId: 'other-obj', familyId: 'other-fam' })] }));
  assert.equal(r.gates['physical-reassembly-passed'].status, 'passed'); // 记录本身形态通过
  assert.equal(r.gates['physical-reassembly-passed'].alignment.status, 'blocked');
  assert.ok(r.gates['physical-reassembly-passed'].alignment.reasonCodes.includes('physical-reassembly-objects-missing'));
  assert.notEqual(r.verdict, 'formal-accepted');
  assert.ok(r.missingGates.includes('physical-reassembly-passed'));
});

// P54-12：对齐口径是 (objectId, familyId) 联合绑定；任一标识命中 holdout、另一标识矛盾 → fail closed。
test('P54-12：physical 记录与 holdout 标识矛盾（objectId 或 familyId 单独命中）→ alignment blocked + identity-conflict', () => {
  const conflicting = [
    reassemblyPassedRecord({ objectId: 'hold-obj-1', familyId: 'other-fam' }), // objectId 命中，familyId 矛盾
    reassemblyPassedRecord({ objectId: 'other-obj', familyId: 'hold-fam-1' }), // familyId 命中，objectId 矛盾
  ];
  for (const record of conflicting) {
    const r = evaluateFormalReadiness(collectedInputs({ physicalReports: [record] }));
    const gate = r.gates['physical-reassembly-passed'];
    assert.equal(gate.status, 'passed'); // 记录形态仍通过；对齐另判
    assert.equal(gate.alignment.status, 'blocked');
    assert.ok(gate.alignment.reasonCodes.includes('physical-reassembly-identity-conflict'));
    assert.equal(gate.identityConflicts.length, 1);
    assert.equal(gate.identityConflicts[0].objectId, record.objectId);
    assert.equal(gate.identityConflicts[0].familyId, record.familyId);
    assert.notEqual(r.verdict, 'formal-accepted');
    assert.ok(r.missingGates.includes('physical-reassembly-passed'));
  }

  // 联合命中的合法记录仍然对齐通过，且不产生冲突。
  const ok = evaluateFormalReadiness(collectedInputs({ physicalReports: [reassemblyPassedRecord()] }));
  assert.equal(ok.gates['physical-reassembly-passed'].alignment.status, 'matched');
  assert.deepEqual(ok.gates['physical-reassembly-passed'].identityConflicts, []);
});

test('physical passed 但 blind 未通过：alignment 标 unverifiable，不冒充对齐', () => {
  const r = evaluateFormalReadiness(collectedInputs({
    options: {
      holdoutReport: realShapedBlindReport({ verdict: 'partial-evaluation', evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] }, results: [{ objectId: 'hold-obj-1', familyId: 'hold-fam-1', prediction: { objectId: 'hold-obj-1', declared: 'x', path: 'out/obj.brick.json', digest: HEX_A, source: 'pred' }, ok: true, reasons: [], partF1: 1, scale: { ok: true }, diff: { score: null, skipped: 'no-diff' } }] }),
      now: NOW,
    },
  }));
  assert.equal(r.gates['physical-reassembly-passed'].alignment.status, 'unverifiable');
  assert.ok(r.gates['physical-reassembly-passed'].alignment.reasonCodes.includes('holdout-partial-only'));
  assert.equal(r.verdict, 'partial-evaluation');
});

// ---------------------------------------------------------------- F. 输入冻结 / 不可变 / 脱敏

test('输入冻结：入参不被修改、返回后仍可复算、循环/不可克隆对象不崩', () => {
  const input = collectedInputs();
  const before = JSON.stringify(input, (k, v) => (k === 'now' ? undefined : v));
  const r1 = evaluateFormalReadiness(input);
  const after = JSON.stringify(input, (k, v) => (k === 'now' ? undefined : v));
  assert.equal(after, before, '入参不得被改动');
  const r2 = evaluateFormalReadiness(input);
  assert.equal(JSON.stringify(r2), JSON.stringify(r1), '同输入两次结果一致（可复算）');

  const cyclic = collectedInputs();
  cyclic.options.extra = cyclic.options;
  cyclic.dataset.self = cyclic.dataset;
  assert.doesNotThrow(() => evaluateFormalReadiness(cyclic));
  assert.equal(evaluateFormalReadiness(cyclic).exitCode, 0);

  const weird = collectedInputs();
  weird.benchReports = [new Map([['k', 'v']]), benchRunOk()];
  assert.doesNotThrow(() => evaluateFormalReadiness(weird));
});

test('输入含 function/Date/Set 不会崩，判定仍按结构字段走', () => {
  const g = (v) => (v === undefined ? 'missing' : typeof v);
  assert.equal(g(undefined), 'missing'); // sanity
  const input = collectedInputs();
  input.options.when = new Date('2026-12-20T00:00:00Z');
  input.options.fn = () => 1;
  input.dataset.extra = new Set(['x']);
  assert.doesNotThrow(() => evaluateFormalReadiness(input));
  const r = evaluateFormalReadiness(input);
  assert.equal(r.exitCode, 0);
  assert.ok(Object.isFrozen(r), '顶层报告冻结');
});

test('脱敏：输出不含绝对路径、原图路径、真值 payload、自由文本原样；redactText 稳定', () => {
  const report = realShapedBlindReport({
    results: [{
      objectId: 'hold-obj-1', familyId: 'hold-fam-1', ok: false, reasons: ['pred-unreadable at C:\\Users\\x\\secret.brick.json'],
      partF1: 0.5, scale: { ok: false }, diff: { score: 0.1, structuralGate: { passed: false } },
      truth: { level: 'part-bom', parts: [{ part: '3001', color: 4 }] },
    }],
  });
  const r = evaluateFormalReadiness(collectedInputs({ options: { holdoutReport: report, now: NOW } }));
  const text = JSON.stringify(r);
  assert.equal(text.includes('C:\\\\Users'), false, '不得含绝对路径');
  assert.equal(text.includes('/Users/'), false);
  assert.equal(text.includes('secret.brick.json'), false, '不得含预测文件绝对路径');
  assert.equal(text.includes('bench/fixtures'), false, '不得含原图/夹具路径');
  assert.equal(text.includes('3001'), false, '不得含真值 parts payload');
  assert.equal(text.includes('"truth"'), false);
  // 类型报告：holdout 报告里出现 truth 字段名 → 记 blocked（只报类名，不回显值）
  assert.ok(r.blockedBy[0].reasons.includes('holdout-report-leaks-truth-fields'));
  assert.ok(r.gates.holdout.leakedFieldClasses.includes('<truth field>'));
});

test('redactText：抹掉类路径片段、超长截断、空白归一', () => {
  assert.equal(redactText('failed at /tmp/x/y.json'), 'failed at <redacted>');
  assert.equal(redactText('see C:\\a\\b\\c.brick.json'), 'see <redacted>');
  assert.equal(redactText('code: holdout-not-collected'), 'code: holdout-not-collected');
  assert.equal(redactText('a'.repeat(500)).length, 240);
  assert.equal(redactText('   '), null);
  assert.equal(redactText(null), null);
});

test('holdout-not-collected 报告里夹带分数 → blocked（不以 pending 名义泄漏分数）', () => {
  const leaky = { verdict: 'holdout-not-collected', results: [{ objectId: 'hold-obj-1', partF1: 0.9 }], pendingReasons: ['holdout-objects-empty'] };
  const r = evaluateFormalReadiness({ dataset: dataset([devObject()]), plan: declaredPlan(), ledger: [], benchReports: [], physicalReports: [], options: { holdoutReport: leaky, now: NOW } });
  assert.equal(r.verdict, 'holdout-blocked');
  assert.equal(r.exitCode, 1);
  assert.ok(r.gates.holdout.reasons.includes('holdout-not-collected-with-scores') || r.blockedBy.some((b) => b.reasons.includes('holdout-not-collected-with-scores')));
});

// ---------------------------------------------------------------- G. ledger 只读视图

test('ledger 只读视图：已消费 runId/family 被列出、损坏 ledger 被标 corrupt、不写也不回显整份快照', () => {
  const consumed = [{ schema: 'brickkit-holdout-run/1', runId: 'run-1', verdict: 'blind-test-failed', evaluation: { diffEnabled: true, scope: 'full', missingGates: [] }, familyIds: ['hold-fam-1'], objectIds: ['hold-obj-1'], datasetDigest: HEX_A, planDigest: HEX_B, datasetBlob: { schema: DATASET_SCHEMA, objects: [{ objectId: 'x', secret: 'truth-payload' }] }, planBlob: {} }];
  const r = evaluateFormalReadiness(collectedInputs({ ledger: consumed }));
  assert.equal(r.gates.ledger.readOnly, true);
  assert.equal(r.gates.ledger.entryCount, 1);
  assert.deepEqual(r.gates.ledger.latest[0].familyIds, ['hold-fam-1']);
  assert.equal(r.gates.ledger.latest[0].datasetDigestMatches, null, 'dataset 未给 digest 时匹配为 null（不猜）');
  assert.equal(JSON.stringify(r).includes('truth-payload'), false, 'ledger 快照内容不回显');
  assert.equal(r.facts.ledgerWrites, 0);

  const corrupt = { ok: false, entries: [], errors: [{ code: 'ledger-corrupt', msg: '第 1 行无法解析：C:\\x\\y' }] };
  const r2 = evaluateFormalReadiness(collectedInputs({ ledger: corrupt }));
  assert.equal(r2.gates.ledger.corrupt, true);
  assert.equal(r2.gates.ledger.status, 'blocked');
  assert.ok(r2.gates.ledger.issues.some((i) => i.code === 'ledger-corrupt'));
  assert.equal(JSON.stringify(r2).includes('C:\\\\x'), false);
});

// ---------------------------------------------------------------- H. 不与被测判定层重复实现

test('复用既有判定：未采集时 readiness.state/verdict 与 holdoutReadiness 逐字一致', async () => {
  const { holdoutReadiness } = await import('../src/core/optimize/holdout.js');
  const d = dataset([devObject()]);
  const p = declaredPlan();
  const direct = holdoutReadiness(d, p);
  const r = evaluateFormalReadiness({ dataset: d, plan: p, ledger: [], benchReports: [], physicalReports: [] });
  assert.equal(r.facts.holdoutState, direct.state);
  assert.equal(r.facts.holdoutVerdict, direct.verdict);
  assert.equal(r.gates.plan.state, direct.state);
  assert.deepEqual([...r.gates.holdout.reasons].sort(), [...new Set([...direct.reasons])].sort());
});

test('physical 目录汇总复用 summarizeReassembly：summary.readiness.state 与门一致', async () => {
  const passed = summarizeReassembly({ records: [reassemblyPassedRecord()], now: Date.parse('2026-12-20T00:00:00Z') });
  assert.equal(passed.readiness.state, 'passed');
  const r = evaluateFormalReadiness(collectedInputs({ physicalReports: [reassemblyPassedRecord()] }));
  assert.equal(r.gates['physical-reassembly-passed'].readinessState, passed.readiness.state);
  assert.equal(r.gates['physical-reassembly-passed'].passedCount, passed.passedCount);
});

test('所有返回的 verdict 均在枚举内，且 exitCode 与映射表一致', () => {
  const scenarios = [
    { dataset: dataset([devObject()]), plan: declaredPlan(), ledger: [], benchReports: [], physicalReports: [] },
    { dataset: dataset([devObject()]), plan: null, ledger: [], benchReports: [], physicalReports: [] },
    collectedInputs(),
    collectedInputs({ benchReports: [] }),
    collectedInputs({ options: { holdoutReport: realShapedBlindReport({ verdict: 'partial-evaluation', evaluation: { diffEnabled: false, scope: 'partial', missingGates: ['diff'] }, results: [] }), now: NOW } }),
  ];
  for (const input of scenarios) {
    const r = evaluateFormalReadiness(input);
    assert.ok(FORMAL_ACCEPTANCE_VERDICTS.includes(r.verdict), `未知 verdict ${r.verdict}`);
    assert.equal(r.exitCode, FORMAL_ACCEPTANCE_EXIT_CODES[r.verdict]);
    assert.equal(r.identityAccepted, false);
    assert.equal(r.applied, 0);
  }
});
