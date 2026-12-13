// Phase 18-E3。仅用内存合成图，不读取历史结果或标签。
import test from 'node:test';
import assert from 'node:assert/strict';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { CATALOG as catalog, cellsOf } from './helpers/structure-fixture.mjs';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { measureSeamProfile } from '../tools/seam-profile.mjs';
import { selectBySeams } from '../tools/seam-selection.mjs';
import { reviewNewSeams } from '../tools/seam-localization.mjs';

const part = (id, code, x, y = 0) => ({ id, part: code, at: [x, y, 0], color: 4, rot: 0, step: y ? 2 : 1 });
const whole = [part('whole', '3010', 0)];
const halves = [part('l', '3004', 0), part('r', '3004', 2)];
const three = [part('one', '3005', 0), part('two', '3004', 1), part('three', '3005', 3)];

// 以 x=2 为中心。偏移以格为单位，负 scale 同时翻转投影和暗线的像素方向。
function view(photoId, dir, scale, lines = [2], paint = null) {
  const w = 224, h = 144;
  const project = (x, y, z) => [112 + (x - 2) * scale - (dir[2] ? dir[0] / dir[2] * (z - 1) * scale : 0),
    dir[1] ? 40 + z * 32 : 110 - y * 32];
  const mask = new Uint8Array(w * h).fill(1), colorImg = new Uint8Array(w * h * 3);
  const centers = lines.map(x => project(x, 0, 1)[0]);
  for (let u = 0; u < w; u++) {
    const depth = centers.reduce((sum, center) => sum + 90 * Math.exp(-((u - center) ** 2) / 1.28), 0);
    for (let v = 0; v < h; v++) {
      const i = (w * v + u) * 3;
      const light = paint ? paint(u, v, depth) : 180 - depth;
      colorImg.fill(Math.round(light), i, i + 3);
    }
  }
  return { w, h, cam: { dir }, project, photoId, colorImg, mask };
}
const front = (lines, paint) => view('a', [0, 0, 1], 24, lines, paint);
const above = (lines, paint) => view('b', [0, 1, 0], -48, lines, paint);

function scene(views, before = whole, after = halves) {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (const p of before) for (const c of cellsOf(p)) grid.set(...c, 1);
  grid.colorViews = views;
  grid.projectVoxelToView = (x, y, z, v, round = Math.round) => v.project(x, y, z).map(round);
  const input = { catalog, grid: Object.create(grid), model: { format: 'brickbuild', parts: before },
    candidate: { kind: 'split', physical: { valid: true }, model: { parts: after },
      removedIds: before.filter(p => !after.includes(p)).map(p => p.id),
      addedIds: after.filter(p => !before.includes(p)).map(p => p.id) } };
  input.inspection = inspectCandidateSeams(input);
  assert.equal(input.inspection.reason, 'ok');
  return input;
}

function check(input, valid) {
  const out = reviewNewSeams(input);
  assert.deepEqual(out, JSON.parse(JSON.stringify(out)));
  assert.equal(out.valid, valid, JSON.stringify(out));
  assert.ok(out.reason.length > 0);
  if (valid) assert.ok(out.score > 0 && out.score <= 1);
  else assert.equal(out.score, 0);
  return out;
}

test('同色窄线跨正面与顶面，继承网格输入下确定且不修改观测。额外平面不计正票也不在此否决', () => {
  const input = scene([front(), above(), view('c', [-0.6, 0, 0.8], 32, [])]);
  const snapshot = () => structuredClone([input.model, input.candidate, input.inspection, input.grid.data,
    input.grid.colorViews.map(({ project, ...v }) => v)]);
  const before = snapshot();
  const result = check(input, true);
  assert.deepEqual(check(input, true), result);
  assert.deepEqual(snapshot(), before);
  check(scene([front(), above([])]), false);
  check(scene([front([]), above([])]), false);
});

test('真实重放的合法拆分，低分辨率 3px 偏移预报高分辨率 6px，原 B3 只有一个支持机位', () => {
  const cap = part('cap', '3010', 0, 3);
  const input = scene([front([2.125]), view('b', [0.6, 0, 0.8], 48, [2.125])], [...whole, cap], [...halves, cap]);
  const replay = replayCandidates(input);
  const candidate = replay.candidates.find(c => c.kind === 'split' && c.physical.valid && c.removedIds.includes('whole')
    && c.addedIds.length === 2 && c.model.parts.filter(p => c.addedIds.includes(p.id)).every(p => p.part === '3004'));
  assert.ok(candidate);
  const { rows } = selectBySeams({ ...input, replay, inspectCandidateSeams, measureSeamProfile });
  const row = rows.find(r => r.id === candidate.id);
  assert.equal(row.eligible, false);
  const support = row.groups[0].observations.filter(o => o.profile?.state === 'seam' && o.profile.score >= 0.5);
  assert.equal(new Set(support.map(o => o.photoId)).size, 1);
  assert.equal(row.reason, 'insufficient-independent-views');
  input.candidate = candidate;
  input.model = replay.baseline;
  input.inspection = inspectCandidateSeams(input);
  check(input, true);
});

