/**
 * Phase 43C — 主动消歧补拍规划验收（只新增本测试文件与对应 src/core/photos 新模块）。
 *
 * 所有夹具由本地 createBuilder + 仓库目录搭建；用真实 DAT 三角面在推荐新机位独立合成
 * 证据，复核建议确实区分领先候选对。不读真实照片、不写盘、不改锁/模型/正式留出数据。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';
import { planDisambiguationRetakes } from '../src/core/photos/plan-disambiguation-retakes.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { createBaselineProjectionFrame } from '../src/core/repair/visibility.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = { parts: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts };
const MIN_DIFF = 8;

function builder(meta, opts = {}) {
  return createBuilder({ catalog, meta: { name: meta, front: '+z' }, ...opts });
}

function standFixture(part, meta = 'phase43-stand') {
  const b = builder(meta);
  b.add(part, 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'base', at: [0, 0, -2], step: 2 });
  return b.model();
}

function surroundingFixture(meta = 'phase43-surround') {
  const b = builder(meta, { allowCollision: [['target', 'shell']] });
  b.add('3024', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'shell', at: [0, 0, 0], step: 2 });
  return b.model();
}

function mixedVisibilityFixture(meta = 'phase43-mixed') {
  const b = builder(meta, { allowCollision: [['hidden', 'shell']] });
  b.add('3001', 5, { id: 'shell', at: [0, 0, 0], step: 2 });
  b.add('3024', 4, { id: 'hidden', at: [0, 0, 0], step: 4 });
  b.add('3005', 4, { id: 'visible', at: [0, 0, 6], step: 1 });
  return b.model();
}

function changeTo(model, id, overrides) {
  const target = model.parts.find((p) => p.id === id);
  return { ...target, ...overrides };
}

function disambiguation(rows, extra = {}) {
  return {
    decision: extra.decision ?? 'ambiguous',
    bestId: extra.bestId ?? null,
    ranked: rows,
    usedFine: true,
    truncated: false,
    reasons: [],
  };
}

function context(photoId, az, el, sha = 'a'.repeat(64)) {
  return {
    frame: { photoId, az, el, sha256: sha, kind: 'exterior' },
    registration: { photoId, sha256: sha, status: 'registered', pose: { az, el, roll: 0 } },
  };
}

function photo(id, az, el, sha) {
  return { id, kind: 'exterior', azimuth: az, elevation: el, sha256: sha };
}

function plan(model, hypotheses, options = {}) {
  return planDisambiguationRetakes(model, catalog, {
    partIds: ['target'],
    hypotheses,
    ranking: { decision: 'ambiguous', ranked: [], bestId: null },
    disambiguation: disambiguation(options.rows ?? [
      { id: 'base', baseRank: 1, rank: 1, delta: 0.4, support: 2, regress: 0, reasons: [] },
      { id: 'h', baseRank: 2, rank: 2, delta: 0.38, support: 2, regress: 0, reasons: [] },
    ]),
    contexts: [],
    photoSet: { photos: [] },
    selection: { ambiguities: [] },
    maxRetakes: 3,
    ...options,
  });
}

function assertInvariants(result) {
  assert.equal(result.identityAccepted, false);
  assert.equal(result.applied, 0);
  assert.ok(Array.isArray(result.errors) && Array.isArray(result.warnings) && Array.isArray(result.suggestions));
  assert.ok(result.suggestions.length <= 5);
  const text = JSON.stringify(result);
  assert.ok(text.length < 30_000, '报告不得携带大缓冲');
  for (const forbidden of ['sha256', 'frame', 'registration', 'owners', 'mask', 'rgba', '/tmp/', '/home/']) {
    assert.ok(!text.includes(forbidden), `输出不应包含 ${forbidden}`);
  }
  for (const s of result.suggestions) {
    assert.ok(['view', 'detail'].includes(s.kind));
    assert.ok(typeof s.reason === 'string' && /[\u4e00-\u9fa5]/.test(s.reason), 'reason 必须是中文');
    assert.ok(/预测|核验|供人工复核|建议/.test(s.reason), 'reason 必须明确是预测/核验/建议');
    assert.doesNotMatch(s.reason, /已确认|身份已|实测机位已/);
    if (s.kind === 'detail') {
      assert.strictEqual(s.azimuth, null, 'detail 角度必须为 null');
      assert.strictEqual(s.elevation, null, 'detail 角度必须为 null');
    } else {
      assert.ok(Number.isFinite(s.azimuth) && Number.isFinite(s.elevation));
    }
  }
}

/** 测试侧独立合成精细证据：只计唯一可见目标对真空背景的外轮廓差（与 41C backgroundContourDiff 同口径）。 */
function fineOuterDiff(frameModel, modelA, modelB, az, el, targetIds) {
  const provider = createFineGeometryProvider(catalog);
  const frame = createBaselineProjectionFrame(frameModel, catalog, { az, el, w: 64, h: 64, pad: 0.2 });
  const raster = (parts) => rasterizeFineView(
    parts.parts.map((p) => ({ id: p.id, triangles: provider.worldTrianglesFor(p).triangles })).filter((x) => x.triangles?.length),
    frame,
  );
  const a = raster(modelA);
  const b = raster(modelB);
  const ids = Array.isArray(targetIds) ? targetIds : [targetIds];
  const ia = new Set(ids.map((id) => a.ids.indexOf(id)).filter((i) => i >= 0));
  const ib = new Set(ids.map((id) => b.ids.indexOf(id)).filter((i) => i >= 0));
  let diff = 0;
  for (let i = 0; i < a.owners.length; i++) {
    const oa = a.owners[i];
    const ob = b.owners[i];
    if (oa === -2 || ob === -2) continue;
    const aTarget = oa >= 0 && ia.has(oa);
    const bTarget = ob >= 0 && ib.has(ob);
    if (aTarget && ob === -1) diff += 1;
    else if (bTarget && oa === -1) diff += 1;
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

function variantModel(model, change) {
  const copy = JSON.parse(JSON.stringify(model));
  const at = copy.parts.findIndex((p) => p.id === change.partId);
  copy.parts[at] = { ...change.after, id: change.partId };
  return copy;
}

test('同盒方圆：方盒口径无法区分，精细几何推荐新机位且独立复核达标', () => {
  const model = standFixture('3005');
  const hypotheses = [{ id: 'round', changes: [{ partId: 'target', after: changeTo(model, 'target', { part: '3062b' }) }] }];
  const rows = [
    { id: 'baseline', baseRank: 1, rank: 1, delta: 0.42, support: 2, regress: 0, reasons: [] },
    { id: 'round', baseRank: 2, rank: 2, delta: 0.4, support: 2, regress: 0, reasons: [] },
  ];
  const result = plan(model, hypotheses, { rows });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.focusPairs, ['baseline|round']);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.ok(views.length > 0, '同盒方圆必须给出精细几何可分机位');
  const round = variantModel(model, hypotheses[0].changes[0]);
  for (const v of views) {
    assert.ok(v.pairs.some((p) => p.focus && p.candidates.includes('baseline') && p.candidates.includes('round')),
      '必须附带领先对及预期差异');
    const diff = fineOuterDiff(model, model, round, v.azimuth, v.elevation, ['target']);
    assert.ok(diff >= MIN_DIFF, `推荐机位 ${v.azimuth}/${v.elevation} 独立合成差 ${diff} 应达标`);
    assert.match(v.reason, /预测/);
  }
  assertInvariants(result);
});

test('斜坡可分：前两项并列且与基线差很大时，优先区分这两个候选而不是只与基线比', () => {
  const model = standFixture('3003', 'phase43-slope');
  const slope = changeTo(model, 'target', { part: '3039' });
  const round = changeTo(model, 'target', { part: '3062b' });
  const hypotheses = [
    { id: 'slope', changes: [{ partId: 'target', after: slope }] },
    { id: 'round', changes: [{ partId: 'target', after: round }] },
  ];
  const rows = [
    { id: 'slope', baseRank: 1, rank: 1, delta: 0.41, support: 3, regress: 0, reasons: [] },
    { id: 'round', baseRank: 2, rank: 2, delta: 0.4, support: 3, regress: 0, reasons: [] },
    { id: 'baseline', baseRank: 1, rank: 5, delta: 0.02, support: 1, regress: 3, reasons: [] },
  ];
  const result = plan(model, hypotheses, { rows, maxRetakes: 2 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.focusPairs, ['round|slope'], '领先对必须是两个并列候选，不能掺入远端基线');
  const slopeModel = variantModel(model, hypotheses[0].changes[0]);
  const roundModel = variantModel(model, hypotheses[1].changes[0]);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.ok(views.length > 0);
  let verified = 0;
  for (const v of views) {
    if (v.pairs.some((p) => p.focus && p.candidates.includes('slope') && p.candidates.includes('round'))) {
      const diff = fineOuterDiff(model, slopeModel, roundModel, v.azimuth, v.elevation, ['target']);
      assert.ok(diff >= MIN_DIFF, `slope↔round 在 ${v.azimuth}/${v.elevation} 应可分，实际 ${diff}`);
      verified += 1;
    }
  }
  assert.ok(verified >= 1, '至少一个建议必须真正区分前两项');
  assertInvariants(result);
});

test('遮挡与重复角度：contexts、photoSet 已拍方向全部排除，重复 SHA 条目也算已知视向', () => {
  const model = standFixture('3005');
  const hypotheses = [{ id: 'round', changes: [{ partId: 'target', after: changeTo(model, 'target', { part: '3062b' }) }] }];
  const known = [
    context('c0', 0, 0), context('c1', 45, 0),
    photo('p90', 90, 0, 'same-sha'), photo('p180dup', 180, 0, 'same-sha'),
  ];
  const result = plan(model, hypotheses, {
    rows: [
      { id: 'baseline', rank: 1, delta: 0.4 },
      { id: 'round', rank: 2, delta: 0.39 },
    ],
    contexts: known.slice(0, 2),
    photoSet: { photos: known.slice(2) },
    maxRetakes: 3,
  });
  assert.equal(result.ok, true);
  assert.ok(result.budget.directions.knownExcluded >= 4, '四个已知视向都应计入排除');
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.ok(views.length > 0);
  const knownDirs = known.map((k) => dirVec(k.azimuth ?? k.frame.az, k.elevation ?? k.frame.el));
  for (const v of views) {
    for (const k of knownDirs) {
      assert.ok(angleDeg(dirVec(v.azimuth, v.elevation), k) > 20 - 1e-6,
        `推荐机位 ${v.azimuth}/${v.elevation} 不得与已知视向近重复`);
    }
  }
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      assert.ok(angleDeg(dirVec(views[i].azimuth, views[i].elevation), dirVec(views[j].azimuth, views[j].elevation)) > 20 - 1e-6,
        '推荐机位两两球面夹角必须 >20°');
    }
  }
  assertInvariants(result);
});

