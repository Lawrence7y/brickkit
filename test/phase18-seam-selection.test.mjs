// Phase 18-B / 任务 B3：`tools/seam-selection.mjs` 的注入夹具测试。
//
// 夹具全部是内存里的合成数据：诊断函数与剖面测量函数都由本文件注入，
// 不含照片、网格体素、真值或历史评分报告，只核对「汇总与保守选择」的语义。
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectBySeams } from '../tools/seam-selection.mjs';

const FRAME = { p0: [10, 40], p1: [90, 40], cross: [0, 8] };
const camera = (photoId, dir) => ({ photoId, w: 8, h: 8, cam: { dir } });
const VIEWS = [
  camera('front', [0, 0, 1]),
  camera('right', [1, 0, 0]),
  camera('back', [0, 0, -1]),
  camera('left', [-1, 0, 0]),
  camera('top', [0, 1, 0]),
];
const GRID = { colorViews: VIEWS };
const CATALOG = { parts: {} };
const baseline = { parts: [{ id: 'base-1', part: '3004', at: [0, 0, 0], color: 4, rot: 0 }] };

const observation = (photoId, state = 'strong', extra = {}) => ({
  photoId, dir: VIEWS.find((v) => v.photoId === photoId).cam.dir, state, why: 'ok', frame: FRAME, ...extra,
});
const group = (key, change, observations) => ({ key, change, observations });
const candidate = (id, options = {}) => ({
  id, kind: 'split', physical: { valid: true, reasons: [] }, ...options,
});
const replayOf = (candidates, accepted = 0) => ({
  baseline, selected: baseline, search: { attempted: candidates.length, examined: 0, accepted, rejected: {} },
  candidates,
});

const candidateWith = (id, groups, options = {}) => candidate(id, { groups, ...options });

/** 诊断表：candidate.id → {reason, groups}。 */
function inspector(table) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    assert.equal(input.model, baseline, '诊断必须只拿重放基线模型');
    const entry = table[input.candidate.id];
    return entry ? structuredClone(entry) : { reason: 'invalid-input', groups: [] };
  };
  fn.calls = calls;
  return fn;
}

/** 剖面测量表：`photoId` → 结果，或 `photoId:segment` → 结果。记录调用。 */
function profiler(table) {
  const calls = [];
  const fn = ({ view, frame }) => {
    calls.push({ photoId: view.photoId, frame });
    const entry = table[`${view.photoId}:${frame.p0[0]}`] ?? table[view.photoId];
    if (entry instanceof Error) throw entry;
    return entry ?? { state: 'unusable', score: 0, offsetPx: null, reason: 'no-data' };
  };
  fn.calls = calls;
  return fn;
}

const seam = (score = 0.8) => ({ state: 'seam', score, offsetPx: 0, reason: 'narrow-seam' });
const flat = () => ({ state: 'flat', score: 0.9, offsetPx: null, reason: 'no-line' });

const run = (candidates, table, options = {}) => selectBySeams({
  replay: replayOf(candidates, options.accepted ?? 0),
  catalog: CATALOG,
  grid: options.grid ?? GRID,
  inspectCandidateSeams: options.inspect ?? inspector(Object.fromEntries(candidates.map((c) => [c.id, c.diag]))),
  measureSeamProfile: options.measure ?? profiler(table),
});

/** 正例夹具：一条新增缝，两条非共线独立视角都测成可靠窄缝。 */
const positive = () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  return cand;
};

