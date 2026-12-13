// Phase 18-D / 任务 D4：`tools/retake-decision.mjs` 的注入夹具测试。
//
// 夹具全部是内存里的合成数据：重放结果、B3 行、D2/D3 两种新评分都由本文件构造，
// 不含照片、网格体素、真值或历史评分报告，只核对「逐张补拍的稳健选择与撤回」语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import { decideRetake } from '../tools/retake-decision.mjs';

const row = (id, eligible = true) => ({
  id, eligible, reason: eligible ? 'supported' : 'flat-refuted', score: eligible ? 0.8 : 0, groups: [],
});
const candidate = (id, options = {}) => ({
  id, kind: 'split', physical: { valid: true, reasons: [] },
  model: { parts: [{ id: 'base-1', part: '3004', at: [0, 0, 0], color: 4, rot: 0 }] },
  ...options,
});
const replayOf = (candidates, accepted = 0) => ({
  baseline: { parts: [] },
  selected: { parts: [] },
  search: { attempted: candidates.length, examined: 0, accepted, rejected: {} },
  candidates,
});
const evidence = (id, valid, score, reason = 'ok') => ({ id, valid, score, reason });

/**
 * 默认夹具：每个 id 在两通道都有效，分数由 `scores` 给出（[calibrated, alternatives]）。
 * `rows` / `calibrated` / `alternatives` 都可被单独覆盖，便于构造「乱序」与「缺漏」。
 */
function scene({ ids, scores, previousId = null, accepted = 0, rows, calibrated, alternatives, candidates } = {}) {
  const list = ids ?? Object.keys(scores);
  return {
    replay: replayOf(candidates ?? list.map((id) => candidate(id)), accepted),
    rows: rows ?? list.map((id) => row(id)),
    calibrated: calibrated ?? list.map((id) => evidence(id, true, scores[id][0], 'multi-view')),
    alternatives: alternatives ?? list.map((id) => evidence(id, true, scores[id][1], 'counterfactual')),
    previousId,
  };
}

const decide = (input) => decideRetake(input);

/** 只留判定所需字段，避免断言被额外字段干扰。 */
const summary = (out) => ({
  selectedId: out.selectedId,
  reason: out.reason,
  ranking: out.ranking.map((entry) => [entry.id, entry.score, entry.calibrated, entry.alternatives]),
});

test('正控：唯一候选两条通道都明确可靠就采纳，综合分取最弱项', () => {
  const out = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.9, 0.85] } }));
  assert.deepEqual(summary(out), {
    selectedId: 'candidate-1',
    reason: 'adopted-best',
    ranking: [['candidate-1', 0.85, 0.9, 0.85]],
  });
  assert.deepEqual(structuredClone(out), out, '结果必须可 JSON 序列化');
  const text = JSON.stringify(out);
  assert.ok(!text.includes('parts') && !text.includes('model') && !text.includes('base-1'), '不得带模型 / 网格 / 像素');
  assert.deepEqual(Object.keys(out), ['selectedId', 'reason', 'ranking']);
});

test('单强项不得掩盖近零支持：一条通道接近零就整体弃权', () => {
  const single = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.99, 0.01] } }));
  assert.equal(single.selectedId, null, '0.99 + 0.01 不是强证据，禁止用均值/求和抬分');
  assert.equal(single.reason, 'abstain-below-floor');
  assert.deepEqual(summary(single).ranking, [['candidate-1', 0.01, 0.99, 0.01]], '通过 valid 但分数不足者仍排名列出');

  const both = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.99, 0.98] } }));
  assert.equal(both.selectedId, 'candidate-1');
});

test('采纳门槛是固定边界：两条通道同为 0.55 通过，略低即弃权', () => {
  const pass = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.55, 0.55] } }));
  assert.equal(pass.selectedId, 'candidate-1');
  const fail = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.55, 0.5499] } }));
  assert.equal(fail.selectedId, null);
  assert.equal(fail.reason, 'abstain-below-floor');
});

