/**
 * Phase 41C — 定向补拍规划验收（只新增本文件与 src/core/photos/plan-part-retakes.js）。
 *
 * 样例全部用生产 createBuilder + 本地目录独立搭建，可复现；不依赖其它并行模块、
 * 不读真实照片/私有数据、不写盘、不改锁或模型。断言同时覆盖：能区分的新机位、
 * 现有方向不能区分、遮挡与同形异接口改走局部指引、极点/绕回去重、预算与透明报告、
 * 无候选/唯一明确不强制补拍，以及输入只读与输出无像素/路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { planPartRetakes } from '../src/core/photos/plan-part-retakes.js';
import { createBaselineProjectionFrame, projectVisibleOwnersWithFrame } from '../src/core/repair/visibility.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = { parts: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts };
const TH = { sameDirectionDeg: 20, minDiffPixels: 4 };

function builder(meta, opts = {}) {
  return createBuilder({ catalog, meta: { name: meta, front: '+z' }, ...opts });
}

/** 目标件被四向遮挡、只有斜向可见的夹具：基线/候选在 0/90/180/270 都不可见，斜向可见且轮廓不同。 */
function diagonalFixture() {
  const b = builder('phase41-diagonal');
  const positions = [
    ['target', [0, 0, 0]],
    ['coverE0', [3, 0, 0]], ['coverE2', [3, 0, 2]],
    ['coverW0', [-3, 0, 0]], ['coverW2', [-3, 0, 2]],
    ['coverN0', [0, 0, 3]], ['coverN2', [2, 0, 3]],
    ['coverS0', [0, 0, -3]], ['coverS2', [2, 0, -3]],
  ];
  for (const [id, at] of positions) b.add('3024', id === 'target' ? 4 : 5, { id, at, step: 1 });
  const model = b.model();
  const basePart = model.parts.find((p) => p.id === 'target');
  const hypotheses = [{ id: 'shift-z', changes: [{ partId: 'target', after: { ...basePart, at: [0, 0, 2] } }] }];
  return { model, hypotheses };
}

/** 同外形但接口品种不同的候选：几何投影完全一致，不能靠整机轮廓区分。 */
function sameShapeFixture() {
  const b = builder('phase41-same-shape');
  b.add('3004', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3024', 5, { id: 'mark', at: [4, 0, 4], step: 1 });
  const model = b.model();
  const basePart = model.parts.find((p) => p.id === 'target');
  return {
    model,
    hypotheses: [{ id: 'interface-variant', changes: [{ partId: 'target', after: { ...basePart, part: '11211' } }] }],
  };
}

/** 目标被更大实体完全包住的遮挡夹具（合成几何，仅用于遮挡弃权路径）。 */
function occludedFixture() {
  const b = builder('phase41-occluded', { allowCollision: [['target', 'shell']] });
  b.add('3024', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'shell', at: [0, 0, 0], step: 2 });
  const model = b.model();
  const basePart = model.parts.find((p) => p.id === 'target');
  return {
    model,
    hypotheses: [{ id: 'buried', changes: [{ partId: 'target', after: { ...basePart, at: [0, 0, 1] } }] }],
  };
}

function ranking(decision = 'ambiguous', ids = ['baseline', 'shift-z']) {
  return {
    decision,
    bestId: decision === 'review-candidate' ? ids[0] : null,
    ranked: ids.map((id, i) => ({ id, score: 1 - i * 0.01, support: 2, regress: 0, reasons: [], views: 2 })),
  };
}

function context(photoId, az, el) {
  return {
    frame: { photoId, az, el, sha256: 'a'.repeat(64), kind: 'exterior' },
    registration: { photoId, sha256: 'a'.repeat(64), status: 'registered', pose: { az, el, roll: 0 } },
  };
}

function candidateModels(model, hypotheses) {
  const models = [model];
  for (const h of hypotheses) {
    const copy = JSON.parse(JSON.stringify(model));
    const positions = new Map(copy.parts.map((p, i) => [p.id, i]));
    for (const c of h.changes) {
      const after = JSON.parse(JSON.stringify(c.after));
      after.id = c.partId;
      copy.parts[positions.get(c.partId)] = after;
    }
    models.push(copy);
  }
  return models;
}

