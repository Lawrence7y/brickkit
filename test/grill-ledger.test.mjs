// B7 单测：Grill-Me 账本 / 信息增益排序器 / user-confirmed 真值锁（M18-Core）。
//
// 三条必须钉死的性质：
//   1) 排序按「性价比」而不是「impact 大小」——高 impact 的 teardown 题必须让位给低成本的 text 题；
//   2) 纯函数落地：applyGrillAnswers 不得就地修改入参，确认项进 lockedFacts 且带 user-confirmed；
//   3) 真值锁：删除/改写/降级用户确认过的事实都必须报 grill-lock-violation（防换员与防大模型回滚）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  planGrillRound, applyGrillAnswers, enforceUserConfirmedLocks,
  GRILL_SCHEMA, GRILL_COSTS, GRILL_CATEGORIES, GRILL_DEFAULTS, GRILL_LOCK_VIOLATION,
} from '../src/core/grill/ledger.js';

const q = (id, cost, impact, extra = {}) => ({ id, cost, impact, category: 'anchor', prompt: `问题 ${id}`, ...extra });

test('[R-0] 契约常量：schema / 成本权重 / 类别 / 默认预算', () => {
  assert.equal(GRILL_SCHEMA, 'brickkit-grill/1');
  assert.deepEqual(GRILL_COSTS, { text: 1, choice: 1.5, photo: 3, video: 5, teardown: 8 });
  assert.deepEqual([...GRILL_CATEGORIES].sort(),
    ['ab-choice', 'anchor', 'capture-photo', 'capture-video', 'color-disambig', 'conflict', 'mask-disambig']);
  assert.deepEqual({ ...GRILL_DEFAULTS }, { maxQuestions: 3, maxRounds: 3 });
});

test('[R-1] planGrillRound：按 impact/costWeight 排序（高性价比优先，而非高 impact）', () => {
  const candidates = [
    q('teardown-1', 'teardown', 0.9),   // 0.9/8 = 0.1125
    q('photo-1', 'photo', 0.6),         // 0.6/3 = 0.2
    q('text-1', 'text', 0.35),          // 0.35/1 = 0.35
    q('choice-1', 'choice', 0.3),       // 0.3/1.5 = 0.2
  ];
  const plan = planGrillRound(candidates, { maxQuestions: 3 });
  assert.equal(plan.schema, GRILL_SCHEMA);
  assert.deepEqual(plan.questions.map((x) => x.id), ['text-1', 'choice-1', 'photo-1'],
    `排序错了：${plan.questions.map((x) => `${x.id}=${x.score}`)}`);
  assert.ok(Math.abs(plan.questions[0].score - 0.35) < 1e-6);
  assert.equal(plan.questions[0].costWeight, 1);
  assert.deepEqual(plan.deferred.map((x) => x.id), ['teardown-1'], '被预算截断的题必须进 deferred');
  assert.equal(plan.budget.used, 3);
  assert.equal(plan.budget.remaining, 0);
  assert.equal(plan.done, false);
});

test('[R-2] planGrillRound：同等性价比优先更低成本，再按 impact，最后按 id（确定性）', () => {
  // 0.6/3 = 0.2 与 0.3/1.5 = 0.2 同分
  const tie = planGrillRound([q('photo-x', 'photo', 0.6), q('choice-x', 'choice', 0.3)], { maxQuestions: 2 });
  assert.deepEqual(tie.questions.map((x) => x.id), ['choice-x', 'photo-x'], '同分时低成本优先');

  const sameCost = planGrillRound([q('b', 'text', 0.5), q('a', 'text', 0.5)], { maxQuestions: 2 });
  assert.deepEqual(sameCost.questions.map((x) => x.id), ['a', 'b'], '完全同分时按 id 排序，保证可复算');

  const byImpact = planGrillRound([q('low', 'text', 0.2), q('high', 'text', 0.8)], { maxQuestions: 2 });
  assert.deepEqual(byImpact.questions.map((x) => x.id), ['high', 'low']);
  assert.equal(byImpact.questions[0].rank, 1);
  assert.equal(byImpact.questions[1].rank, 2);
});

test('[R-3] planGrillRound：过滤已答/已跳过；跳过题不再追问', () => {
  const candidates = [q('q1', 'text', 0.9), q('q2', 'text', 0.5), q('q3', 'text', 0.1)];
  const plan = planGrillRound(candidates, { answeredIds: ['q1'], skippedIds: ['q2'] });
  assert.deepEqual(plan.questions.map((x) => x.id), ['q3']);
  assert.deepEqual(plan.filtered.answered, ['q1']);
  assert.deepEqual(plan.filtered.skipped, ['q2']);
  assert.equal(plan.done, false);

  const all = planGrillRound(candidates, { answeredIds: ['q1', 'q2', 'q3'] });
  assert.deepEqual(all.questions, []);
  assert.equal(all.done, true);
  assert.equal(all.reason, 'no-candidates');
});

