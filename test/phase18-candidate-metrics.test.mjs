// Phase 18-A / 任务 B —— `tools/candidate-metrics.mjs` 的独立夹具测试。
//
// 夹具全部是合成的小模型（3~5 件、真实件号、真实目录），只用来验证**评分与统计口径**，
// 不含任何照片、不构成准确率证据。每一条「指标是否属实」的断言都直接调用
// `evaluateAgainstGroundTruth` 独立复算，再和模块输出逐字段比对——模块若自造分数会立刻失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { mergeCatalogParts } from '../src/core/core.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import {
  scoreReplay, MetricsError, DEFINITIONS, METRICS_FIELDS,
} from '../tools/candidate-metrics.mjs';

const ROOT = process.cwd();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------
const p = (id, part, color, at) => ({ id, part, color, at, rot: 0 });

/** 真值：4 件连成一列（3001 → 两枚 3004 → 3005）。 */
const truthModel = () => ({
  format: 'brickbuild',
  parts: [
    p('g1', '3001', 71, [0, 0, 0]),
    p('g2', '3004', 4, [0, 3, 0]),
    p('g3', '3004', 4, [1, 3, 0]),
    p('g4', '3005', 1, [0, 6, 0]),
  ],
});

/** 基线：把其中一枚 3004 换成了 3005 —— 忽略颜色的零件 F1 = 0.75，连接 F1 = 0.6667。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [
    p('b1', '3001', 71, [0, 0, 0]),
    p('b2', '3004', 4, [0, 3, 0]),
    p('b3', '3005', 1, [1, 3, 0]),
    p('b4', '3005', 1, [0, 6, 0]),
  ],
});

/** 优于基线、但未达真值：真值 + 一件多余 3003 —— partOnly 0.8889，连接 F1 1.0。 */
const betterModel = () => ({ format: 'brickbuild', parts: [...truthModel().parts, p('x1', '3003', 1, [3, 0, 0])] });

/** 明显更差：全换成 3005 —— partOnly 0.25，连接 F1 0。 */
const worseModel = () => ({
  format: 'brickbuild',
  parts: [
    p('w1', '3005', 71, [0, 0, 0]),
    p('w2', '3005', 4, [0, 3, 0]),
    p('w3', '3005', 4, [1, 3, 0]),
    p('w4', '3005', 1, [0, 6, 0]),
  ],
});

/** 零件构成与真值相同但被拆散：partOnly 1.0，连接 F1 0.5 —— 用来验证并列时的连接决胜。 */
const disconnectedModel = () => ({
  format: 'brickbuild',
  parts: [
    p('d1', '3001', 71, [0, 0, 0]),
    p('d2', '3004', 4, [20, 3, 0]),
    p('d3', '3004', 4, [21, 3, 0]),
    p('d4', '3005', 1, [20, 6, 0]),
  ],
});

/** 只改颜色、不动件与位姿：partOnly 仍 1.0，连接 F1 仍 1.0，仅 partColor 下降。 */
const colorOnlyModel = () => ({
  format: 'brickbuild',
  parts: truthModel().parts.map((part) => ({ ...part, color: 71 })),
});

/** 独立复算：与模块同源调 eval-gt，但由测试自己取字段，用于证明输出不是假分数。 */
function metricsByEvalGt(model) {
  const report = evaluateAgainstGroundTruth(model, truthModel(), CAT);
  return {
    partOnly: report.partIdentity.partOnly.f1,
    partColor: report.partIdentity.strict.f1,
    connection: report.connectionGraph.overall.f1,
    position: report.poseAlignment.positionAccuracy,
  };
}

function candidate(id, model, opts = {}) {
  const {
    kind = 'split', removedIds = ['r1'], addedIds = ['a1'],
    supported = false, reason = 'unseen-seam', score = null,
    valid = true, reasons = [],
  } = opts;
  return {
    id, kind, model, removedIds, addedIds,
    evidence: { supported, reason, score },
    physical: { valid, reasons },
  };
}

function replayOf(candidates, opts = {}) {
  return {
    baseline: opts.baseline ?? baselineModel(),
    selected: opts.selected ?? baselineModel(),
    search: { attempted: candidates.length, examined: 0, accepted: 0, rejected: {} },
    candidates,
  };
}

const score = (candidates, opts = {}) => scoreReplay({ replay: replayOf(candidates, opts), truth: truthModel(), catalog: CAT });

