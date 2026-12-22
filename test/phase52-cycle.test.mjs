// Phase 52A：只读 session review cycle 状态机测试。
//
// 覆盖：事件白名单、单向合法/非法转移、eventId 幂等、版本键与跨版本确认阻断、
// 确认/拒绝需要用户事件+理由+候选 id、失败/中断/stale 可恢复但不自动重试、
// 时间不参与状态决策、输入冻结/不可变、确定性、脱敏与恒等不变量 (identityAccepted:false, applied:0)。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  REVIEW_CYCLE_SCHEMA,
  REVIEW_CYCLE_EVENTS,
  CYCLE_STATES,
  createReviewCycle,
  reduceReviewCycle,
  buildRecomputePlan,
  summarizeInterventions,
} from '../src/core/session-review-cycle.js';

const MODEL_A = 'a'.repeat(64);
const PHOTO_A = 'b'.repeat(64);
const V = Object.freeze({ modelSha: MODEL_A, photoHash: PHOTO_A });
const V_MODEL_B = Object.freeze({ modelSha: 'c'.repeat(64), photoHash: PHOTO_A });
const V_PHOTO_B = Object.freeze({ modelSha: MODEL_A, photoHash: 'd'.repeat(64) });
const clone = (v) => JSON.parse(JSON.stringify(v));

let seq = 0;
function ev(type, extra = {}, id = null) {
  seq += 1;
  return { eventId: id ?? `ev-${seq}`, type, version: V, ...extra };
}

/** 从 idle 顺序推进的驱动器；返回最终状态。 */
function drive(state, events) {
  let s = state;
  for (const e of events) {
    s = reduceReviewCycle(s, e);
    assert.equal(s.lastResult.ok, true, `事件 ${e.type} 应被接受：${JSON.stringify(s.lastResult)}`);
  }
  return s;
}

function toEvidenceReady() {
  let s = createReviewCycle({ version: V });
  s = drive(s, [ev('EVIDENCE_READY')]);
  assert.equal(s.status, 'evidence-ready');
  return s;
}

function toNeedsRetake() {
  return drive(toEvidenceReady(), [ev('RETAKE_REQUESTED')]);
}

function toRetakeQueued() {
  return drive(toNeedsRetake(), [ev('RETAKE_TASK_QUEUED', { taskId: 'task-000001' })]);
}

function toRetakeRegistered() {
  return drive(toRetakeQueued(), [ev('RETAKE_REGISTERED')]);
}

function toRecomputed() {
  return drive(toRetakeRegistered(), [
    ev('REVIEW_TASK_QUEUED', { taskId: 'task-000002' }),
    ev('REVIEW_COMPLETED'),
  ]);
}

const CANDIDATES = [
  { candidateId: 'cand-1', summary: 'photo row', rows: [{ slot: 'front', state: 'draft' }] },
  { candidateId: 'cand-2', summary: 'photo row 2', rows: [] },
];

function toNeedsConfirmation() {
  return drive(toRecomputed(), [
    ev('GLOBAL_TASK_QUEUED', { taskId: 'task-000003' }),
    ev('GLOBAL_COMPLETED', { candidates: clone(CANDIDATES) }),
  ]);
}

function toConfirmed() {
  return drive(toNeedsConfirmation(), [
    ev('USER_CONFIRMED', { by: 'user', reason: '人工核对实物后确认', candidateIds: ['cand-1'] }),
  ]);
}

function toRejected() {
  return drive(toNeedsConfirmation(), [
    ev('USER_REJECTED', { by: 'user', reason: '照片角度不足，需要补拍', candidateIds: ['cand-2'] }),
  ]);
}

function toFailed() {
  return drive(toRetakeQueued(), [
    ev('TASK_FAILED', { kind: 'retake', code: 'executor-error', message: '执行器抛错' }),
  ]);
}

function toInterrupted() {
  return drive(toRetakeQueued(), [
    ev('TASK_INTERRUPTED', { kind: 'retake', code: 'interrupted', message: '进程重启遗留' }),
  ]);
}

function assertInvariants(state) {
  assert.equal(state.identityAccepted, false);
  assert.equal(state.applied, 0);
}

// 缩略：状态机里所有「可接受事件」的完整集合。用于枚举交叉检验。
const POSITIVE_FLOW = [
  ['EVIDENCE_READY', {}],
  ['RETAKE_REQUESTED', {}],
  ['RETAKE_TASK_QUEUED', { taskId: 'task-000001' }],
  ['RETAKE_REGISTERED', {}],
  ['REVIEW_TASK_QUEUED', { taskId: 'task-000002' }],
  ['REVIEW_COMPLETED', {}],
  ['GLOBAL_TASK_QUEUED', { taskId: 'task-000003' }],
  ['GLOBAL_COMPLETED', { candidates: clone(CANDIDATES) }],
  ['USER_CONFIRMED', { by: 'user', reason: '人工确认', candidateIds: ['cand-1'] }],
];

// ---------------------------------------------------------------- 基础

test('P52A.01 初始状态：idle、版本键、恒等不变量、冻结与确定性', () => {
  const s = createReviewCycle({ version: clone(V) });
  assert.equal(s.schema, REVIEW_CYCLE_SCHEMA);
  assert.equal(s.status, 'idle');
  assert.deepEqual(s.version, { modelSha: MODEL_A, photoHash: PHOTO_A });
  assertInvariants(s);
  assert.equal(Object.isFrozen(s), true);
  assert.equal(Object.isFrozen(s.version), true);
  assert.equal(Object.isFrozen(s.flags), true);
  // 确定性：同输入两次结果深度相等
  assert.deepEqual(createReviewCycle({ version: clone(V) }), createReviewCycle({ version: clone(V) }));
  // 无版本也可以初始化为 idle
  const bare = createReviewCycle({});
  assert.equal(bare.status, 'idle');
  assert.equal(bare.version, null);
  // 非对象输入被拒绝
  assert.throws(() => createReviewCycle([]), /输入必须是普通 JSON 对象/);
  assert.throws(() => createReviewCycle('x'), /输入必须是普通 JSON 对象/);
  assert.throws(() => createReviewCycle({ version: { modelSha: MODEL_A } }), /\{ modelSha, photoHash \}/);
});

