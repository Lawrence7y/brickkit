// Phase 18-D / D2。全部观测在内存合成，经真实 B3 输出后再校准。
import assert from 'node:assert/strict';
import test from 'node:test';
import { selectBySeams } from '../tools/seam-selection.mjs';
import { calibrateSeamEvidence } from '../tools/seam-calibration.mjs';

const X = [1, 0, 0], Y = [0, 1, 0], Z = [0, 0, 1];
const hit = (photoId, dir, score = 0.9, offsetPx = 0, state = 'strong') => ({
  photoId, dir, state, why: 'ok', profile: { state: 'seam', score, offsetPx, reason: 'narrow-dark-seam' },
});
const a = hit('a', X), b = hit('b', Y), c = hit('c', Z);
const unclear = { ...a, profile: { state: 'unclear', score: 0, offsetPx: null, reason: 'weak-contrast' } };
const flat = { ...a, profile: { state: 'flat', score: 0.9, offsetPx: null, reason: 'flat-surface' } };

function row(id, ...seams) {
  const groups = seams.map((samples, i) => ({
    key: `new|${i}`, change: 'new',
    observations: samples.map(({ profile, ...obs }) => ({
      ...obs, frame: profile && { p0: [0, 0], p1: [20, 0], cross: [0, 20], profile },
    })),
  }));
  return selectBySeams({
    replay: { candidates: [{ id, kind: 'split', physical: { valid: true } }] },
    grid: { colorViews: seams.flat().map(({ photoId }) => ({ photoId })) },
    inspectCandidateSeams: () => ({ reason: 'ok', groups }),
    measureSeamProfile: ({ frame }) => frame.profile,
  }).rows[0];
}
const run = (...rows) => calibrateSeamEvidence({ rows });
const quality = (...obs) => run(row('r', obs))[0].score;
const forceEligible = (r) => ({ ...r, eligible: true, score: 0.9, reason: 'supported' });
function rejected(r) {
  const [result] = run(r);
  assert.equal(result.valid, false);
  assert.equal(result.score, 0);
  assert.ok(result.reason);
}

test('新增临界视角会翻转 B3 排名，校准后仍保留更强的独立证据对', () => {
  const strong = row('s', [a, b]);
  const medium = row('m', [hit('a', X, 0.8), hit('b', Y, 0.8)]);
  assert.ok(strong.score > medium.score);
  assert.ok(!('frame' in strong.groups[0].observations[0]));
  const [before, other] = run(strong, medium);
  assert.ok(before.valid && before.score > other.score && other.score > 0);
  for (const score of [0.49, 0.5, 0.51, 0.55, 0.6]) {
    const added = row('s', [a, b, hit('c', Z, score)]);
    if (score >= 0.5) assert.ok(added.score < medium.score);
    const [after] = run(added);
    assert.ok(after.score >= before.score && after.score - before.score < 0.005);
  }
});

test('同图多段、正背与近共线不能互证，临界分两侧按 B3 处理', () => {
  for (const samples of [[a], [a, a, hit('a', X, 1)], [a, hit('b', [-8, 0, 0])],
    [a, hit('b', [10, 1, 0])], [a, hit('b', Y, 0.4999)], [a, { ...b, profile: null }]]) {
    rejected(forceEligible(row('r', samples)));
  }
  assert.ok(quality(a, hit('b', Y, 0.5)) > 0);
});

test('两侧都影响调和得分，方向更分散及独立第三视角有益，重复视线无益', () => {
  const base = quality(a, b);
  assert.ok(base > quality(a, hit('b', Y, 0.7)));
  assert.ok(quality(a, hit('b', Y, 0.7)) > quality(hit('a', X, 0.7), hit('b', Y, 0.7)));
  assert.ok(base > quality(a, hit('b', [4, 3, 0])));
  assert.ok(quality(a, b, c) > base);
  assert.equal(quality(a, b, ...Array(100).fill(a), hit('d', [-2, 0, 0]), hit('e', [8, 1, 0])), base);
  assert.equal(quality(a, b, { ...c, state: 'unusable', profile: null }), base);
});