function frontPixels(model, az, el, partId) {
  const frame = createBaselineProjectionFrame(model, catalog, { az, el, w: 64, h: 64, pad: 0.2 });
  const out = projectVisibleOwnersWithFrame(model, catalog, frame, { targetPartIds: [partId] });
  const idx = out.ids.indexOf(partId);
  return idx >= 0 ? out.front[idx] : 0;
}

/** 同一固定基准下两模型的唯一可见轮廓异或像素数（与实现同一口径）。 */
function contourDiff(modelA, modelB, az, el, partId) {
  const frame = createBaselineProjectionFrame(modelA, catalog, { az, el, w: 64, h: 64, pad: 0.2 });
  const a = projectVisibleOwnersWithFrame(modelA, catalog, frame, { targetPartIds: [partId] });
  const b = projectVisibleOwnersWithFrame(modelB, catalog, frame, { targetPartIds: [partId] });
  const ia = a.ids.indexOf(partId);
  const ib = b.ids.indexOf(partId);
  let diff = 0;
  for (let i = 0; i < a.owners.length; i++) {
    const inA = ia >= 0 && a.owners[i] === ia;
    const inB = ib >= 0 && b.owners[i] === ib;
    if (inA !== inB) diff += 1;
  }
  return diff;
}

function dirVec(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function angleDeg(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
}

function plan(model, hypotheses, extra = {}) {
  return planPartRetakes(model, catalog, {
    partIds: ['target'], hypotheses, ranking: ranking(), contexts: [], maxRetakes: 3, ...extra,
  });
}

function assertInvariants(result) {
  assert.equal(result.identityAccepted, false);
  assert.equal(result.applied, 0);
  assert.ok(Array.isArray(result.errors) && Array.isArray(result.warnings) && Array.isArray(result.suggestions));
  const text = JSON.stringify(result);
  for (const forbidden of ['owners', 'mask', 'rgba', 'photoId', 'sha256', 'frame', 'registration', 'dir:', '\\\\', '/tmp/', '/home/']) {
    assert.ok(!text.includes(forbidden), `输出不应包含 ${forbidden}`);
  }
  for (const s of result.suggestions) {
    assert.ok(['view', 'detail'].includes(s.kind));
    assert.ok(typeof s.reason === 'string' && s.reason.length > 0);
    assert.match(s.reason, /[\u4e00-\u9fa5]/, 'reason 必须是中文');
  }
}

test('接口形状与不变量：同步返回、只读输入、稳定输出、无像素/路径/身份承认', () => {
  const { model, hypotheses } = diagonalFixture();
  const options = {
    partIds: ['target'], hypotheses, ranking: ranking(), contexts: [context('v-front', 0, 0)], maxRetakes: 2,
  };
  const modelBefore = JSON.stringify(model);
  const optionsBefore = JSON.stringify(options);
  const a = planPartRetakes(model, catalog, options);
  const b = planPartRetakes(model, catalog, options);
  assert.equal(JSON.stringify(model), modelBefore, '模型输入不得改变');
  assert.equal(JSON.stringify(options), optionsBefore, 'options 输入不得改变');
  assert.deepEqual(a, b, '同一输入必须逐字节稳定');
  assert.equal(a.ok, true);
  assert.deepEqual(a.errors, []);
  assertInvariants(a);
  assert.ok(a.suggestions.some((s) => s.kind === 'view'));
  assert.ok(a.budget.directions.scored > 0 && a.budget.directions.selected <= 2);
});

test('定向区分：已有正交机位无法区分，推荐的新机位由唯一可见轮廓区分', () => {
  const { model, hypotheses } = diagonalFixture();
  const candidates = candidateModels(model, hypotheses);
  const existing = [0, 90, 180, 270].map((az) => context(`v-${az}`, az, 0));
  for (const az of [0, 90, 180, 270]) {
    const diffs = [];
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        diffs.push(contourDiff(candidates[i], candidates[j], az, 0, 'target'));
      }
    }
    assert.deepEqual(diffs, [0], `现有 az=${az}° 不应区分候选`);
  }
  const result = plan(model, hypotheses, { contexts: existing, maxRetakes: 2 });
  assert.equal(result.ok, true);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.equal(views.length, 2);
  for (const v of views) {
    const a = frontPixels(candidates[0], v.azimuth, v.elevation, 'target');
    const b = frontPixels(candidates[1], v.azimuth, v.elevation, 'target');
    assert.ok(a >= TH.minDiffPixels || b >= TH.minDiffPixels, '推荐机位目标件必须可见');
    assert.ok(contourDiff(candidates[0], candidates[1], v.azimuth, v.elevation, 'target') >= TH.minDiffPixels,
      `推荐机位 ${v.azimuth}/${v.elevation} 必须区分候选`);
    for (const old of [0, 90, 180, 270]) {
      assert.ok(angleDeg(dirVec(v.azimuth, v.elevation), dirVec(old, 0)) >= TH.sameDirectionDeg - 1e-6,
        '推荐机位必须与已有方向保持球面 20°');
    }
  }
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      assert.ok(angleDeg(dirVec(views[i].azimuth, views[i].elevation), dirVec(views[j].azimuth, views[j].elevation)) >= TH.sameDirectionDeg - 1e-6,
        '已选机位之间也必须保持球面 20°');
    }
  }
  assertInvariants(result);
});