test('P52A.02 事件白名单：未知事件/缺 eventId/非法 eventId/非对象都拒绝且状态不变', () => {
  const s = toEvidenceReady();
  const before = JSON.stringify(s);
  for (const bad of [
    { eventId: 'x1', type: 'AUTO_APPROVE', version: V },
    { eventId: 'x2', type: 'UNKNOWN_EVENT' },
    { eventId: 'x3', type: '' },
    { type: 'RETAKE_REQUESTED', version: V },
    { eventId: '', type: 'RETAKE_REQUESTED', version: V },
    { eventId: 'bad id with space', type: 'RETAKE_REQUESTED', version: V },
    { eventId: '../etc/passwd', type: 'RETAKE_REQUESTED', version: V },
  ]) {
    const r = reduceReviewCycle(s, bad);
    assert.equal(r.lastResult.ok, false);
    assert.equal(r.lastResult.duplicate, false);
    assert.equal(r.status, 'evidence-ready');
    assert.equal(r.lastResult.eventId, null);
  }
  for (const nonObject of [null, undefined, 42, 'RETAKE_REQUESTED', [], [ev('RETAKE_REQUESTED')]]) {
    const r = reduceReviewCycle(s, nonObject);
    assert.equal(r.lastResult.ok, false);
    assert.equal(r.lastResult.code, 'invalid-event');
    assert.equal(r.status, 'evidence-ready');
  }
  assert.equal(JSON.stringify(s), before, '被拒绝的事件不能改动原状态');
  // 白名单恰好是合同里的 14 个事件
  assert.deepEqual([...REVIEW_CYCLE_EVENTS].sort(), [
    'EVIDENCE_READY', 'GLOBAL_COMPLETED', 'GLOBAL_TASK_QUEUED', 'RESET', 'RETAKE_REGISTERED',
    'RETAKE_REQUESTED', 'RETAKE_TASK_QUEUED', 'REVIEW_COMPLETED', 'REVIEW_TASK_QUEUED',
    'TASK_FAILED', 'TASK_INTERRUPTED', 'USER_CONFIRMED', 'USER_REJECTED', 'VERSION_CHANGED',
  ].sort());
});

test('P52A.03 事件版本绑定：不匹配/非法版本被拒（跨版本事件阻断）', () => {
  const s = toEvidenceReady();
  const wrong = reduceReviewCycle(s, { eventId: 'w1', type: 'RETAKE_REQUESTED', version: V_MODEL_B });
  assert.equal(wrong.lastResult.ok, false);
  assert.equal(wrong.lastResult.code, 'version-conflict');
  assert.equal(wrong.status, 'evidence-ready');

  const wrongPhoto = reduceReviewCycle(s, { eventId: 'w2', type: 'RETAKE_REQUESTED', version: V_PHOTO_B });
  assert.equal(wrongPhoto.lastResult.code, 'version-conflict');

  const badVersion = reduceReviewCycle(s, { eventId: 'w3', type: 'RETAKE_REQUESTED', version: { modelSha: MODEL_A } });
  assert.equal(badVersion.lastResult.ok, false);
  assert.equal(badVersion.lastResult.code, 'invalid-version');

  const expectForm = reduceReviewCycle(s, { eventId: 'w4', type: 'RETAKE_REQUESTED', expect: { ...V } });
  assert.equal(expectForm.lastResult.ok, true, '也接受 expect 形式版本键');
  assert.equal(expectForm.status, 'needs-retake');
});

// ---------------------------------------------------------------- 合法转移

test('P52A.04 完整正向链：每个合法转移精确落到预期状态', () => {
  const states = ['idle'];
  let s = createReviewCycle({ version: V });
  for (const [type, extra] of POSITIVE_FLOW) {
    s = reduceReviewCycle(s, ev(type, extra));
    assert.equal(s.lastResult.ok, true, `${type} 应被接受：${JSON.stringify(s.lastResult)}`);
    states.push(s.status);
  }
  assert.deepEqual(states, [
    'idle', 'evidence-ready', 'needs-retake', 'retake-queued', 'retake-registered',
    'recompute-queued', 'recomputed', 'recompute-queued', 'needs-confirmation', 'confirmed',
  ]);
  assert.equal(s.flags.retakeRegistered, true);
  assert.equal(s.flags.reviewCompleted, true);
  assert.equal(s.flags.globalCompleted, true);
  assert.equal(s.userDecision.decision, 'confirmed');
  assert.equal(s.userDecision.reason, '人工确认');
  assert.deepEqual(s.candidates.map((c) => c.candidateId), ['cand-1', 'cand-2']);
  assertInvariants(s);
});

test('P52A.05 拒绝分支：USER_REJECTED 到达 rejected 且不自动回到循环', () => {
  const s = toRejected();
  assert.equal(s.status, 'rejected');
  assert.equal(s.userDecision.decision, 'rejected');
  assertInvariants(s);
  // rejected 后不能自动重新 evidence-ready / 重新全局重算 / 再次确认
  const reenter = reduceReviewCycle(s, ev('EVIDENCE_READY'));
  assert.equal(reenter.lastResult.ok, false);
  const again = reduceReviewCycle(s, ev('USER_CONFIRMED', { by: 'user', reason: '翻案', candidateIds: ['cand-1'] }));
  assert.equal(again.lastResult.ok, false);
  const plan = buildRecomputePlan(s);
  assert.equal(plan.ok, false);
  assert.equal(plan.blockers[0].code, 'decision-made');
});

