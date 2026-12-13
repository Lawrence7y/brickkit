// Phase 18-F1 / F4：`tools/local-seam-metrics.mjs` 的注入夹具测试。
//
// 夹具全部是内存里的合成数据：参考标注函数 `labelUnit` 与像素测量函数 `measureSeamProfile`
// 都由本文件注入，不含真值文件、评分报告、样本名或历史 out 产物。
// 另有一组用**真实** `measureSeamProfile` 的像素用例，只核对接缝像素判据的 TP/TN 口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { evaluateLocalSeams } from '../tools/local-seam-metrics.mjs';
import { measureSeamProfile } from '../tools/seam-profile.mjs';
import { replayCandidates } from '../tools/candidate-replay.mjs';
import { inspectCandidateSeams } from '../tools/seam-visibility.mjs';
import { createSeamReference } from '../tools/reference-seams.mjs';

const FRAME = { p0: [10, 40], p1: [90, 40], cross: [0, 16] };
const FACE = 'top';

const camera = (photoId, dir = [0, 0, 1]) => ({
  photoId, cam: { dir }, w: 8, h: 8,
  mask: new Uint8Array(64).fill(1), colorImg: new Uint8Array(64 * 3).fill(170),
});
const VIEWS = [camera('front'), camera('right', [1, 0, 0]), camera('top', [0, 1, 0])];
const GRID = { colorViews: VIEWS };

const unit = (axis, x, y = 0, z = 0, plane = x) => ({ axis, plane, x, y, z });
const unitKey = (u) => `${u.axis}|${u.x}|${u.y}|${u.z}`;

const observation = (u, photoId, face = FACE, extra = {}) => ({
  photoId, face, unit: u, state: 'strong', why: 'ok', frame: FRAME, ...extra,
});
const noFrame = (u, photoId, face = FACE) => ({
  photoId, face, unit: u, state: 'unusable', why: 'occluded', frame: null,
});
const group = (key, change, observations) => ({ key, change, observations });
const entry = (id, groups, reason = 'ok') => ({ id, inspection: { reason, groups } });

/** 参考标注表：`axis|x|y|z` → 标注；缺省为 unknown（参考无法判定）。 */
function labeler(table, options = {}) {
  const calls = [];
  const fn = ({ unit: u, grid }) => {
    calls.push({ unit: u, grid });
    if (options.throws) throw new Error('label failure');
    const hit = table[unitKey(u)];
    return hit ? structuredClone(hit) : { label: 'unknown', reason: 'no-reference-cell', visibleIn: [], segments: [] };
  };
  fn.calls = calls;
  return fn;
}

const labeled = (label, visibleIn = ['front'], reason = 'reference') => ({
  label, reason, visibleIn,
  segments: visibleIn.map((photoId) => ({ photoId, face: FACE, p0: [10, 40], p1: [90, 40] })),
});

/** 剖面测量表：`photoId` 或 `photoId|state` → 结果；缺省抛错（测试不得靠隐式默认放行）。 */
function profiler(table) {
  const calls = [];
  const fn = ({ view, frame }) => {
    calls.push({ photoId: view.photoId, frame });
    const hit = table[view.photoId];
    if (!hit) throw new Error(`未被夹具预期的测量: ${view.photoId}`);
    return hit;
  };
  fn.calls = calls;
  return fn;
}

/** 输出里不允许出现 NaN / Infinity（JSON 会把它悄悄变成 null，掩盖缺陷）。 */
function assertFinite(out) {
  const walk = (v, path) => {
    if (typeof v === 'number') {
      assert.ok(Number.isFinite(v), `${path} 不是有限数: ${v}`);
      return;
    }
    if (Array.isArray(v)) { v.forEach((item, i) => walk(item, `${path}[${i}]`)); return; }
    if (v && typeof v === 'object') {
      for (const [k, item] of Object.entries(v)) walk(item, `${path}.${k}`);
    }
  };
  walk(out, 'out');
}

const seam = (score = 0.8) => ({ state: 'seam', score, offsetPx: 0, reason: 'narrow-dark-seam' });
const flat = (score = 0.9) => ({ state: 'flat', score, offsetPx: null, reason: 'flat-surface' });
const unclear = () => ({ state: 'unclear', score: 0, offsetPx: null, reason: 'weak-contrast' });

const run = (entries, table, options = {}) => evaluateLocalSeams({
  entries,
  grid: options.grid ?? GRID,
  labelUnit: options.labelUnit ?? labeler(table.labels ?? {}, options),
  measureSeamProfile: options.measure ?? profiler(table.profiles ?? {}),
});