test('硬门槛：B3 行不合格、非 split、物理无效、任一新评分无效者都不进 ranking', () => {
  const ids = ['candidate-1', 'candidate-2', 'candidate-3', 'candidate-4'];
  const scores = Object.fromEntries(ids.map((id) => [id, [0.9, 0.9]]));
  const base = scene({ ids, scores });
  const out = decide(scene({
    ids, scores,
    rows: [row('candidate-1', false), row('candidate-2'), row('candidate-3'), row('candidate-4')],
    candidates: [
      candidate('candidate-1'),
      candidate('candidate-2', { kind: 'grow' }),
      candidate('candidate-3', { physical: { valid: false, reasons: ['overlap'] } }),
      candidate('candidate-4'),
    ],
    calibrated: [
      evidence('candidate-1', true, 0.9), evidence('candidate-2', true, 0.9),
      evidence('candidate-3', true, 0.9), evidence('candidate-4', false, 0.2),
    ],
  }));
  assert.equal(out.selectedId, null, '唯一未被筛掉的 candidate-4 新评分无效，不得兜底采纳');
  assert.equal(out.reason, 'no-admissible-candidate');
  assert.deepEqual(out.ranking, [], '被拒的候选不出现，避免把「被拒」误读成「排名落选」');

  const ok = decide({ ...base, rows: [row('candidate-1', false), ...ids.slice(1).map((id) => row(id))] });
  assert.deepEqual(ok.ranking.map((e) => e.id), ['candidate-2', 'candidate-3', 'candidate-4'], '被拒者之外照常排名');
  assert.equal(ok.selectedId, 'candidate-2', '同分同和后按 id 升序');
});

test('生产已采纳：search.accepted >= 1 时一律保留生产，只报告证据顺序', () => {
  const out = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.95, 0.95] }, accepted: 1 }));
  assert.equal(out.selectedId, null, '生产改动不得被离线裁决覆盖');
  assert.equal(out.reason, 'production-accepted');
  assert.deepEqual(summary(out).ranking, [['candidate-1', 0.95, 0.95, 0.95]], '诊断仍要如实给出');
  const more = decide(scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.95, 0.95] }, accepted: 3, previousId: 'candidate-1' }));
  assert.deepEqual([more.selectedId, more.reason], [null, 'production-accepted'], '生产已改时滞回也不适用');
});

test('撤回至基线：没有任何候选达到证据门槛时返回 null', () => {
  const out = decide(scene({
    ids: ['candidate-1', 'candidate-2'],
    scores: { 'candidate-1': [0.5, 0.52], 'candidate-2': [0.54, 0.49] },
  }));
  assert.equal(out.selectedId, null);
  assert.equal(out.reason, 'abstain-below-floor');
  assert.equal(out.ranking.length, 2, '两个候选都通过硬门槛，只是排名落选');
});

