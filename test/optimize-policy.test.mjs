// 优化策略（src/core/optimize/policy.js）与候选回执（src/core/optimize/receipt.js）的聚焦测试。
//
// 覆盖三类契约：
//   1) compareCandidate 的四档判定顺序与全部 decision 分支（含「整体涨但单视角跌」被拦、
//      cpu-only / 评估异常不进收敛统计、结构 code 增加算退化）；
//   2) measureScoreNoise 的样本标准差与 3σ 建议值（已知数组逐位断言）；
//   3) decideStop 的每个 reason（含判定顺序）与回执校验的硬语义（没提交不算接受）。
// 全部是纯函数，不渲染、不读盘。
import test from 'node:test';
import assert from 'node:assert/strict';

import { stableHash } from '../src/core/session-store.js';
import {
  DEFAULT_POLICY,
  DECISIONS,
  EVALUATION_SOURCES,
  OBJECTIVES,
  RECEIPT_SCHEMA,
  REQUIRED_RECEIPT_FIELDS,
  STOP_REASONS,
  buildCandidateReceipt,
  compareCandidate,
  decideStop,
  measureScoreNoise,
  validateCandidateReceipt,
} from '../src/core/optimize/index.js';

const near = (actual, expected, eps = 1e-9) => {
  assert.equal(typeof actual, 'number', `期望数字，实际 ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${actual} 与期望 ${expected} 相差超过 ${eps}`);
};

// ---------------------------------------------------------------- 评估结果夹具

const viewOf = (id, score, extra = {}) => ({ id, score, ...extra });

/**
 * 一侧评估结果。perView 缺省与 overall 同分（这样「只改 overall」不会误触发逐视角退化）。
 */
const side = ({ overall = 0.6, perView = null, errors = 0, structuralTotal = 10, codes = {}, source = 'render', error = null } = {}) => ({
  overall,
  perView: perView ?? [viewOf('front', overall), viewOf('back', overall)],
  structure: { errors, structuralTotal, codes },
  source,
  error,
});

const SAME_VIEWS = [viewOf('front', 0.6), viewOf('back', 0.6)];

// ---------------------------------------------------------------- compareCandidate

test('appearance：涨过阈值 → accepted / score-gain', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.62 }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'accepted');
  assert.deepEqual(res.codes, ['score-gain']);
  near(res.deltas.overall, 0.02, 1e-12);
  assert.deepEqual(res.deltas.perView.map((v) => v.id), ['front', 'back']);
  near(res.deltas.perView[0].delta, 0.02, 1e-12);
});

test('appearance：涨幅不足 → rejected / insufficient-gain', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.601 }),   // gain 0.001 < minScoreGain 0.003
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['insufficient-gain']);
  assert.match(res.reasons[0], /0\.001/);
  assert.match(res.reasons[0], /0\.003/);
});

test('单视角退化被拦：总分上涨但某视角跌超容差 → rejected / per-view-regression', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6, perView: [viewOf('front', 0.6), viewOf('back', 0.6)] }),
    candidate: side({ overall: 0.65, perView: [viewOf('front', 0.55), viewOf('back', 0.65)] }),
    policy: DEFAULT_POLICY,   // 容差 0.005
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['per-view-regression']);
  assert.match(res.reasons[0], /front/, 'reason 必须点名最差视角');
  near(res.deltas.perView[0].delta, -0.05, 1e-12);
});

test('逐视角容差可放宽：同一组数据把容差放到 0.06 → 回到总分判定', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6, perView: [viewOf('front', 0.6), viewOf('back', 0.6)] }),
    candidate: side({ overall: 0.65, perView: [viewOf('front', 0.55), viewOf('back', 0.65)] }),
    policy: { ...DEFAULT_POLICY, perViewRegressionTolerance: 0.06 },
  });
  assert.equal(res.decision, 'accepted');
  assert.deepEqual(res.codes, ['score-gain']);
});

test('视角结构门禁未通过 → rejected / per-view-gate-failed（reason 含视角 id）', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({
      overall: 0.7,
      perView: [
        viewOf('front', 0.7),
        viewOf('back', 0.7, { structuralGatePassed: false, failedReasons: ['silhouetteIoU 0.41 < 0.54'] }),
      ],
    }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['per-view-gate-failed']);
  assert.ok(res.reasons[0].includes('back'));
  assert.ok(res.reasons[0].includes('silhouetteIoU'));
});