test('正控：新增缝要求 seam、消失缝要求 solid，两侧像素各计 TP / TN', () => {
  const a = unit('z', 0), b = unit('z', 1), c = unit('x', 2, 0, 0);
  const labels = {
    [unitKey(a)]: labeled('seam', ['front', 'right']),
    [unitKey(b)]: labeled('solid', ['front']),
    [unitKey(c)]: labeled('solid', ['front']),
  };
  const entries = [entry('candidate-1', [
    group('new|z:1', 'new', [observation(a, 'front'), observation(b, 'front')]),
    group('gone|x:2', 'gone', [observation(c, 'front')]),
  ])];
  // 逐条测量按顺序给出：参考 seam 处测得窄缝（TP），两处参考实心测得平坦（TN）。
  const seq = [seam(0.82), flat(), flat()];
  const out = run(entries, { labels }, { measure: () => seq.shift() });

  assert.equal(out.rows.length, entries.length);
  const [row] = out.rows;
  assert.deepEqual([row.newStatus, row.goneStatus, row.changeStatus], ['mismatch', 'match', 'mismatch']);
  assert.equal(row.units.length, 3, '按 axis,x,y,z 去重');
  assert.deepEqual(row.units.map((u) => [u.axis, u.x, u.change, u.label, u.status]), [
    ['z', 0, 'new', 'seam', 'match'],
    ['z', 1, 'new', 'solid', 'mismatch'],
    ['x', 2, 'gone', 'solid', 'match'],
  ]);
  // front 一张图上一测三缝（同一 photoId 不同单位各自独立计数）。
  assert.deepEqual(out.cases.map((c) => [c.x, c.label, c.outcome, c.state]), [
    [0, 'seam', 'tp', 'seam'],
    [1, 'solid', 'tn', 'flat'],
    [2, 'solid', 'tn', 'flat'],
  ]);
  assert.deepEqual(
    [out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn],
    [1, 0, 2, 0],
  );
  assert.equal(out.metrics.precision, 1);
  assert.equal(out.metrics.recall, 1);
  assert.equal(out.metrics.f1, 1);
  assert.equal(out.metrics.duplicates, 0);
  assert.equal(out.contract.scope.includes('全图'), true, '口径必须说明指标只限候选窗口');
  assert.deepEqual(structuredClone(out), out, '结果必须可 JSON 序列化');
  assert.ok(!JSON.stringify(out).includes('colorImg'), '不得带像素');
  assertFinite(out);
});

test('负控：参考是连续实心却在同位置测成可靠窄缝 = FP', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('seam'), [unitKey(b)]: labeled('solid') };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    observation(a, 'front'), observation(b, 'front'),
  ])])];
  const seq = [flat(), seam(0.9)];
  const out = run(entries, { labels }, { measure: () => seq.shift() });
  assert.deepEqual(out.cases.map((c) => [c.label, c.outcome]), [['seam', 'fn'], ['solid', 'fp']]);
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 1, 0, 1]);
  assert.equal(out.metrics.precision, 0);
  assert.equal(out.metrics.recall, 0);
  assert.equal(out.metrics.f1, 0);
  assert.deepEqual([out.rows[0].newStatus, out.rows[0].changeStatus], ['mismatch', 'mismatch']);
});

test('移缝：参考有 seam 但检测器测成平坦 = FN，且与结构一致性互不影响', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam') };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [observation(a, 'front')])])];
  const out = run(entries, { labels, profiles: { front: flat() } });
  assert.equal(out.rows[0].changeStatus, 'match', '结构一致性来自参考几何，不受像素漏检影响');
  assert.deepEqual(out.cases.map((c) => [c.outcome, c.reason]), [['fn', 'flat-on-seam']]);
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 0, 0, 1]);
  assert.equal(out.metrics.precision, null);
  assert.equal(out.metrics.recall, 0);
  assert.equal(out.metrics.f1, null, 'precision 分母为 0 时 f1 同样是 null');
  assert.deepEqual(out.metrics.denominators, {
    predictedPositive: 0, actualPositive: 1, measurable: 1, excluded: 0,
  });
});

test('分数未到可靠线：state=seam 但 score<0.5 只按「未检出」计，不冒充 TP', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('seam'), [unitKey(b)]: labeled('solid') };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    observation(a, 'front'), observation(b, 'front'),
  ])])];
  const seq = [seam(0.49), seam(0.49)];
  const out = run(entries, { labels }, { measure: () => seq.shift() });
  assert.deepEqual(out.cases.map((c) => [c.label, c.outcome, c.reliable, c.reason]), [
    ['seam', 'fn', false, 'low-score-seam'],
    ['solid', 'tn', false, 'low-score-seam'],
  ]);
});