test('内部不可见：全遮挡目标不伪造机位，降级为角度严格为 null 的 detail', () => {
  const model = surroundingFixture();
  const hypotheses = [{ id: 'hidden', changes: [{ partId: 'target', after: changeTo(model, 'target', { at: [0, 0, 1] }) }] }];
  const result = plan(model, hypotheses, {
    rows: [
      { id: 'baseline', rank: 1, delta: 0.3 },
      { id: 'hidden', rank: 2, delta: 0.29 },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.suggestions.filter((s) => s.kind === 'view').length, 0);
  const details = result.suggestions.filter((s) => s.kind === 'detail');
  assert.ok(details.length >= 1, '全遮挡应给出局部补拍指引');
  assert.deepEqual(details[0].partIds, ['target']);
  assert.match(details[0].reason, /遮挡|不可唯一/);
  assert.ok(result.summary.occludedInstances.includes('target'));
  assertInvariants(result);
});

test('空选歧义无物理假设：只给需验证的新方向，不声称任何候选已可分辨', () => {
  const model = standFixture('3005', 'phase43-ambiguity');
  const result = planDisambiguationRetakes(model, catalog, {
    partIds: [],
    hypotheses: [],
    ranking: { decision: 'ambiguous', ranked: [] },
    disambiguation: disambiguation([], { decision: 'insufficient' }),
    contexts: [],
    photoSet: { photos: [] },
    selection: {
      ambiguities: [{
        partIds: ['target'], views: 2,
        directions: [{ azimuth: 0, elevation: 0 }],
        pixels: 320, reasons: ['未消歧区域'],
      }],
    },
    maxRetakes: 2,
  });
  assert.equal(result.ok, true);
  const views = result.suggestions.filter((s) => s.kind === 'view');
  assert.ok(views.length > 0, '未消歧区域应给出需验证方向');
  for (const v of views) {
    assert.equal(v.claimsDistinction, false);
    assert.equal(v.distinction, 'visibility-verification-only');
    assert.deepEqual(v.pairs, []);
    assert.ok(angleDeg(dirVec(v.azimuth, v.elevation), dirVec(0, 0)) > 20 - 1e-6, '必须避开已观察的歧义方向');
    assert.match(v.reason, /需验证|核验遮挡与可见度/);
    assert.match(v.reason, /不构成候选已可区分|只给需验证方向/);
  }
  assertInvariants(result);
});

test('角度为空与非法机位输入：detail 严格 null，非法输入只告警不崩溃', () => {
  const model = surroundingFixture('phase43-null-angle');
  const hypotheses = [{ id: 'h', changes: [{ partId: 'target', after: changeTo(model, 'target', { at: [0, 0, 1] }) }] }];
  const result = plan(model, hypotheses, {
    rows: [{ id: 'baseline', rank: 1, delta: 0.3 }, { id: 'h', rank: 2, delta: 0.29 }],
    contexts: [{ frame: {}, registration: { pose: {} } }, context('ok', 10, 0)],
    photoSet: { photos: [{ id: 'bad', kind: 'exterior', azimuth: null, elevation: 0 }] },
  });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'context-pose-invalid'));
  for (const d of result.suggestions.filter((s) => s.kind === 'detail')) {
    assert.strictEqual(d.azimuth, null);
    assert.strictEqual(d.elevation, null);
  }
  assertInvariants(result);
});