// ---------------------------------------------------------------------------
// 1. 空集
// ---------------------------------------------------------------------------
test('空候选集：零计数、best 均为 null、基线与选中指标和 eval-gt 同源', () => {
  const result = score([], { selected: baselineModel() });

  assert.equal(result.ok, true);
  assert.deepEqual(result.baseline, metricsByEvalGt(baselineModel()));
  assert.deepEqual(result.selected, metricsByEvalGt(baselineModel()));
  // 夹具语义锁定：基线 partOnly 0.75、连接 0.6667。
  assert.equal(result.baseline.partOnly, 0.75);
  assert.equal(result.baseline.connection, 0.6667);

  assert.deepEqual(result.counts, { total: 0, supported: 0, valid: 0, improved: 0, validImproved: 0, missed: 0 });
  assert.equal(result.bestCandidate, null);
  assert.equal(result.bestPhysical, null);
  assert.deepEqual(result.rejections, {});
  assert.deepEqual(result.candidates, []);
  assert.equal('missedValid' in result, false, 'missedValid 已与 counts.missed 重复，不再输出');
  assert.equal(result.connectionImprovedValid, 0);
  assert.equal(result.bothMetricsImproved, 0);
  assert.equal(result.bothMetricsImprovedValid, 0);
  assert.deepEqual(result.definitions, DEFINITIONS);
  assert.equal('missedValid' in DEFINITIONS, false, 'DEFINITIONS 不再单独定义 missedValid');
  // 基线不是候选：没有候选时 best 只能是 null，不能回落到 baseline。
  assert.notEqual(result.bestCandidate, result.baseline);
});

// ---------------------------------------------------------------------------
// 2. 逐候选指标必须来自 eval-gt，且返回对象不含模型/网格/真值
// ---------------------------------------------------------------------------
test('逐候选指标等于 eval-gt 复算值；返回对象保持可序列化且不泄露模型', () => {
  const MARKER = 'CANDIDATE-MODEL-LEAK-7f3a';
  const betterWithMarker = { ...betterModel(), __secretMarker: MARKER };
  const result = score([
    candidate('c-better', betterWithMarker, { valid: true, supported: true, reason: 'supported' }),
    candidate('c-worse', worseModel(), { valid: true }),
  ]);

  const rows = new Map(result.candidates.map((row) => [row.id, row]));
  assert.deepEqual(rows.get('c-better').metrics, metricsByEvalGt(betterModel()));
  assert.deepEqual(rows.get('c-worse').metrics, metricsByEvalGt(worseModel()));
  assert.equal(rows.get('c-better').metrics.partOnly, 0.8889);
  assert.equal(rows.get('c-better').metrics.connection, 1);
  assert.equal(rows.get('c-worse').metrics.partOnly, 0.25);
  assert.equal(rows.get('c-worse').metrics.connection, 0);

  // 每行结构：只有约定的元数据 + 四个指标，不带完整模型/网格/真值。
  const allowed = new Set(['id', 'kind', 'removedIds', 'addedIds', 'evidence', 'physical', 'metrics', 'improved', 'validImproved', 'missed']);
  for (const row of result.candidates) {
    assert.deepEqual(new Set(Object.keys(row)), allowed);
    assert.equal('model' in row, false);
    assert.equal('grid' in row, false);
    assert.deepEqual(Object.keys(row.metrics).sort(), [...METRICS_FIELDS].sort());
  }
  assert.equal('truth' in result, false);
  assert.equal('model' in result, false);

  const json = JSON.stringify(result);
  assert.equal(json.includes(MARKER), false, '候选模型内容不得出现在返回对象里');
  assert.deepEqual(JSON.parse(json), result, '返回对象必须能被 JSON 无损往返');
});

// ---------------------------------------------------------------------------
// 2b. selected 与 baseline 不同时各自独立评分
// ---------------------------------------------------------------------------
test('selected 与 baseline 不同时，两者各自独立评分（不共用结果）', () => {
  const result = score([], { baseline: baselineModel(), selected: betterModel() });
  assert.deepEqual(result.baseline, metricsByEvalGt(baselineModel()));
  assert.deepEqual(result.selected, metricsByEvalGt(betterModel()));
  assert.equal(result.baseline.partOnly, 0.75);
  assert.equal(result.selected.partOnly, 0.8889);
  assert.notDeepEqual(result.baseline, result.selected);
});