test('[R-4] planGrillRound：预算截断与轮次上限', () => {
  const many = Array.from({ length: 10 }, (_, i) => q(`q${i}`, 'text', +(0.1 + i * 0.09).toFixed(2)));
  assert.equal(planGrillRound(many).questions.length, 3, '默认每轮 ≤3 题');
  assert.equal(planGrillRound(many, { maxQuestions: 1 }).questions.length, 1);
  assert.equal(planGrillRound(many, { maxQuestions: 1 }).budget.remaining, 0);

  const overRound = planGrillRound(many, { round: 4, maxRounds: 3 });
  assert.equal(overRound.done, true);
  assert.equal(overRound.reason, 'max-rounds-reached');
  assert.deepEqual(overRound.questions, []);
  assert.equal(overRound.round, 4);

  const lastRound = planGrillRound(many, { round: 3, maxRounds: 3 });
  assert.equal(lastRound.done, false, '第 3 轮（= maxRounds）仍可提问');
});

test('[R-5] planGrillRound：非法候选必须抛中文错误（不许静默跳过坏题）', () => {
  assert.throws(() => planGrillRound(null), /candidates 必须是数组/);
  assert.throws(() => planGrillRound([{ cost: 'text', impact: 0.5 }]), /缺少 id/);
  assert.throws(() => planGrillRound([q('x', 'telepathy', 0.5)]), /cost=.*非法/);
  assert.throws(() => planGrillRound([q('x', 'text', 1.5)]), /impact 必须是 0\.\.1/);
  assert.throws(() => planGrillRound([q('x', 'text', 'high')]), /impact 必须是 0\.\.1/);
  assert.throws(() => planGrillRound([q('x', 'text', 0.5, { category: 'nope' })]), /category=.*非法/);
  assert.throws(() => planGrillRound([q('x', 'text', 0.5)], { maxQuestions: 0 }), /maxQuestions 必须是/);
  assert.throws(() => planGrillRound([q('x', 'text', 0.5)], { round: 0 }), /round 必须是/);
  // 合法类别都能通过
  for (const category of GRILL_CATEGORIES) {
    assert.equal(planGrillRound([q('x', 'text', 0.5, { category })]).questions.length, 1);
  }
});

const obsSet = () => ({
  format: 'brickbuild-observations',
  version: '0.1',
  photos: [{ id: 'front_0' }, { id: 'left_270' }],
  inventory: [{ feature: '机翼', part: ['41769'], color: [4], count: [2, 2] }],
  decisions: [],
  grillCandidates: [
    { id: 'wing-side', category: 'ab-choice', cost: 'choice', impact: 0.7, partIds: ['wing_l'], options: [{ id: 'left', label: '左翼' }, { id: 'right', label: '右翼' }] },
    { id: 'nose-color', category: 'color-disambig', cost: 'photo', impact: 0.5, partIds: ['nose'] },
    { id: 'engine-count', category: 'conflict', cost: 'teardown', impact: 0.6, partIds: ['engine_a', 'engine_b'] },
  ],
});
const modelOf = () => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name: 'grill' },
  parts: [
    { id: 'wing_l', part: '41769', color: 4, at: [0, 0, 0], step: 1, status: 'uncertain' },
    { id: 'nose', part: '3023', color: 19, at: [2, 0, 0], step: 2, status: 'uncertain' },
    { id: 'engine_a', part: '3001', color: 15, at: [4, 0, 0], step: 3 },
    { id: 'engine_b', part: '3001', color: 15, at: [8, 0, 0], step: 3 },
  ],
});

