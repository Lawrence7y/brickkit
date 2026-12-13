// 只用内存中的体素和合成机位，不读取参考模型或评分。
import test from 'node:test';
import assert from 'node:assert/strict';
import { carveVisualHull } from '../src/core/visual-hull.js';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { makeRetakeCamera, predictRetakeVisibility } from '../tools/retake-visibility.mjs';
import { CATALOG as catalog, cellsOf, PLATE } from './helpers/structure-fixture.mjs';

const dims = { xStuds: 2, yPlates: 3, zStuds: 1 };
const part = (id, code, x = 0, z = 0, rot = 0, y = 0) => ({ id, part: code, at: [x, y, z], color: 4, rot, step: 1 });
const pose = (photoId, az = 0, el = 0) => ({ photoId, az, el });
const cardinal = [pose('front'), pose('right', 90), pose('back', 180), pose('left', 270),
  pose('top', 0, 90), pose('bottom', 0, -90)];

// 用生产雕刻器取得不可枚举的真实投影闭包。占据由测试场景显式指定。
function gridOf(size, cameras) {
  const images = (cameras.length ? cameras : [pose('init')]).map((p) => ({ ...p, w: 64, h: 64,
    mask: new Uint8Array(64 ** 2).fill(1), colorImg: new Uint8Array(3 * 64 ** 2).fill(140) }));
  const grid = carveVisualHull(images, size, { align: 'ndc', denoiseMask: false });
  if (!cameras.length) grid.colorViews.length = 0;
  grid.data.fill(0);
  return grid;
}

function scene({ before = [part('whole', '3004')], after = [part('a', '3005'), part('b', '3005', 1)],
  size = dims, cameras = [], poses = cardinal } = {}) {
  const grid = gridOf(size, cameras);
  for (const p of before) for (const cell of cellsOf(p)) grid.set(...cell, 1);
  const candidate = { id: 'split', kind: 'split', physical: { valid: true }, model: { parts: after },
    removedIds: before.map((p) => p.id), addedIds: after.map((p) => p.id) };
  return { catalog, grid, poses, size: 128,
    replay: { baseline: { format: 'brickbuild', parts: before }, candidates: [candidate] } };
}

const row = (input) => predictRetakeVisibility(input).candidates[0];
const group = (visibleIn) => ({ key: 'new|x|1|0|1', visibleIn });
const close = (actual, expected) => actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-9));

test('相机中心按片高换算，顶底沿用 89.9° 极限，零滚转等比方框与生产投影一致', () => {
  const size = { xStuds: 5, yPlates: 17, zStuds: 3 };
  const poses = [...cardinal, pose('up', 43, 36), pose('down', -37, -52)];
  const grid = gridOf(size, poses);
  for (const [i, p] of poses.entries()) {
    const cam = makeRetakeCamera({ dims: size, ...p });
    const original = grid.colorViews[i].cam;
    for (const key of ['dir', 'u_axis', 'v_axis']) close(cam[key], original[key]);
    close([cam.cx, cam.cy, cam.cz], [2.5, 17 * PLATE / 2, 1.5]);
    assert.equal(cam.hw, cam.hh);
    close([cam.hw], [Math.max(original.hw, original.hh)]);
    const project = (axis) => grid.projectVoxelToView(cam.cx + axis[0], cam.cy + axis[1], cam.cz + axis[2],
      { cam, w: 641, h: 641 }, (v) => v);
    close(project(cam.dir), [320, 320]);
    close(project(cam.u_axis), [320 + 320 / cam.hw, 320]);
    close(project(cam.v_axis), [320, 320 - 320 / cam.hh]);
  }
});

test('格缝仅在正确的顶面和两侧有窗口，低分辨率时先丢失短侧缝', () => {
  const input = scene();
  assert.deepEqual(row(input), { id: 'split', groups: [group(['front', 'back', 'top'])] });
  assert.deepEqual(row({ ...input, size: 24 }).groups, [group(['top'])]);
  assert.deepEqual(row({ ...input, size: 8 }).groups, [group([])]);
  const rotated = scene({ before: [part('whole', '3004', 0, 0, 90)],
    after: [part('a', '3005'), part('b', '3005', 0, 1)], size: { ...dims, xStuds: 1, zStuds: 2 } });
  assert.deepEqual(row(rotated).groups, [{ key: 'new|z|1|0|1', visibleIn: ['right', 'left', 'top'] }]);
});

test('远处实体逐片遮挡正向射线，部分可见仍计一次，顶部盖板单独遮住顶面', () => {
  const input = scene({ size: { ...dims, zStuds: 4, yPlates: 4 } });
  const { grid } = input;
  grid.set(1, 1, 3, 1);
  assert.deepEqual(row(input).groups, [group(['front', 'back', 'top'])]);
  grid.set(1, 0, 3, 1);
  grid.set(1, 2, 3, 1);
  assert.deepEqual(row(input).groups, [group(['back', 'top'])]);
  grid.set(0, 3, 0, 1);
  assert.deepEqual(row(input).groups, [group(['back'])]);
});

test('同平面不同件对的缝独立，埋住的组也保留，移缝时另标 hasGone', () => {
  const before = [part('near', '3004'), part('far', '3004', 0, 1)];
  const after = [part('a', '3005'), part('b', '3005', 1), part('c', '3005', 0, 1), part('d', '3005', 1, 1)];
  const size = { ...dims, zStuds: 3, yPlates: 4 };
  const input = scene({ before, after, size });
  assert.deepEqual(row(input).groups, [group(['back', 'top']), { key: 'new|x|1|2|3', visibleIn: ['front', 'top'] }]);
  input.grid.set(0, 3, 1, 1);
  for (let y = 0; y < 3; y++) input.grid.set(0, y, 2, 1);
  assert.deepEqual(row(input).groups, [group(['back', 'top']), { key: 'new|x|1|2|3', visibleIn: [] }]);
  const changed = scene({ before, after: [part('column', '3004', 0, 0, 90), after[1], after[3]], size });
  assert.deepEqual(row(changed), { id: 'split', hasGone: true,
    groups: [group(['back', 'top']), { key: 'new|x|1|0|2', visibleIn: ['front', 'top'] }] });
});

