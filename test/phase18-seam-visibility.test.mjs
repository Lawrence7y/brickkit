// Phase 18-B：只用内存合成像素核对接缝几何，不依赖真值、评分或历史报告。
import test from 'node:test';
import assert from 'node:assert/strict';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { CATALOG as catalog, cellsOf, DIMS, PLATE } from './helpers/structure-fixture.mjs';

const part = (id, code, x = 0, z = 0, rot = 0) => ({ id, part: code, at: [x, 0, z], color: 4, rot, step: 1 });
const whole = [part('brick', '3004')];
const halves = [part('a', '3005'), part('b', '3005', 1)];

function camera(photoId, dir = [0, 0, 1], project = (x, y) => [40 + x * 20, 90 - y * 20]) {
  const w = 128, h = 128;
  return { photoId, cam: { dir }, w, h, project,
    mask: new Uint8Array(w * h).fill(1), colorImg: new Uint8Array(w * h * 3).fill(170) };
}

function scene(before = whole, after = halves, views = [camera('front')], dims = DIMS) {
  const grid = new VoxelGrid(dims);
  for (const p of before) for (const cell of cellsOf(p)) grid.set(...cell, 1);
  grid.colorViews = views;
  grid.projectVoxelToView = (x, y, z, view, round = Math.round) => view.project(x, y, z).map(round);
  const ids = (parts) => parts.map((p) => p.id);
  return { catalog, grid, model: { format: 'brickbuild', parts: before },
    candidate: { kind: 'split', model: { parts: after }, removedIds: ids(before), addedIds: ids(after) } };
}

function observations(input) {
  const result = inspectCandidateSeams(input);
  assert.equal(result.reason, 'ok');
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)));
  assert.equal(result.groups.length, 1);
  return result.groups[0].observations;
}

function close(actual, expected) {
  assert.equal(actual.length, expected.length);
  actual.forEach((v, i) => assert.ok(Math.abs(v - expected[i]) < 1e-9, `${actual} ≠ ${expected}`));
}

test('重放拆分，斜视下同一段顶面平而侧面强，窗口必须沿实际侧面投影', () => {
  const oblique = camera('oblique', [0, 0.6, 0.8], (x, y, z) => [40 + x * 20, 75.25 + 15 * z - 20 * y]);
  for (let row = 67; row <= 90; row++) {
    const i = (row * oblique.w + 60) * 3;
    oblique.colorImg.fill(0, i, i + 3);
  }
  const top = camera('top', [0, 1, 0], (x, y, z) => [40 + x * 20, 40 + z * 20]);
  const input = scene(whole, halves, [oblique, top]);
  const { candidates } = replayCandidates(input);
  input.candidate = candidates.find((c) => c.kind === 'split');
  assert.ok(input.candidate);
  const snapshot = () => structuredClone({ model: input.model, candidate: input.candidate, data: input.grid.data,
    views: input.grid.colorViews.map(({ project, ...view }) => view) });
  const before = snapshot();
  const obs = observations(input);
  assert.equal(obs.length, 6);
  const side = obs.find((o) => o.photoId === 'oblique' && o.unit.y === 2);
  assert.equal(side.face, 'side-z+');
  assert.equal(side.state, 'strong');
  close(side.frame.p0, [60, 90.25 - 2 * PLATE * 20]);
  close(side.frame.p1, [60, 90.25 - 3 * PLATE * 20]);
  close(side.frame.cross, [20, 0]);
  const above = obs.find((o) => o.photoId === 'top' && o.unit.y === 2);
  assert.equal(above.face, 'top');
  assert.equal(above.state, 'flat');
  assert.deepEqual(above.frame, { p0: [60, 40], p1: [60, 60], cross: [20, 0] });
  assert.deepEqual(observations(input), obs);
  assert.deepEqual(snapshot(), before);
});

test('沿 z 的消失缝，负向横跨向量保留滚转、尺度和面中点的透视', () => {
  const right = camera('right', [1, 0, 0], (x, y, z) => [95 - z * (20 + y) + 5 * y, 90 - 20 * y - 5 * z]);
  const input = scene([part('n', '3005'), part('s', '3005', 0, 1)], [part('both', '3004', 0, 0, 90)], [right]);
  input.candidate.kind = 'merge';
  assert.equal(inspectCandidateSeams(input).groups[0].change, 'gone');
  const obs = observations(input);
  assert.equal(obs.length, 3);
  const mid = obs[1];
  assert.equal(mid.face, 'side-x+');
  close(mid.frame.p0, [75 + 4 * PLATE, 85 - 20 * PLATE]);
  close(mid.frame.p1, [75 + 8 * PLATE, 85 - 40 * PLATE]);
  close(mid.frame.cross, [-20 - 1.5 * PLATE, -5]);
});

test('同平面两对件独立分组，既有缝不重复计，移缝并列保留新旧组', () => {
  const rows = [part('a0', '3004'), part('a1', '3004', 0, 1)];
  const cells = [...halves, part('c', '3005', 0, 1), part('d', '3005', 1, 1)];
  const { groups } = inspectCandidateSeams(scene(rows, cells));
  assert.equal(new Set(groups.map((g) => g.key)).size, 2);
  assert.deepEqual(groups.map((g) => g.change), ['new', 'new']);
  assert.deepEqual(groups.map((g) => g.observations.map((o) => o.unit.z)), [[0, 0, 0], [1, 1, 1]]);
  const columns = [part('left', '3004', 0, 0, 90), part('right', '3004', 1, 0, 90)];
  const retile = scene(rows, columns);
  retile.candidate.kind = 'retile';
  const moved = inspectCandidateSeams(retile).groups;
  assert.deepEqual(moved.map((g) => [g.change, g.observations[0].unit.axis, g.observations.length]),
    [['new', 'x', 6], ['gone', 'z', 6]]);
});