test('[R-6] applyGrillAnswers：confirm/choose 写入 lockedFacts（authority=user-confirmed）并把零件标 confirmed', () => {
  const obs = obsSet();
  const model = modelOf();
  const before = JSON.stringify({ obs, model });
  const res = applyGrillAnswers(obs, model, [
    { id: 'wing-side', action: 'choose', optionId: 'left', lockedAt: '2026-11-19T00:00:00.000Z' },
    { id: 'nose-color', action: 'confirm', value: 19, key: 'nose.color', partIds: ['nose'], lockedAt: '2026-11-19T00:00:01.000Z' },
  ]);
  assert.equal(JSON.stringify({ obs, model }), before, '纯函数：入参不得被就地修改');

  assert.equal(res.observations.lockedFacts.length, 2);
  const wing = res.observations.lockedFacts.find((f) => f.key === 'wing-side');
  assert.equal(wing.authority, 'user-confirmed');
  assert.equal(wing.lockedAt, '2026-11-19T00:00:00.000Z');
  assert.deepEqual(wing.value, { id: 'left', value: '左翼' }, 'choose 必须解析成选项值');
  assert.equal(wing.source, 'wing-side');
  assert.equal(wing.category, 'ab-choice');

  const nose = res.observations.lockedFacts.find((f) => f.key === 'nose.color');
  assert.equal(nose.value, 19);
  assert.deepEqual(nose.partIds, ['nose']);

  const byId = new Map(res.model.parts.map((p) => [p.id, p]));
  assert.equal(byId.get('wing_l').status, 'confirmed');
  assert.equal(byId.get('nose').status, 'confirmed');
  assert.equal(byId.get('engine_a').status, undefined, '没被问到的零件不得被改状态');

  assert.equal(res.summary.applied, 2);
  assert.equal(res.summary.errors, 0);
  assert.equal(res.summary.confirmedParts, 2);
  assert.deepEqual(res.errors, []);
});

test('[R-7] applyGrillAnswers：skip 把关联零件标 inferred + user-skipped-grill，且不阻塞流程', () => {
  const res = applyGrillAnswers(obsSet(), modelOf(), [{ id: 'engine-count', action: 'skip', note: '盒子还没拆' }]);
  const byId = new Map(res.model.parts.map((p) => [p.id, p]));
  assert.equal(byId.get('engine_a').status, 'inferred');
  assert.equal(byId.get('engine_a').inferredReason, 'user-skipped-grill');
  assert.equal(byId.get('engine_b').status, 'inferred');
  assert.deepEqual(res.observations.lockedFacts, [], '跳过不得写进真值锁');
  assert.equal(res.observations.grillSkipped.length, 1);
  assert.equal(res.observations.grillSkipped[0].id, 'engine-count');
  assert.equal(res.observations.grillSkipped[0].note, '盒子还没拆');
  assert.equal(res.summary.skipped, 1);
  assert.equal(res.summary.inferredParts, 2);
  assert.deepEqual(res.errors, [], '跳过不是错误');
});

test('[R-8] applyGrillAnswers：跳过记录累积去重 + 同 key 再确认可覆盖（唯一允许改主的入口）', () => {
  const first = applyGrillAnswers(obsSet(), modelOf(), [
    { id: 'engine-count', action: 'skip' },
    { id: 'nose-color', action: 'confirm', key: 'nose.color', value: 19, partIds: ['nose'] },
  ]);
  const second = applyGrillAnswers(first.observations, first.model, [
    { id: 'engine-count', action: 'skip' },
    { id: 'nose-color', action: 'confirm', key: 'nose.color', value: 25, partIds: ['nose'] },
  ]);
  assert.equal(second.observations.grillSkipped.length, 1, '同一题重复跳过只记一次');
  const noseFacts = second.observations.lockedFacts.filter((f) => f.key === 'nose.color');
  assert.equal(noseFacts.length, 1, '同 key 确认必须覆盖而不是堆积');
  assert.equal(noseFacts[0].value, 25);
});

test('[R-9] applyGrillAnswers：非法回答只记 errors，不中断其余回答', () => {
  const res = applyGrillAnswers(obsSet(), modelOf(), [
    null,
    { action: 'confirm' },
    { id: 'x', action: 'telepathy' },
    { id: 'wing-side', action: 'choose' },
    { id: 'nose-color', action: 'confirm', value: 19, partIds: ['nose'] },
  ]);
  assert.equal(res.errors.length, 4, `应记 4 条错误，实际 ${JSON.stringify(res.errors)}`);
  assert.ok(res.errors.every((e) => e.code === 'invalid-answer'));
  assert.ok(res.errors.some((e) => /未知 action/.test(e.msg)));
  assert.ok(res.errors.some((e) => /choose 动作必须给出/.test(e.msg)));
  assert.equal(res.applied.length, 1, '合法的那条仍要落地');
  assert.equal(res.summary.applied, 1);
});

