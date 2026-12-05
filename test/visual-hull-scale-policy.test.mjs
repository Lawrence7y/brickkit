// test/visual-hull-scale-policy.test.mjs
//
// Visual Hull 尺度候选策略：放宽票选后**怎么挑候选**。
//
// 背景（可复现缺陷）：`carveVisualHull` 默认 minVoteRatio ≈ 全票，mecha 5 视角只要顶视错位半格
// 就会整条削掉 X 向机翼（声明 12 格 → 产物 4 格）；而 diff 的掩膜面积归一让"均匀偏小"照样高分。
// 因此候选选择必须是确定性策略，且**明确禁止**按体素数挑选（放宽票选必然让体积单调变大）。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VH_VOTE_SEQUENCE,
  VH_SPAN_EARLY_EXIT_TOLERANCE,
  spanScaleError,
  chooseVisualHullCandidate,
  shouldStopCarving,
} from '../src/core/convert/vh-scale-policy.js';

const TARGET = { xStuds: 8, zStuds: 6, yPlates: 29 };

const candidate = (order, span, { errors = 0, warnings = 0, voxelCount = 100, voteRatio = null, error = null } = {}) => ({
  order,
  voteRatio,
  voxelCount,
  span,
  validation: { errors, structuralTotal: warnings },
  ...(error ? { error } : {}),
});

test('VH_VOTE_SEQUENCE：严格在前，逐档放宽，且不可被外部篡改', () => {
  assert.deepEqual([...VH_VOTE_SEQUENCE], [null, 0.8, 0.6]);
  assert.ok(Object.isFrozen(VH_VOTE_SEQUENCE));
  // 第一档必须是 null（= 用 carveVisualHull 自己的默认严格值），否则「最严格」会随实现漂移
  assert.equal(VH_VOTE_SEQUENCE[0], null);
});

test('spanScaleError：取三轴最大相对误差，不被准确的两轴稀释', () => {
  // X 完全准、Z 完全准、Y 偏 9/29 —— 最大误差就是 9/29
  assert.equal(spanScaleError({ xStuds: 8, zStuds: 6, yPlates: 20 }, TARGET), 9 / 29);
  // mecha 实测形态：X 12→4（0.667）、Z 6→6（0）、Y 29→17（0.414）→ 必须是 0.667 而不是均值 0.36
  const mechaErr = spanScaleError({ xStuds: 4, zStuds: 6, yPlates: 17 }, { xStuds: 12, zStuds: 6, yPlates: 29 });
  assert.ok(Math.abs(mechaErr - 8 / 12) < 1e-12, `应取最大误差 8/12，实得 ${mechaErr}`);
});

test('spanScaleError：尺度完全一致为 0，超调也计入（不能只看偏小）', () => {
  assert.equal(spanScaleError(TARGET, TARGET), 0);
  assert.equal(spanScaleError({ xStuds: 16, zStuds: 6, yPlates: 29 }, TARGET), 1);
});

test('spanScaleError：缺轴 / 空值 / 非正数一律 Infinity，不得被排序当成误差 0', () => {
  const bad = [
    [null, TARGET],
    [TARGET, null],
    [{ xStuds: 8, zStuds: 6 }, TARGET],
    [{ xStuds: 8, zStuds: 6, yPlates: 0 }, TARGET],
    [{ xStuds: 8, zStuds: 6, yPlates: 'abc' }, TARGET],
    [{ xStuds: 8, zStuds: 6, yPlates: -29 }, TARGET],
  ];
  for (const [span, target] of bad) {
    assert.equal(spanScaleError(span, target), Number.POSITIVE_INFINITY, `应判 Infinity：${JSON.stringify(span)}`);
  }
});

test('严格票选过小时选择尺度更好的放宽候选（mecha 场景）', () => {
  const strict = candidate(0, { xStuds: 4, zStuds: 6, yPlates: 17 }, { voxelCount: 222 });
  const relaxed = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 27 }, { voxelCount: 388 });
  assert.equal(chooseVisualHullCandidate([strict, relaxed], TARGET), relaxed);
});

