// Phase 21-D：圆板单轮搜索离线评测 CLI 的夹具测试。
//
// 全部夹具都是本文件注入的合成控制：基线 / 候选 / 真值 / 21-C 回包均在进程内构造，零真值文件、零照片
// 文件、零 out 读取。这里验证的是「顺序、复验、失败口径与统计」，不是准确率，也不构成照片证据质量声明。
// 21-A/21-B 由测试注入；21-C 用最小替身返回符合接口的候选，`compareLocalParts` 与
// `evaluateAgainstGroundTruth` 用真实实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import {
  runRoundSearchEval, validateRoundSearch, validateSelection, summarizeRows, colorStatsOf,
  categoryOf, formatRoundMarkdown, formatStdoutSummary, writeReportFiles, loadRoundModules,
  assertColorOnlyChange, ORDINARY_LIMIT, REPAIR_LIMIT, TOTAL_LIMIT,
} from '../tools/eval-round-search.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const DIMS_VIEWS = [['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]]];
const P = (id, part, color, at) => ({ id, part, color, at: [...at], rot: 0, step: 1, status: 'inferred' });

/** 基线：一块 2×4 底板 + 上方一块 2×4 板（顶板将被替换为 8 颗 1×1 圆板）。
 *  坐标系原点即真值实体最小角，`compareLocalParts` 的参考签名依赖这一点。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), P('A', '3020', 4, [0, 1, 0])],
});
/** 8 颗 4073 覆盖原顶板占据的每一格；真值用 color=4，原始候选可用 color=0。 */
function roundParts(color, prefix = 'r') {
  const parts = [];
  let n = 0;
  for (let x = 0; x < 4; x++) for (let z = 0; z < 2; z++) parts.push(P(`${prefix}${n++}`, '4073', color, [x, 1, z]));
  return parts;
}
const truthModel = () => ({
  format: 'brickbuild',
  parts: [P('B', '3020', 4, [0, 0, 0]), ...roundParts(4)],
});

const roundCandidate = (base, {
  id = 'c-round', rawColor = 0, coloredColor = 4, physical = { valid: true, reasons: [] },
  supported = true, evidence = ['front', 'side'], colorEntries = null, colored = true,
} = {}) => {
  const added = roundParts(rawColor);
  const model = { format: 'brickbuild', parts: [base.parts[0], ...added] };
  return {
    id, kind: 'round', source: 'repair', model,
    removedIds: ['A'], addedIds: added.map((p) => p.id),
    physical: { valid: physical.valid, reasons: [...physical.reasons] },
    eligible: physical.valid === true,
    evidence: { supported, score: supported ? 0.8 : 0, reason: supported ? 'synthetic-pixels' : 'synthetic-reject', evidence: [...evidence] },
    colors: colorEntries ?? {
      parts: added.map((p) => ({
        id: p.id, color: 4, confidence: 0.9, supported: true,
        reason: 'synthetic-color', evidence: ['front', 'side'],
      })),
    },
    coloredModel: colored ? { format: 'brickbuild', parts: [base.parts[0], ...roundParts(coloredColor)] } : null,
  };
};