test('unknown 不空通过：参考无法判定既不算 match 也不算 TP/TN', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: { label: 'unknown', reason: 'occluded-in-reference', visibleIn: [], segments: [] } };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [observation(a, 'front')])])];
  const out = run(entries, { labels, profiles: { front: seam(0.9) } });
  assert.deepEqual([out.rows[0].newStatus, out.rows[0].changeStatus], ['unknown', 'unknown']);
  assert.equal(out.rows[0].visibleNew, false);
  assert.deepEqual(out.cases.map((c) => [c.outcome, c.reason]), [['excluded', 'label-unknown']],
    '未知参考只留一条排除记录，不产生 TP/TN');
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 0, 0, 0]);
  assert.equal(out.metrics.precision, null);
  assert.equal(out.metrics.f1, null);
  assert.deepEqual(out.metrics.excluded.byReason, { 'label-unknown': 1 });
  assert.deepEqual(out.metrics.excluded.byLabel, { seam: 0, solid: 0, void: 0, unknown: 1 },
    '排除计数必须按标签分桶，不得出现 NaN');
  assertFinite(out);
});

test('void 是局部缺实体矛盾：新增与消失两个方向都判 mismatch', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('void'), [unitKey(b)]: labeled('void') };
  const entries = [entry('candidate-1', [
    group('new|z:1', 'new', [observation(a, 'front')]),
    group('gone|z:1', 'gone', [observation(b, 'front')]),
  ])];
  const out = run(entries, { labels });
  assert.deepEqual([out.rows[0].newStatus, out.rows[0].goneStatus, out.rows[0].changeStatus],
    ['mismatch', 'mismatch', 'mismatch']);
  const excluded = out.cases.map((c) => [c.outcome, c.reason]);
  assert.equal(excluded.length, 2);
  for (const item of excluded) assert.deepEqual(item, ['excluded', 'label-void']);
  assert.deepEqual(out.metrics.excluded.byReason, { 'label-void': 2 });
  assert.deepEqual(out.metrics.excluded.byLabel, { seam: 0, solid: 0, void: 2, unknown: 0 });
  assert.equal(out.metrics.excluded.total, 2);
});

test('excluded 明细：缺窗口 / 缺视图 / 参考未确认同 face 可见 / 检测器看不清 都不得冒充真阴性', () => {
  const noWindow = unit('z', 0);
  const noView = unit('z', 1);
  const wrongFace = unit('z', 2);
  const blurred = unit('z', 3);
  const labels = {
    [unitKey(noWindow)]: labeled('solid'),
    [unitKey(noView)]: labeled('solid', ['missing-photo']),
    [unitKey(wrongFace)]: {
      label: 'solid', reason: 'reference', visibleIn: ['front'],
      segments: [{ photoId: 'front', face: 'side-z+', p0: [10, 40], p1: [90, 40] }],
    },
    [unitKey(blurred)]: labeled('solid'),
  };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    noFrame(noWindow, 'front'),
    observation(noView, 'missing-photo'),
    observation(wrongFace, 'front'),
    observation(blurred, 'front'),
  ])])];
  const out = run(entries, {
    labels,
    profiles: { front: unclear(), 'missing-photo': unclear() },
  });
  assert.deepEqual(out.cases.map((c) => c.reason), [
    'no-window', 'no-view', 'not-visible-in-reference', 'detector-unclear',
  ]);
  assert.deepEqual(out.metrics.excluded.byReason, {
    'no-window': 1, 'no-view': 1, 'not-visible-in-reference': 1, 'detector-unclear': 1,
  });
  assert.deepEqual(out.metrics.excluded.byLabel, { seam: 0, solid: 4, void: 0, unknown: 0 });
  assert.equal(out.metrics.excluded.total, 4);
  assert.equal(out.metrics.excluded.negatives, 4, '四个 solid 观察被排除，一个都不能算 TN');
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 0, 0, 0]);
  assert.equal(out.metrics.f1, null);
  assert.equal(out.metrics.duplicates, 0);
});

test('重复：同一 (axis,x,y,z,photoId,face) 跨候选只测一次，重复只计入 duplicates', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam') };
  const entries = [
    entry('candidate-1', [group('new|z:1', 'new', [observation(a, 'front')])]),
    entry('candidate-2', [group('new|z:1', 'new', [observation(a, 'front')])]),
  ];
  const profiles = { front: seam(0.7) };
  const measure = profiler(profiles);
  const out = run(entries, { labels, profiles }, { measure });
  assert.equal(measure.calls.length, 1, '像素测量只发生一次');
  assert.equal(out.metrics.tp, 1);
  assert.equal(out.metrics.duplicates, 1);
  assert.equal(out.cases.length, 1);
  assert.deepEqual(out.rows.map((r) => r.changeStatus), ['match', 'match']);
});