test('原机位与补拍分别超过八张，按 ID 去重、按键合并且保留掩膜和原始顺序', () => {
  const cameras = Array.from({ length: 10 }, (_, i) => pose(`old-${i}`));
  const poses = Array.from({ length: 19 }, (_, i) => pose(`new-${i}`, i % 2 ? 90 : 0));
  const input = scene({ cameras, poses });
  const old = input.grid.colorViews;
  old[0].mask.fill(0);
  old.unshift({ ...old[1], colorImg: null });
  old.push({ ...old[2], photoId: 'old-0' }); // 首个有效机位被掩膜遮住，不能被后来的同名图替换。
  const result = predictRetakeVisibility(input);
  assert.deepEqual(result.views.map((v) => [v.photoId, v.existing]),
    [...cameras.map((p) => [p.photoId, true]), ...poses.map((p) => [p.photoId, false])]);
  const expected = [...cameras.slice(1), ...poses.filter((p) => p.az === 0)].map((p) => p.photoId);
  assert.deepEqual(result.candidates[0].groups, [group(expected)]);
  assert.deepEqual(row({ ...input, poses: [] }).groups, [group(expected.slice(0, 9))]);
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
});

test('真实重放只取物理通过的拆分，旧窗口逐组与 B1 一致，输入含非枚举图像保持原样', () => {
  // 下层迟于上层，使部分拆分增加步序告警，重放池同时包含有效和无效候选。
  const input = scene({ before: [{ ...part('lower', '3001'), step: 2 }, part('upper', '3001', 0, 0, 0, 3)],
    cameras: [pose('old-front'), pose('old-oblique', 45, 32)], size: { xStuds: 4, yPlates: 6, zStuds: 2 } });
  const { grid } = input, model = input.replay.baseline;
  input.replay = replayCandidates({ model, catalog, grid });
  const splits = input.replay.candidates.filter((c) => c.kind === 'split' && c.physical.valid);
  assert.ok(splits.length && splits.length < input.replay.candidates.length);
  const snapshot = () => structuredClone({ replay: input.replay, poses: input.poses, views: grid.colorViews, data: grid.data });
  const prior = snapshot();
  Object.freeze(grid);
  const result = predictRetakeVisibility(input);
  assert.deepEqual(result.candidates.map((c) => c.id), splits.map((c) => c.id));
  for (const [i, candidate] of splits.entries()) {
    const { groups } = inspectCandidateSeams({ model, catalog, grid, candidate });
    const expected = groups.filter((g) => g.change === 'new').map(({ key, observations }) => ({ key,
      visibleIn: [...new Set(observations.filter((o) => o.frame && o.state !== 'unusable').map((o) => o.photoId))] }));
    const actual = result.candidates[i].groups.map(({ key, visibleIn }) => ({ key,
      visibleIn: visibleIn.filter((id) => id.startsWith('old-')) }));
    assert.deepEqual(actual, expected);
  }
  assert.deepEqual(predictRetakeVisibility(input), result);
  assert.deepEqual(snapshot(), prior);
  assert.notEqual(result.views[0].dir, grid.colorViews[0].cam.dir);
});

test('单机位射线预算超限时，仍保留同批另一机位的窗口', () => {
  const input = scene({ size: { ...dims, zStuds: 5000 }, poses: [pose('near', 180), pose('far')] });
  assert.deepEqual(row(input).groups, [group(['near'])]);
  assert.deepEqual(row({ ...input, poses: [pose('far')] }).groups, [group([])]);
});

test('无机位保留缝键，无法诊断保留空行，不读候选分数、不让非拆分或不合格行混入', () => {
  const input = scene({ poses: [] });
  const [candidate] = input.replay.candidates;
  input.replay.candidates.push({ ...candidate, id: 'unknown', addedIds: ['missing'] },
    { ...candidate, id: 'merge', kind: 'merge' }, { ...candidate, id: 'unsafe', physical: { valid: false } });
  Object.defineProperty(candidate, 'evidence', { get() { assert.fail('禁止读取评分'); } });
  assert.deepEqual(predictRetakeVisibility(input), { views: [], candidates: [
    { id: 'split', groups: [group([])] }, { id: 'unknown', groups: [] },
  ] });
});

test('原图与补拍 ID 冲突、重复补拍、错误角度和无效网格均拒绝，不截断超限输入', () => {
  const input = scene({ cameras: [pose('old')] });
  for (const poses of [[pose('old')], [pose('dup'), pose('dup', 90)], [pose(' ')], [pose('bad', NaN)],
    [pose('bad', 0, 91)], [{ ...pose('roll'), roll: 10 }], null]) {
    assert.throws(() => predictRetakeVisibility({ ...input, poses }), /input-invalid/);
  }
  assert.throws(() => predictRetakeVisibility({ ...input, grid: { ...input.grid } }), /input-invalid/);
  assert.throws(() => predictRetakeVisibility({ ...input, poses: Array(513) }), /budget-exceeded/);
  for (const size of [7, 16.1, Infinity, 1e6]) assert.throws(() => makeRetakeCamera({ dims, ...pose('p'), size }), /size/);
  assert.throws(() => makeRetakeCamera({ dims: { ...dims, yPlates: 0 }, ...pose('p') }), /input-invalid/);
});