test('正控：两条非共线独立视角都测成可靠窄缝就选中该候选', () => {
  const cand = positive();
  const out = run([cand], { front: seam(0.82), right: seam(0.77) });
  assert.equal(out.selectedId, 'candidate-1');
  const [row] = out.rows;
  assert.deepEqual(row, {
    id: 'candidate-1', eligible: true, reason: 'supported', score: 0.77,
    groups: [{ key: 'new|z:2', change: 'new', observations: [
      { photoId: 'front', dir: [0, 0, 1], state: 'strong', why: 'ok', profile: seam(0.82) },
      { photoId: 'right', dir: [1, 0, 0], state: 'strong', why: 'ok', profile: seam(0.77) },
    ] }],
  });
  assert.deepEqual(structuredClone(out), out, '结果必须可 JSON 序列化');
  assert.ok(!JSON.stringify(out).includes('parts'), '不得带模型 / 网格 / 像素');
  assert.deepEqual(Object.keys(row), ['id', 'eligible', 'reason', 'score', 'groups']);
});

test('负控：新测量测成平坦就否决整个候选，且原始观测原样保留', () => {
  const cand = positive();
  const out = run([cand], { front: seam(0.82), right: flat() });
  assert.equal(out.selectedId, null);
  const [row] = out.rows;
  assert.equal(row.eligible, false);
  assert.equal(row.reason, 'flat-refuted');
  assert.equal(row.score, 0);
  assert.equal(row.groups[0].observations[1].state, 'strong', 'state 是原始观测');
  assert.equal(row.groups[0].observations[1].profile.state, 'flat');
});

test('负控：原始平坦观测量不到（无窗口）时必须否决，不许当成「没看见缝」', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right', 'flat', { frame: null }),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.82) });
  assert.equal(out.rows[0].reason, 'flat-refuted');
  assert.equal(out.selectedId, null);
});

test('正控（纠错路径）：原始 flat 被该段新测量明确测成 seam 才可纠正', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front', 'flat'), observation('right', 'flat'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), right: seam(0.8) });
  assert.equal(out.selectedId, 'candidate-1');
  assert.equal(out.rows[0].eligible, true);
  assert.equal(out.rows[0].groups[0].observations[0].state, 'flat', '原始平坦标注不被回写');
});

// 联调复现：front / top 两视角原 strong 且新 seam 0.9，第三视角 side 原 flat、新 seam 仅 0.01。
// 低于可靠线的 seam 测量不得抹掉唯一的平坦反证（旧实现会误判 supported 并选中）。
test('三视角回归：低于可靠线的 seam 测量不得抹掉原始 flat 反证', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('top'), observation('right', 'flat'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), top: seam(0.9), right: seam(0.01) });
  assert.equal(out.selectedId, null, '平坦反证未被达到可靠线的测量纠正，不得选中');
  assert.equal(out.rows[0].eligible, false);
  assert.equal(out.rows[0].reason, 'flat-refuted');
  assert.equal(out.rows[0].score, 0);
  const obs = out.rows[0].groups[0].observations;
  assert.deepEqual(obs.map((o) => [o.photoId, o.state, o.profile.state, o.profile.score]), [
    ['front', 'strong', 'seam', 0.9],
    ['top', 'strong', 'seam', 0.9],
    ['right', 'flat', 'seam', 0.01],
  ], '原始观测与低分测量都要如实保留，便于定位');
});

test('三视角回归：flat 达到可靠线被纠正后，两视角非共线仍可采纳', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('top'), observation('right', 'flat'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), top: seam(0.9), right: seam(0.8) });
  assert.equal(out.selectedId, 'candidate-1');
  assert.equal(out.rows[0].eligible, true);
  assert.equal(out.rows[0].reason, 'supported');
  assert.equal(out.rows[0].score, 0.8, '最弱可靠视线（被纠正的 0.8）决定置信度');
});

test('单视角：同一机位不同片段、或只有一张照片，都不构成两条独立视线', () => {
  const sameView = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('front', 'strong', { frame: { p0: [60, 40], p1: [80, 40], cross: [0, 8] } }),
  ])]);
  sameView.diag = { reason: 'ok', groups: sameView.groups };
  const oneView = candidateWith('candidate-2', [group('new|z:2', 'new', [observation('front')])]);
  oneView.diag = { reason: 'ok', groups: oneView.groups };
  const out = run([sameView, oneView], { front: seam(0.9) });
  assert.equal(out.selectedId, null);
  assert.deepEqual(out.rows.map((r) => r.reason), ['insufficient-independent-views', 'insufficient-independent-views']);
  assert.equal(out.rows[0].groups[0].observations.length, 2, '逐条观测仍要如实报告');
  assert.equal(out.rows[0].groups[0].observations[1].profile.score, 0.9);
});