test('P52A.06 首轮复核（无补拍）：evidence-ready → review → recomputed → global → needs-confirmation', () => {
  let s = toEvidenceReady();
  s = drive(s, [
    ev('REVIEW_TASK_QUEUED', { taskId: 'task-000010' }),
    ev('REVIEW_COMPLETED'),
  ]);
  assert.equal(s.status, 'recomputed');
  s = drive(s, [
    ev('GLOBAL_TASK_QUEUED', { taskId: 'task-000011' }),
    ev('GLOBAL_COMPLETED', { candidates: clone(CANDIDATES) }),
  ]);
  assert.equal(s.status, 'needs-confirmation');
  // 无候选的全局重算完成 → recomputed（不冒充已确认）
  let t = drive(toRecomputed(), [
    ev('GLOBAL_TASK_QUEUED', { taskId: 'task-000012' }),
    ev('GLOBAL_COMPLETED', {}),
  ]);
  assert.equal(t.status, 'recomputed');
  assert.equal(t.candidates, null);
  assertInvariants(t);
});

// ---------------------------------------------------------------- 非法转移

test('P52A.07 非法转移矩阵：跳步/重复/终态后事件全部被拒绝且状态不变', () => {
  const s0 = createReviewCycle({ version: V });
  const s1 = toEvidenceReady();
  const s2 = toNeedsRetake();
  const s3 = toRetakeQueued();
  const s4 = toRetakeRegistered();
  const s5 = reduceReviewCycle(s3, ev('REVIEW_TASK_QUEUED')); // retake-queued 不能直接复核入队
  // 这一步被拒绝，状态仍停在 retake-queued
  assert.equal(s5.lastResult.ok, false);
  assert.equal(s5.status, 'retake-queued');
  const s6 = toRecomputed();
  const s7 = drive(s6, [ev('GLOBAL_TASK_QUEUED')]);
  const s8 = toNeedsConfirmation();
  const s9 = toConfirmed();
  const s10 = toFailed();

  const cases = [
    [s0, 'RETAKE_REQUESTED', {}],
    [s0, 'REVIEW_TASK_QUEUED', {}],
    [s0, 'GLOBAL_COMPLETED', {}],
    [s0, 'USER_CONFIRMED', { by: 'user', reason: 'x', candidateIds: ['cand-1'] }],
    [s0, 'TASK_FAILED', {}],
    [s1, 'EVIDENCE_READY', {}],
    [s1, 'REVIEW_COMPLETED', {}],
    [s1, 'GLOBAL_TASK_QUEUED', {}],
    [s1, 'RETAKE_TASK_QUEUED', {}],
    [s2, 'RETAKE_REQUESTED', {}],
    [s2, 'RETAKE_REGISTERED', {}],
    [s2, 'REVIEW_TASK_QUEUED', {}],
    [s3, 'RETAKE_TASK_QUEUED', {}],
    [s4, 'RETAKE_REGISTERED', {}],
    [s4, 'RETAKE_REQUESTED', {}],
    [s4, 'REVIEW_COMPLETED', {}],
    [s4, 'GLOBAL_TASK_QUEUED', {}],
    [s6, 'REVIEW_COMPLETED', {}],
    [s6, 'REVIEW_TASK_QUEUED', {}],
    [s6, 'GLOBAL_COMPLETED', {}],
    [s7, 'GLOBAL_TASK_QUEUED', {}],
    [s7, 'USER_CONFIRMED', { by: 'user', reason: '提前确认', candidateIds: ['cand-1'] }],
    [s8, 'EVIDENCE_READY', {}],
    [s9, 'EVIDENCE_READY', {}],
    [s9, 'RETAKE_REQUESTED', {}],
    [s9, 'GLOBAL_TASK_QUEUED', {}],
    [s9, 'TASK_FAILED', {}],
    [s9, 'TASK_INTERRUPTED', {}],
    [s10, 'RETAKE_TASK_QUEUED', {}],
    [s10, 'TASK_FAILED', {}],
    [s10, 'EVIDENCE_READY', {}],
  ];
  for (const [state, type, extra] of cases) {
    const before = JSON.stringify(state);
    const r = reduceReviewCycle(state, { eventId: `bad-${type}-${seq += 1}`, type, version: V, ...extra });
    assert.equal(r.lastResult.ok, false, `${state.status} 上的 ${type} 应被拒绝`);
    assert.equal(r.status, state.status, `${state.status} 上的 ${type} 不得改变状态`);
    assert.equal(r.eventCount, state.eventCount);
    assert.equal(JSON.stringify(state), before, '原状态对象不得被修改');
  }
  // 合法方向：review 必须先 queued 才能 completed
  const ok = drive(toRetakeRegistered(), [ev('REVIEW_TASK_QUEUED', { taskId: 'task-000020' }), ev('REVIEW_COMPLETED')]);
  assert.equal(ok.status, 'recomputed');
});

test('P52A.08 任务事件类型不匹配：活动任务为 retake 时 review 完成被拒', () => {
  const s = drive(toRecomputed(), [ev('GLOBAL_TASK_QUEUED', { taskId: 'task-000030' })]);
  assert.equal(s.status, 'recompute-queued');
  const wrongKind = reduceReviewCycle(s, ev('TASK_FAILED', { kind: 'retake', code: 'x', message: 'y' }));
  assert.equal(wrongKind.lastResult.ok, false);
  assert.equal(wrongKind.lastResult.code, 'task-kind-mismatch');
  assert.equal(wrongKind.status, 'recompute-queued');
  const rightKind = reduceReviewCycle(s, ev('TASK_FAILED', { kind: 'global', code: 'x', message: 'y' }));
  assert.equal(rightKind.lastResult.ok, true);
  assert.equal(rightKind.status, 'failed');
});

// ---------------------------------------------------------------- eventId 幂等