// ---------------------------------------------------------------------------
// 3. improved / validImproved / missed 与 counts
// ---------------------------------------------------------------------------
test('improved/validImproved/missed 与 counts、拒因计数、额外汇总都按定义计算', () => {
  const candidates = [
    // partOnly 1.0（>0.75），但物理无效且照片不支持 → improved 但不 validImproved，也不算 missed（漏选要求物理可行）。
    candidate('c1-perfect', truthModel(), { supported: false, reason: 'unseen-seam', valid: false, reasons: ['collision'] }),
    // partOnly 0.8889（>0.75），物理有效、照片支持 → improved + validImproved。
    // reason 故意写成和漏选同一串，验证 supported=true 的候选绝不进 rejections。
    candidate('c2-better', betterModel(), { supported: true, reason: 'unseen-seam', score: 0.92, valid: true }),
    // 与基线等价（0.75），照片不支持 → 不算 improved，也不算 missed。
    candidate('c3-flat', baselineModel(), { supported: false, reason: 'flat-region', valid: true }),
    // partOnly 0.25（<0.75），照片支持 → 什么都不是。
    candidate('c4-worse', worseModel(), { supported: true, reason: 'supported', valid: true }),
    // 只改颜色：partOnly 1.0、连接 1.0，物理有效但照片不支持 → 这才是唯一漏选。
    candidate('c5-colorfix', colorOnlyModel(), { supported: false, reason: 'unseen-seam', valid: true }),
  ];
  const result = score(candidates);

  assert.deepEqual(result.counts, { total: 5, supported: 2, valid: 4, improved: 3, validImproved: 2, missed: 1 });
  assert.deepEqual(result.rejections, { 'flat-region': 1, 'unseen-seam': 2 });

  const rows = new Map(result.candidates.map((row) => [row.id, row]));
  // 回归：物理无效的 F1 提升即使被照片拒绝，也不算漏选。
  assert.deepEqual(
    { improved: rows.get('c1-perfect').improved, validImproved: rows.get('c1-perfect').validImproved, missed: rows.get('c1-perfect').missed },
    { improved: true, validImproved: false, missed: false },
  );
  assert.deepEqual(
    { improved: rows.get('c2-better').improved, validImproved: rows.get('c2-better').validImproved, missed: rows.get('c2-better').missed },
    { improved: true, validImproved: true, missed: false },
  );
  // 回归：物理有效的 F1 提升被照片拒绝 = 漏选。
  assert.deepEqual(
    { improved: rows.get('c5-colorfix').improved, validImproved: rows.get('c5-colorfix').validImproved, missed: rows.get('c5-colorfix').missed },
    { improved: true, validImproved: true, missed: true },
  );
  for (const id of ['c3-flat', 'c4-worse']) {
    assert.equal(rows.get(id).improved, false, `${id} 不应算 improved`);
    assert.equal(rows.get(id).validImproved, false, `${id} 不应算 validImproved`);
    assert.equal(rows.get(id).missed, false, `${id} 不应算 missed`);
  }

  // 额外汇总：连接 F1 提升要求物理可行（c1 物理无效，故不计）。
  assert.equal(result.connectionImprovedValid, 2);
  // 双指标同升：c1、c2、c5 的 partOnly 与 connection 都严格高于基线 → 3。
  assert.equal(result.bothMetricsImproved, 3);
  // 其中物理可行为 c2、c5。
  assert.equal(result.bothMetricsImprovedValid, 2);
  assert.equal('missedValid' in result, false);
  assert.equal(result.bestCandidate.id, 'c1-perfect');
  assert.equal(result.bestPhysical.id, 'c5-colorfix');
});

// ---------------------------------------------------------------------------
// 3a. missed 口径回归（单独锁定）
// ---------------------------------------------------------------------------
test('回归：物理无效的 F1 提升被拒不算漏选，物理有效的 F1 提升被拒算漏选', () => {
  const result = score([
    candidate('invalid-improved-rejected', truthModel(), { supported: false, reason: 'unseen-seam', valid: false, reasons: ['collision'] }),
    candidate('valid-improved-rejected', betterModel(), { supported: false, reason: 'unseen-seam', valid: true }),
  ]);
  const rows = new Map(result.candidates.map((row) => [row.id, row]));
  assert.deepEqual(
    { improved: rows.get('invalid-improved-rejected').improved, validImproved: rows.get('invalid-improved-rejected').validImproved, missed: rows.get('invalid-improved-rejected').missed },
    { improved: true, validImproved: false, missed: false },
  );
  assert.deepEqual(
    { improved: rows.get('valid-improved-rejected').improved, validImproved: rows.get('valid-improved-rejected').validImproved, missed: rows.get('valid-improved-rejected').missed },
    { improved: true, validImproved: true, missed: true },
  );
  assert.deepEqual(result.counts, { total: 2, supported: 0, valid: 1, improved: 2, validImproved: 1, missed: 1 });
});

