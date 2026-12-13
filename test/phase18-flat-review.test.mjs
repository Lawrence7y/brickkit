import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { measureSeamProfile } from '../tools/seam-profile.mjs';
import { reviewFlatEvidence } from '../tools/seam-flat-review.mjs';

const clear = { valid: true, score: 1, reason: 'no-flat-conflict' };
function photo(photoId, gray = 160, alpha) {
  const w = 96, h = 96, stride = alpha == null ? 3 : 4;
  const colorImg = new Uint8Array(w * h * stride).fill(gray);
  if (stride === 4) for (let k = 3; k < colorImg.length; k += 4) colorImg[k] = alpha;
  return { w, h, photoId, colorImg, mask: new Uint8Array(w * h).fill(1), cam: { dir: [0, 1, 0] } };
}

function line(id, x = 48, width = 1) {
  const v = photo(id);
  for (let j = 0; j < v.h; j++) {
    const i = 3 * (j * v.w + x);
    v.colorImg.fill(30, i, i + width * 3);
  }
  return v;
}

// 合成一块 2×1 板拆成两块 1×1，顶面投影缝从 (48,32) 到 (48,64)。
function scene(...colorViews) {
  const grid = { xStuds: 2, zStuds: 1, yPlates: 1, colorViews, get: () => 0, idx: (x) => x,
    projectVoxelToView: (x, y, z) => [16 + 32 * x, 32 + 32 * z] };
  const plate = (width) => ({ kind: 'plate', h: 1, size: [width, 1] });
  const catalog = { parts: { full: plate(2), half: plate(1) } };
  const part = (id, code, x) => ({ id, part: code, at: [x, 0, 0], color: 4, rot: 0 });
  const model = { parts: [part('p', 'full', 0)] };
  const candidate = { kind: 'split', physical: { valid: true }, removedIds: ['p'], addedIds: ['a', 'b'],
    model: { parts: [part('a', 'half', 0), part('b', 'half', 1)] } };
  const inspection = inspectCandidateSeams({ model, candidate, grid, catalog });
  assert.equal(inspection.reason, 'ok');
  return { model, candidate, grid, catalog, inspection };
}

const obs = (input) => input.inspection.groups[0].observations;
function reject(input) {
  const result = reviewFlatEvidence(input);
  assert.equal(result.valid, false);
  assert.equal(result.score, 0);
  assert.ok(result.reason);
  return result;
}

test('相同 B1、B2 平坦判定，只有整段缺失暗化余量或截顶才能排除反证', () => {
  for (const gray of [160, 254, 16, 255]) {
    const view = photo('a', gray), input = scene(view);
    assert.equal(obs(input)[0].state, 'flat');
    assert.equal(measureSeamProfile({ view, frame: obs(input)[0].frame }).state, 'flat');
    if (gray === 160 || gray === 254) {
      assert.equal(reject(input).reason, 'flat-not-excluded');
    } else {
      const r = reviewFlatEvidence(input);
      assert.equal(r.valid, true);
      assert.ok(r.score > 0 && r.score < 1);
      assert.equal(r.reason, 'flat-contrast-lost');
      assert.equal(r.details[gray === 255 ? 'saturated' : 'underexposed'], 1);
    }
  }
});

test('局部高光、宽暗带及剖面掩膜边界不足以撤销原始反证', () => {
  const local = photo('glare', 255);
  local.colorImg.fill(150, 3 * 96 * 40, 3 * 96 * 46);
  const edge = photo('edge', 255);
  for (let j = 0; j < edge.h; j++) edge.mask[j * edge.w + 60] = 0;
  for (const v of [local, edge, line('shadow', 39, 19)]) {
    const input = scene(v);
    assert.equal(obs(input)[0].state, 'flat');
    reject(input);
  }
});

test('几乎透明的原始平坦可排除，完全遮挡的原始不可测段不给票也不否决', () => {
  const input = scene(photo('faint', 160, 8), photo('hidden', 160, 0));
  assert.deepEqual(obs(input).map((o) => o.state), ['flat', 'unusable']);
  const result = reviewFlatEvidence(input);
  assert.equal(result.valid, true);
  assert.equal(result.details.translucent, 1);
  assert.equal(result.details.observations, 1);
  assert.deepEqual(reviewFlatEvidence(scene(photo('hidden', 160, 0))), clear);
});

test('按 B3 逐段复测，可靠暗谷可纠正本段，剖面新判平也会否决', () => {
  const input = scene(line('seam'));
  assert.equal(obs(input)[0].state, 'strong');
  obs(input)[0].state = 'flat';
  assert.deepEqual(reviewFlatEvidence(input), clear);
  const flat = scene(photo('flat'));
  obs(flat)[0].state = 'unclear';
  assert.equal(reject(flat).details.conflicts, 1);
  input.inspection.groups.push({ ...flat.inspection.groups[0], key: 'old', change: 'gone' });
  assert.deepEqual(reviewFlatEvidence(input), clear);
});

test('强支持不能掩盖同组或另一条缝的可靠平坦，顺序、命名和继承不影响结果', () => {
  const a = line('a'), b = line('b');
  b.cam.dir = [0.6, 0.8, 0];
  const input = scene(a, b, photo('c', 0), photo('d'));
  assert.deepEqual(obs(input).map((o) => o.state), ['strong', 'strong', 'flat', 'flat']);
  const result = reject(input);
  assert.equal(result.details.conflicts, 2);
  assert.equal(result.details.retained, 1);
  const other = obs(input).pop();
  input.inspection.groups.push({ key: 'second', change: 'new', observations: [other] });
  input.inspection.groups.reverse();
  input.grid = Object.create({ colorViews: input.grid.colorViews.reverse().map((v) => Object.create(v)) });
  input.candidate = { get id() { throw new Error('不应读取候选 ID'); } };
  const snapshot = structuredClone(input.inspection);
  assert.deepEqual(reviewFlatEvidence(input), result);
  assert.deepEqual(input.inspection, snapshot);
});

test('大剪切投影仍是合法 B1 窗口，B2 不可测不改变有无反证', () => {
  for (const [view, expected] of [[line('a'), 'strong'], [photo('b'), 'flat']]) {
    const input = scene(view);
    input.grid.projectVoxelToView = (x, y, z) => [48 + 7 * (x - 1), 32 + 32 * z + 30 * (x - 1)];
    input.inspection = inspectCandidateSeams(input);
    const { state, frame } = obs(input)[0];
    assert.equal(state, expected);
    assert.equal(measureSeamProfile({ view, frame }).reason, 'degenerate-projection');
    if (state === 'flat') reject(input);
    else assert.deepEqual(reviewFlatEvidence(input), clear);
  }
});

test('错误检查、空组、缺图、损坏窗口及非法像素保守拒绝', () => {
  reject(null);
  const input = scene(line('v'));
  for (const groups of [[], [null], [{ change: 'gone' }], [{ change: 'new', key: 'a', observations: [] }]]) {
    reject({ ...input, inspection: { reason: 'ok', groups } });
  }
  reject({ ...input, inspection: { ...input.inspection, reason: 'budget-exceeded' } });
  reject({ ...input, grid: { colorViews: [] } });
  const o = obs(input)[0];
  for (const patch of [{ state: 'bad' }, { dir: [NaN, 1, 0] }, { frame: null }, { frame: { ...o.frame, cross: [0, 0] } }]) {
    obs(input)[0] = { ...o, ...patch };
    reject(input);
  }
  obs(input)[0] = o;
  input.grid.colorViews[0].colorImg = new Float32Array(96 * 96 * 3).fill(NaN);
  reject(input);
});