test('P52A.09 eventId 幂等：同 eventId 重复提交原样返回且不重复计数', () => {
  const s = toRetakeRegistered();
  const duplicate = reduceReviewCycle(s, ev('REVIEW_TASK_QUEUED', { taskId: 'task-000040' }, 'ev-idem-1'));
  assert.equal(duplicate.status, 'recompute-queued');
  const snapshot = JSON.stringify(duplicate);
  assert.ok(snapshot.length > 0);  const again = reduceReviewCycle(duplicate, { eventId: 'ev-idem-1', type: 'REVIEW_TASK_QUEUED', version: V, taskId: 'task-000040' });
  assert.equal(again.lastResult.ok, true);
  assert.equal(again.lastResult.duplicate, true);
  assert.equal(again.lastResult.code, 'duplicate-event');
  assert.equal(again.eventCount, duplicate.eventCount);
  assert.equal(again.transitionSeq, duplicate.transitionSeq);
  const stripResult = (st) => JSON.stringify({ ...st, lastResult: null });
  assert.equal(stripResult(again), stripResult(duplicate), '重复 eventId 不得改变状态');
  // 即使内容不同（同 id 不同 type）也只按幂等处理，不重新应用
  const different = reduceReviewCycle(duplicate, { eventId: 'ev-idem-1', type: 'USER_REJECTED', version: V, by: 'user', reason: '恶意复用', candidateIds: ['cand-1'] });
  assert.equal(different.lastResult.duplicate, true);
  assert.equal(different.status, 'recompute-queued');
  // 被拒绝的事件不占用 eventId：之后同 id 的合法事件仍可接受
  const base = toEvidenceReady();
  const rejected = reduceReviewCycle(base, { eventId: 'ev-later', type: 'GLOBAL_COMPLETED', version: V });
  assert.equal(rejected.lastResult.ok, false);
  const accepted = reduceReviewCycle(rejected, { eventId: 'ev-later', type: 'RETAKE_REQUESTED', version: V });
  assert.equal(accepted.lastResult.ok, true);
  assert.equal(accepted.lastResult.duplicate, false);
});

// ---------------------------------------------------------------- 用户确认/拒绝约束

test('P52A.10 确认/拒绝必须来自用户事件、带理由、带当前候选 id', () => {
  const base = toNeedsConfirmation();
  const bad = [
    ['无用户标记', { reason: 'ok', candidateIds: ['cand-1'] }],
    ['错误用户标记', { by: 'system', reason: 'ok', candidateIds: ['cand-1'] }],
    ['无理由', { by: 'user', candidateIds: ['cand-1'] }],
    ['空白理由', { by: 'user', reason: '   ', candidateIds: ['cand-1'] }],
    ['缺候选 id', { by: 'user', reason: 'ok' }],
    ['未知候选 id', { by: 'user', reason: 'ok', candidateIds: ['cand-404'] }],
  ];
  for (const [label, extra] of bad) {
    const r = reduceReviewCycle(base, ev('USER_CONFIRMED', extra));
    assert.equal(r.lastResult.ok, false, `${label} 应被拒绝`);
    assert.equal(r.status, 'needs-confirmation', label);
  }
  // actor 别名等价
  const actor = reduceReviewCycle(base, ev('USER_REJECTED', { actor: 'user', reason: '需要补拍', candidateId: 'cand-1' }));
  assert.equal(actor.lastResult.ok, true);
  assert.equal(actor.status, 'rejected');
  // 无候选时确认被拒
  const noCand = drive(toRecomputed(), [ev('GLOBAL_TASK_QUEUED'), ev('GLOBAL_COMPLETED', {})]);
  const r = reduceReviewCycle(noCand, ev('USER_CONFIRMED', { by: 'user', reason: 'x', candidateIds: ['cand-1'] }));
  assert.equal(r.lastResult.ok, false);
  assert.equal(r.status, 'recomputed');
});

test('P52A.11 确认/拒绝后不可二次决策；confirmed/rejected 只能由新版本或 RESET 作废', () => {
  const confirmed = toConfirmed();
  const second = reduceReviewCycle(confirmed, ev('USER_CONFIRMED', { by: 'user', reason: '再次确认', candidateIds: ['cand-1'] }));
  assert.equal(second.lastResult.ok, false);
  assert.equal(second.lastResult.code, 'already-decided');
  const flip = reduceReviewCycle(confirmed, ev('USER_REJECTED', { by: 'user', reason: '翻案拒绝', candidateIds: ['cand-2'] }));
  assert.equal(flip.lastResult.ok, false);
  assert.equal(flip.status, 'confirmed');
  // 新版本使旧确认失效：回到 idle，decision 清空，记录作废次数
  const invalidated = reduceReviewCycle(confirmed, ev('VERSION_CHANGED', { version: V_MODEL_B }));
  assert.equal(invalidated.lastResult.ok, true);
  assert.equal(invalidated.status, 'idle');
  assert.equal(invalidated.userDecision, null);
  assert.equal(invalidated.candidates, null);
  assert.equal(invalidated.invalidation.mode, 'decision-invalidated');
  assert.equal(invalidated.invalidationCount, 1);
  assert.deepEqual(invalidated.version, { modelSha: V_MODEL_B.modelSha, photoHash: PHOTO_A });
  // 旧确认在新版本下不再被视为当前结论
  const summary = summarizeInterventions(invalidated);
  assert.equal(summary.decision, null);
  assert.equal(summary.decisionCurrent, false);  // RESET 也能作废
  const reset = reduceReviewCycle(confirmed, ev('RESET'));
  assert.equal(reset.status, 'idle');
  assert.equal(reset.userDecision, null);
  assert.equal(reset.version.modelSha, MODEL_A, '不改变版本的 RESET 保持版本');
});