test('同组跨机位：同一单位在两个机位各算一条观察，不被合并', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam', ['front', 'right']) };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    observation(a, 'front'), observation(a, 'right'),
  ])])];
  const out = run(entries, { labels, profiles: { front: seam(0.9), right: flat() } });
  assert.equal(out.cases.length, 2);
  assert.deepEqual(out.cases.map((c) => [c.photoId, c.outcome]), [['front', 'tp'], ['right', 'fn']]);
  assert.deepEqual([out.metrics.tp, out.metrics.fn], [1, 1]);
  assert.equal(out.metrics.precision, 1);
  assert.equal(out.metrics.recall, 0.5);
  assert.equal(out.rows[0].units.length, 1, '同一 photoId/face 之外的重复不新增单位');
});

test('visibleNew：每条独立新增缝都要有一个参考 seam 单位在某张图上几何可见', () => {
  const visible = unit('z', 0);
  const hidden = unit('z', 1);
  const labels = {
    [unitKey(visible)]: labeled('seam', ['front']),
    [unitKey(hidden)]: { label: 'seam', reason: 'reference', visibleIn: [], segments: [] },
  };
  const oneVisible = entry('candidate-1', [group('new|z:1', 'new', [
    observation(visible, 'front'), observation(hidden, 'front'),
  ])]);
  const noneVisible = entry('candidate-2', [group('new|z:9', 'new', [
    observation(hidden, 'front'),
  ])]);
  const noNew = entry('candidate-3', [group('gone|z:4', 'gone', [
    observation(visible, 'front'),
  ])]);
  const out = run([oneVisible, noneVisible, noNew], {
    labels, profiles: { front: seam(0.9) },
  });
  assert.deepEqual(out.rows.map((r) => r.visibleNew), [true, false, false]);
});

test('零分母与空集：precision / recall / f1 一律 null，不写 0 或 1 冒充', () => {
  const empty = evaluateLocalSeams({ entries: [], grid: GRID, labelUnit: labeler({}) });
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.cases, []);
  assert.deepEqual([empty.metrics.tp, empty.metrics.fp, empty.metrics.tn, empty.metrics.fn], [0, 0, 0, 0]);
  assert.deepEqual(
    [empty.metrics.precision, empty.metrics.recall, empty.metrics.f1],
    [null, null, null],
  );
  assert.equal(empty.metrics.excluded.total, 0);
  assert.deepEqual(empty.metrics.denominators, {
    predictedPositive: 0, actualPositive: 0, measurable: 0, excluded: 0,
  });
  assert.deepEqual(structuredClone(empty), empty);
});

test('异常输入：缺 inspection / 非 ok 原因 / 非法分组或观测都判 unknown，不空通过', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam') };
  const entries = [
    { id: 'no-inspection' },
    { id: 'bad-reason', inspection: { reason: 'no-view-data', groups: [] } },
    entry('bad-group', [{ key: 'new|z:1', change: 'sideways', observations: [] }]),
    entry('bad-observation', [group('new|z:1', 'new', [{ unit: { axis: 'q', x: 0, y: 0, z: 0 }, photoId: 'front' }])]),
    entry('missing-photo-id', [group('new|z:1', 'new', [{ unit: a, face: FACE, state: 'strong', frame: FRAME }])]),
  ];
  const out = run(entries, { labels, profiles: { front: seam(0.9) } });
  assert.deepEqual(out.rows.map((r) => r.changeStatus), [
    'unknown', 'unknown', 'unknown', 'unknown', 'unknown',
  ]);
  assert.deepEqual(out.rows.map((r) => r.inspectionReason), [
    'no-inspection', 'no-view-data', 'ok', 'ok', 'ok',
  ]);
  assert.deepEqual(out.rows.map((r) => r.anomaly), [
    'no-inspection', 'inspect-no-view-data', 'invalid-group', 'invalid-observation', 'invalid-observation',
  ]);
  assert.equal(out.metrics.tp, 0, '异常行不得产生任何测量单位');
  assert.equal(out.cases.length, 0);
  // visibleNew 只看参考几何能否投影出可见段，与「观测形状是否非法」互不影响：
  // 最后一行参考确实标出 seam 且在 front 有投影段，因此它仍为 true，但整行状态是 unknown。
  assert.deepEqual(out.rows.map((r) => r.visibleNew), [false, false, false, false, true]);
});

test('错误输入：结构非法直接抛 TypeError，不返回「空集通过」', () => {
  assert.throws(() => evaluateLocalSeams(), TypeError);
  assert.throws(() => evaluateLocalSeams({ entries: [], grid: GRID }), TypeError);
  assert.throws(() => evaluateLocalSeams({ entries: {}, grid: GRID, labelUnit: labeler({}) }), TypeError);
});

