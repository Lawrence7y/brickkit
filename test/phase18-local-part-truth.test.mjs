// Phase 18-F1：小夹具只验证离线计数与坐标语义，不作为照片准确率证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { CATALOG, cellsOf } from './helpers/structure-fixture.mjs';

const catalog = { parts: {
  unit: { kind: 'plate', size: [1, 1], h: 1 },
  strip: { kind: 'plate', size: [2, 1], h: 1 },
  square: { kind: 'brick', size: [2, 2], h: 3 },
  side: { kind: 'brick', size: [2, 1], h: 3 },
  wall: { kind: 'snot', size: [2, 1], h: 3, sideFaces: ['+z'] },
  grille: { name: 'Brick 1 x 2 with Grille', kind: 'brick', size: [2, 1], h: 3 },
  cylinder: { name: 'Brick Round 1 x 1 Open Stud', kind: 'round', size: [1, 1], h: 3 },
  left: { kind: 'wedge', size: [2, 2], h: 1, side: 'L' },
  right: { kind: 'wedge', size: [2, 2], h: 1, side: 'R' },
  split: { kind: 'plate', size: [2, 1], h: 1, boxes: [[-1, 0, 0, 1, -0.5, 0.5], [0, 1, 0, 1, -0.5, 0.5]] },
  offset: { kind: 'plate', size: [2, 1], h: 1, boxes: [[-1, 0, 0, 1, -0.5, 0.5], [0, 1, 0, 0.5, -0.5, 0.5]] },
  marker: { occupies: false },
} };
const part = (id, part, at = [0, 0, 0], opts = {}) => ({ id, part, at, color: 4, ...opts });
const dims = (xStuds, yPlates, zStuds) => ({ xStuds, yPlates, zStuds });

function input(size, truth, base, changes) {
  const candidates = changes.map(([id, removedIds, added]) => ({
    id, removedIds, addedIds: added.map((p) => p.id),
    model: { parts: [...added, ...base.filter((p) => !removedIds.includes(p.id))] },
  }));
  return { dims: size, catalog, truth: { parts: truth }, replay: { baseline: { parts: base }, candidates } };
}