test('正背共线不互证：|dir·dir| 大于阈值的两机位不算独立', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('back'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), back: seam(0.9) });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].reason, 'collinear-views');
});

test('多缝候选按最弱那条缝计分，输给更稳的单缝候选', () => {
  const twoSeams = candidateWith('candidate-1', [
    group('new|z:2', 'new', [observation('front'), observation('right')]),
    group('new|x:3', 'new', [observation('front'), observation('left')]),
  ]);
  twoSeams.diag = { reason: 'ok', groups: twoSeams.groups };
  const oneSeam = candidateWith('candidate-2', [group('new|z:5', 'new', [
    observation('back'), observation('left'),
  ])]);
  oneSeam.diag = { reason: 'ok', groups: oneSeam.groups };
  const out = run([twoSeams, oneSeam], { front: seam(0.9), right: seam(0.62), left: seam(0.95), back: seam(0.9) });
  assert.equal(out.rows[0].score, 0.62, '最弱缝决定整条候选的可信度');
  assert.equal(out.rows[0].eligible, true);
  assert.equal(out.rows[1].score, 0.9);
  assert.equal(out.selectedId, 'candidate-2');
  assert.equal(out.rows.length, 2, 'rows 与 replay.candidates 一一对应');
});

test('无候选：空重放返回空表并维持生产选择', () => {
  const out = run([], {});
  assert.deepEqual(out, { selectedId: null, rows: [] });
});

test('物理无效：证据再强也不采纳，但诊断照常报告', () => {
  const cand = positive();
  cand.physical = { valid: false, reasons: ['overlap'] };
  const out = run([cand], { front: seam(0.9), right: seam(0.9) });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].eligible, false);
  assert.equal(out.rows[0].reason, 'physical-invalid');
  assert.equal(out.rows[0].groups.length, 1, '物理无效也要保留诊断');
});

test('非 split 类型保留诊断但拒绝新采纳', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right'),
  ])], { kind: 'grow' });
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), right: seam(0.9) });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].reason, 'kind-not-split');
  assert.equal(out.rows[0].groups[0].observations.length, 2);
});

test('消失缝不凭无纹理判定：gone 组一律不足以新采纳', () => {
  const cand = candidateWith('candidate-1', [
    group('new|z:2', 'new', [observation('front'), observation('right')]),
    group('gone|z:4', 'gone', [observation('front', 'unclear'), observation('right', 'flat')]),
  ]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9), right: seam(0.9) });
  assert.equal(out.rows[0].reason, 'gone-seam-unprovable');
  assert.equal(out.selectedId, null);
});

test('无效观测：不可用观测不调用剖面测量，也不冒充支持', () => {
  const measure = profiler({ front: seam(0.9), right: seam(0.9) });
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right'),
    { photoId: 'missing', dir: [0, 1, 0], state: 'unusable', why: 'occluded', frame: null },
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], {}, { measure });
  assert.equal(out.selectedId, 'candidate-1');
  assert.deepEqual(measure.calls.map((c) => c.photoId), ['front', 'right'], '不可用 / 无机位的观测不测量');
  assert.equal(out.rows[0].groups[0].observations[2].profile, null);
});

test('测量函数抛错或返回非法分数时按无测量处理，绝不当支持', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: new Error('boom'), right: { state: 'seam', score: 7, offsetPx: 0, reason: 'bad' } });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].reason, 'insufficient-independent-views');
  assert.equal(out.rows[0].groups[0].observations[0].profile, null);
  assert.equal(out.rows[0].groups[0].observations[1].profile, null);
});