test('注入函数抛错：标注抛错退化为 unknown，测量抛错退化为 excluded，绝不伪造分数', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    observation(a, 'front'), observation(b, 'front'),
  ])])];
  const throwingLabel = run(entries, {}, { labelUnit: labeler({}, { throws: true }) });
  assert.deepEqual(throwingLabel.rows[0].units.map((u) => [u.label, u.labelReason]), [
    ['unknown', 'label-threw'],
    ['unknown', 'label-threw'],
  ]);
  assert.equal(throwingLabel.rows[0].newStatus, 'unknown');
  assert.equal(throwingLabel.rows[0].changeStatus, 'unknown');

  const labels = { [unitKey(a)]: labeled('solid') };
  const throwingMeasure = run([entry('candidate-1', [group('new|z:1', 'new', [observation(a, 'front')])])],
    { labels }, { measure: () => { throw new Error('boom'); } });
  assert.deepEqual(throwingMeasure.cases.map((c) => [c.outcome, c.reason, c.score]), [
    ['excluded', 'detector-invalid', null],
  ]);
  assert.equal(throwingMeasure.metrics.tn, 0, '抛错的测量不能算真阴性');
});

test('不修改入参、不调用标注以外的网格接口、结果可 JSON 序列化', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('seam'), [unitKey(b)]: labeled('solid') };
  const entries = [entry('candidate-1', [
    group('new|z:1', 'new', [observation(a, 'front'), observation(b, 'front')]),
    group('gone|z:2', 'gone', [observation(b, 'right')]),
  ])];
  const grid = { colorViews: VIEWS.map((v) => ({ ...v })), projectVoxelToView: () => { throw new Error('禁止调用'); } };
  const entriesJson = JSON.stringify(entries);
  const viewsJson = JSON.stringify(grid.colorViews);
  const fn = labeler(labels);
  const out = run(entries, { labels }, { grid, labelUnit: fn });
  assert.equal(JSON.stringify(entries), entriesJson, 'entries 必须逐字不变');
  assert.equal(JSON.stringify(grid.colorViews), viewsJson, '网格视图必须逐字不变（不含函数字段）');
  assert.equal(fn.calls.length, 2, '同一单位只标注一次（跨机位/跨分组复用）');
  assert.deepEqual(fn.calls.map((c) => unitKey(c.unit)).sort(), [unitKey(a), unitKey(b)].sort());
  assert.equal(out.rows[0].units.length, 3, '同一格在 new 与 gone 下各留一行，change 语义不被合并');
  assert.deepEqual(structuredClone(out), out);
});

test('确定性：同一输入重复调用结果逐字相同（无随机、无全局可变状态）', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('seam'), [unitKey(b)]: labeled('solid') };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    observation(a, 'front'), observation(b, 'front'),
  ])])];
  const once = run(entries, { labels, profiles: { front: seam(0.7) } });
  const twice = run(entries, { labels, profiles: { front: seam(0.7) } });
  assert.deepEqual(twice, once);
  assert.equal(JSON.stringify(twice), JSON.stringify(once));
});

test('缺 colorViews：结构层照常判定，像素层一律按 no-view 排除且不调用测量', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('solid') };
  const entries = [entry('candidate-1', [group('gone|z:9', 'gone', [observation(a, 'front')])])];
  const measure = profiler({ front: flat() });
  const out = run(entries, { labels }, { grid: {}, measure });
  assert.equal(out.rows[0].changeStatus, 'match', '参考几何判定不依赖像素');
  assert.deepEqual(out.cases.map((c) => [c.outcome, c.reason]), [['excluded', 'no-view']]);
  assert.equal(measure.calls.length, 0, '没有可查的视图就不测量');
  assert.equal(out.metrics.tn, 0, '缺视图不得算真阴性');
});

// ── 真实 B1 观察形状：不可测观测**没有 face** ─────────────────────────────────
// `tools/seam-visibility.mjs` 的 inspect 只在 `frame` 非空时并入 `face`，不可测时只回
// `{ unit, photoId, dir, state: 'unusable', why, frame: null }`。修复前这会把整行判成
// `anomaly: 'invalid-observation'` → `newStatus: 'match'` 却 `changeStatus: 'unknown'`。

/** 真实 B1 的不可测观测形状（注意：没有 face 字段）。 */
const b1Unusable = (u, photoId, why = 'grazing') => ({
  photoId, unit: u, dir: [0, -1, 0], state: 'unusable', why, frame: null,
});