function makeGrid(model) {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 2, zStuds: 2 });
  for (const part of model.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y += 1) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z += 1) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x += 1) grid.set(x, y, z, 1);
        }
      }
    }
  }
  Object.defineProperty(grid, 'colorViews', {
    value: DIMS_VIEWS.map(([photoId, dir]) => ({ photoId, cam: { dir } })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

function dimsOfTruth(truth) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const part of truth.parts) {
    for (const b of partBoxes(part, CATALOG.parts[part.part])) {
      lo[0] = Math.min(lo[0], b.x0); hi[0] = Math.max(hi[0], b.x1);
      lo[1] = Math.min(lo[1], b.y0); hi[1] = Math.max(hi[1], b.y1);
      lo[2] = Math.min(lo[2], b.z0); hi[2] = Math.max(hi[2], b.z1);
    }
  }
  return { xStuds: hi[0] - lo[0], yPlates: hi[1] - lo[1], zStuds: hi[2] - lo[2] };
}

function specOf(truth) {
  return {
    id: 'fixture', photos: 'fixture.photos.json', dir: 'fixture-photos',
    dims: dimsOfTruth(truth), truth: 'fixture.truth.json',
    nature: 'synthetic-photos', truthKind: 'declared-truth', note: '进程内合成控制',
  };
}

function referencesTruth(args, truth) {
  if (args === truth) return true;
  if (!args || typeof args !== 'object') return false;
  for (const v of Object.values(args)) if (v === truth) return true;
  return false;
}

/** 默认 C 回包：`candidates` 由调用方给，选中者默认取第一个。 */
function searchFor(model, candidates, selectedId) {
  const selected = selectedId === null
    ? model
    : candidates.find((c) => c.id === selectedId).coloredModel ?? candidates.find((c) => c.id === selectedId).model;
  return {
    baseline: model, selected, candidates, selectedId,
    stats: {
      attempted: candidates.length,
      valid: candidates.filter((c) => c.physical?.valid === true).length,
      ordinary: candidates.filter((c) => c.source === 'ordinary').length,
      repair: candidates.filter((c) => c.source === 'repair').length,
      errors: [],
    },
  };
}

function fixture({
  truth = truthModel(), baseline = baselineModel(), candidates = () => [], selectedId,
  buildSearch = null, mutate = null, visualHull = null, log = [],
} = {}) {
  const grid = makeGrid(baseline);
  const deps = {
    diagnoseSample: async () => {
      log.push('diagnose');
      return {
        visualHull: visualHull ?? {
          enabled: true, degraded: false, model: baseline, grid, voxelCount: 1,
          dimsSource: 'declared', strategyUsed: 'fixture',
        },
      };
    },
    readTruth: () => { log.push('readTruth'); return truth; },
    compareLocalParts,
    evaluateAgainstGroundTruth,
    runRoundSearch: (args) => {
      log.push('search');
      if (referencesTruth(args, truth)) log.push('TRUTH_LEAK');
      let search;
      if (buildSearch) search = buildSearch(args);
      else {
        const list = candidates(args.model);
        const sel = typeof selectedId === 'function' ? selectedId(list) : (selectedId === undefined ? (list[0]?.id ?? null) : selectedId);
        search = searchFor(args.model, list, sel);
      }
      if (mutate) mutate(search);
      return search;
    },
    scoreRoundEvidence: () => { log.push('scoreA'); return { supported: true, score: 0.8, reason: 'synthetic', evidence: ['front', 'side'], views: [] }; },
    estimateRoundColors: () => { log.push('colorsB'); return { parts: [] }; },
  };
  return { deps, baseline, grid, truth, log };
}

async function evalFixture(opts) {
  const f = fixture(opts);
  const spec = specOf(f.truth);
  const report = await runRoundSearchEval({ specs: [spec], catalog: CATALOG, deps: f.deps });
  return { ...f, report, sample: report.samples[spec.id] };
}

const happy = (o = {}) => (base) => [roundCandidate(base, o)];

// ─────────────────────────────────────────────────────────────────────────────

test('21-D 决策先于真值：搜索/选择/复验之后才 readTruth，且真值不传入 C', async () => {
  const f = await evalFixture({ candidates: happy() });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.equal(f.log.includes('TRUTH_LEAK'), false, '真值不得被传入 21-C');
  assert.equal(f.log[0], 'diagnose');
  assert.equal(f.log.filter((x) => x === 'search').length, 1);
  assert.equal(f.log.filter((x) => x === 'readTruth').length, 1);
  assert.equal(f.log.at(-1), 'readTruth', 'readTruth 必须在全部搜索/选择之后');
});

test('21-D 报告契约：samples[id] 必备字段、逐行字段、四指标与彩色版本', async () => {
  const f = await evalFixture({ candidates: happy() });
  assert.equal(f.sample.ok, true, f.sample.error);
  const s = f.sample;
  for (const key of ['id', 'baseline', 'views', 'rows', 'stats', 'selectedId', 'selectedMetrics', 'selectedNet']) {
    assert.ok(Object.hasOwn(s, key), `样本缺少 ${key}`);
  }
  assert.deepEqual(Object.keys(s.baseline).sort(), ['connection', 'partColor', 'partOnly', 'position']);
  assert.deepEqual(s.views.map((v) => v.photoId), ['front', 'side', 'back']);
  assert.deepEqual(s.views[0].dir, [0, 0, 1]);
  const row = s.rows[0];
  for (const key of ['id', 'kind', 'source', 'physicalValid', 'reasons', 'removedParts', 'addedParts', 'parts',
    'metrics', 'evidence', 'colors', 'eligible', 'adopted', 'coloredMetrics', 'coloredParts']) {
    assert.ok(Object.hasOwn(row, key), `候选行缺少 ${key}`);
  }
  assert.equal(row.parts.added.length, 8, 'parts 必须保留 added 明细');
  assert.equal(row.parts.removed.length, 1, 'parts 必须保留 removed 明细');
  // compareLocalParts 的 added 明细只有 id/truthId/colorMatch/reason；坐标与件号必须到 addedParts 查。
  assert.deepEqual(Object.keys(row.parts.added[0]).sort(), ['colorMatch', 'id', 'reason', 'truthId']);
  assert.deepEqual(Object.keys(row.parts.removed[0]).sort(), ['colorMatch', 'id', 'reason', 'truthId']);
  assert.equal(typeof row.addedParts[0].part, 'string');
  assert.equal(row.addedParts[0].at.length, 3);
  assert.equal(row.removedParts[0].part, '3020');
  assert.equal(row.parts.addedColorMatches, 0, 'parts 保留的是候选原始颜色的命中（原始为 color 0）');
  assert.equal(row.coloredParts.addedColorMatches, 8, '彩色版本必须保留自己的颜色命中');
  assert.ok(row.coloredParts, '有彩色版本时 coloredParts 不得为 null');
  assert.ok(row.coloredMetrics, '有彩色版本时 coloredMetrics 不得为 null');
  assert.equal(row.adopted, true);
  assert.equal(s.selectedId, 'c-round');
  assert.equal(s.selectedNet, 8);
  assert.ok(row.coloredMetrics.partColor > row.metrics.partColor, '彩色版本 Part+Color 应高于原始颜色');
});

test('21-D 空池 / 弃权：无候选 → 保持基线、净增 0、样本成功（无增益是正常输出）', async () => {
  const f = await evalFixture({ candidates: () => [], selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.deepEqual(f.sample.rows, []);
  assert.equal(f.sample.selectedId, null);
  assert.equal(f.sample.selectedNet, 0);
  assert.deepEqual(f.sample.selectedMetrics, f.sample.baseline);
  assert.equal(f.sample.stats.attempted, 0);
  assert.equal(f.sample.summary.categories.round.total, 0);
});

test('21-D 未采纳的颜色诊断建议保留：候选有颜色回包但 order=null，不计收益仍可评分', async () => {
  const f = await evalFixture({ candidates: happy(), selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.rows[0];
  assert.equal(row.adopted, false);
  assert.ok(row.colors && row.colors.parts.length === 8, '未采纳候选的颜色建议必须保留');
  assert.equal(row.colors.parts[0].supported, true);
  assert.equal(f.sample.selectedId, null);
  assert.equal(f.sample.selectedNet, 0);
  assert.equal(f.sample.summary.categories.round.adopted, 0);
  assert.equal(f.sample.summary.color.suggestions, 8, '未采纳的诊断建议仍纳入建议统计');
  assert.equal(f.sample.summary.evidence.supportedNotAdopted, 1);
});

test('21-D 物理无效不计收益：几何命中但 physical.valid=false → 只计物理不通过', async () => {
  const candidate = (base) => [roundCandidate(base, {
    physical: { valid: false, reasons: ['synthetic-overlap'] },
    supported: false, evidence: [], colored: false, colorEntries: undefined,
  })];
  const f = await evalFixture({ candidates: candidate, selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.rows[0];
  assert.equal(row.physicalValid, false);
  assert.deepEqual(row.reasons, ['synthetic-overlap']);
  assert.equal(row.parts.netMatches, 8, '局部比对仍如实报告净增');
  assert.equal(f.sample.summary.invalid, 1);
  assert.equal(f.sample.summary.netPositive, 0, '物理无效不得计入净正');
  assert.equal(f.sample.summary.categories.round.netPositive, 0);
  assert.equal(f.sample.summary.allAddedExact, 0);
});

test('21-D 颜色未知严格区分：null / 未受支持数值 / 受支持分别计数，分母空记 null', async () => {
  const entries = (ids) => ({
    parts: ids.map((id, i) => (i < 2
      ? { id, color: null, confidence: 0, supported: false, reason: 'no-pixels', evidence: [] }
      : i < 4
        ? { id, color: 5, confidence: 0.2, supported: false, reason: 'weak', evidence: ['front'] }
        : { id, color: 4, confidence: 0.9, supported: true, reason: 'ok', evidence: ['front', 'side'] })),
  });
  const candidate = (base) => {
    const ids = roundParts(0).map((p) => p.id);
    return [roundCandidate(base, { colorEntries: entries(ids), colored: false })];
  };
  // 真值只保留底板与顶板 → 新增件全部未几何命中，正确率分母为 0。
  const truth = baselineModel();
  const f = await evalFixture({ truth, candidates: candidate, selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const c = f.sample.summary.color;
  assert.equal(c.addedParts, 8);
  assert.equal(c.unknown, 2);
  assert.equal(c.unsupportedSuggested, 2);
  assert.equal(c.supportedSuggestions, 4);
  assert.equal(c.suggestions, 6);
  assert.equal(c.geometryHits, 0);
  assert.equal(c.accuracy, null, '分母为空必须记 null，不写 0');
  assert.equal(c.supportedAccuracy, null);
  assert.equal(c.coverage, 0.75);
});

test('21-D 颜色正确率独立对照真值：建议色与真值色比较，不使用 colorMatch', async () => {
  const candidate = (base) => {
    const ids = roundParts(0).map((p) => p.id);
    const entries = {
      parts: ids.map((id, i) => ({
        id, color: i === 0 ? 5 : 4, confidence: 0.9, supported: i !== 0,
        reason: 'synthetic', evidence: ['front', 'side'],
      })),
    };
    return [roundCandidate(base, { colorEntries: entries, colored: false })];
  };
  const f = await evalFixture({ candidates: candidate, selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const c = f.sample.summary.color;
  assert.equal(c.geometryHits, 8);
  assert.equal(c.correct, 7);
  assert.equal(c.accuracy, 0.875);
  assert.equal(c.supportedGeometryHits, 7);
  assert.equal(c.supportedCorrect, 7);
  assert.equal(c.supportedAccuracy, 1);
  assert.equal(c.wrong.length, 1);
  assert.deepEqual([c.wrong[0].suggested, c.wrong[0].truth], [5, 4]);
});

test('21-D 颜色统计只限物理有效 round：混合来源不稀释覆盖分母，几何匹配含无建议命中', () => {
  const add = (id, truthId) => ({ id, truthId: truthId ?? null, colorMatch: false, reason: null });
  const color = (id, c, supported) => ({ id, color: c, confidence: 0.5, supported, reason: 'synthetic', evidence: [] });
  const row = ({ id, kind = 'round', source = 'repair', physicalValid = true, added, colors = null }) => ({
    id, kind, source, physicalValid,
    parts: { addedCount: added.length, added, removedCount: 0, removed: [] },
    colors: colors === null ? null : { parts: colors },
  });
  const truth = { parts: [{ id: 't1', color: 4 }, { id: 't2', color: 5 }, { id: 't3', color: 1 }] };
  const rows = [
    // 物理有效 round：a 建议 4（命中/受支持/正确），b 无真值命中，c 建议 5（命中/未受支持/正确）。
    row({
      id: 'r1', added: [add('a', 't1'), add('b'), add('c', 't2')],
      colors: [color('a', 4, true), color('b', null, false), color('c', 5, false)],
    }),
    // 物理有效 round：d 几何命中 t3 但无建议（null），必须进几何匹配总数。
    row({ id: 'r2', added: [add('d', 't3')], colors: [color('d', null, false)] }),
    // 以下来源都不得进入颜色统计（即使有颜色行 / 真值命中）。
    row({ id: 'o1', kind: 'multilayer', source: 'ordinary', added: [add('e', 't1'), add('f', 't2')], colors: [color('e', 4, true), color('f', 5, true)] }),
    row({ id: 's1', kind: 'add', added: [add('g', 't1')], colors: [color('g', 4, true)] }),
    row({ id: 'v1', kind: 'variant', added: [add('h', 't2')], colors: [color('h', 5, true)] }),
    row({ id: 'x1', physicalValid: false, added: [add('i', 't1')], colors: [color('i', 4, true)] }),
  ];
  const c = colorStatsOf(rows, truth);
  assert.equal(c.addedParts, 4, '只计有效圆板新增件 3+1');
  assert.equal(c.suggestions, 2);
  assert.equal(c.unknown, 2);
  assert.equal(c.supportedSuggestions, 1);
  assert.equal(c.unsupportedSuggested, 1);
  assert.equal(c.coverage, 0.5);
  assert.equal(c.geometryMatches, 3, '几何匹配总数含无建议的 d，不能被 2 条有建议数代替');
  assert.equal(c.geometryWithSuggestion, 2);
  assert.equal(c.geometrySupported, 1);
  assert.equal(c.correct, 2);
  assert.equal(c.suggestionAccuracy, 1);
  assert.equal(c.supportedCorrect, 1);
  assert.equal(c.supportedAccuracy, 1);
  assert.equal(c.matchedSuggestionCoverage, round4of(2 / 3));
  // 空分母 → null，绝不写 0。
  const empty = colorStatsOf([], truth);
  assert.equal(empty.coverage, null);
  assert.equal(empty.suggestionAccuracy, null);
  assert.equal(empty.supportedAccuracy, null);
  assert.equal(empty.matchedSuggestionCoverage, null);
  assert.throws(() => colorStatsOf([row({ id: 'bad', added: [add('z', 't1')], colors: [] })], truth),
    (e) => e.message.includes('缺少颜色输出行'));
});

const round4of = (v) => Math.round(v * 10000) / 10000;

test('21-D 命中却无建议：几何匹配总数与建议覆盖分开，全局汇总与表头一致', async () => {
  const candidate = (base) => {
    const ids = roundParts(0).map((p) => p.id);
    return [roundCandidate(base, {
      colored: false,
      colorEntries: {
        parts: ids.map((id, i) => (i < 2
          ? { id, color: null, confidence: 0, supported: false, reason: 'no-pixels', evidence: [] }
          : { id, color: 4, confidence: 0.9, supported: true, reason: 'ok', evidence: ['front', 'side'] })),
      },
    })];
  };
  const f = await evalFixture({ candidates: candidate, selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const c = f.sample.summary.color;
  assert.equal(c.addedParts, 8);
  assert.equal(c.suggestions, 6);
  assert.equal(c.unknown, 2);
  assert.equal(c.geometryMatches, 8, '2 个 null 建议也几何命中，必须计入匹配总数');
  assert.equal(c.geometryWithSuggestion, 6);
  assert.equal(c.suggestionAccuracy, 1);
  assert.equal(c.matchedSuggestionCoverage, 0.75);
  assert.equal(f.report.summary.color.geometryMatches, c.geometryMatches, '全局汇总必须与逐样本同口径');
  assert.equal(f.report.summary.color.geometryWithSuggestion, c.geometryWithSuggestion);
  assert.equal(f.report.summary.color.matchedSuggestionCoverage, c.matchedSuggestionCoverage);
  const md = formatRoundMarkdown(f.report);
  for (const needle of ['几何匹配总数', '匹配件建议覆盖率', '全部样本合计', '只统计物理有效 round']) {
    assert.ok(md.includes(needle), `Markdown 缺少「${needle}」`);
  }
});

test('21-D 有效圆板缺颜色行 / 整包缺失 → 样本失败，不静默跳过', async () => {
  const missingRow = await evalFixture({
    candidates: happy(),
    mutate: (search) => { search.candidates[0].colors.parts.pop(); },
  });
  assert.equal(missingRow.sample.ok, false);
  assert.ok(missingRow.sample.error.includes('一一对应'), missingRow.sample.error);

  const missingPack = await evalFixture({
    candidates: happy(),
    mutate: (search) => { search.candidates[0].colors = null; search.candidates[0].coloredModel = null; },
  });
  assert.equal(missingPack.sample.ok, false);
  assert.ok(missingPack.sample.error.includes('逐颗颜色回包'), missingPack.sample.error);
});

test('21-D 坏回包显式失败：重复 id / 预算超限 / stats.errors / 单视角 / 非法颜色 / 彩色改写', async () => {
  const base = baselineModel();
  const good = () => searchFor(base, [roundCandidate(base)], 'c-round');
  const clone = (s) => JSON.parse(JSON.stringify(s));
  const expectBad = (search, needle) => assert.throws(
    () => validateRoundSearch(search, { model: base, grid: makeGrid(base), catalog: CATALOG }),
    (err) => String(err.message).includes(needle),
    `回包校验应显式失败并提到「${needle}」`,
  );
  const expectSelectionBad = (search, needle) => assert.throws(
    () => validateSelection(search, { context: 'fixture', catalog: CATALOG }),
    (err) => String(err.message).includes(needle),
    `选中校验应显式失败并提到「${needle}」`,
  );

  expectBad((() => { const s = clone(good()); s.candidates.push(clone(s.candidates[0])); s.stats.attempted = 2; s.stats.valid = 2; s.stats.repair = 2; return s; })(), 'id 重复');
  expectBad((() => { const s = clone(good()); s.stats.attempted = 2; return s; })(), 'attempted');
  expectBad((() => { const s = clone(good()); s.stats.errors = ['boom']; return s; })(), 'stats.errors 非空');
  expectBad((() => { const s = clone(good()); s.candidates[0].evidence.evidence = ['front']; return s; })(), 'photoId');
  expectBad((() => { const s = clone(good()); s.candidates[0].evidence.evidence = ['front', 'back']; return s; })(), '共线');
  expectBad((() => { const s = clone(good()); s.candidates[0].colors.parts[0].color = 9999; return s; })(), '非法颜色');
  expectBad((() => { const s = clone(good()); s.candidates[0].coloredModel.parts[0].color = 7; return s; })(), '未新增的零件');
  expectBad((() => {
    const s = clone(good());
    s.candidates[0].physical = { valid: false, reasons: ['x'] };
    s.candidates[0].evidence = { supported: true, score: 0.8, reason: 'x', evidence: ['front', 'side'] };
    s.stats.valid = 0;
    return s;
  })(), '物理无效');
  // 选中合法性（选中部分由 validateSelection 负责）。
  expectSelectionBad((() => { const s = clone(good()); s.candidates[0].eligible = false; return s; })(), '不是 eligible');
  expectSelectionBad((() => { const s = clone(good()); s.candidates[0].kind = 'variant'; return s; })(), 'variant');
  expectSelectionBad((() => { const s = clone(good()); s.selected = clone(s.baseline); return s; })(), '不一致');
  // 未变形的真实形状必须通过。
  assert.doesNotThrow(() => validateRoundSearch(clone(good()), { model: base, grid: makeGrid(base), catalog: CATALOG }));
});

test('21-D 预算 128+128：ordinary / repair 各自上限，总尝试 ≤256', () => {
  const base = baselineModel();
  const candidates = Array.from({ length: ORDINARY_LIMIT + 1 }, (_, i) => ({
    ...roundCandidate(base),
    id: `c${i}`,
    source: 'ordinary',
  }));
  const stats = { attempted: candidates.length, valid: candidates.length, ordinary: candidates.length, repair: 0, errors: [] };
  assert.throws(
    () => validateRoundSearch({ baseline: base, selected: base, candidates, stats }, { model: base, grid: makeGrid(base), catalog: CATALOG }),
    (err) => String(err.message).includes(`超过 ${ORDINARY_LIMIT}`),
  );
  const total = Array.from({ length: TOTAL_LIMIT + 1 }, (_, i) => ({ ...roundCandidate(base), id: `t${i}` }));
  assert.throws(
    () => validateRoundSearch(
      { baseline: base, selected: base, candidates: total, stats: { attempted: total.length, valid: total.length, ordinary: REPAIR_LIMIT, repair: REPAIR_LIMIT + 1, errors: [] } },
      { model: base, grid: makeGrid(base), catalog: CATALOG },
    ),
    (err) => String(err.message).includes('总预算'),
  );
});

test('21-D 真值评分缺漏 / 非法彩色版本 → 样本失败（非 0 退出语义）', async () => {
  const missing = await evalFixture({ truth: { parts: [] }, candidates: happy() });
  assert.equal(missing.sample.ok, false);
  assert.ok(missing.sample.error.includes('参考模型无效'), missing.sample.error);
  assert.deepEqual(missing.report.summary.failed, ['fixture']);

  const illegal = await evalFixture({
    candidates: happy(),
    mutate: (search) => { search.candidates[0].colors.parts[0].color = 9999; },
  });
  assert.equal(illegal.sample.ok, false);
  assert.ok(illegal.sample.error.includes('非法颜色'), illegal.sample.error);
});

test('21-D 分类与汇总：ordinary / 外形 / variant / round 各自计数，物理无效单独计', () => {
  assert.equal(categoryOf({ kind: 'round', source: 'repair' }), 'round');
  assert.equal(categoryOf({ kind: 'variant', source: 'repair' }), 'variant');
  assert.equal(categoryOf({ kind: 'add', source: 'repair' }), 'shape');
  assert.equal(categoryOf({ kind: 'multilayer', source: 'ordinary' }), 'ordinary');
  assert.equal(categoryOf({ kind: 'weird', source: 'repair' }), 'other');

  const parts = (net, extra = {}) => ({ netMatches: net, allAddedExact: true, addedCount: 1, addedColorMatches: 1, removedCount: 0, ...extra });
  const rows = [
    { id: 'o', kind: 'multilayer', source: 'ordinary', physicalValid: true, parts: parts(0), metrics: { connection: 0.5 }, evidence: { supported: false }, adopted: true },
    { id: 's', kind: 'add', source: 'repair', physicalValid: true, parts: parts(1), metrics: { connection: 0.6 }, evidence: { supported: true }, adopted: false },
    { id: 'v', kind: 'variant', source: 'repair', physicalValid: true, parts: parts(0), metrics: { connection: 0.5 }, evidence: { supported: false }, adopted: false },
    { id: 'r', kind: 'round', source: 'repair', physicalValid: true, parts: parts(2), metrics: { connection: 0.7 }, evidence: { supported: true }, adopted: true },
    { id: 'x', kind: 'round', source: 'repair', physicalValid: false, parts: parts(9), metrics: { connection: 0.9 }, evidence: { supported: false }, adopted: false },
  ];
  const s = summarizeRows(rows, { connection: 0.5 });
  assert.equal(s.total, 5);
  assert.equal(s.valid, 4);
  assert.equal(s.invalid, 1);
  assert.equal(s.netPositive, 2, '只有物理可行的净正才计数');
  assert.equal(s.categories.ordinary.total, 1);
  assert.equal(s.categories.shape.total, 1);
  assert.equal(s.categories.variant.total, 1);
  assert.equal(s.categories.round.total, 2);
  assert.equal(s.categories.round.valid, 1);
  assert.equal(s.categories.round.netPositive, 1);
  assert.equal(s.netPositiveConnectionNotDecreased, 2);
  assert.equal(s.evidence.supportedAdopted, 1);
  assert.equal(s.evidence.unsupportedAdopted, 1, 'ordinary 旧赢家可在无共同照片证据时被选中');
  assert.equal(s.evidence.netPositiveSupported, 2);
});

test('21-D 彩色版本只允许改新增件颜色：保留件改写 → 显式失败', () => {
  const base = baselineModel();
  const raw = { format: 'brickbuild', parts: [base.parts[0], ...roundParts(0)] };
  const added = roundParts(0).map((p) => p.id);
  const colored = { format: 'brickbuild', parts: [base.parts[0], ...roundParts(4)] };
  assert.doesNotThrow(() => assertColorOnlyChange(raw, colored, added, CATALOG, 'ctx'));
  const bad = JSON.parse(JSON.stringify(colored));
  bad.parts[0].color = 7;
  assert.throws(() => assertColorOnlyChange(raw, bad, added, CATALOG, 'ctx'), (e) => e.message.includes('未新增的零件'));
  const geo = JSON.parse(JSON.stringify(colored));
  geo.parts[1].at = [9, 9, 9];
  assert.throws(() => assertColorOnlyChange(raw, geo, added, CATALOG, 'ctx'), (e) => e.message.includes('几何/姿态'));
});

test('21-D 动态加载 A/B/C：缺文件只记为 missing，不伪装成已实现', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p21d-'));
  try {
    const { loaded, missing } = await loadRoundModules({ dir });
    assert.deepEqual(loaded, {});
    assert.deepEqual(missing.map((m) => m.file).sort(), ['round-colors.mjs', 'round-evidence.mjs', 'round-search.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('21-D Markdown / stdout / 报告落盘：中文表头、颜色分母与未采纳诊断都在', async () => {
  const f = await evalFixture({ candidates: happy(), selectedId: null });
  assert.equal(f.sample.ok, true, f.sample.error);
  const md = formatRoundMarkdown(f.report);
  for (const needle of ['Phase 21-D', '逐样本：基线 vs 选中者', '分类汇总', '颜色建议', '证据与实际最终变化',
    '未采纳的颜色诊断建议', '灯笼是真实照片', 'variant']) {
    assert.ok(md.includes(needle), `Markdown 缺少「${needle}」`);
  }
  const out = formatStdoutSummary(f.report);
  assert.ok(out.includes('Phase 21-D'));
  assert.ok(out.includes('fixture'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p21d-'));
  try {
    const jsonPath = path.join(dir, 'report.json');
    const mdPath = path.join(dir, 'report.md');
    assert.deepEqual(writeReportFiles(f.report, { json: jsonPath, md: mdPath }), [jsonPath, mdPath]);
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(parsed.schema, f.report.schema);
    assert.ok(parsed.samples.fixture.rows[0].parts.added, 'JSON 必须保留 added 明细');
    assert.ok(fs.readFileSync(mdPath, 'utf8').startsWith('# Phase 21-D'));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['report.json', 'report.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('21-D --models 未知 id 直接失败，不静默退化成别的模型', async () => {
  await assert.rejects(
    () => runRoundSearchEval({ models: ['not-a-model'] }),
    (err) => String(err.message).includes('未知模型'),
  );
});