test('负向 cross 保留有符号偏移，反向、不相容、超界、无原窗锚点均拒绝', () => {
  const shifted = check(scene([front([2.125]), above([2.125])]), true);
  assert.ok(shifted.score < check(scene([front(), above()]), true).score);
  check(scene([above([1.875]), front([1.875])]), true);
  check(scene([front([2.125]), above([1.875])]), false);
  check(scene([front([2.125]), above([2.17])]), false);
  check(scene([front([2.125]), above([2.25])]), false);
  check(scene([front([2.125]), above([2])]), false);
  check(scene([view('a', [0, 0, 1], 48, [2.125]), above([2.125])]), false);
});

test('单张多段、重复照片、归一化后共线或反向的照片均不能互证', () => {
  check(scene([front()]), false);
  check(scene([front(), view('a', [0, 1, 0], 32)]), false);
  check(scene([front(), view('b', [0, 0, 0.5], 24)]), false);
  check(scene([front(), view('b', [0, 0, -1], -24)]), false);
  check(scene([front(), view('b', [0.6, 0, 0.8], 24)]), true);
});

test('真实遮挡、遮住偏移后的射线、掩膜缺口与分辨率不足不能产生新票', () => {
  for (const x of [2, 1]) {
    const input = scene([front([1.875]), above([1.875])]);
    for (let y = 0; y < 3; y++) input.grid.set(x, y, 3, 1);
    input.inspection = inspectCandidateSeams(input);
    const hits = input.inspection.groups[0].observations.filter(o => o.photoId === 'a');
    assert.ok(hits.every(o => x === 2 ? o.why === 'occluded' : o.why === 'ok'));
    check(input, false);
  }
  const masked = above([2.125]);
  for (let v = 0; v < masked.h; v++) masked.mask[v * masked.w + 91] = 0;
  check(scene([front([2.125]), masked]), false);
  check(scene([front(), view('b', [0, 1, 0], 9)]), false);
});

test('邻线、对照区条纹、阶跃、宽阴影和只亮出一小段的假缝均拒绝', () => {
  check(scene([front([2.5]), above([2.5])]), false);
  check(scene([front([1.75, 2, 2.25]), above()]), false);
  check(scene([front([2.125]), above([2.125, 2.375])]), false);
  check(scene([front(), above([], u => u < 112 ? 110 : 180)]), false);
  check(scene([front(), above([], u => Math.abs(u - 112) < 6 ? 95 : 180)]), false);
  check(scene([front([2], (u, v, d) => v > 97 ? 180 - d : 180), above()]), false);
});

test('多条独立新增缝逐组举证，消失缝不投票，取最弱组分数且不允许漏组', () => {
  const views = () => [front([1, 3.125]), above([1, 3.125])];
  const input = scene(views(), halves, three);
  assert.equal(input.inspection.groups.filter(g => g.change === 'new').length, 2);
  assert.ok(input.inspection.groups.some(g => g.change === 'gone'));
  const result = check(input, true);
  assert.equal(result.score, check(scene([front([2.125]), above([2.125])]), true).score);
  check(scene([front([1, 3]), above([1])], halves, three), false);
  check(scene([front([1]), above([3])], halves, three), false);
  input.inspection.groups.splice(input.inspection.groups.findIndex(g => g.change === 'new'), 1);
  check(input, false);
});

test('同平面投影方向下不能借用另一组的窄线窗口', () => {
  const input = scene([front([1]), above([1])], whole, three);
  const [first, second] = input.inspection.groups;
  for (const [i, obs] of second.observations.entries()) obs.frame = first.observations[i].frame;
  check(input, false);
});

test('无效输入、不可行候选、冒用另一组单元和损坏窗口均保守拒绝', () => {
  const input = scene([front(), above()]);
  for (const bad of [null, {}, { ...input, grid: {} }, { ...input, inspection: { reason: 'ok', groups: [] } },
    { ...input, candidate: { ...input.candidate, physical: { valid: false } } },
    { ...input, candidate: { ...input.candidate, kind: 'merge' } }]) check(bad, false);
  const obs = input.inspection.groups[0].observations.find(o => o.photoId === 'b' && o.frame);
  obs.unit.z += 1;
  check(input, false);
  obs.unit.z -= 1;
  obs.frame.p0[0] = NaN;
  check(input, false);
});