test('真实 B1 形状：不可测观测没有 face 时保留单位标签，只计入像素排除，不污染 changeStatus', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam', ['front']) };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    b1Unusable(a, 'right'), observation(a, 'front'),
  ])])];
  const measure = profiler({ front: seam(0.9) });
  const out = run(entries, { labels }, { measure });

  const [row] = out.rows;
  assert.equal(row.anomaly, null, '合法不可测不是异常');
  assert.deepEqual([row.newStatus, row.goneStatus, row.changeStatus], ['match', 'none', 'match'],
    '不可测只影响像素层，结构一致性照参考标签');
  assert.equal(row.units.length, 1);
  assert.deepEqual(row.units.map((u) => [u.label, u.labelReason, u.visibleIn, u.status]),
    [['seam', 'reference', ['front'], 'match']], '单位结构标签必须保留');

  assert.deepEqual(out.cases.map((c) => [c.photoId, c.face, c.outcome, c.reason, c.state]), [
    ['right', null, 'excluded', 'unusable-grazing', null],
    ['front', FACE, 'tp', 'reliable-seam', 'seam'],
  ]);
  assert.deepEqual(measure.calls.map((c) => c.photoId), ['front'], '不可测观测不测量，也不虚构 face');
  assert.equal(out.metrics.tp, 1);
  assert.deepEqual(out.metrics.excluded.byReason, { 'unusable-grazing': 1 });
  assert.equal(out.metrics.excluded.positives, 1, '被排除的正例要显式暴露成潜在 FN');
  assert.equal(out.metrics.excluded.byLabel.seam, 1);
  assertFinite(out);
});

test('只有不可测视角：全程零测量也不得把 changeStatus 判成 unknown 或 match 之外的任何东西', () => {
  const a = unit('z', 0), b = unit('z', 1);
  const labels = { [unitKey(a)]: labeled('seam', ['front']), [unitKey(b)]: labeled('seam', ['front']) };
  const entries = [entry('candidate-1', [group('new|z:1', 'new', [
    b1Unusable(a, 'right'), b1Unusable(a, 'top', 'occluded'),
    b1Unusable(b, 'right', 'no-face'),
  ])])];
  const measure = profiler({});
  const out = run(entries, { labels }, { measure });

  assert.equal(out.rows[0].anomaly, null);
  assert.deepEqual([out.rows[0].newStatus, out.rows[0].changeStatus], ['match', 'match']);
  assert.equal(measure.calls.length, 0);
  assert.deepEqual(out.cases.map((c) => c.reason), ['unusable-grazing', 'unusable-occluded', 'unusable-no-face']);
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 0, 0, 0]);
  assert.deepEqual([out.metrics.precision, out.metrics.recall, out.metrics.f1], [null, null, null]);
  assert.equal(out.metrics.excluded.total, 3);
  assert.equal(out.metrics.excluded.positives, 3);
  assert.deepEqual(out.metrics.denominators, {
    predictedPositive: 0, actualPositive: 0, measurable: 0, excluded: 3,
  });
  assert.equal(out.metrics.states.seam, 0, 'states 只统计真正跑过的测量');
  assert.equal(out.metrics.duplicates, 0);
});

test('不可测观测按 unit + photoId 跨候选去重，不重复计入排除', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam', ['front']) };
  const entries = [
    entry('candidate-1', [group('new|z:1', 'new', [b1Unusable(a, 'right')])]),
    entry('candidate-2', [group('new|z:1', 'new', [b1Unusable(a, 'right'), b1Unusable(a, 'top', 'occluded')])]),
  ];
  const out = run(entries, { labels }, { measure: profiler({}) });
  assert.deepEqual(out.cases.map((c) => [c.photoId, c.reason]), [
    ['right', 'unusable-grazing'], ['top', 'unusable-occluded'],
  ]);
  assert.equal(out.metrics.duplicates, 1);
  assert.equal(out.metrics.excluded.total, 2);
  assert.deepEqual(out.rows.map((r) => r.changeStatus), ['match', 'match']);
});

test('缺 photoId 或「可测却缺 face」仍然是非法观测：不给 face 猜面、不空通过', () => {
  const a = unit('z', 0);
  const labels = { [unitKey(a)]: labeled('seam', ['front']) };
  const entries = [
    // 不可测但连 photoId 都没有：无法按 unit+photoId 去重，属于契约破坏。
    entry('no-photo-id', [group('new|z:1', 'new', [
      { unit: a, dir: [0, -1, 0], state: 'unusable', why: 'grazing', frame: null },
    ])]),
    // 可测（state 非 unusable）却没有 face：定位不到外露面，必须拒绝。
    entry('measurable-without-face', [group('new|z:1', 'new', [
      { photoId: 'front', unit: a, dir: [0, 0, 1], state: 'strong', why: 'ok', frame: FRAME },
    ])]),
  ];
  const out = run(entries, { labels }, { measure: profiler({ front: seam(0.9) }) });
  assert.deepEqual(out.rows.map((r) => [r.anomaly, r.changeStatus]), [
    ['invalid-observation', 'unknown'],
    ['invalid-observation', 'unknown'],
  ]);
  assert.equal(out.cases.length, 0, '被拒绝的观测不产生像素记录');
  assert.equal(out.metrics.tp, 0);
});