test('基线有、候选缺失的视角 → rejected / per-view-missing', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6, perView: [viewOf('front', 0.6), viewOf('back', 0.6)] }),
    candidate: side({ overall: 0.7, perView: [viewOf('front', 0.7)] }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['per-view-missing']);
  assert.ok(res.reasons[0].includes('back'));
});

test('cpu-only 预筛结果 → inconclusive / cpu-only-not-formal', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.9, source: 'cpu-approx' }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'inconclusive', 'CPU 只预筛，不能正式采纳');
  assert.ok(res.codes.includes('cpu-only-not-formal'));
  assert.equal(res.deltas.overall !== null, true, '即使不采纳也要给出差值');
});

test('评估异常 → inconclusive / evaluation-error（不当低分）', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.1, error: 'render timeout' }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'inconclusive');
  assert.ok(res.codes.includes('evaluation-error'));
  assert.ok(res.reasons[0].includes('render timeout'));
});

test('分数缺失 / 证据降级 / 未知目标 → inconclusive', () => {
  const missingScore = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: null, perView: [viewOf('front', null), viewOf('back', null)] }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(missingScore.decision, 'inconclusive');
  assert.deepEqual(missingScore.codes, ['score-missing']);
  assert.equal(missingScore.deltas.overall, null);

  const degraded = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.7, perView: [viewOf('front', 0.7), viewOf('back', 0.7, { degraded: true })] }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(degraded.decision, 'inconclusive');
  assert.deepEqual(degraded.codes, ['evidence-degraded']);
  assert.ok(degraded.reasons[0].includes('back'));

  const unknown = compareCandidate({
    objective: 'color',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.7 }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(unknown.decision, 'inconclusive');
  assert.deepEqual(unknown.codes, ['unknown-objective']);
});

test('缺结构证据按「证据不足」处理，不当作通过', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: { overall: 0.6, perView: [viewOf('front', 0.6)], source: 'render', error: null },
    candidate: { overall: 0.9, perView: [viewOf('front', 0.9)], source: 'render', error: null },
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'inconclusive');
  assert.deepEqual(res.codes, ['structure-evidence-missing']);
  assert.match(res.reasons[0], /structure\.errors/);
});

test('结构 error 非零 → rejected / structural-errors', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.9, errors: 2 }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['structural-errors']);
});

test('结构 error 从零变正 → 同样按 structural-regression 拦（PRD 要求全零）', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6, structuralTotal: 0 }),
    candidate: side({ overall: 0.9, structuralTotal: 3 }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.ok(res.codes.includes('structural-regression'));
});