test('极点与跨 0 度绕回：近向机位去重按球面夹角，不按 az 数值', () => {
  const { model, hypotheses } = diagonalFixture();
  const contexts = [
    context('near-a', 359, 80),
    context('near-b', 1, 80),
    context('near-c', 0, -80),
  ];
  const result = plan(model, hypotheses, { contexts, maxRetakes: 5 });
  assert.equal(result.ok, true);
  const used = contexts.map((c) => dirVec(c.frame.az, c.frame.el));
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.ok(views.length > 0);
  for (const v of views) {
    const d = dirVec(v.azimuth, v.elevation);
    for (const u of used) assert.ok(angleDeg(d, u) >= TH.sameDirectionDeg - 1e-6, '极点附近不能重复机位');
  }
  // 359° 与 1° 在数值上差 2°，但球面夹角远小于 20°；两者都进入 used 不会互相抵消为「未覆盖」。
  assert.ok(angleDeg(dirVec(359, 80), dirVec(1, 80)) < TH.sameDirectionDeg);
  assertInvariants(result);
});

test('遮挡与同形异接口：不伪造机位，改为保留实例号的局部补拍指引', () => {
  const occ = occludedFixture();
  const occResult = plan(occ.model, occ.hypotheses);
  const occDetail = occResult.suggestions.filter((s) => s.kind === 'detail');
  assert.ok(occDetail.length >= 1, '全遮挡应给出局部指引');
  assert.equal(occResult.suggestions.filter((s) => s.kind === 'view').length, 0);
  for (const s of occDetail) {
    assert.equal(s.azimuth, null);
    assert.equal(s.elevation, null);
    assert.deepEqual(s.partIds, ['target']);
    assert.match(s.reason, /target/);
    assert.match(s.reason, /遮挡|并列/);
  }
  assertInvariants(occResult);

  const same = sameShapeFixture();
  const sameResult = plan(same.model, same.hypotheses);
  const details = sameResult.suggestions.filter((s) => s.kind === 'detail');
  assert.ok(details.length >= 1, '同形异接口不可辨别应给出局部指引');
  assert.equal(sameResult.suggestions.filter((s) => s.kind === 'view').length, 0);
  assert.equal(sameResult.budget.directions.scored, 0, '没有可区分机位');
  assert.match(details[0].reason, /target/);
  assert.match(details[0].reason, /侧接口|底孔|斜面|厚度|接口品种/);
  assert.doesNotMatch(details[0].reason, /遮挡/);
  assertInvariants(sameResult);
});

test('无候选与唯一明确：不强制多余补拍', () => {
  const { model } = diagonalFixture();
  const none = plan(model, [], { ranking: ranking('insufficient', []) });
  assert.equal(none.ok, true);
  assert.deepEqual(none.suggestions, []);
  assert.ok(none.warnings.some((w) => w.code === 'no-candidates'));
  assert.equal(none.summary.planned, false);
  assertInvariants(none);

  const { hypotheses } = diagonalFixture();
  const unique = plan(model, hypotheses, { ranking: ranking('review-candidate', ['shift-z']) });
  assert.equal(unique.ok, true);
  assert.deepEqual(unique.suggestions, []);
  assert.ok(unique.warnings.some((w) => w.code === 'no-retake-needed'));
  assertInvariants(unique);

  const keep = plan(model, hypotheses, { ranking: ranking('keep', ['shift-z']) });
  assert.deepEqual(keep.suggestions, []);
});