test('P52A.12 跨版本确认阻断：候选携带旧版本时不能确认；版本变化后旧候选消失', () => {
  // 构造带版本绑定的候选：与当前版本一致时可确认
  const bound = drive(toRecomputed(), [
    ev('GLOBAL_TASK_QUEUED'),
    ev('GLOBAL_COMPLETED', { candidates: [{ candidateId: 'cand-v', summary: 'x', version: { ...V } }] }),
  ]);
  assert.equal(bound.status, 'needs-confirmation');
  const ok = reduceReviewCycle(bound, ev('USER_CONFIRMED', { by: 'user', reason: '核对', candidateIds: ['cand-v'] }));
  assert.equal(ok.lastResult.ok, true);
  assert.equal(ok.status, 'confirmed');

  // 候选绑定旧版本 → 即使在 needs-confirmation，也拒绝
  const oldBound = drive(toRecomputed(), [
    ev('GLOBAL_TASK_QUEUED'),
    ev('GLOBAL_COMPLETED', { candidates: [{ candidateId: 'cand-old', summary: 'x', version: { ...V_MODEL_B } }] }),
  ]);
  const rejected = reduceReviewCycle(oldBound, ev('USER_CONFIRMED', { by: 'user', reason: '确认旧候选', candidateIds: ['cand-old'] }));
  assert.equal(rejected.lastResult.ok, false);
  assert.equal(rejected.lastResult.code, 'cross-version-candidate');
  assert.equal(rejected.status, 'needs-confirmation');

  // 版本变化清空旧候选：之后带旧候选 id 的确认被拒
  const invalidated = reduceReviewCycle(bound, ev('VERSION_CHANGED', { version: V_PHOTO_B }));
  assert.equal(invalidated.candidates, null);
  const after = reduceReviewCycle(invalidated, ev('EVIDENCE_READY', { version: V_PHOTO_B }, 'after-1'));
  assert.equal(after.lastResult.ok, true);
  const staleConfirm = reduceReviewCycle(after, ev('USER_CONFIRMED', { by: 'user', reason: '旧候选', candidateIds: ['cand-v'] }));
  assert.equal(staleConfirm.lastResult.ok, false);
});

// ---------------------------------------------------------------- 版本变化

test('P52A.13 VERSION_CHANGED：模型/照片任一变化都视为新版本；未变化被拒', () => {
  const s = toRecomputed();
  const unchanged = reduceReviewCycle(s, ev('VERSION_CHANGED', { version: { ...V } }));
  assert.equal(unchanged.lastResult.ok, false);
  assert.equal(unchanged.lastResult.code, 'version-unchanged');
  assert.equal(unchanged.status, 'recomputed');

  const modelChanged = reduceReviewCycle(s, ev('VERSION_CHANGED', { version: V_MODEL_B }));
  assert.equal(modelChanged.lastResult.ok, true);
  assert.equal(modelChanged.status, 'idle');
  assert.equal(modelChanged.invalidation.mode, 'candidates-invalidated');
  assert.equal(modelChanged.invalidationCount, 1);
  assert.equal(modelChanged.flags.reviewCompleted, false);

  const photoChanged = reduceReviewCycle(s, ev('VERSION_CHANGED', { version: V_PHOTO_B }));
  assert.equal(photoChanged.lastResult.ok, true);
  assert.equal(photoChanged.version.photoHash, V_PHOTO_B.photoHash);
  assert.equal(photoChanged.status, 'idle');

  // 旧版本事件在新版本状态上被拒
  const staleEvent = reduceReviewCycle(modelChanged, ev('EVIDENCE_READY'));
  assert.equal(staleEvent.lastResult.ok, false);
  assert.equal(staleEvent.lastResult.code, 'version-conflict');
  // 新版本事件可接受
  const fresh = reduceReviewCycle(modelChanged, ev('EVIDENCE_READY', { version: V_MODEL_B }));
  assert.equal(fresh.lastResult.ok, true);
  assert.equal(fresh.status, 'evidence-ready');
});

// ---------------------------------------------------------------- 失败/中断/stale 恢复

test('P52A.14 任务失败：不自动重试；显式 RESET 或 VERSION_CHANGED 后重新入队', () => {
  const s = toFailed();
  assert.equal(s.status, 'failed');
  assert.equal(s.failure.code, 'executor-error');
  assert.equal(s.failure.kind, 'retake');
  assert.equal(s.activeTask, null);

  // 不再允许自动重排同一个任务/跳过失败态继续正向推进
  for (const type of ['RETAKE_TASK_QUEUED', 'RETAKE_REGISTERED', 'REVIEW_TASK_QUEUED', 'REVIEW_COMPLETED', 'GLOBAL_TASK_QUEUED', 'GLOBAL_COMPLETED']) {
    const r = reduceReviewCycle(s, ev(type, { taskId: 'task-000050' }));
    assert.equal(r.lastResult.ok, false, `failed 后 ${type} 不得被接受`);
    assert.equal(r.status, 'failed');
  }
  // 计划不自动重试：只给 requires-explicit-reset
  const plan = buildRecomputePlan(s);
  assert.equal(plan.ok, false);
  assert.equal(plan.autoRetry, false);
  assert.equal(plan.firstStep.action, 'requires-explicit-reset');
  assert.equal(plan.firstStep.autoRetry, false);
  assert.equal(plan.firstStep.task, null);
  assert.equal(plan.steps.every((x) => x.autoRetry === false), true);

  // 显式 RESET → idle → 从 evidence-ready 全新开始
  const reset = reduceReviewCycle(s, ev('RESET'));
  assert.equal(reset.status, 'idle');
  assert.equal(reset.failure, null);
  const restart = drive(reset, [ev('EVIDENCE_READY'), ev('RETAKE_REQUESTED'), ev('RETAKE_TASK_QUEUED', { taskId: 'task-000051' })]);
  assert.equal(restart.status, 'retake-queued');

  // 显式 VERSION_CHANGED 也进入可恢复 idle
  const viaVersion = reduceReviewCycle(s, ev('VERSION_CHANGED', { version: V_MODEL_B }));
  assert.equal(viaVersion.status, 'idle');
  assert.equal(viaVersion.failure, null);
  assert.equal(viaVersion.invalidation.mode, 'failure-cleared');
});

test('P52A.15 任务中断：interrupted 只能显式恢复，不自动重试', () => {
  const s = toInterrupted();
  assert.equal(s.status, 'interrupted');
  assert.equal(s.failure.code, 'interrupted');
  const blocked = reduceReviewCycle(s, ev('RETAKE_REGISTERED'));
  assert.equal(blocked.lastResult.ok, false);
  assert.equal(blocked.status, 'interrupted');
  const plan = buildRecomputePlan(s);
  assert.equal(plan.ok, false);
  assert.equal(plan.autoRetry, false);
  assert.equal(plan.blockers.some((b) => b.code === 'interrupted'), true);
  const reset = reduceReviewCycle(s, ev('RESET'));
  assert.equal(reset.status, 'idle');
  // ledgers 记录失败/中断次数
  const sum = summarizeInterventions(s);
  assert.equal(sum.interventions.taskFailures, 0);
  assert.equal(sum.interventions.taskInterruptions, 1);
  assert.equal(sum.failure.code, 'interrupted');
});