// ── 真实像素：只用 measureSeamProfile，验证 TP / TN 的真实口径 ──────────────────
const W = 128;
function realView(photoId, dark) {
  const colorImg = new Uint8Array(W * W * 3).fill(170);
  const mask = new Uint8Array(W * W).fill(1);
  for (let v = 20; v < 110; v++) {
    const i = (v * W + 64) * 3;
    colorImg[i] = dark;
    colorImg[i + 1] = dark;
    colorImg[i + 2] = dark;
  }
  return {
    photoId, w: W, h: W, mask, colorImg, cam: { dir: [0, 0, 1] },
  };
}
const REAL_FRAME = { p0: [64, 30], p1: [64, 100], cross: [16, 0] };

test('真实像素：深色窄线判 seam 记 TP，同一位置上纯色平坦判 flat 记 TN', () => {
  const line = realView('with-line', 40);
  const blank = realView('blank', 170);
  const grid = { colorViews: [line, blank] };
  const a = unit('z', 0), b = unit('z', 1);
  const visible = (photoId) => ({
    label: photoId === 'with-line' ? 'seam' : 'solid',
    reason: 'reference',
    visibleIn: [photoId],
    segments: [{ photoId, face: FACE, p0: [64, 30], p1: [64, 100], cross: [16, 0] }],
  });
  const entries = [entry('candidate-1', [
    group('new|z:1', 'new', [
      { photoId: 'with-line', face: FACE, unit: a, state: 'strong', why: 'ok', frame: REAL_FRAME },
      { photoId: 'blank', face: FACE, unit: b, state: 'flat', why: 'ok', frame: REAL_FRAME },
    ]),
  ])];
  const out = evaluateLocalSeams({
    entries,
    grid,
    labelUnit: ({ unit: u }) => visible(u.x === 0 ? 'with-line' : 'blank'),
  });
  assert.deepEqual(out.cases.map((c) => [c.photoId, c.label, c.state, c.outcome]), [
    ['with-line', 'seam', 'seam', 'tp'],
    ['blank', 'solid', 'flat', 'tn'],
  ]);
  assert.ok(out.cases[0].score >= 0.5);
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [1, 0, 1, 0]);
  assert.equal(out.metrics.precision, 1);
  assert.equal(out.metrics.recall, 1);
  assert.equal(out.metrics.f1, 1);
  assert.deepEqual(out.metrics.states, { seam: 1, flat: 1, unclear: 0, unusable: 0 });
  // 同一个冻结检测器在无参考标签时也能独立给出结论：这里只断言标签没有被回写进测量。
  assert.equal(measureSeamProfile({ view: line, frame: REAL_FRAME }).state, 'seam');
});

// ── 端到端：真实 `inspectCandidateSeams`（B1）+ 真实 `createSeamReference`（F2）────────
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const E2E_CATALOG = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const E2E_DIMS = { xStuds: 2, zStuds: 1, yPlates: 3 };
const e2ePart = (id, code, x = 0) => ({ id, part: code, at: [x, 0, 0], color: 4, rot: 0, step: 1 });
const WHOLE = [e2ePart('brick', '3004')];
const HALVES = [e2ePart('a', '3005', 0), e2ePart('b', '3005', 1)];

/** 半格占用的整数格（与 `partBoxes` 同口径，向内取整）。 */
function cellsOf(part) {
  const lo = (v) => Math.ceil(v - 1e-6) + 0;
  const cells = [];
  for (const b of partBoxes(part, E2E_CATALOG.parts[part.part])) {
    for (let y = lo(b.y0); y < Math.floor(b.y1 + 1e-6); y++) {
      for (let z = lo(b.z0); z < Math.floor(b.z1 + 1e-6); z++) {
        for (let x = lo(b.x0); x < Math.floor(b.x1 + 1e-6); x++) cells.push([x, y, z]);
      }
    }
  }
  return cells;
}

const e2eCamera = (photoId, dir, project, paint = null) => {
  const w = 128, h = 128;
  const colorImg = new Uint8Array(w * h * 3).fill(170);
  if (paint) for (let v = paint.v0; v <= paint.v1; v++) {
    const i = (v * w + paint.u) * 3;
    colorImg[i] = 40;
    colorImg[i + 1] = 40;
    colorImg[i + 2] = 40;
  }
  return {
    photoId, cam: { dir }, w, h, project, mask: new Uint8Array(w * h).fill(1), colorImg,
  };
};
const FRONT = e2eCamera('front', [0, 0, 1], (x, y) => [40 + x * 20, 90 - y * 20], { u: 60, v0: 66, v1: 90 });
const BOTTOM = e2eCamera('bottom', [0, -1, 0], (x, _y, z) => [40 + x * 20, 60 + z * 20]);