test('同图多段看一致性和可测覆盖，重放不增益，离群段不能支配中位数', () => {
  const next = hit('a', X, 0.89, 0.1);
  const coherent = quality(a, next, b);
  assert.ok(coherent > quality(a, b));
  assert.ok(coherent > quality(hit('a', X, 0.9, -2), hit('a', X, 0.89, 2), b));
  assert.ok(quality(a, b) > quality(a, unclear, b));
  assert.equal(quality(a, next, b, ...Array(50).fill(next)), coherent);
  const outlier = hit('a', X, 0.5, 5);
  assert.ok(Math.abs(quality(a, next, outlier, b) - coherent) < 0.02);
  assert.ok(quality(a, hit('a', X, 0.51), hit('a', X, 0.52), b) < quality(a, next, outlier, b));
});

test('偏移只按本机位评估，跨机位符号相同没有加分', () => {
  const shifted = quality(hit('a', X, 0.9, 3), hit('b', Y, 0.9, 3));
  assert.equal(shifted, quality(hit('a', X, 0.9, 3), hit('b', Y, 0.9, -3)));
  assert.ok(shifted > 0 && shifted < quality(a, b));
});

test('任一段平坦都否决，原 flat 只能由该段达到可靠线的新测量纠正', () => {
  for (const obs of [flat, { ...a, state: 'flat', profile: null }, { ...unclear, state: 'flat' },
    hit('a', X, 0.49, 0, 'flat')]) {
    const r = row('r', [a, b, c, obs]);
    rejected(r);
    rejected(forceEligible(r));
  }
  assert.ok(quality(hit('a', X, 0.5, 0, 'flat'), b) > 0);
});

test('每条新增缝独立达标，最弱缝决定总分，原拒绝者和消失缝不能放行', () => {
  const weak = [a, hit('c', Z, 0.57)];
  const [multi] = run(row('r', [a, b, c], weak));
  assert.equal(multi.score, quality(...weak));
  assert.ok(multi.valid && multi.score < quality(a, b, c));
  rejected(forceEligible(row('r', [a, b], [c])));
  rejected(forceEligible(row('r')));
  const r = row('r', [a, b]);
  rejected({ ...r, eligible: false });
  rejected({ ...r, reason: 'physical-invalid' });
  rejected({ ...r, groups: [...r.groups, { ...r.groups[0], key: 'gone', change: 'gone' }] });
  rejected({ ...r, groups: [...r.groups, ...r.groups] });
});

test('行序保留，分组与观测置换、机位重命名不影响结果，纯函数可 JSON 往返', () => {
  const samples = [a, b, c, hit('b', Y, 0.87, -1), hit('d', [1, 1, 1], 0.83)];
  const rows = [row('z', samples, [a, b]), row('f', [a]), row('x', samples)];
  const snapshot = structuredClone(rows);
  const out = run(...rows);
  assert.deepEqual(rows, snapshot);
  assert.deepEqual(out.map((r) => r.id), ['z', 'f', 'x']);
  assert.deepEqual(out, JSON.parse(JSON.stringify(out)));
  assert.deepEqual(out, run(...rows));
  for (const r of snapshot.reverse()) {
    for (const group of r.groups.reverse()) {
      for (const obs of group.observations.reverse()) obs.photoId = `renamed/${obs.photoId}`;
    }
  }
  assert.deepEqual(run(...snapshot).reverse(), out);
  assert.deepEqual(run(), []);
});

test('非法容器和 id 显式失败，损坏方向、观测或测量只拒绝所在行', () => {
  const r = row('r', [a, b]);
  for (const input of [null, {}, { rows: {} }, { rows: [null] }, { rows: [r, r] },
    { rows: [{ id: ' ' }] }, { rows: Array(1) }]) {
    assert.throws(() => calibrateSeamEvidence(input), TypeError);
  }
  for (const bad of [null, { ...a, dir: [0, 0, 0] }, { ...a, dir: [NaN, 0, 1] }, { ...a, photoId: '' },
    { ...a, dir: Z }, { ...a, state: 'unusable' }, { ...a, profile: {} }, { ...a, state: 'unknown' },
    ...[{ score: NaN }, { score: -1 }, { score: 1.1 }, { offsetPx: Infinity }, { offsetPx: null },
      { offsetPx: 6 }, { state: 'unknown' }].map((patch) => ({ ...a, profile: { ...a.profile, ...patch } }))]) {
    const broken = row('bad', [a, b]);
    broken.groups[0].observations.push(bad);
    const [first, second] = run(broken, r);
    assert.ok(!first.valid && first.score === 0 && second.valid);
  }
  rejected({ ...r, score: NaN });
  rejected({ ...r, groups: [null] });
  rejected({ ...r, eligible: 1 });
});