test('预算：大量候选透明截断，maxRetakes 限制机位数', () => {
  const { model, hypotheses } = diagonalFixture();
  const many = Array.from({ length: 20 }, (_, i) => ({
    id: `h${i}`, changes: hypotheses[0].changes,
  }));
  const result = plan(model, many, { maxRetakes: 2 });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'hypothesis-budget'));
  assert.equal(result.budget.hypotheses.total, 20);
  assert.equal(result.budget.hypotheses.evaluated, 12);
  assert.equal(result.budget.hypotheses.capped, true);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.equal(views.length, 2);
  assert.ok(result.warnings.some((w) => w.code === 'retake-budget'));
  assertInvariants(result);

  const zero = plan(model, hypotheses, { maxRetakes: 0 });
  assert.deepEqual(zero.suggestions, []);
  assert.ok(zero.warnings.some((w) => w.code === 'zero-retake-budget'));
  assert.equal(zero.budget.maxRetakes, 0);
});

test('旁观件不参与区分：只比较疑点实例的唯一可见归属', () => {
  const { model, hypotheses } = diagonalFixture();
  const bystander = { id: 'bystander', changes: [{ partId: 'coverN0', after: { ...model.parts.find((p) => p.id === 'coverN0'), at: [6, 0, 3] } }] };
  const result = plan(model, [...hypotheses, bystander], { partIds: ['target'] });
  assert.equal(result.ok, true);
  for (const s of result.suggestions) assert.deepEqual(s.partIds, ['target']);
  assert.equal(result.summary.uncoveredInstances.length, 0);
  assertInvariants(result);
});

/** 复核复现夹具：3001 底座 + 两片同形 3004，允许互换位置/改件号。 */
function reviewFixture() {
  const b = builder('phase41-review-repro');
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', at: [0, 3, 0], step: 2 });
  b.add('3004', 4, { id: 'b', at: [2, 3, 0], step: 3 });
  b.assert();
  const model = b.model();
  const a = model.parts.find((p) => p.id === 'a');
  const bb = model.parts.find((p) => p.id === 'b');
  return { model, a, bb };
}

function reproOptions(changes, extra = {}) {
  return {
    partIds: ['a', 'b'],
    hypotheses: [{ id: 'h', changes }],
    ranking: { decision: 'ambiguous', bestId: null, ranked: [] },
    contexts: [],
    maxRetakes: 1,
    ...extra,
  };
}

test('复核负例：仅同形同色交换 at 不产生轮廓差，不误推新机位', () => {
  const { model, a, bb } = reviewFixture();
  const result = planPartRetakes(model, catalog, reproOptions([
    { partId: 'a', after: { ...a, at: [2, 3, 0] } },
    { partId: 'b', after: { ...bb, at: [0, 3, 0] } },
  ]));
  assert.equal(result.ok, true);
  assert.equal(result.budget.directions.scored, 0, '纯 owner 互换不能算轮廓差');
  assert.equal(result.suggestions.filter((s) => s.kind === 'view').length, 0);
  assert.equal(result.summary.planned, true);
  assert.deepEqual(result.summary.visibleButIndistinctInstances, ['a', 'b']);
  assert.equal(result.suggestions.length, 1, 'maxRetakes=1 是全部建议的硬上限');
  assertInvariants(result);
});

test('复核负例：a 厚度变化可区分，b 同形接口差异单列，不能借 a 的视角证明 b', () => {
  const { model, a, bb } = reviewFixture();
  const result = planPartRetakes(model, catalog, reproOptions([
    { partId: 'a', after: { ...a, part: '3023' } },
    { partId: 'b', after: { ...bb, part: '11211' } },
  ]));
  assert.equal(result.ok, true);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.equal(views.length, 1);
  assert.deepEqual(views[0].partIds, ['a'], '视图形势只属于真正轮廓变化的实例');
  assert.deepEqual(views[0].visibleButIndistinct, ['b'], '可见但不可辨的实例必须单列');
  assert.ok(result.summary.visibleButIndistinctInstances.includes('b'));
  assert.ok(result.summary.uncoveredInstances.includes('b'));
  assert.doesNotMatch(views[0].reason, /无遮挡、无并列/);
  assert.match(views[0].reason, /预测/);
  assertInvariants(result);
});