test('[R-10] enforceUserConfirmedLocks：值被改 → grill-lock-violation', () => {
  const prev = { lockedFacts: [{ key: 'nose.color', value: 19, authority: 'user-confirmed', lockedAt: '2026-11-19T00:00:00.000Z', source: 'nose-color' }] };
  const next = { lockedFacts: [{ key: 'nose.color', value: 15, authority: 'user-confirmed', lockedAt: '2026-11-19T00:00:00.000Z' }] };
  const res = enforceUserConfirmedLocks(next, prev);
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, GRILL_LOCK_VIOLATION);
  assert.equal(res.errors[0].key, 'nose.color');
  assert.equal(res.errors[0].expected, 19);
  assert.equal(res.errors[0].actual, 15);
  assert.match(res.errors[0].msg, /重新向用户确认/);
  assert.equal(res.stats.violations, 1);

  // 值没变（对象键序不同）不得误报
  const sameValue = enforceUserConfirmedLocks(
    { lockedFacts: [{ key: 'k', value: { a: 1, b: 2 }, authority: 'user-confirmed' }] },
    { lockedFacts: [{ key: 'k', value: { b: 2, a: 1 }, authority: 'user-confirmed' }] },
  );
  assert.equal(sameValue.ok, true, '键序不同不算改值');
});

test('[R-11] enforceUserConfirmedLocks：删除或降级 authority 都算推翻', () => {
  const prev = { lockedFacts: [
    { key: 'a', value: 1, authority: 'user-confirmed' },
    { key: 'b', value: 2, authority: 'user-confirmed' },
  ] };
  const deleted = enforceUserConfirmedLocks({ lockedFacts: [{ key: 'b', value: 2, authority: 'user-confirmed' }] }, prev);
  assert.equal(deleted.ok, false);
  assert.equal(deleted.errors[0].key, 'a');
  assert.match(deleted.errors[0].msg, /被删除/);

  const downgraded = enforceUserConfirmedLocks({ lockedFacts: [
    { key: 'a', value: 1, authority: 'inferred' },
    { key: 'b', value: 2, authority: 'user-confirmed' },
  ] }, prev);
  assert.equal(downgraded.ok, false);
  assert.equal(downgraded.errors[0].key, 'a');
  assert.match(downgraded.errors[0].msg, /被降级/);

  // 非 user-confirmed 的旧事实不受保护（只有用户确认的才锁）
  const unprotected = enforceUserConfirmedLocks({ lockedFacts: [] }, { lockedFacts: [{ key: 'c', value: 3, authority: 'inferred' }] });
  assert.equal(unprotected.ok, true);
  assert.equal(unprotected.stats.prevLocks, 0);
  assert.ok(unprotected.warnings.some((w) => w.code === 'grill-no-locks'));
});

test('[R-12] 端到端：规划 → 回答 → 落地 → 下一轮账本不被推翻', () => {
  const obs = obsSet();
  const model = modelOf();
  const plan = planGrillRound(obs.grillCandidates, { maxQuestions: 2, round: 1 });
  const answers = plan.questions.map((question, i) => (i === 0
    ? { id: question.id, action: 'confirm', value: 'ok', partIds: question.partIds }
    : { id: question.id, action: 'skip' }));
  const res = applyGrillAnswers(obs, model, answers);
  assert.equal(res.summary.errors, 0);

  // 下一轮：同一批候选，已答/已跳过的都不再出现
  const answeredIds = res.observations.lockedFacts.map((f) => f.source);
  const skippedIds = res.observations.grillSkipped.map((s) => s.id);
  const plan2 = planGrillRound(obs.grillCandidates, { round: 2, answeredIds, skippedIds });
  for (const question of plan2.questions) {
    assert.ok(!answeredIds.includes(question.id));
    assert.ok(!skippedIds.includes(question.id));
  }

  // 换员接手：新清单必须保住用户确认的事实
  const tampered = { ...res.observations, lockedFacts: res.observations.lockedFacts.map((f) => ({ ...f, value: 'rewritten' })) };
  const guard = enforceUserConfirmedLocks(tampered, res.observations);
  assert.equal(guard.ok, false, '改写用户确认的事实必须被拦住');
  assert.equal(guard.errors[0].code, GRILL_LOCK_VIOLATION);

  const clean = enforceUserConfirmedLocks(res.observations, res.observations);
  assert.equal(clean.ok, true);
});

test('[R-13] 入参校验：observations / answers 形状错误抛中文错误', () => {
  assert.throws(() => applyGrillAnswers(null, null, []), /observationsSet 必须是一个对象/);
  assert.throws(() => applyGrillAnswers(obsSet(), modelOf(), {}), /answers 必须是数组/);
  // model 可为 null：只更新 observations
  const res = applyGrillAnswers(obsSet(), null, [{ id: 'nose-color', action: 'confirm', value: 19 }]);
  assert.equal(res.model, null);
  assert.equal(res.observations.lockedFacts.length, 1);
});