test('结构 code 计数增加（structuralTotal 不变）→ rejected / structural-regression', () => {
  const res = compareCandidate({
    objective: 'appearance',
    baseline: side({ overall: 0.6, codes: { 'seam-disconnected': 0 } }),
    candidate: side({ overall: 0.9, codes: { 'seam-disconnected': 2 } }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.ok(res.codes.includes('structural-regression'));
  assert.ok(res.reasons[0].includes('seam-disconnected'), 'reason 要点出新增的结构 code');
});

test('structure-repair：缺陷严格减少且外观在容差内 → accepted / defect-reduced', () => {
  const res = compareCandidate({
    objective: 'structure-repair',
    baseline: { ...side({ overall: 0.6, perView: SAME_VIEWS }), targetDefects: 4 },
    candidate: { ...side({ overall: 0.598, perView: SAME_VIEWS }), targetDefects: 1 },
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'accepted', '外观允许在噪声容差内持平');
  assert.deepEqual(res.codes, ['defect-reduced']);
});

test('structure-repair：缺陷减少但外观跌破容差 → rejected / appearance-outside-noise', () => {
  const res = compareCandidate({
    objective: 'structure-repair',
    baseline: { ...side({ overall: 0.6, perView: SAME_VIEWS }), targetDefects: 4 },
    candidate: { ...side({ overall: 0.5, perView: SAME_VIEWS }), targetDefects: 1 },
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['appearance-outside-noise']);
});

test('structure-repair：缺陷没减少 → rejected / no-defect-reduction', () => {
  const res = compareCandidate({
    objective: 'structure-repair',
    baseline: { ...side({ overall: 0.6, perView: SAME_VIEWS }), targetDefects: 4 },
    candidate: { ...side({ overall: 0.7, perView: SAME_VIEWS }), targetDefects: 4 },
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'rejected');
  assert.deepEqual(res.codes, ['no-defect-reduction']);
});

test('structure-repair：缺陷计数缺失 → inconclusive / defect-evidence-missing', () => {
  const res = compareCandidate({
    objective: 'structure-repair',
    baseline: side({ overall: 0.6 }),
    candidate: side({ overall: 0.7 }),
    policy: DEFAULT_POLICY,
  });
  assert.equal(res.decision, 'inconclusive');
  assert.deepEqual(res.codes, ['defect-evidence-missing']);
});

test('bom：误差减少 → accepted；未减少 → rejected；缺字段 → inconclusive', () => {
  const reduced = compareCandidate({
    objective: 'bom',
    baseline: { ...side({ overall: 0.6 }), bom: { partMismatch: 5 } },
    candidate: { ...side({ overall: 0.6 }), bom: { partMismatch: 2 } },
    policy: DEFAULT_POLICY,
  });
  assert.equal(reduced.decision, 'accepted');
  assert.deepEqual(reduced.codes, ['bom-error-reduced']);

  const flat = compareCandidate({
    objective: 'bom',
    baseline: { ...side({ overall: 0.6 }), bom: { partMismatch: 2 } },
    candidate: { ...side({ overall: 0.9 }), bom: { partMismatch: 2 } },
    policy: DEFAULT_POLICY,
  });
  assert.equal(flat.decision, 'rejected');
  assert.deepEqual(flat.codes, ['bom-error-not-reduced']);

  const missing = compareCandidate({
    objective: 'bom',
    baseline: side({ overall: 0.6 }),
    candidate: { ...side({ overall: 0.9 }), bom: { partMismatch: 1 } },
    policy: DEFAULT_POLICY,
  });
  assert.equal(missing.decision, 'inconclusive');
  assert.deepEqual(missing.codes, ['bom-evidence-missing']);
});

test('枚举与默认策略：objectives / decisions / sources 与 PRD 一致', () => {
  assert.deepEqual([...OBJECTIVES], ['appearance', 'structure-repair', 'bom']);
  assert.deepEqual([...DECISIONS], ['accepted', 'rejected', 'inconclusive']);
  assert.deepEqual([...EVALUATION_SOURCES], ['render', 'cpu-approx']);
  assert.equal(DEFAULT_POLICY.minScoreGain, 0.003);
  assert.equal(DEFAULT_POLICY.perViewRegressionTolerance, 0.005);
  assert.equal(DEFAULT_POLICY.maxRounds, 5);
  assert.equal(DEFAULT_POLICY.maxCandidatesPerRound, 8);
  assert.equal(DEFAULT_POLICY.patience, 2);
  assert.equal(DEFAULT_POLICY.noiseFloor, null);
  assert.equal(Object.isFrozen(DEFAULT_POLICY), true);
});

// ---------------------------------------------------------------- measureScoreNoise

test('measureScoreNoise：已知数组的样本标准差与 3σ 建议值', () => {
  const res = measureScoreNoise([0.5, 0.52, 0.48, 0.51, 0.49]);
  assert.equal(res.n, 5);
  near(res.mean, 0.5);
  near(res.stdev, 0.015811388300841896);          // sqrt(1e-3 / 4)
  assert.equal(res.max, 0.52);
  assert.equal(res.p95, 0.52, '最近秩法：rank=ceil(4.75)=5 → 最大值');
  near(res.suggestedMinScoreGain, 0.047434);      // r6(max(0.003, 3σ))
  near(res.suggestedPerViewTolerance, 0.047434);
  assert.equal(res.usable, true);
});

test('measureScoreNoise：抖动小于 PRD 起点时回落到默认阈值', () => {
  const res = measureScoreNoise([0.5, 0.5002]);
  near(res.stdev, 0.0001414213562373095);
  assert.equal(res.suggestedMinScoreGain, DEFAULT_POLICY.minScoreGain);
  assert.equal(res.suggestedPerViewTolerance, DEFAULT_POLICY.perViewRegressionTolerance);
  assert.equal(res.usable, true);
});

test('measureScoreNoise：非有限值被过滤，n<2 时 usable=false 且建议值为 null', () => {
  const filtered = measureScoreNoise([0.5, NaN, Infinity, 0.5, -Infinity, null, 'x', undefined]);
  assert.equal(filtered.n, 2);
  assert.equal(filtered.usable, true);
  near(filtered.stdev, 0);
  assert.equal(filtered.suggestedMinScoreGain, DEFAULT_POLICY.minScoreGain);

  const one = measureScoreNoise([0.7]);
  assert.equal(one.n, 1);
  assert.equal(one.mean, 0.7);
  assert.equal(one.max, 0.7);
  assert.equal(one.p95, 0.7);
  assert.equal(one.stdev, null);
  assert.equal(one.suggestedMinScoreGain, null);
  assert.equal(one.suggestedPerViewTolerance, null);
  assert.equal(one.usable, false);

  const none = measureScoreNoise([]);
  assert.deepEqual(none, {
    n: 0, mean: null, stdev: null, max: null, p95: null,
    suggestedMinScoreGain: null, suggestedPerViewTolerance: null, usable: false,
  });
  assert.equal(measureScoreNoise().n, 0, '缺参不抛错');
  assert.equal(measureScoreNoise('nonsense').n, 0);
});

test('measureScoreNoise：p95 用最近秩法（n=10 取第 10 小）', () => {
  const samples = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const res = measureScoreNoise(samples);
  // ceil(0.95 * 10) = 10 → 第 10 个（1 起）= 9
  assert.equal(res.p95, 9);
  assert.equal(res.max, 9);
});

// ---------------------------------------------------------------- decideStop

const stopState = (patch = {}) => ({
  rounds: 1,
  maxRounds: 5,
  candidates: 3,
  maxCandidatesPerRound: 8,
  consecutiveRejections: 0,
  patience: 2,
  elapsedMs: 1000,
  maxElapsedMs: 600000,
  finalRenderCalls: 2,
  maxFinalRenderCalls: 40,
  cancelled: false,
  interrupted: false,
  failed: false,
  candidateAvailable: true,
  duplicateOnly: false,
  missingEvidence: false,
  unsupportedStructure: false,
  pendingImprovement: false,
  ...patch,
});

test('decideStop：每个 reason 各命中一次，且都是 STOP_REASONS 里的合法值', () => {
  const cases = [
    [{ cancelled: true }, 'cancelled'],
    [{ interrupted: true }, 'interrupted'],
    [{ failed: true }, 'failed'],
    [{ missingEvidence: true }, 'missing-evidence'],
    [{ unsupportedStructure: true }, 'unsupported-structure'],
    [{ rounds: 5 }, 'budget-exhausted'],
    [{ elapsedMs: 600000 }, 'budget-exhausted'],
    [{ finalRenderCalls: 40 }, 'budget-exhausted'],
    [{ duplicateOnly: true }, 'duplicate-candidate'],
    [{ candidateAvailable: false }, 'no-improving-candidate'],
    [{ candidateAvailable: false, consecutiveRejections: 2 }, 'converged'],
    [{ consecutiveRejections: 2 }, 'converged'],
  ];
  for (const [patch, reason] of cases) {
    const res = decideStop(stopState(patch));
    assert.equal(res.stop, true, `${reason} 应该停止`);
    assert.equal(res.reason, reason);
    assert.ok(STOP_REASONS.includes(res.reason));
    assert.match(res.detail, /[\u4e00-\u9fa5]/, 'detail 必须是中文说明');
  }
});

test('decideStop：判定顺序固定（取消 > 失败 > 证据 > 预算 > 去重 > 候选）', () => {
  assert.equal(decideStop(stopState({ cancelled: true, failed: true, rounds: 9 })).reason, 'cancelled');
  assert.equal(decideStop(stopState({ interrupted: true, failed: true })).reason, 'interrupted');
  assert.equal(decideStop(stopState({ failed: true, missingEvidence: true })).reason, 'failed');
  assert.equal(decideStop(stopState({ missingEvidence: true, unsupportedStructure: true })).reason, 'missing-evidence');
  assert.equal(decideStop(stopState({ unsupportedStructure: true, rounds: 9 })).reason, 'unsupported-structure');
  assert.equal(decideStop(stopState({ rounds: 9, duplicateOnly: true })).reason, 'budget-exhausted');
  assert.equal(decideStop(stopState({ duplicateOnly: true, candidateAvailable: false })).reason, 'duplicate-candidate');
});

test('decideStop：预算 detail 带具体数字，缺省用 DEFAULT_POLICY', () => {
  const res = decideStop(stopState({ rounds: 5 }));
  assert.match(res.detail, /已跑 5 轮/);
  assert.match(res.detail, /maxRounds=5/);

  const defaults = decideStop({ rounds: 5 });
  assert.equal(defaults.reason, 'budget-exhausted', 'maxRounds 缺省取 DEFAULT_POLICY.maxRounds');

  const elapsed = decideStop(stopState({ elapsedMs: 900000, maxElapsedMs: 600000 }));
  assert.match(elapsed.detail, /900000ms/);

  const notYet = decideStop(stopState({ elapsedMs: 599999 }));
  assert.equal(notYet.stop, false, '未到预算不停止');
  // 未给时间预算时不因 elapsedMs 停止
  assert.equal(decideStop(stopState({ elapsedMs: 999999999, maxElapsedMs: undefined })).stop, false);
});

test('decideStop：还有未评估完的候选就不停止；未达条件也不停止', () => {
  assert.deepEqual(decideStop(stopState({ pendingImprovement: true })), { stop: false, reason: null, detail: null });
  assert.equal(decideStop(stopState({ consecutiveRejections: 2, pendingImprovement: true })).stop, false, 'pending 优先于 patience');
  const idle = decideStop(stopState());
  assert.equal(idle.stop, false);
  assert.equal(idle.reason, null);
  assert.equal(idle.detail, null);

  // 完全空状态 = 本轮没有候选可评估（candidateAvailable 视为 false），不是「抛错」
  const empty = decideStop();
  assert.equal(empty.reason, 'no-improving-candidate');
});

// ---------------------------------------------------------------- 候选回执

const receiptInput = () => ({
  candidateId: 'cand-1',
  objective: 'appearance',
  round: 2,
  attempt: 1,
  parentModelSha: 'a'.repeat(64),
  candidateModelSha: 'b'.repeat(64),
  inputDigest: 'c'.repeat(64),
  rule: 'R1',
  actionDigest: { kind: 'replace', from: '3001', to: '3020' },
  evidenceRefs: [{ kind: 'snapshot', digest: 'd'.repeat(64) }],
  inventoryBeforeDigest: 'e'.repeat(64),
  inventoryAfterDigest: 'f'.repeat(64),
  structureBefore: { errors: 0, structuralTotal: 10 },
  structureAfter: { errors: 0, structuralTotal: 10 },
  perViewBefore: [{ id: 'front', score: 0.6 }],
  perViewAfter: [{ id: 'front', score: 0.62 }],
  evaluationSource: 'render',
  decision: 'accepted',
  reasons: ['总分提升 0.02 ≥ minScoreGain=0.003'],
  codes: ['score-gain'],
  committedModelSha: 'b'.repeat(64),
  elapsedMs: 1234,
  error: null,
  createdAt: '2026-11-17T04:00:00.000Z',
});

test('回执：schema/protocol 由构建函数写入，actionDigest 由 action 对象现算，校验通过', () => {
  const receipt = buildCandidateReceipt(receiptInput());
  assert.equal(receipt.schema, RECEIPT_SCHEMA);
  assert.equal(receipt.protocol, 'brickkit-optimization/1');
  assert.equal(receipt.actionDigest, stableHash(receiptInput().actionDigest));
  assert.deepEqual(validateCandidateReceipt(receipt), { ok: true, missing: [], invalid: [] });

  // 现成字符串摘要优先；给 action 也能算；都给时用 actionDigest
  assert.equal(buildCandidateReceipt({ actionDigest: 'x'.repeat(64) }).actionDigest, 'x'.repeat(64));
  assert.equal(buildCandidateReceipt({ action: [{ kind: 'detach', part: 'p1' }] }).actionDigest,
    stableHash([{ kind: 'detach', part: 'p1' }]));
  assert.equal(buildCandidateReceipt({}).actionDigest, null);
});

test('回执：缺字段留 null / []，不抛错（null 不算 missing）', () => {
  const receipt = buildCandidateReceipt({});
  assert.deepEqual(validateCandidateReceipt(receipt).missing, [], '构建出的回执没有 undefined 字段');
  assert.equal(receipt.decision, null);
  assert.equal(receipt.error, null);
  assert.equal(receipt.createdAt, null);
  assert.deepEqual(receipt.reasons, []);
  assert.deepEqual(receipt.codes, []);
  assert.deepEqual(receipt.evidenceRefs, []);
  assert.deepEqual(receipt.perViewBefore, []);
  assert.equal(receipt.elapsedMs, null);
  // decision/evaluationSource 为 null 属于「取值非法」，不是「字段缺失」
  const verdict = validateCandidateReceipt(receipt);
  assert.deepEqual(verdict.invalid, ['decision', 'evaluationSource']);
  assert.equal(verdict.ok, false);

  assert.equal(buildCandidateReceipt(null).schema, RECEIPT_SCHEMA);
});

test('回执：必填字段为 undefined 进 missing（null 不算 missing）', () => {
  const receipt = buildCandidateReceipt(receiptInput());
  delete receipt.candidateId;
  receipt.objective = null;   // 显式为空：不算缺失
  const verdict = validateCandidateReceipt(receipt);
  assert.deepEqual(verdict.missing, ['candidateId']);
  assert.equal(verdict.ok, false);

  assert.deepEqual(validateCandidateReceipt(null).missing, [...REQUIRED_RECEIPT_FIELDS]);
  assert.deepEqual(Object.keys(buildCandidateReceipt({})).sort(), [...REQUIRED_RECEIPT_FIELDS].sort(),
    '构建出的回执字段集必须与必填清单一致');
});

test('回执：accepted 但没真正提交 → invalid / accepted-without-commit', () => {
  const input = receiptInput();
  input.committedModelSha = input.parentModelSha;   // 提交的是父模型 = 没改
  const verdict = validateCandidateReceipt(buildCandidateReceipt(input));
  assert.ok(verdict.invalid.includes('accepted-without-commit'));
  assert.equal(verdict.ok, false);

  // 反例：提交 sha 与候选一致 → 通过
  assert.equal(validateCandidateReceipt(buildCandidateReceipt(receiptInput())).ok, true);
});

test('回执：accepted 但候选与父模型同 sha → invalid / accepted-without-change', () => {
  const input = receiptInput();
  input.candidateModelSha = input.parentModelSha;
  input.committedModelSha = input.parentModelSha;
  const verdict = validateCandidateReceipt(buildCandidateReceipt(input));
  assert.ok(verdict.invalid.includes('accepted-without-change'));
  assert.ok(!verdict.invalid.includes('accepted-without-commit'), '已提交就不该报 without-commit');
});

test('回执：decision / evaluationSource / reasons 取值非法', () => {
  const badDecision = buildCandidateReceipt({ ...receiptInput(), decision: 'maybe' });
  assert.ok(validateCandidateReceipt(badDecision).invalid.includes('decision'));

  const badSource = buildCandidateReceipt({ ...receiptInput(), evaluationSource: 'cpu' });
  assert.ok(validateCandidateReceipt(badSource).invalid.includes('evaluationSource'));
  assert.ok(validateCandidateReceipt(buildCandidateReceipt({ ...receiptInput(), evaluationSource: 'cpu-approx' }))
    .invalid.includes('evaluationSource') === false);

  const badReasons = buildCandidateReceipt({ ...receiptInput(), reasons: ['ok', 42] });
  assert.ok(validateCandidateReceipt(badReasons).invalid.includes('reasons'));
  const notArray = buildCandidateReceipt({ ...receiptInput(), reasons: 'single string' });
  assert.ok(validateCandidateReceipt(notArray).invalid.includes('reasons'), 'reasons 不是数组同样非法');
});

test('回执：rejected / inconclusive 不要求提交一致性', () => {
  const rejected = buildCandidateReceipt({
    ...receiptInput(), decision: 'rejected', committedModelSha: null, codes: ['insufficient-gain'],
  });
  assert.deepEqual(validateCandidateReceipt(rejected), { ok: true, missing: [], invalid: [] });

  const inconclusive = buildCandidateReceipt({ ...receiptInput(), decision: 'inconclusive', committedModelSha: null });
  assert.deepEqual(validateCandidateReceipt(inconclusive), { ok: true, missing: [], invalid: [] });
});