test('不可用原因逐段保留，无外露面、掠射、射线遮挡、掩膜边缘和退化均不给窗口', () => {
  const masked = camera('mask');
  for (let y = 0; y < masked.h; y++) masked.mask[y * masked.w + 68] = 0; // 剖面最右端的相邻像素
  const views = [masked, camera('short', [0, 0, 1], (x, y) => [40 + 20 * x, 70 - y * 10]),
    camera('invalid', [0, 0, 1], () => [NaN, 20]), camera('edge-on', [1, 0, 0]), camera('clear')];
  const obs = observations(scene(whole, halves, views));
  for (const [id, why] of [['mask', 'mask-edge'], ['short', 'degenerate'], ['invalid', 'degenerate'], ['edge-on', 'grazing']]) {
    const hits = obs.filter((o) => o.photoId === id);
    assert.equal(hits.length, 3);
    assert.ok(hits.every((o) => o.state === 'unusable' && o.why === why && o.frame === null));
  }
  assert.ok(obs.filter((o) => o.photoId === 'clear').every((o) => o.frame));
  const blocked = scene(whole, halves, [camera('blocked')], { ...DIMS, zStuds: 4 });
  blocked.grid.set(1, 1, 3, 1);
  const hits = observations(blocked);
  assert.deepEqual(hits.map((o) => o.why), ['ok', 'occluded', 'ok']);
  assert.equal(hits[1].frame, null);
  const buried = scene([part('mid', '3004', 0, 1)], [part('l', '3005', 0, 1), part('r', '3005', 1, 1)],
    [camera('buried')], { ...DIMS, zStuds: 3 });
  buried.grid.data.fill(1);
  assert.ok(observations(buried).every((o) => o.why === 'no-face' && o.frame === null));
});

test('过滤坏图后按机位去重并沿用前八个有效彩色机位，不跨机位共用颜色缓存', () => {
  const views = Array.from({ length: 9 }, (_, i) => camera(String(i)));
  const bad = { ...views[0], colorImg: null };
  const dup = { ...views[1], cam: { dir: [0, 1, 0] } };
  const input = scene(whole, halves, [bad, { ...bad, colorImg: views[0].colorImg, mask: [] },
    camera('broken', [0, 0, NaN]), views[0], views[1], dup, ...views.slice(2)]);
  views[1].colorImg = new Uint8Array(128 * 128 * 4); // 完全透明
  const obs = observations(input);
  assert.equal(obs.length, 24);
  assert.deepEqual([...new Set(obs.map((o) => o.photoId))], views.slice(0, 8).map((v) => v.photoId));
  assert.ok(obs.filter((o) => o.photoId === '1').every((o) => o.why === 'mask-edge'));
  assert.deepEqual(inspectCandidateSeams(scene(whole, halves, [bad])), { reason: 'no-view-data', groups: [] });
});

test('伸缩、平移、无缝、错误归属均拒绝，不能借用未被替换的件', () => {
  const reject = (input, reason) => assert.deepEqual(inspectCandidateSeams(input), { reason, groups: [] });
  for (const kind of ['grow', 'trim']) {
    const input = scene();
    input.candidate.kind = kind;
    reject(input, 'occupancy-mismatch');
  }
  reject(scene(whole, [part('shift', '3004', 1)]), 'occupancy-mismatch');
  reject(scene(whole, [part('same', '3004')]), 'no-structural-change');
  const missing = scene();
  missing.candidate.addedIds = ['a', 'absent'];
  reject(missing, 'invalid-input');
  const dup = scene();
  dup.candidate.removedIds = ['brick', 'brick'];
  reject(dup, 'invalid-input');
  reject(scene(whole, [part('a', '3005'), part('b', '3005')]), 'invalid-input');
  reject(scene(whole, [part('a', '3005'), part('b', '3005', 0.5)]), 'not-plain-part');
});

test('新增或消失单位超限、工作预算中途耗尽均丢弃全部观测', () => {
  const rows = Array.from({ length: 5 }, (_, z) => part(`row-${z}`, '3008', 0, z));
  const cells = Array.from({ length: 40 }, (_, i) => part(`cell-${i}`, '3005', i % 8, Math.floor(i / 8)));
  const dims = { xStuds: 8, yPlates: 3, zStuds: 5 };
  const reject = (input) => assert.deepEqual(inspectCandidateSeams(input), { reason: 'budget-exceeded', groups: [] });
  reject(scene(rows, cells, undefined, dims)); // 5 × 7 × 3 = 105 条新增单位
  reject(scene(cells.slice(0, 24), rows.slice(0, 3), undefined, dims)); // 63 条消失单位
  // 首个侧视机位可测，第二个机位射线穿过长空区，不能留下部分结果。
  reject(scene(whole, halves, [camera('near', [0, 0, -1]), camera('far')], { xStuds: 2, yPlates: 3, zStuds: 5000 }));
});