test('接近分数稳定：上一步选择仍充分且新最佳仅小幅领先时沿用旧选择', () => {
  const scores = { 'candidate-1': [0.8, 0.8], 'candidate-2': [0.83, 0.83] };
  const out = decide(scene({ ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1' }));
  assert.equal(out.selectedId, 'candidate-1', '0.03 的领先不足以推翻上一步选择');
  assert.equal(out.reason, 'previous-retained');
  assert.deepEqual(out.ranking.map((e) => e.id), ['candidate-2', 'candidate-1'], 'ranking 仍按证据排序');
  const fresh = decide(scene({ ids: ['candidate-1', 'candidate-2'], scores }));
  assert.equal(fresh.selectedId, 'candidate-2', '没有历史选择时按证据取最佳');
  assert.equal(fresh.reason, 'adopted-best');
});

test('上一步选择即最佳时同样按 confirmed 逻辑保留，不误报切换', () => {
  const out = decide(scene({
    ids: ['candidate-1', 'candidate-2'],
    scores: { 'candidate-1': [0.9, 0.9], 'candidate-2': [0.6, 0.6] },
    previousId: 'candidate-1',
  }));
  assert.deepEqual([out.selectedId, out.reason], ['candidate-1', 'previous-retained']);
});

test('强新证据替换：领先超过滞回量就明确切换', () => {
  const out = decide(scene({
    ids: ['candidate-1', 'candidate-2'],
    scores: { 'candidate-1': [0.7, 0.7], 'candidate-2': [0.95, 0.9] },
    previousId: 'candidate-1',
  }));
  assert.equal(out.selectedId, 'candidate-2');
  assert.equal(out.reason, 'switched-stronger-evidence');
});

test('防错误沿用：上一步选择被反证 / 不再合法时不得强留', () => {
  const scores = { 'candidate-1': [0.95, 0.95], 'candidate-2': [0.7, 0.7] };
  const ineligible = decide(scene({
    ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1',
    rows: [row('candidate-1', false), row('candidate-2')],
  }));
  assert.deepEqual([ineligible.selectedId, ineligible.reason], ['candidate-2', 'switched-previous-refuted']);
  assert.deepEqual(ineligible.ranking.map((e) => e.id), ['candidate-2'], '被反证者同时退出 ranking');

  const grown = decide(scene({
    ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1',
    candidates: [candidate('candidate-1', { kind: 'grow' }), candidate('candidate-2')],
  }));
  assert.deepEqual([grown.selectedId, grown.reason], ['candidate-2', 'switched-previous-refuted']);

  const gone = decide(scene({
    ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-9',
  }));
  assert.deepEqual([gone.selectedId, gone.reason], ['candidate-1', 'switched-previous-refuted'], '上一步 id 已不在候选里');

  const invalidated = decide(scene({
    ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1',
    alternatives: [evidence('candidate-1', false, 0.95), evidence('candidate-2', true, 0.7)],
  }));
  assert.deepEqual([invalidated.selectedId, invalidated.reason], ['candidate-2', 'switched-previous-refuted']);
});

test('上一步选择合法但证据已不充分时切换，切换不到就撤回', () => {
  const weak = decide(scene({
    ids: ['candidate-1', 'candidate-2'],
    scores: { 'candidate-1': [0.99, 0.2], 'candidate-2': [0.8, 0.8] },
    previousId: 'candidate-1',
  }));
  assert.deepEqual([weak.selectedId, weak.reason], ['candidate-2', 'switched-previous-weak'], '0.99/0.2 的最弱项不达标');

  const nothing = decide(scene({
    ids: ['candidate-1', 'candidate-2'],
    scores: { 'candidate-1': [0.99, 0.2], 'candidate-2': [0.4, 0.4] },
    previousId: 'candidate-1',
  }));
  assert.deepEqual([nothing.selectedId, nothing.reason], [null, 'abstain-below-floor'], '没有可用替换就撤回至基线，不后退到旧选择');
});

test('照片分支独立：不同分支的 accepted 与 previousId 互不影响，模块无跨调用状态', () => {
  const scores = { 'candidate-1': [0.9, 0.9], 'candidate-2': [0.6, 0.6] };
  const branchA = decide(scene({ ids: ['candidate-1', 'candidate-2'], scores, accepted: 1 }));
  const branchB = decide(scene({ ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1' }));
  assert.deepEqual([branchA.selectedId, branchA.reason], [null, 'production-accepted']);
  assert.deepEqual([branchB.selectedId, branchB.reason], ['candidate-1', 'previous-retained']);

  // 另一个分支的候选集与 id 命名不同，裁决只看本分支自己的行与评分。
  const otherScores = { 'branch-b-3': [0.7, 0.75] };
  const other = decide(scene({ ids: ['branch-b-3'], scores: otherScores, previousId: 'candidate-1' }));
  assert.deepEqual([other.selectedId, other.reason], ['branch-b-3', 'switched-previous-refuted']);

  const again = decide(scene({ ids: ['candidate-1', 'candidate-2'], scores, previousId: 'candidate-1' }));
  assert.deepEqual(again, branchB, '同一输入重复调用逐字节相同，无模块级状态');
});

test('乱序输入：rows / calibrated / alternatives 顺序不同不改变裁决', () => {
  const ids = ['candidate-1', 'candidate-2', 'candidate-3'];
  const scores = { 'candidate-1': [0.7, 0.9], 'candidate-2': [0.7, 0.8], 'candidate-3': [0.6, 0.99] };
  const ordered = decide(scene({ ids, scores }));
  const shuffled = decide(scene({
    ids, scores, previousId: null,
    rows: [row('candidate-3'), row('candidate-1'), row('candidate-2')],
    calibrated: [evidence('candidate-2', true, 0.7), evidence('candidate-3', true, 0.6), evidence('candidate-1', true, 0.7)],
    alternatives: [evidence('candidate-1', true, 0.9), evidence('candidate-3', true, 0.99), evidence('candidate-2', true, 0.8)],
    candidates: [candidate('candidate-2'), candidate('candidate-3'), candidate('candidate-1')],
  }));
  assert.deepEqual(shuffled, ordered);
  assert.deepEqual(summary(ordered).ranking, [
    ['candidate-1', 0.7, 0.7, 0.9],
    ['candidate-2', 0.7, 0.7, 0.8],
    ['candidate-3', 0.6, 0.6, 0.99],
  ], '最弱项优先，同短板时两通道之和更高者在前');
  assert.equal(ordered.selectedId, 'candidate-1');
});

test('非法输入：缺漏、重复、错配、分数非法、previousId 类型错都显式抛错', () => {
  const base = scene({ ids: ['candidate-1'], scores: { 'candidate-1': [0.9, 0.9] } });
  // 配对：rows 里的 id 在 replay.candidates / calibrated / alternatives 中缺漏或多余都要抛错。
  assert.throws(() => decide({ ...base, calibrated: [evidence('candidate-2', true, 0.9)] }), /calibrated 缺少 rows 中的 id/);
  assert.throws(() => decide({ ...base, calibrated: [...base.calibrated, evidence('candidate-2', true, 0.9)] }), /calibrated 含 rows 中不存在的 id/);
  assert.throws(() => decide({ ...base, alternatives: [] }), /alternatives 缺少 rows 中的 id/);
  assert.throws(() => decide({ ...base, replay: replayOf([candidate('candidate-2')]) }), /replay.candidates 缺少 rows 中的 id/);
  assert.throws(() => decide({ ...base, rows: [] }), TypeError);
  assert.throws(() => decide({ ...base, calibrated: [...base.calibrated, evidence('candidate-1', true, 0.9)] }), /calibrated 出现重复 id/);
  assert.throws(() => decide({ ...base, rows: [row('candidate-1'), row('candidate-1')] }), TypeError);
  assert.throws(() => decide({ ...base, calibrated: [{ id: 'candidate-1', valid: 'yes', score: 0.9 }] }), TypeError);
  assert.throws(() => decide({ ...base, calibrated: [{ id: 'candidate-1', valid: true, score: Number.NaN }] }), RangeError);
  assert.throws(() => decide({ ...base, alternatives: [{ id: 'candidate-1', valid: true, score: 1.2 }] }), RangeError);
  assert.throws(() => decide({ ...base, alternatives: [{ id: 'candidate-1', valid: true, score: -0.1 }] }), RangeError);
  assert.throws(() => decide({ ...base, alternatives: [{ id: 'candidate-1', valid: true }] }), TypeError);
  assert.throws(() => decide({ ...base, rows: [row('')] }), TypeError);
  assert.throws(() => decide({ ...base, rows: [{ id: 'candidate-1', eligible: 'yes' }] }), TypeError);
  assert.throws(() => decide({ ...base, rows: 'nope' }), TypeError);
  assert.throws(() => decide({ ...base, replay: { ...base.replay, candidates: 'nope' } }), TypeError);
  assert.throws(() => decide({ ...base, replay: { ...base.replay, search: {} } }), TypeError);
  assert.throws(() => decide({ ...base, previousId: 0 }), TypeError);
  assert.throws(() => decide({ ...base, replay: null }), TypeError);
});

test('空候选：空重放与空行返回空 ranking 并撤回至基线', () => {
  const out = decide(scene({ ids: [], scores: {} }));
  assert.deepEqual(out, { selectedId: null, reason: 'no-admissible-candidate', ranking: [] });
  const withPrev = decide(scene({ ids: [], scores: {}, previousId: 'candidate-1' }));
  assert.deepEqual(withPrev, { selectedId: null, reason: 'no-admissible-candidate', ranking: [] });
});

test('确定性：同一输入输出逐字节相同，且不修改任何入参', () => {
  const input = scene({
    ids: ['candidate-1', 'candidate-2', 'candidate-3'],
    scores: { 'candidate-1': [0.72, 0.91], 'candidate-2': [0.7, 0.7], 'candidate-3': [0.99, 0.4] },
    previousId: 'candidate-1',
  });
  const snapshot = structuredClone(input);
  const first = decide(input);
  const second = decide(input);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(input, snapshot, '不得修改 replay / rows / 两种评分 / previousId');
  assert.deepEqual([first.selectedId, first.reason], ['candidate-1', 'previous-retained'], '最弱项 0.72 领先 0.7 仅 0.02，沿用上一步');
});