/** 真实 B1 诊断：基线整砖 → 候选拆成两颗，参考 truth 为两颗（真缝）。 */
function e2eCase(views) {
  const grid = new VoxelGrid(E2E_DIMS);
  for (const part of WHOLE) for (const cell of cellsOf(part)) grid.set(...cell, 1);
  grid.colorViews = views;
  grid.projectVoxelToView = (x, y, z, view, round = Math.round) => view.project(x, y, z).map(round);
  const replay = replayCandidates({
    catalog: E2E_CATALOG,
    grid,
    model: { format: 'brickbuild', parts: WHOLE },
    candidate: {
      kind: 'split', model: { parts: HALVES }, removedIds: ['brick'], addedIds: ['a', 'b'],
    },
  });
  const candidate = replay.candidates.find((c) => c.kind === 'split');
  assert.ok(candidate, '重放必须产出 split 候选');
  const inspection = inspectCandidateSeams({ catalog: E2E_CATALOG, grid, model: replay.baseline, candidate });
  const reference = createSeamReference({ truth: { parts: HALVES }, catalog: E2E_CATALOG, dims: E2E_DIMS });
  return { grid, inspection, reference };
}

test('端到端：可测视角 + 不可测视角混合，真实 B1 形状不再把整行判成异常', () => {
  const { grid, inspection, reference } = e2eCase([FRONT, BOTTOM]);
  assert.equal(inspection.reason, 'ok');
  const bottomObs = inspection.groups.flatMap((g) => g.observations).filter((o) => o.photoId === 'bottom');
  assert.equal(bottomObs.length, 3);
  for (const o of bottomObs) {
    assert.equal(o.state, 'unusable');
    assert.equal(o.frame, null);
    assert.equal(Object.hasOwn(o, 'face'), false, '这是真实 B1 的不可测形状：没有 face');
  }

  const out = evaluateLocalSeams({
    entries: [{ id: 'candidate-1', inspection }],
    grid,
    labelUnit: reference.labelUnit,
  });
  const [row] = out.rows;
  assert.equal(row.anomaly, null);
  assert.deepEqual([row.newStatus, row.goneStatus, row.changeStatus], ['match', 'none', 'match']);
  assert.equal(row.visibleNew, true, 'front 视角上参考 seam 几何可见');
  assert.equal(row.units.length, 3, '三个 y 片各算一个单位');
  assert.ok(row.units.every((u) => u.label === 'seam' && u.status === 'match'));

  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [3, 0, 0, 0]);
  assert.equal(out.metrics.precision, 1);
  assert.equal(out.metrics.recall, 1);
  assert.equal(out.metrics.f1, 1);
  assert.deepEqual(out.metrics.excluded.byReason, { 'unusable-grazing': 3 });
  assert.equal(out.metrics.excluded.positives, 3, '被 B1 判为掠射的三条正例必须显式列在排除里（潜在 FN）');
  assert.equal(out.metrics.denominators.measurable, 3);
  assert.equal(out.metrics.duplicates, 0);
  assert.ok(out.cases.every((c) => c.face !== null ? c.photoId === 'front' : c.photoId === 'bottom'));
  assertFinite(out);
});

test('端到端：只有不可测视角时 changeStatus 仍是 match，像素层全排除且分母为 0 记 null', () => {
  const { grid, inspection, reference } = e2eCase([BOTTOM]);
  assert.equal(inspection.reason, 'ok');
  const out = evaluateLocalSeams({
    entries: [{ id: 'candidate-1', inspection }],
    grid,
    labelUnit: reference.labelUnit,
  });
  const [row] = out.rows;
  assert.equal(row.anomaly, null, '全部不可测也不是异常');
  assert.deepEqual([row.newStatus, row.changeStatus], ['match', 'match']);
  assert.equal(row.visibleNew, false, 'visibleNew 只看参考几何：掠射机位看不到侧面缝');
  assert.ok(row.units.every((u) => u.visibleIn.length === 0));

  assert.equal(out.cases.length, 3);
  assert.ok(out.cases.every((c) => c.outcome === 'excluded' && c.reason.startsWith('unusable-') && c.face === null));
  assert.deepEqual([out.metrics.tp, out.metrics.fp, out.metrics.tn, out.metrics.fn], [0, 0, 0, 0]);
  assert.deepEqual([out.metrics.precision, out.metrics.recall, out.metrics.f1], [null, null, null]);
  assert.equal(out.metrics.excluded.total, 3);
  assert.equal(out.metrics.states.seam + out.metrics.states.flat, 0, '没有任何测量真正跑过');
  assert.deepEqual(structuredClone(out), out);
});