// ---------------------------------------------------------------------------
// 3b. 拒因空串/空白归入 unspecified
// ---------------------------------------------------------------------------
test('照片拒绝原因为空串或空白时归入 unspecified，不产生空 key', () => {
  const result = score([
    candidate('e1', betterModel(), { supported: false, reason: '' }),
    candidate('e2', worseModel(), { supported: false, reason: '   ' }),
    candidate('e3', truthModel(), { supported: false, reason: 'unseen-seam' }),
  ]);
  assert.deepEqual(result.rejections, { 'unseen-seam': 1, unspecified: 2 });
  assert.deepEqual(Object.keys(result.rejections), ['unseen-seam', 'unspecified'].sort());
});

// ---------------------------------------------------------------------------
// 4. 最优候选不可行 & 基线不当候选
// ---------------------------------------------------------------------------
test('最优候选物理不可行时 bestCandidate 仍是它，bestPhysical 退到最优可行候选', () => {
  const result = score([
    candidate('b-perfect', truthModel(), { valid: false, reasons: ['collision', 'disconnected'] }),
    candidate('c-good', betterModel(), { valid: true }),
    candidate('d-worse', worseModel(), { valid: true }),
  ]);

  assert.equal(result.bestCandidate.id, 'b-perfect');
  assert.deepEqual(result.bestCandidate.metrics, metricsByEvalGt(truthModel()));
  assert.equal(result.bestPhysical.id, 'c-good');
  assert.deepEqual(result.bestPhysical.metrics, metricsByEvalGt(betterModel()));
  assert.notEqual(result.bestPhysical.id, 'b-perfect');
  assert.equal(result.bestPhysical.id === 'baseline', false);
});

test('全部候选物理无效时 bestPhysical 为 null，但 bestCandidate 仍按指标取第一', () => {
  const result = score([
    candidate('a-x', truthModel(), { valid: false, reasons: ['collision'] }),
    candidate('b-y', betterModel(), { valid: false, reasons: ['seam'] }),
  ]);
  assert.equal(result.bestCandidate.id, 'a-x');
  assert.equal(result.bestPhysical, null);
  assert.equal(result.counts.valid, 0);
  assert.equal(result.connectionImprovedValid, 0);
  assert.equal(result.bothMetricsImprovedValid, 0);
});

// ---------------------------------------------------------------------------
// 5. 排序：partOnly 降序 → connection 降序 → id 升序；输入顺序无关
// ---------------------------------------------------------------------------
test('partOnly 并列时按 connection 降序决胜', () => {
  const result = score([
    candidate('a-disconnected', disconnectedModel(), { valid: true }),
    candidate('z-truth', truthModel(), { valid: true }),
  ]);
  // 两者 partOnly 都是 1.0；disconnected 的连接 F1 只有 0.5。
  assert.equal(result.bestCandidate.id, 'z-truth');
  assert.equal(result.bestPhysical.id, 'z-truth');
});

test('partOnly 与 connection 都并列时按 id 码元升序稳定决胜，且与输入顺序无关', () => {
  const forward = score([candidate('tie_a', truthModel()), candidate('tie_b', truthModel())]);
  const reverse = score([candidate('tie_b', truthModel()), candidate('tie_a', truthModel())]);
  assert.equal(forward.bestCandidate.id, 'tie_a');
  assert.equal(reverse.bestCandidate.id, 'tie_a');
  assert.deepEqual(forward, reverse);
  // 候选明细按 id 升序输出，便于逐条对照。
  assert.deepEqual(forward.candidates.map((row) => row.id), ['tie_a', 'tie_b']);
});