test('放宽候选引入结构 warning 时不得覆盖严格候选（体积膨胀假阳性）', () => {
  const strict = candidate(0, { xStuds: 4, zStuds: 6, yPlates: 17 }, { voxelCount: 222 });
  const relaxed = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 27 }, { voxelCount: 388, warnings: 2 });
  assert.equal(chooseVisualHullCandidate([strict, relaxed], TARGET), strict);
});

test('放宽候选引入 validate error 时绝对不得覆盖严格候选', () => {
  const strict = candidate(0, { xStuds: 4, zStuds: 6, yPlates: 17 });
  const relaxed = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 29 }, { errors: 1, voxelCount: 9999 });
  assert.equal(chooseVisualHullCandidate([strict, relaxed], TARGET), strict);
});

test('否决顺序：errors 优先于 warnings 优先于尺度误差', () => {
  const err1 = candidate(0, { xStuds: 8, zStuds: 6, yPlates: 29 }, { errors: 1 });
  const warn1 = candidate(1, { xStuds: 4, zStuds: 4, yPlates: 12 }, { warnings: 1 });
  const clean = candidate(2, { xStuds: 6, zStuds: 5, yPlates: 25 });
  assert.equal(chooseVisualHullCandidate([err1, warn1, clean], TARGET), clean);
});

test('尺度误差相同时按 order 取更严格的那一档（确定性，与输入顺序无关）', () => {
  const a = candidate(0, { xStuds: 8, zStuds: 6, yPlates: 25 });
  const b = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 25 }, { voxelCount: 500 });
  assert.equal(chooseVisualHullCandidate([a, b], TARGET), a);
  assert.equal(chooseVisualHullCandidate([b, a], TARGET), a, '输入顺序不得影响结果');
});

test('禁止按体素数挑选：体素更多但尺度更差的候选必须落选', () => {
  const accurate = candidate(0, { xStuds: 8, zStuds: 6, yPlates: 28 }, { voxelCount: 300 });
  const bloated = candidate(1, { xStuds: 12, zStuds: 9, yPlates: 40 }, { voxelCount: 5000 });
  assert.equal(chooseVisualHullCandidate([accurate, bloated], TARGET), accurate);
});

test('拟合抛错或缺 span 的候选被排除；全部不可用时返回 null（不许拿最不坏的冒充成功）', () => {
  const thrown = candidate(0, null, { error: 'fit-failed' });
  const noSpan = candidate(1, null);
  assert.equal(chooseVisualHullCandidate([thrown, noSpan], TARGET), null);
  assert.equal(chooseVisualHullCandidate([], TARGET), null);
  assert.equal(chooseVisualHullCandidate(null, TARGET), null);
  assert.equal(chooseVisualHullCandidate(undefined, TARGET), null);
});

test('chooseVisualHullCandidate 返回原对象引用（调用方要读 fitResult）', () => {
  const fitResult = { parts: [{ id: 'p1' }], model: { parts: [] } };
  const c = { ...candidate(0, TARGET), fitResult };
  assert.equal(chooseVisualHullCandidate([c], TARGET), c);
  assert.equal(chooseVisualHullCandidate([c], TARGET).fitResult, fitResult);
});

test('shouldStopCarving：结构干净且尺度误差 ≤ 5% 才提前收敛', () => {
  assert.equal(VH_SPAN_EARLY_EXIT_TOLERANCE, 0.05);
  const good = candidate(0, { xStuds: 8, zStuds: 6, yPlates: 28.6 }); // 1.4% 误差
  assert.equal(shouldStopCarving(good, TARGET), true);
  // 尺度够准但有结构 warning → 继续放宽没有意义也不必，但语义上「不算收敛」
  assert.equal(shouldStopCarving(candidate(0, { xStuds: 8, zStuds: 6, yPlates: 29 }, { warnings: 1 }), TARGET), false);
  assert.equal(shouldStopCarving(candidate(0, { xStuds: 8, zStuds: 6, yPlates: 29 }, { errors: 1 }), TARGET), false);
  // 结构干净但尺度差 10% → 继续放宽
  assert.equal(shouldStopCarving(candidate(0, { xStuds: 8, zStuds: 6, yPlates: 26 }), TARGET), false);
  // 无候选
  assert.equal(shouldStopCarving(null, TARGET), false);
  assert.equal(shouldStopCarving(candidate(0, null, { error: 'x' }), TARGET), false);
});