test('P52A.16 stale 状态不可自动重入；版本变化可恢复', () => {
  // 用失败/恢复路径构造 stale：只读状态机不产生 stale 事件，但可对 stale 状态做恢复判定。
  let s = toRecomputed();
  s = reduceReviewCycle(s, ev('GLOBAL_TASK_QUEUED'));
  // 手工把状态标成 stale（等价于任务层把 queued 标 stale 后的记录），验证只读判定
  const stale = Object.freeze({ ...clone(s), status: 'stale' });
  assert.equal(buildRecomputePlan(stale).ok, false);
  assert.equal(buildRecomputePlan(stale).blockers[0].code, 'stale');
  assert.equal(buildRecomputePlan(stale).autoRetry, false);
  const blocked = reduceReviewCycle(stale, ev('GLOBAL_TASK_QUEUED'));
  assert.equal(blocked.lastResult.ok, false);
  const viaVersion = reduceReviewCycle(stale, ev('VERSION_CHANGED', { version: V_MODEL_B }));
  assert.equal(viaVersion.status, 'idle');
  assert.equal(viaVersion.lastResult.ok, true);
});

// ---------------------------------------------------------------- buildRecomputePlan

test('P52A.17 buildRecomputePlan：各状态给出确定性下一步且永不自动重试', () => {
  const expectPlan = (state, check) => {
    const p = buildRecomputePlan(state);
    assert.equal(p.identityAccepted, false);
    assert.equal(p.applied, 0);
    assert.equal(p.autoRetry, false);
    assert.equal(Object.isFrozen(p), true);
    assert.equal(Object.isFrozen(p.steps), true);
    check(p, state);
  };
  expectPlan(createReviewCycle({ version: V }), (p) => {
    assert.equal(p.ok, false);
    assert.equal(p.blockers[0].code, 'evidence-not-ready');
  });
  expectPlan(toEvidenceReady(), (p) => {
    assert.equal(p.ok, true);
    assert.equal(p.firstStep.task, 'photo-part-review');
    assert.deepEqual(p.firstStep.expect, { ...V });
    assert.equal(p.firstStep.autoRetry, false);
  });
  expectPlan(toNeedsRetake(), (p) => {
    assert.equal(p.firstStep.task, 'photo-register-retake');
    assert.equal(p.firstStep.reasonCode, 'retake-requested');
    assert.equal(p.firstStep.expect.modelSha, MODEL_A);
  });
  expectPlan(toRetakeQueued(), (p) => {
    assert.equal(p.ok, false);
    assert.equal(p.blockers[0].code, 'retake-in-flight');
  });
  expectPlan(toRetakeRegistered(), (p) => {
    assert.equal(p.firstStep.task, 'photo-part-review');
  });
  expectPlan(toRecomputed(), (p) => {
    assert.equal(p.ok, true);
    assert.equal(p.firstStep.task, 'review-global-assembly');
  });
  expectPlan(toNeedsConfirmation(), (p) => {
    assert.equal(p.ok, true);
    assert.equal(p.firstStep.task, 'review-global-assembly');
  });
  expectPlan(toConfirmed(), (p) => {
    assert.equal(p.ok, false);
    assert.equal(p.blockers[0].code, 'decision-made');
  });
  // 实时版本与状态版本不一致：只输出 version-changed，旧计划作废
  const mismatch = buildRecomputePlan(toNeedsRetake(), { version: V_PHOTO_B });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.needsVersionChange, true);
  assert.equal(mismatch.versionMismatch, true);
  assert.deepEqual(mismatch.steps, []);
  assert.equal(mismatch.firstStep, null);
  assert.equal(mismatch.blockers[0].code, 'version-changed');
  // 一致时带版本无副作用
  const same = buildRecomputePlan(toNeedsRetake(), { version: { ...V } });
  assert.equal(same.ok, true);
  assert.equal(same.versionMismatch, false);
  // 确定性：同输入同输出
  assert.deepEqual(buildRecomputePlan(toNeedsRetake()), buildRecomputePlan(toNeedsRetake()));
  // 幂等键不超任务层 128 字符上限
  for (const key of [same.firstStep.idempotencyKey]) {
    assert.ok(key.length <= 128, `idempotencyKey 超长：${key.length}`);
    assert.match(key, /^[A-Za-z0-9._:-]+$/);
  }
});

// ---------------------------------------------------------------- 时间不参与决策

test('P52A.18 时间戳不参与状态决策：只影响 history.at 回显', () => {
  const base = toRetakeRegistered();
  const early = reduceReviewCycle(base, ev('REVIEW_TASK_QUEUED', { taskId: 't', at: '1999-01-01T00:00:00Z' }, 'ev-time-1'));
  const late = reduceReviewCycle(base, ev('REVIEW_TASK_QUEUED', { taskId: 't', at: '2099-12-31T23:59:59Z' }, 'ev-time-1'));
  assert.equal(early.status, late.status);
  assert.equal(early.flags.reviewQueued, late.flags.reviewQueued);
  assert.equal(early.history.at(-1).at, '1999-01-01T00:00:00Z');
  assert.equal(late.history.at(-1).at, '2099-12-31T23:59:59Z');
  // 去掉 at 字段后其余状态完全一致
  const strip = (s) => JSON.stringify({ ...s, history: s.history.map((h) => ({ ...h, at: null })) });
  assert.equal(strip(early), strip(late));
  // 未来时间戳不能跳过任何合法转移
  const forked = reduceReviewCycle(base, ev('GLOBAL_COMPLETED', { at: '2099-01-01T00:00:00Z' }, 'ev-time-2'));
  assert.equal(forked.lastResult.ok, false);
  // 无时钟调用：重复运行同样输入产生同样输出（确定性）
  assert.equal(JSON.stringify(reduceReviewCycle(base, ev('REVIEW_TASK_QUEUED', {}, 'ev-time-3'))),
    JSON.stringify(reduceReviewCycle(base, ev('REVIEW_TASK_QUEUED', {}, 'ev-time-3'))));
});