test('预算：0..5 对所有建议类型统一生效，未覆盖实例保留在摘要', () => {
  const model = mixedVisibilityFixture();
  const hypotheses = [{
    id: 'h',
    changes: [
      { partId: 'visible', after: changeTo(model, 'visible', { part: '3062b' }) },
      { partId: 'hidden', after: changeTo(model, 'hidden', { at: [0, 0, 1] }) },
    ],
  }];
  const rows = [
    { id: 'baseline', rank: 1, delta: 0.4 },
    { id: 'h', rank: 2, delta: 0.39 },
  ];
  const options = {
    partIds: ['hidden', 'visible'], hypotheses, rows,
    ranking: { decision: 'ambiguous', ranked: [] },
    disambiguation: disambiguation(rows),
    contexts: [], photoSet: { photos: [] }, selection: { ambiguities: [] },
  };
  for (const maxRetakes of [0, 1, 2, 5]) {
    const result = planDisambiguationRetakes(model, catalog, { ...options, maxRetakes });
    assert.equal(result.ok, true);
    assert.ok(result.suggestions.length <= maxRetakes, `maxRetakes=${maxRetakes} 是统一硬上限`);
    assert.equal(result.summary.totalSuggestions, result.suggestions.length);
    assert.equal(result.summary.viewSuggestions + result.summary.detailSuggestions, result.suggestions.length);
    assertInvariants(result);
  }
  const tight = planDisambiguationRetakes(model, catalog, { ...options, maxRetakes: 1 });
  assert.ok(tight.summary.uncoveredInstances.includes('hidden'), '预算不足时未覆盖疑点必须留在摘要');

  const invalid = planDisambiguationRetakes(model, catalog, { ...options, maxRetakes: 99 });
  assert.equal(invalid.budget.maxRetakes, 3);
  assert.ok(invalid.warnings.some((w) => w.code === 'max-retakes-default'));
});