test('低置信窄缝不算可靠支持', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [
    observation('front'), observation('right'),
  ])]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.3), right: seam(0.4) });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].reason, 'unreliable-seam-profile');
  assert.equal(out.rows[0].score, 0);
});

test('诊断失败：原因原样上报，全部候选先诊断', () => {
  const inspect = inspector({});
  const out = selectBySeams({
    replay: replayOf([candidate('candidate-1'), candidate('candidate-2')]),
    catalog: CATALOG, grid: GRID, inspectCandidateSeams: inspect,
    measureSeamProfile: profiler({}),
  });
  assert.equal(inspect.calls.length, 2, '每个候选都要先诊断');
  assert.deepEqual(out.rows.map((r) => r.reason), ['inspect-invalid-input', 'inspect-invalid-input']);
  assert.deepEqual(out.rows.map((r) => r.groups), [[], []]);
});

test('生产 search.accepted 已为 1 时保留生产选择，只报告诊断', () => {
  const cand = positive();
  const out = run([cand], { front: seam(0.9), right: seam(0.9) }, { accepted: 1 });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].eligible, true, '诊断仍要如实标出可选');
  assert.equal(out.rows[0].reason, 'supported');
});

test('确定性：同一输入的输出逐字节相同，且不修改任何入参', () => {
  const cand = positive();
  const input = {
    replay: replayOf([cand]), catalog: CATALOG, grid: GRID,
    inspectCandidateSeams: inspector({ 'candidate-1': cand.diag }),
    measureSeamProfile: profiler({ front: seam(0.84), right: seam(0.71) }),
  };
  const snapshot = structuredClone({ replay: input.replay, catalog: input.catalog, grid: input.grid });
  const first = selectBySeams(input);
  const second = selectBySeams(input);
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assert.deepEqual({ replay: input.replay, catalog: input.catalog, grid: input.grid }, snapshot);
  assert.equal(first.selectedId, 'candidate-1');
});

test('同分稳定：分数与视角数都相同时按 id 升序取第一条', () => {
  const make = (id) => {
    const cand = candidateWith(id, [group('new|z:2', 'new', [observation('front'), observation('right')])]);
    cand.diag = { reason: 'ok', groups: cand.groups };
    return cand;
  };
  const out = run([make('candidate-9'), make('candidate-2')], { front: seam(0.8), right: seam(0.8) });
  assert.deepEqual(out.rows.map((r) => r.score), [0.8, 0.8]);
  assert.equal(out.selectedId, 'candidate-2');
  assert.deepEqual(out.rows.map((r) => r.id), ['candidate-9', 'candidate-2'], '行序跟随重放顺序');
});

test('形状非法的诊断组一律保守拒绝，不输出半截分组', () => {
  const cand = candidateWith('candidate-1', [group('new|z:2', 'new', [observation('front')]),
    { key: '', change: 'new', observations: [] }]);
  cand.diag = { reason: 'ok', groups: cand.groups };
  const out = run([cand], { front: seam(0.9) });
  assert.equal(out.selectedId, null);
  assert.equal(out.rows[0].reason, 'invalid-diagnosis');
  assert.deepEqual(out.rows[0].groups, []);
});

test('非法输入显式抛错，不返回带假分数的结果', () => {
  const measureSeamProfile = profiler({});
  const inspectCandidateSeams = inspector({});
  assert.throws(() => selectBySeams({ catalog: CATALOG, grid: GRID, inspectCandidateSeams, measureSeamProfile }), TypeError);
  assert.throws(() => selectBySeams({ replay: replayOf([]), catalog: CATALOG, grid: GRID, measureSeamProfile }), TypeError);
  assert.throws(() => selectBySeams({ replay: replayOf([]), catalog: CATALOG, grid: GRID, inspectCandidateSeams }), TypeError);
});