test('总预算是 view+detail 的硬上限，未覆盖疑点留在摘要并区分已有视角排除', () => {
  const { model, a, bb } = reviewFixture();
  const result = planPartRetakes(model, catalog, reproOptions([
    { partId: 'a', after: { ...a, part: '11211' } },
    { partId: 'b', after: { ...bb, part: '11211' } },
  ], { maxRetakes: 1 }));
  assert.equal(result.ok, true);
  assert.equal(result.suggestions.length, 1, 'view+detail 合计不得超过 maxRetakes');
  assert.equal(result.summary.totalSuggestions, result.suggestions.length);
  assert.equal(result.summary.viewSuggestions + result.summary.detailSuggestions, result.suggestions.length);
  assert.ok(result.summary.uncoveredInstances.includes('b'), '未覆盖实例不能丢失');
  assert.equal(result.summary.truncatedByBudget, true);

  const withContext = planPartRetakes(model, catalog, reproOptions([
    { partId: 'a', after: { ...a, part: '11211' } },
    { partId: 'b', after: { ...bb, part: '11211' } },
  ], { maxRetakes: 2, contexts: [context('v0', 0, 0), context('v1', 10, 0)] }));
  assert.equal(withContext.ok, true);
  // 已有视角覆盖与预算截断分列：近向机位从可区分池排除，不记作预算耗尽。
  assert.ok(withContext.budget.directions.existingExcluded >= 0);
  assert.ok(!withContext.warnings.some((w) => w.code === 'retake-budget' && withContext.budget.directions.existingExcluded > 0 && withContext.budget.directions.budgetTruncated === 0));
  assertInvariants(withContext);
});

test('ranking 精确平分与 views 数组：不再误判唯一，且按球面 20° 归并近向视角', () => {
  const { model, a } = reviewFixture();
  const hypotheses = [{ id: 'h', changes: [{ partId: 'a', after: { ...a, part: '3023' } }] }];
  const exactTie = {
    decision: 'review-candidate', bestId: 'h',
    ranked: [
      { id: 'base', score: 0.5, support: 2, regress: 0, reasons: [], views: [] },
      { id: 'h', score: 0.5, support: 2, regress: 0, reasons: [], views: [{ photoId: 'v1', pose: { az: 0, el: 0 } }] },
    ],
  };
  const tiedResult = planPartRetakes(model, catalog, {
    partIds: ['a'], hypotheses, ranking: exactTie, contexts: [], maxRetakes: 1,
  });
  assert.equal(tiedResult.summary.planned, true, '完全平分必须视为并列，不能跳过补拍');
  assert.ok(!tiedResult.warnings.some((w) => w.code === 'ranking-views-invalid'), 'views 数组必须被识别');
  assertInvariants(tiedResult);

  const nearViews = {
    decision: 'review-candidate', bestId: 'h',
    ranked: [
      { id: 'base', score: 0.9, views: [] },
      { id: 'h', score: 0.5, views: [{ pose: { az: 0, el: 0 } }, { pose: { az: 10, el: 0 } }] },
    ],
  };
  const nearResult = planPartRetakes(model, catalog, {
    partIds: ['a'], hypotheses, ranking: nearViews, contexts: [], maxRetakes: 1,
  });
  assert.equal(nearResult.summary.planned, true, '支撑方向全在 20° 内也按并列保守处理');
  assertInvariants(nearResult);
});

test('局部提示只按目录件号定义：3004→3023 给厚度，不凭坐标/旋转臆测', () => {
  const b = builder('phase41-detail-catalog', { allowCollision: [['target', 'shell']] });
  b.add('3004', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'shell', at: [0, 0, 0], step: 2 });
  const model = b.model();
  const target = model.parts.find((p) => p.id === 'target');
  // 只改件号，不改 at/rot/up；目录 h 从 3 变 1，提示必须来自目录。
  const result = planPartRetakes(model, catalog, {
    partIds: ['target'],
    hypotheses: [{ id: 'h', changes: [{ partId: 'target', after: { ...target, part: '3023' } }] }],
    ranking: { decision: 'ambiguous', bestId: null, ranked: [] },
    contexts: [], maxRetakes: 1,
  });
  const detail = result.suggestions.find((s) => s.kind === 'detail');
  assert.ok(detail);
  assert.match(detail.reason, /厚度/);
  assert.doesNotMatch(detail.reason, /斜面/);
  assert.match(detail.reason, /预测/);
  assertInvariants(result);
});