test('无证据、已唯一、全锁不虚构建议', () => {
  const model = standFixture('3005');
  const hypotheses = [{ id: 'round', changes: [{ partId: 'target', after: changeTo(model, 'target', { part: '3062b' }) }] }];
  const none = planDisambiguationRetakes(model, catalog, {
    partIds: ['target'], hypotheses: [], ranking: { decision: 'ambiguous', ranked: [] },
    disambiguation: disambiguation([]), contexts: [], maxRetakes: 3,
  });
  assert.deepEqual(none.suggestions, []);
  assert.ok(none.warnings.some((w) => w.code === 'no-evidence'));

  const unique = plan(model, hypotheses, {
    rows: [{ id: 'round', rank: 1, delta: 0.9 }],
    disambiguation: disambiguation([{ id: 'round', rank: 1, delta: 0.9 }], { decision: 'unique', bestId: 'round' }),
  });
  assert.deepEqual(unique.suggestions, []);
  assert.ok(unique.warnings.some((w) => w.code === 'no-retake-needed'));

  const locked = JSON.parse(JSON.stringify(model));
  locked.parts.find((p) => p.id === 'target').locked = true;
  const lockedResult = plan(locked, hypotheses, {
    rows: [{ id: 'baseline', rank: 1, delta: 0.4 }, { id: 'round', rank: 2, delta: 0.39 }],
  });
  assert.deepEqual(lockedResult.suggestions, []);
  assert.ok(lockedResult.warnings.some((w) => w.code === 'all-targets-locked'));
});