// ---------------------------------------------------------------- 冻结 / 不可变 / 无共享引用

test('P52A.19 冻结输入与输出：深冻结输入可用、输入永不被修改、输出无共享引用', () => {
  // 深冻结的 state 与 event 都能正常处理
  const state = toEvidenceReady();
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.flags), true);
  assert.equal(Object.isFrozen(state.history), true);
  assert.equal(Object.isFrozen(state.history[0]), true);
  const event = Object.freeze({ eventId: 'ev-frozen', type: 'RETAKE_REQUESTED', version: Object.freeze({ ...V }) });
  const beforeState = JSON.stringify(state);
  const beforeEvent = JSON.stringify(event);
  const next = reduceReviewCycle(state, event);
  assert.equal(next.status, 'needs-retake');
  assert.equal(JSON.stringify(state), beforeState, '原状态必须保持不变');
  assert.equal(JSON.stringify(event), beforeEvent, '事件必须保持不变');
  assert.notEqual(next, state);
  assert.notEqual(next.flags, state.flags);
  assert.notEqual(next.history, state.history);
  // 修改返回值不影响原状态
  assert.throws(() => { next.status = 'confirmed'; }, TypeError);
  assert.throws(() => { next.flags.evidenceReady = false; }, TypeError);
  // 输出深度冻结
  assert.equal(Object.isFrozen(next), true);
  assert.equal(Object.isFrozen(next.flags), true);
  assert.equal(Object.isFrozen(next.version), true);
  assert.equal(Object.isFrozen(next.history), true);
  // 冻结的候选数组输入也能处理
  const cands = Object.freeze(CANDIDATES.map((c) => Object.freeze({ ...c, rows: Object.freeze(c.rows.map((r) => Object.freeze({ ...r }))) })));
  const s6 = toRecomputed();
  const s7 = drive(s6, [ev('GLOBAL_TASK_QUEUED')]);
  const done = reduceReviewCycle(s7, Object.freeze({ eventId: 'ev-frozen-cands', type: 'GLOBAL_COMPLETED', version: Object.freeze({ ...V }), candidates: cands }));
  assert.equal(done.lastResult.ok, true);
  assert.equal(done.status, 'needs-confirmation');
  assert.equal(done.candidates.length, 2);
  assert.notEqual(done.candidates[0], cands[0]);
});

// ---------------------------------------------------------------- 脱敏