test('参考实体最小角固定，侧装方向按格/片换算；无实体标记不移动原点，颜色独立', () => {
  const args = input(dims(2, 6, 1), [
    part('pin', 'side', [0, -3, -1.5], { up: '-x' }), // x 最小值 -3×0.4，沿 y 占 2/0.4 片
    part('cap', 'strip', [-1.2, 2, -1.5]), part('tag', 'marker', [-100, -100, -100]),
  ], [part('old', 'strip', [0, 5, 0])], [
    ['z', ['old'], [part('new', 'strip', [0, 5, 0], { color: 0, rot: 180 })]],
    ['a', ['old'], [part('new', 'strip', [0, 4, 0])]],
    ['b', ['old'], [part('new', 'side', [1.2, 0, 0], { up: '-x' })]],
  ]);
  args.replay.candidates[0].physical = { valid: false };
  const before = structuredClone(args);
  const result = compareLocalParts(args);
  assert.deepEqual(args, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.deepEqual(result.origin, [-1.2, -3, -1.5]);
  assert.deepEqual(result.rows.map((r) => r.id), ['z', 'a', 'b']);
  const [same, shifted, side] = result.rows;
  assert.deepEqual(same, {
    id: 'z', addedCount: 1, removedCount: 1, addedMatches: 1, removedMatches: 1,
    addedColorMatches: 0, removedColorMatches: 1, allAddedExact: true, netMatches: 0,
    added: [{ id: 'new', truthId: 'cap', colorMatch: false, reason: 'color' }],
    removed: [{ id: 'old', truthId: 'cap', colorMatch: true, reason: null }],
  });
  assert.equal(shifted.netMatches, -1);
  assert.equal(shifted.allAddedExact, false);
  assert.equal(side.added[0].truthId, 'pin');
});

test('同号件必须在原位；候选不按自身最小角对齐，不接受近邻、错层、翻面或转向', () => {
  const args = input(dims(5, 1, 1), [part('first', 'strip', [-4, 0, 1]), part('last', 'strip', [-1, 0, 1])],
    [part('old', 'strip', [1, 0, 0])], [
      ['move', ['old'], [part('a', 'strip', [1, 0, 0])]],
      ['near', ['old'], [part('a', 'strip', [0.000001, 0, 0])]],
      ['layer', ['old'], [part('a', 'strip', [0, 0.25, 0])]],
      ['up', ['old'], [part('a', 'strip', [0, 0, 0], { up: '-y' })]],
      ['turn', ['old'], [part('a', 'strip', [0, 0, 0], { rot: 90 })]],
      ['both', ['old'], [part('a', 'strip', [3, 0, 0]), part('b', 'strip', [0, 0, 0])]],
    ]);
  const { rows } = compareLocalParts(args);
  assert.deepEqual(rows.map((r) => r.netMatches), [0, 0, 0, 0, 0, 2]);
  assert.deepEqual(rows.at(-1).added.map((m) => m.truthId), ['last', 'first']);
});

test('普通方砖 90°、矩形 180° 可等价；多盒顺序无关，局部高度、手性与侧凸点朝向不能丢', () => {
  function check(size, kind, rot, replacement = kind) {
    const args = input(size, [part('t', kind)], [part('old', 'unit')], [
      ['r', ['old'], [part('n', replacement, [0, 0, 0], { rot })]],
    ]);
    return compareLocalParts(args).rows[0].allAddedExact;
  }
  assert.equal(check(dims(2, 3, 2), 'square', 90), true);
  assert.equal(check(dims(2, 1, 1), 'split', 180), true);
  assert.equal(check(dims(2, 1, 1), 'offset', 180), false);
  assert.equal(check(dims(2, 1, 1), 'strip', 0, 'split'), false);
  assert.equal(check(dims(2, 1, 2), 'left', 0, 'right'), false);
  assert.equal(check(dims(2, 3, 1), 'wall', 180), false);
  assert.equal(check(dims(2, 3, 1), 'grille', 180), false);
  assert.equal(check(dims(1, 3, 1), 'cylinder', 90), true);
});

test('保留件优先，基线和替换各自一对一，重复占位或空新增不能全中', () => {
  const args = input(dims(2, 1, 1), [part('t0', 'unit'), part('t1', 'unit', [1, 0, 0])], [
    part('old', 'unit', [1, 0, 0], { color: 10 }), part('kept', 'unit'),
  ], [
    ['dup', ['old'], [part('n0', 'unit'), part('n1', 'unit', [1, 0, 0]), part('n2', 'unit', [1, 0, 0])]],
    ['empty', ['old'], []],
  ]);
  const [dup, empty] = compareLocalParts(args).rows;
  assert.deepEqual(dup.added.map((r) => r.truthId), [null, 't1', null]);
  assert.equal(dup.addedMatches, 1);
  assert.equal(dup.removedMatches, 1);
  assert.equal(dup.removedColorMatches, 0);
  assert.equal(dup.allAddedExact, false);
  assert.equal(empty.netMatches, -1);
  assert.equal(empty.allAddedExact, false);
  args.replay.candidates = [];
  assert.deepEqual(compareLocalParts(args), { origin: [0, 0, 0], rows: [] });
});

test('拒绝不完整或重复差集、保留件被改写、候选与模型重名', () => {
  const args = input(dims(1, 1, 1), [part('t', 'unit')], [part('a', 'unit'), part('b', 'unit', [1, 0, 0])],
    [['c', ['a'], [part('n', 'unit')]]]);
  for (const mutate of [
    (c) => { c.removedIds = []; }, (c) => { c.addedIds = []; }, (c) => { c.removedIds = ['b']; },
    (c) => { c.addedIds = ['n', 'n']; }, (c) => { c.addedIds = ['a']; }, (c) => { delete c.removedIds; },
    (c) => { c.model.parts[0].id = 'b'; }, (c) => { c.model.parts[1] = part('b', 'unit'); },
    (c, data) => data.replay.candidates.push(c), (c, data) => data.truth.parts.push(part('t', 'unit')),
    (c, data) => data.replay.baseline.parts.push(part('a', 'unit')),
  ]) {
    const data = structuredClone(args);
    mutate(data.replay.candidates[0], data);
    assert.throws(() => compareLocalParts(data), /Ids|改写|重复/);
  }
});

test('尺寸及数值异常显式失败，不把非法坐标静默退回原点', () => {
  const args = input(dims(1, 1, 1), [part('t', 'unit')], [part('a', 'unit')], []);
  for (const size of [dims(1, 2, 1), dims(0, 1, 1), dims(1, 1, 1.5), null]) {
    assert.throws(() => compareLocalParts({ ...args, dims: size }), /dims/);
  }
  const distant = part('t', 'unit', [1e10, 0, 0]);
  assert.throws(() => compareLocalParts({ ...args, truth: { parts: [distant] } }), /精度/);
  for (const p of [part('a', 'missing'), part('a', 'marker'), part('a', 'unit', [NaN, 0, 0]),
    part('a', 'unit', [0, 0, Infinity]), part('a', 'unit', [0, 0, 0], { rot: 45 })]) {
    assert.throws(() => compareLocalParts({ ...args, truth: { parts: [p] } }), /目录|实体|无效/);
  }
});

test('原始 replayCandidates 全量输出可直接核对，保留物理无效行及顺序', () => {
  const size = dims(4, 6, 2);
  const grid = new VoxelGrid(size);
  const model = { format: 'brickbuild', parts: [part('bottom', '3001', [0, 0, 0], { step: 2, rot: 0 }),
    part('upper', '3001', [0, 3, 0], { step: 1, rot: 0 })] };
  for (const p of model.parts) for (const cell of cellsOf(p)) grid.set(...cell, 1);
  const replay = replayCandidates({ model, catalog: CATALOG, grid });
  assert.ok(replay.candidates.some((c) => !c.physical.valid));
  const before = structuredClone(replay);
  const { rows } = compareLocalParts({ replay, truth: model, catalog: CATALOG, dims: size });
  assert.deepEqual(rows.map((r) => r.id), replay.candidates.map((c) => c.id));
  assert.ok(rows.every((r) => r.removedMatches === r.removedCount));
  assert.deepEqual(replay, before);
});