test('确定性、只读、无路径/大缓冲/身份承认', () => {
  const model = standFixture('3003', 'phase43-determinism');
  const hypotheses = [{ id: 'slope', changes: [{ partId: 'target', after: changeTo(model, 'target', { part: '3039' }) }] }];
  const options = {
    partIds: ['target'], hypotheses,
    ranking: { decision: 'ambiguous', ranked: [] },
    disambiguation: disambiguation([
      { id: 'baseline', rank: 1, delta: 0.4 }, { id: 'slope', rank: 2, delta: 0.39 },
    ]),
    contexts: [context('c', 0, 0)],
    photoSet: { photos: [photo('p', 90, 0, 'sha')] },
    selection: { ambiguities: [] },
    maxRetakes: 2,
  };
  const modelBefore = JSON.stringify(model);
  const optionsBefore = JSON.stringify(options);
  const a = planDisambiguationRetakes(model, catalog, options);
  const b = planDisambiguationRetakes(model, catalog, options);
  assert.equal(JSON.stringify(model), modelBefore, '模型不得被修改');
  assert.equal(JSON.stringify(options), optionsBefore, 'options 不得被修改');
  assert.deepEqual(a, b, '同输入必须逐字节稳定');
  assertInvariants(a);
});

test('正式负例：同色同形件只互换编号没有任何外轮廓差，不伪造可辨机位', () => {
  const b = builder('phase43-swap-negative');
  b.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', at: [0, 3, 0], step: 2 });
  b.add('3004', 4, { id: 'b', at: [2, 3, 0], step: 3 });
  const model = b.model();
  const a = model.parts.find((p) => p.id === 'a');
  const bb = model.parts.find((p) => p.id === 'b');
  const swapped = JSON.parse(JSON.stringify(model));
  for (const [id, at] of [['a', [2, 3, 0]], ['b', [0, 3, 0]]]) {
    const part = swapped.parts.find((p) => p.id === id);
    part.at = at;
  }
  const hypotheses = [{
    id: 'swap',
    changes: [
      { partId: 'a', after: { ...a, at: [2, 3, 0] } },
      { partId: 'b', after: { ...bb, at: [0, 3, 0] } },
    ],
  }];
  const result = planDisambiguationRetakes(model, catalog, {
    partIds: ['a', 'b'],
    hypotheses,
    ranking: { decision: 'ambiguous', ranked: [] },
    disambiguation: disambiguation([{ id: 'swap', rank: 1, delta: 0, support: 0, regress: 0 }]),
    contexts: [], maxRetakes: 1, photoSet: { photos: [] }, selection: { ambiguities: [] },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.focusPairs, [], '单一假设不构成领先候选对');
  assert.equal(result.suggestions.filter((s) => s.kind === 'view').length, 0, 'owner 互换绝不能产生 view 建议');
  const details = result.suggestions.filter((s) => s.kind === 'detail');
  assert.ok(details.length >= 1, '不可分时保留保守局部指引');
  assert.match(details[0].reason, /外轮廓差|遮挡/);
  assert.doesNotMatch(details[0].reason, /领先候选对 .*可分/);

  // 独立合成证据：整张候选网格上，纯 owner 互换的真实外轮廓差恒为 0。
  for (const az of [0, 45, 90, 135, 180, 225, 270, 315]) {
    for (const el of [0, 35, -35, 75, -75]) {
      assert.equal(fineOuterDiff(model, model, swapped, az, el, ['a', 'b']), 0,
        `az=${az}/el=${el} 的 owner 互换不得产生外轮廓差`);
    }
  }
  assertInvariants(result);
});

test('排名关联几何预算：第 11/12 名领先候选优先保留，干扰项与输入顺序不掩盖可分对', () => {
  const parts = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const extraCatalog = { parts: { ...parts, 9999: { ...parts['3005'] } } }; // 9999 无 DAT：缺 DAT 干扰项
  const b = builder('phase43-ranked-budget');
  b.add('3005', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'base', at: [0, 0, -2], step: 2 });
  const model = b.model();
  const target = model.parts.find((p) => p.id === 'target');
  const make = (id, over) => ({ id, changes: [{ partId: 'target', after: { ...target, ...over } }] });
  const hypotheses = Array.from({ length: 12 }, (_, i) => make(`H${String(i + 1).padStart(2, '0')}`, { part: '3005' }));
  hypotheses[10] = make('H11', { part: '3062b' }); // 同盒方圆
  hypotheses[11] = make('H12', { part: '3039' }); // 斜坡
  hypotheses[8] = make('H09', { part: '9999' }); // 缺 DAT 非领先项
  hypotheses[9] = make('H10', { at: [40, 0, 0], part: '3005' }); // 越界不可见非领先项
  const tail = hypotheses.filter((h) => !['H11', 'H12', 'H09', 'H10'].includes(h.id));
  const ranked = [
    { id: 'H12', rank: 1, delta: 0.41, support: 3, regress: 0 },
    { id: 'H11', rank: 2, delta: 0.4, support: 3, regress: 0 },
    { id: 'H09', rank: 3, delta: 0.01, support: 1, regress: 3 },
    { id: 'H10', rank: 4, delta: 0.01, support: 1, regress: 3 },
    ...tail.map((h, i) => ({ id: h.id, rank: i + 5, delta: 0.01, support: 1, regress: 3 })),
  ];
  const h11 = variantModel(model, hypotheses[10].changes[0]);
  const h12 = variantModel(model, hypotheses[11].changes[0]);

  for (const reversed of [false, true]) {
    const ordered = reversed ? hypotheses.slice().reverse() : hypotheses;
    const result = planDisambiguationRetakes(model, extraCatalog, {
      partIds: ['target'], hypotheses: ordered,
      ranking: { decision: 'ambiguous', ranked: [] },
      disambiguation: disambiguation(ranked),
      contexts: [], maxRetakes: 2, photoSet: { photos: [] }, selection: { ambiguities: [] },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.summary.focusPairs, ['H11|H12']);
    assert.equal(result.budget.hypotheses.total, 12);
    assert.equal(result.budget.hypotheses.normalized, 12);
    assert.equal(result.budget.hypotheses.evaluated, 7, '基线占 1 个变体，候选取前 7');
    assert.equal(result.budget.hypotheses.truncated, 5);
    assert.equal(result.budget.hypotheses.baselineIncluded, true);
    assert.deepEqual(result.budget.hypotheses.focusRetained.slice().sort(), ['H11', 'H12']);
    assert.deepEqual(result.budget.hypotheses.focusDropped, []);
    assert.equal(result.budget.hypotheses.geometrySkipped, 1, '缺 DAT 干扰项必须披露且不掩盖领先对');
    assert.ok(result.warnings.some((w) => w.code === 'hypothesis-budget'));
    assert.ok(result.warnings.some((w) => w.code === 'variant-geometry-skipped'));
    const views = result.suggestions.filter((s) => s.kind === 'view');
    assert.ok(views.length > 0);
    let verified = 0;
    for (const v of views) {
      const focusPair = v.pairs.find((p) => p.focus && p.candidates.includes('H11') && p.candidates.includes('H12'));
      assert.ok(focusPair, `每个建议都应附真正领先对，而非仅区分基线的旁支：${JSON.stringify(v.pairs)}`);
      const diff = fineOuterDiff(model, h11, h12, v.azimuth, v.elevation, ['target']);
      assert.ok(diff >= MIN_DIFF, `领先对 ${v.azimuth}/${v.elevation} 应真实可分，实际 ${diff}`);
      verified += 1;
    }
    assert.ok(verified >= 1);
    assert.match(views[0].reason, /领先候选对/);
    assertInvariants(result);
  }
});

test('未知排名 id 不映射基线；部分方向遮挡不写成“始终遮挡”', () => {
  const b = builder('phase43-partial-occlusion');
  b.add('3005', 4, { id: 'target', at: [0, 0, 0], step: 1 });
  b.add('3001', 5, { id: 'base', at: [0, 0, -2], step: 2 });
  b.add('3001', 5, { id: 'cover', at: [0, 0, 2], step: 1 });
  const model = b.model();
  const hypotheses = [{ id: 'round', changes: [{ partId: 'target', after: changeTo(model, 'target', { part: '3062b' }) }] }];
  const rows = [
    { id: 'ghost', rank: 1, delta: 0.5 },
    { id: 'baseline', rank: 2, delta: 0.2 },
    { id: 'round', rank: 3, delta: 0.19 },
  ];
  const result = plan(model, hypotheses, { rows, maxRetakes: 1 });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'ranked-unknown-id'), '未知排名 id 必须披露');
  assert.ok(!result.summary.focusPairs.some((key) => key.includes('ghost')), '未知 id 不得变成有效候选或基线');
  assert.ok(!result.summary.occludedInstances.includes('target'), '部分方向遮挡不等于始终遮挡');
  for (const s of result.suggestions) assert.doesNotMatch(s.reason, /始终被遮挡/);
  assertInvariants(result);
});