test('P52A.20 脱敏：路径/原始帧/缓冲/真值字段与非白名单键都不出现在状态与摘要中', () => {
  const secretPaths = ['C:\\secret\\holdout\\truth.json', '/var/lib/raw_frames/frame_0001.png', 'file:///etc/passwd', 'https://internal.example/api'];
  let s = createReviewCycle({ version: V, workdir: 'C:\\work\\sessions', truth: { label: 'ground-truth' } });
  s = drive(s, [
    ev('EVIDENCE_READY', { rawFrames: ['/frames/raw.png'], buffer: Buffer.from('secretbytes') }),
    ev('RETAKE_REQUESTED'),
    ev('RETAKE_TASK_QUEUED', { taskId: 'task-000060' }),
    ev('TASK_FAILED', {
      kind: 'retake',
      message: `执行器在 ${secretPaths[0]} 与 ${secretPaths[1]} 失败 ${secretPaths[3]} 请重试`,
      rawFrame: '/raw/frame.png',
      truth: { answer: 'leak' },
    }),
  ]);
  const text = JSON.stringify(s);
  const summary = JSON.stringify(summarizeInterventions(s));
  const plan = JSON.stringify(buildRecomputePlan(s));
  for (const leaky of secretPaths) {
    for (const blob of [text, summary, plan]) {
      assert.equal(blob.includes(leaky), false, `输出泄漏路径：${leaky}`);
      assert.equal(blob.includes('frames'), false);
      assert.equal(blob.includes('truth.json'), false);
      assert.equal(blob.includes('secret'), false);
    }
  }
  assert.equal(/[A-Za-z]:\\\\|\/var\/|\/etc\/|\/raw\/|file:\/\//.test(text + summary + plan), false);
  // 唯一顶层字段都是白名单结构
  for (const key of ['truth', 'rawFrames', 'rawFrame', 'buffer', 'workdir']) {
    assert.equal(Object.prototype.hasOwnProperty.call(s, key), false, `状态不应保留额外字段 ${key}`);
    assert.equal(Object.prototype.hasOwnProperty.call(summarizeInterventions(s), key), false);
  }
  // 失败 message 只剩可读片段且不含路径
  assert.equal(typeof s.failure.message, 'string');
  assert.equal(s.failure.message.includes('[redacted]'), false);
  assert.equal(s.failure.message.length <= 240, true);
  assert.equal(text.includes('[redacted]'), false);

  // 候选行内嵌路径与二进制字段被清洗；多余类型字段被丢弃
  let c = drive(toRecomputed(), [ev('GLOBAL_TASK_QUEUED')]);
  c = reduceReviewCycle(c, ev('GLOBAL_COMPLETED', {
    candidates: [{
      candidateId: 'cand-x',
      summary: 'C:\\secret\\holdout\\truth.json 行',
      rows: [{
        partId: 'p1',
        note: '/raw/frames/frame.png 有一段说明',
        ok: true,
        count: 2,
        buffer: Buffer.from('hidden'),
        truth: { label: 'secret' },
      }],
    }],
  }));
  assert.equal(c.lastResult.ok, true);
  const ctext = JSON.stringify(c.candidates);
  assert.equal(/truth|raw|secret|frame\.png|C:\\\\/.test(ctext), false, `候选泄漏：${ctext}`);
  assert.equal(ctext.includes('[redacted]'), false);
  const row = c.candidates[0].rows[0];
  assert.deepEqual(Object.keys(row).sort(), ['count', 'note', 'ok', 'partId']);
  assert.equal(row.note.includes('frame.png'), false);
  assert.equal(row.note.includes('有一段说明'), true, '安全文本应保留（只剔路径词）');
  assert.equal(row.count, 2);
  assert.equal(row.ok, true);

  // 报告恒等不变量
  assertInvariants(s);
  assertInvariants(c);
  assert.equal(summarizeInterventions(s).identityAccepted, false);
  assert.equal(summarizeInterventions(s).applied, 0);
  assert.equal(JSON.parse(summary).identityAccepted, false);
  assert.equal(JSON.parse(summary).applied, 0);
});

// ---------------------------------------------------------------- summarizeInterventions

test('P52A.21 summarizeInterventions：计数来自已接受事件、重复事件不计、确认/拒绝/版本失效可追踪', () => {
  let s = createReviewCycle({ version: V });
  s = drive(s, [
    ev('EVIDENCE_READY'),
    ev('RETAKE_REQUESTED'),
    ev('RETAKE_TASK_QUEUED', { taskId: 'task-000070' }),
    ev('RETAKE_REGISTERED'),
    ev('REVIEW_TASK_QUEUED', { taskId: 'task-000071' }),
    ev('REVIEW_COMPLETED'),
    ev('GLOBAL_TASK_QUEUED', { taskId: 'task-000072' }),
    ev('GLOBAL_COMPLETED', { candidates: clone(CANDIDATES) }),
  ]);
  // 同一 eventId 重复提交不计
  s = reduceReviewCycle(s, { eventId: s.lastEventId, type: 'GLOBAL_COMPLETED', version: V, candidates: clone(CANDIDATES) });
  assert.equal(s.lastResult.duplicate, true);
  const sum = summarizeInterventions(s);
  assert.equal(sum.status, 'needs-confirmation');
  assert.equal(sum.events.accepted, 8);
  assert.equal(sum.events.uniqueEventIds, 8);
  assert.equal(sum.counts.GLOBAL_COMPLETED, 1);
  assert.equal(sum.pendingConfirmation, 2);
  assert.deepEqual(sum.interventions, {
    retakeRequests: 1, retakeRegistrations: 1, reviews: 1, globals: 1,
    confirmations: 0, rejections: 0, versionInvalidations: 0,
    taskFailures: 0, taskInterruptions: 0, resets: 0,
  });
  // 确认后 decisionCurrent=true
  const confirmed = drive(s, [ev('USER_CONFIRMED', { by: 'user', reason: '确认', candidateIds: ['cand-1'] })]);
  const csum = summarizeInterventions(confirmed);
  assert.equal(csum.interventions.confirmations, 1);
  assert.equal(csum.decisionCurrent, true);
  assert.equal(csum.decision.decision, 'confirmed');
  assert.equal(csum.decision.reason, '确认');
  // 版本变化使确认失效并计数
  const invalidated = reduceReviewCycle(confirmed, ev('VERSION_CHANGED', { version: V_MODEL_B }));
  const isum = summarizeInterventions(invalidated);
  assert.equal(isum.interventions.versionInvalidations, 1);
  assert.equal(isum.decisionCurrent, false);
  assert.equal(isum.decision, null);
  assert.equal(isum.invalidation.reason, 'version-changed');
  assert.equal(Object.isFrozen(sum), true);
  assert.equal(Object.isFrozen(sum.interventions), true);
  assert.equal(Object.isFrozen(csum.counts), true);
});

// ---------------------------------------------------------------- 枚举交叉检验

test('P52A.22 全状态 × 全事件交叉：每个非法组合都拒绝且保持状态，合法组合遵守单向不变量', () => {
  // 构造每个目标状态的样本
  const known = {
    idle: createReviewCycle({ version: V }),
    'evidence-ready': toEvidenceReady(),
    'needs-retake': toNeedsRetake(),
    'retake-queued': toRetakeQueued(),
    'retake-registered': toRetakeRegistered(),
    'recompute-queued': drive(toRecomputed(), [ev('GLOBAL_TASK_QUEUED')]),
    recomputed: toRecomputed(),
    'needs-confirmation': toNeedsConfirmation(),
    confirmed: toConfirmed(),
    rejected: toRejected(),
    failed: toFailed(),
    interrupted: toInterrupted(),
  };
  assert.deepEqual(Object.keys(known).sort(), CYCLE_STATES.filter((x) => x !== 'stale').sort());
  // 每个事件在「源->目标」中最多只应由该事件构成一条边；枚举接受情况并做一致性断言
  for (const [status, state] of Object.entries(known)) {
    for (const type of REVIEW_CYCLE_EVENTS) {
      const extra = type === 'USER_CONFIRMED' || type === 'USER_REJECTED'
        ? { by: 'user', reason: '交叉检验', candidateIds: ['cand-1'] }
        : type === 'VERSION_CHANGED' ? { version: V_MODEL_B }
          : type === 'GLOBAL_COMPLETED' ? { candidates: clone(CANDIDATES) }
            : type === 'TASK_FAILED' || type === 'TASK_INTERRUPTED' ? { kind: state.activeTask?.kind } : {};
      const e = ev(type, extra);
      const before = JSON.stringify(state);
      const r = reduceReviewCycle(state, e);
      assert.equal(JSON.stringify(state), before, `${status}/${type} 不得修改输入`);
      if (!r.lastResult.ok) {
        assert.equal(r.status, status, `${status}/${type} 拒绝时必须保持状态`);
        assert.equal(r.eventCount, state.eventCount);
      } else {
        assert.equal(r.eventCount, state.eventCount + 1);
        assert.notEqual(r.lastResult.eventId, null);
        assert.equal(r.identityAccepted, false);
        assert.equal(r.applied, 0);
        if (r.status === 'confirmed' || r.status === 'rejected') {
          assert.ok(type === 'USER_CONFIRMED' || type === 'USER_REJECTED', '只有用户事件能到终态');
          assert.equal(r.status, type === 'USER_CONFIRMED' ? 'confirmed' : 'rejected');
        }
      }
    }
  }
});