// ---------------------------------------------------------------------------
// 6. 确定性 + 不改输入
// ---------------------------------------------------------------------------
test('确定性：打乱候选顺序结果逐字段相同，且不修改传入的 replay', () => {
  const makeReplay = (order) => replayOf(order.map((id) => {
    const model = id.startsWith('b') ? betterModel() : id.startsWith('w') ? worseModel() : truthModel();
    return candidate(id, model, { supported: id !== 'c', reason: id === 'c' ? 'unseen-seam' : 'supported', valid: id !== 'a' });
  }));
  const order = ['a-invalid', 'b-better', 'c-missed', 'd-worse'];
  const replay = makeReplay(order);
  const snapshot = structuredClone(replay);

  const first = scoreReplay({ replay, truth: truthModel(), catalog: CAT });
  const second = scoreReplay({ replay: makeReplay([...order].reverse()), truth: truthModel(), catalog: CAT });

  assert.deepEqual(replay, snapshot, 'scoreReplay 不得修改 replay 及其中的模型');
  assert.deepEqual(first, second, '候选输入顺序不得影响结果');
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test('输出里的 removedIds/addedIds 是副本：改输出不会污染入参', () => {
  const replay = replayOf([candidate('c1', betterModel(), { removedIds: ['r1', 'r2'], addedIds: ['a1'] })]);
  const result = scoreReplay({ replay, truth: truthModel(), catalog: CAT });
  result.candidates[0].removedIds.push('injected');
  result.candidates[0].addedIds.push('injected');
  assert.deepEqual(replay.candidates[0].removedIds, ['r1', 'r2']);
  assert.deepEqual(replay.candidates[0].addedIds, ['a1']);
});

// ---------------------------------------------------------------------------
// 7. 显式报错：缺数据 / 形状不符 / 评分失败
// ---------------------------------------------------------------------------
function throwsMetrics(fn, code, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof MetricsError, `应为 MetricsError，实际 ${err?.name}: ${err?.message}`);
    assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err.code}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

test('缺少 replay/truth/catalog 或缺关键字段时显式报错', () => {
  throwsMetrics(() => scoreReplay(), 'E_INPUT', /replay/);
  throwsMetrics(() => scoreReplay({ replay: null, truth: truthModel(), catalog: CAT }), 'E_INPUT', /replay/);
  throwsMetrics(() => scoreReplay({ replay: replayOf([]), truth: null, catalog: CAT }), 'E_INPUT', /truth/);
  throwsMetrics(() => scoreReplay({ replay: replayOf([]), truth: { parts: 'nope' }, catalog: CAT }), 'E_INPUT', /truth\.parts/);
  throwsMetrics(() => scoreReplay({ replay: replayOf([]), truth: truthModel(), catalog: undefined }), 'E_INPUT', /catalog/);
  throwsMetrics(() => scoreReplay({ replay: replayOf([]), truth: truthModel(), catalog: {} }), 'E_CATALOG', /catalog\.parts/);

  const noBaseline = replayOf([]);
  delete noBaseline.baseline;
  throwsMetrics(() => scoreReplay({ replay: noBaseline, truth: truthModel(), catalog: CAT }), 'E_INPUT', /replay\.baseline/);

  const noSelected = replayOf([]);
  delete noSelected.selected;
  throwsMetrics(() => scoreReplay({ replay: noSelected, truth: truthModel(), catalog: CAT }), 'E_INPUT', /replay\.selected/);

  const noSearch = replayOf([]);
  delete noSearch.search;
  throwsMetrics(() => scoreReplay({ replay: noSearch, truth: truthModel(), catalog: CAT }), 'E_INPUT', /replay\.search/);

  throwsMetrics(
    () => scoreReplay({ replay: { ...replayOf([]), candidates: 'nope' }, truth: truthModel(), catalog: CAT }),
    'E_INPUT', /replay\.candidates/,
  );
});

test('候选缺字段或字段类型不符时显式报错', () => {
  const cases = [
    ['缺 id', (c) => { delete c.id; }, /\.id/],
    ['id 为空串', (c) => { c.id = ''; }, /\.id/],
    ['kind 非字符串', (c) => { c.kind = 7; }, /\.kind/],
    ['缺 model', (c) => { delete c.model; }, /\.model/],
    ['model.parts 非数组', (c) => { c.model = { parts: null }; }, /\.model\.parts/],
    ['model.parts 元素缺件号', (c) => { c.model = { parts: [{ id: 'z', color: 1 }] }; }, /\.model\.parts\[0\]/],
    ['removedIds 非数组', (c) => { c.removedIds = 'r1'; }, /\.removedIds/],
    ['addedIds 含非字符串', (c) => { c.addedIds = [1]; }, /\.addedIds\[0\]/],
    ['缺 evidence', (c) => { delete c.evidence; }, /\.evidence/],
    ['supported 非布尔', (c) => { c.evidence.supported = 'yes'; }, /\.evidence\.supported/],
    ['reason 非字符串', (c) => { c.evidence.reason = null; }, /\.evidence\.reason/],
    ['score 为 NaN', (c) => { c.evidence.score = NaN; }, /\.evidence\.score/],
    ['缺 physical', (c) => { delete c.physical; }, /\.physical/],
    ['physical.valid 非布尔', (c) => { c.physical.valid = 1; }, /\.physical\.valid/],
    ['physical.reasons 非数组', (c) => { c.physical.reasons = [1]; }, /\.physical\.reasons\[0\]/],
  ];
  for (const [label, mutate, pattern] of cases) {
    const bad = candidate('c1', betterModel());
    mutate(bad);
    throwsMetrics(
      () => scoreReplay({ replay: replayOf([bad]), truth: truthModel(), catalog: CAT }),
      'E_INPUT', pattern,
    );
    assert.ok(label);
  }

  throwsMetrics(
    () => scoreReplay({ replay: replayOf(['not-an-object']), truth: truthModel(), catalog: CAT }),
    'E_INPUT', /replay\.candidates\[0\]/,
  );
});

test('空 parts 的基线/选中/参考/候选显式报错，空候选池仍合法', () => {
  const emptyModel = { format: 'brickbuild', parts: [] };

  throwsMetrics(
    () => scoreReplay({ replay: replayOf([], { baseline: emptyModel }), truth: truthModel(), catalog: CAT }),
    'E_INPUT', /replay\.baseline\.parts 是空数组/,
  );
  throwsMetrics(
    () => scoreReplay({ replay: replayOf([], { selected: emptyModel }), truth: truthModel(), catalog: CAT }),
    'E_INPUT', /replay\.selected\.parts 是空数组/,
  );
  throwsMetrics(
    () => scoreReplay({ replay: replayOf([]), truth: emptyModel, catalog: CAT }),
    'E_INPUT', /truth\.parts 是空数组/,
  );
  throwsMetrics(
    () => scoreReplay({ replay: replayOf([candidate('c-empty', emptyModel)]), truth: truthModel(), catalog: CAT }),
    'E_INPUT', /replay\.candidates\[0\]\.model\.parts 是空数组/,
  );

  // 空候选池（replay.candidates: []）本身合法，与「空模型 parts: []」不是一回事。
  const legalEmptyPool = scoreReplay({ replay: replayOf([]), truth: truthModel(), catalog: CAT });
  assert.equal(legalEmptyPool.counts.total, 0);
  assert.equal(legalEmptyPool.bestCandidate, null);
});

test('候选 id 重复显式报错', () => {
  throwsMetrics(
    () => scoreReplay({
      replay: replayOf([
        candidate('dup', truthModel()),
        candidate('dup', betterModel()),
      ]),
      truth: truthModel(),
      catalog: CAT,
    }),
    'E_INPUT', /id 重复：dup/,
  );
});

test('评分失败显式报错：目录在取件定义时抛错 → E_EVAL，且带上下文', () => {
  const throwingCatalog = {
    colors: CAT.colors,
    parts: new Proxy(CAT.parts, {
      get(target, key) {
        if (key === '9999') throw new Error('catalog boom');
        return target[key];
      },
    }),
  };
  const weirdModel = { parts: [...truthModel().parts, p('q1', '9999', 1, [0, 9, 0])] };
  // 基线与真值都不含 9999，只有该候选会触发目录读取失败。
  throwsMetrics(
    () => scoreReplay({
      replay: replayOf([candidate('c-weird', weirdModel)]),
      truth: truthModel(),
      catalog: throwingCatalog,
    }),
    'E_EVAL', /候选 c-weird.*评分失败/,
  );
});

test('evaluateAgainstGroundTruth 抛错时显式报错（基线路径，不吞成假分数）', () => {
  // 说明：模块内部还有「report 字段缺失/非有限数即 E_EVAL」的守卫，但正常 eval-gt 不会返回
  // 残缺 report，外部无法在不 mock 的前提下触发；这里只覆盖真实可达的抛错路径，
  // 字段守卫由代码审阅保证（见 tools/candidate-metrics.mjs 的 metricsOf）。
  const throwingCatalog = {
    colors: CAT.colors,
    parts: new Proxy(CAT.parts, {
      get(target, key) {
        if (key === '3001') throw new Error('baseline boom');
        return target[key];
      },
    }),
  };
  throwsMetrics(
    () => scoreReplay({ replay: replayOf([]), truth: truthModel(), catalog: throwingCatalog }),
    'E_EVAL', /replay\.baseline 评分失败/,
  );
});