test('两条真正领先候选完全不可分：不拿基线旁支冒充可分，给针对性保守说明', () => {
  const model = standFixture('3005', 'phase43-leading-indistinct');
  const after = changeTo(model, 'target', { part: '3062b' });
  const hypotheses = [
    { id: 'h1', changes: [{ partId: 'target', after: { ...after } }] },
    { id: 'h2', changes: [{ partId: 'target', after: { ...after } }] },
  ];
  const rows = [
    { id: 'h1', rank: 1, delta: 0.5, support: 3, regress: 0 },
    { id: 'h2', rank: 2, delta: 0.49, support: 3, regress: 0 },
    { id: 'baseline', rank: 5, delta: 0.02, support: 1, regress: 3 },
  ];
  const result = plan(model, hypotheses, { rows, maxRetakes: 2 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.focusPairs, ['h1|h2']);
  assert.equal(result.suggestions.filter((s) => s.kind === 'view').length, 0,
    '领先对不可分时，不能用只区分基线的视角冒充可分');
  assert.ok(result.warnings.some((w) => w.code === 'focus-pair-indistinguishable'));
  const details = result.suggestions.filter((s) => s.kind === 'detail');
  assert.ok(details.length >= 1);
  assert.match(details[0].reason, /领先候选/);
  assert.deepEqual(details[0].focusCandidates, ['h1|h2']);
  const v1 = variantModel(model, hypotheses[0].changes[0]);
  const v2 = variantModel(model, hypotheses[1].changes[0]);
  for (const az of [0, 45, 90, 135, 180, 225, 270, 315]) {
    for (const el of [0, 35, -35, 75, -75]) {
      assert.equal(fineOuterDiff(model, v1, v2, az, el, ['target']), 0);
    }
  }
  assertInvariants(result);
});
