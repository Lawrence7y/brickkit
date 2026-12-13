// Phase 18-C / 任务 C4 —— 离线「补拍实验」CLI 的独立测试。
//
// 覆盖范围（不跑真实照片诊断、不依赖 C1/C2/C3 真实实现）：
//   · 调用顺序铁律：诊断 → 重放 → 机位规划（poses/visibility/plan）→ 隔离渲染（读真值当模拟场景）
//     → 七配置选择 → 统一评分；规划先于读真值，渲染先于选择，全部选择先于评分；
//   · 选择只拿 replay / catalog / 网格；追加视角用 Object.create(grid) 保留非枚举投影函数、不写原网格、
//     原机位全保留、合计不超 B1 的 8 视角上限；推荐与固定按去重机位一次渲染；
//   · 七种配置的追加张数与相对 0 张增量、弃权（selectedId=null 保持 replay.selected）；
//   · 覆盖统计：预测用规划机位、实测从 selectBySeams rows 提取、目标子集用同一个 coverageFor；
//   · 缺输入 / 判据 / 对齐异常必须失败（rows 不一、selectedId 越界、规划张数、渲染不符、真值空、8 视角、
//     覆盖回包非法、目标 split 不在覆盖行、Visual Hull 降级 / 缺彩色视角）；
//   · 形状校验、模块装配（MODULE_MISSING）、中文 Markdown、报告落盘与 CLI 子进程。
//
// 临时文件只落 out/phase18c/eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FORMAT } from '../src/core/core.js';
import { ROOT, loadSuiteCatalog, selectSpecs, assertNoHeavy } from '../tools/eval-candidate-reachability.mjs';
import {
  USAGE, REPORT_SCHEMA, BUDGET, RENDER_SIZE, MAX_B1_VIEWS, CONFIG_KEYS, RETAKE_MODULES,
  validatePoses, validatePlan, validateVisibility, validateColorViews, validateCoverage, extendGrid,
  loadRetakeModules, buildConfigs, runRetakeSuite, formatRetakeMarkdown, formatStdoutSummary, writeReportFiles,
} from '../tools/eval-retakes.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-retakes.mjs');

/** 临时目录只落 out/phase18c/eval/。 */
const TMP_ROOT = path.join(ROOT, 'out', 'phase18c', 'eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `retakes-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const CATALOG = loadSuiteCatalog();

// ── 夹具：模型 / 网格 / 机位 / 可见性 / 覆盖 / 选择 / 评分 ─────────────────────

const PART = (over = {}) => ({ id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, color: 1, step: 1, ...over });
const baselineModel = () => ({ format: FORMAT, parts: [PART()] });
const truthModel = () => ({ format: FORMAT, parts: [PART({ color: 2 })] });

const SPEC = Object.freeze({
  id: 't-sample',
  photos: 'mem://photos.json',
  dir: 'mem://photos',
  dims: Object.freeze({ xStuds: 6, zStuds: 6, yPlates: 4 }),
  truth: 'mem://truth.json',
  nature: 'synthetic-photos',
  truthKind: 'declared-truth',
  note: '注入夹具（不是真实样本）',
});

const DIRS = {
  'photo-a': [0, 0, 1],
  'photo-b': [1, 0, 0],
  'retake-0-30': [1, 0, 0],
  'retake-15-30': [0, 1, 0],
  'retake-30-30': [-1, 0, 0],
  'retake-45-30': [0, 0, -1],
  'retake-60-30': [0, -1, 0],
  'retake-75-30': [0.7, 0.7, 0],
};
const POSE_IDS = ['retake-0-30', 'retake-15-30', 'retake-30-30', 'retake-45-30', 'retake-60-30', 'retake-75-30'];
const POSES = POSE_IDS.map((id, i) => ({ photoId: id, az: i * 15, el: 30 }));
const dirOf = (pid) => DIRS[pid] || [0, 0, 1];

/** 每次新建：grid 上有方法、colorViews/projectVoxelToView 不可枚举（与真实网格一致）。 */
function makeGrid({ photoIds = ['photo-a'] } = {}) {
  const grid = {
    xStuds: 6, yPlates: 4, zStuds: 6,
    get: () => 0, idx: () => 0, inBounds: () => true,
  };
  Object.defineProperty(grid, 'colorViews', {
    value: photoIds.map((pid) => ({ photoId: pid, colorImg: new Uint8Array(9) })),
    writable: true, configurable: true, enumerable: false,
  });
  Object.defineProperty(grid, 'projectVoxelToView', {
    value: (vx, vy) => [vx, vy],
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

function makeVh({ photoIds = ['photo-a'] } = {}) {
  return {
    enabled: true,
    degraded: false,
    strategyUsed: 'visual-hull',
    voxelCount: 7,
    dimsSource: 'command-line',
    model: baselineModel(),
    grid: makeGrid({ photoIds }),
  };
}

function makeCandidate(id, { valid = true } = {}) {
  return {
    id,
    kind: 'split',
    model: { format: FORMAT, parts: [PART({ id: 'p9' })] },
    removedIds: ['p1'],
    addedIds: ['p9'],
    evidence: { supported: false, reason: 'unseen-seam', score: null },
    physical: { valid, reasons: valid ? [] : ['overlap'] },
  };
}

function makeReplay(model, { candidates = null } = {}) {
  return {
    baseline: model,
    selected: model,
    search: { attempted: 2, examined: 0, accepted: 0, rejected: { evidence: 2 }, regions: [] },
    candidates: candidates ?? [makeCandidate('candidate-1'), makeCandidate('candidate-2')],
  };
}

/** 真实口径的覆盖判定：每缝两个不同机位、非共线、且机位在「原视角 ∪ 本次额外」内。 */
const norm3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return n > 0 ? [v[0] / n, v[1] / n, v[2] / n] : null; };
function makeCoverageFor(calls = []) {
  return ({ visibility, photoIds }) => {
    calls.push({ photoIds: [...photoIds], ids: visibility.candidates.map((c) => c.id) });
    const oldIds = visibility.views.filter((v) => v.existing).map((v) => v.photoId);
    const available = new Set([...oldIds, ...photoIds]);
    const dirById = new Map(visibility.views.map((v) => [v.photoId, v.dir]));
    const coveredIds = [];
    for (const c of visibility.candidates) {
      if (!c.groups.length) continue;
      let ok = true;
      for (const g of c.groups) {
        const ids = (g.visibleIn || []).filter((id) => available.has(id) && dirById.has(id));
        let pair = false;
        for (let i = 0; i < ids.length && !pair; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const a = norm3(dirById.get(ids[i]));
            const b = norm3(dirById.get(ids[j]));
            if (a && b && Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) <= 0.9) { pair = true; break; }
          }
        }
        if (!pair) { ok = false; break; }
      }
      if (ok) coveredIds.push(c.id);
    }
    return { coveredIds, covered: coveredIds.length, total: visibility.candidates.length };
  };
}

function makeVisibility() {
  return {
    views: [
      { photoId: 'photo-a', dir: DIRS['photo-a'], existing: true },
      ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false })),
    ],
    candidates: [
      { id: 'candidate-1', groups: [{ key: 'new|1', visibleIn: ['photo-a', 'retake-0-30'] }] },
      { id: 'candidate-2', groups: [{ key: 'new|2', visibleIn: ['retake-0-30', 'retake-15-30'] }] },
    ],
  };
}

const DEFAULT_PLAN = Object.freeze({
  recommended: ['retake-0-30', 'retake-15-30', 'retake-30-30'],
  fixed: ['retake-45-30', 'retake-60-30', 'retake-75-30'],
});

/** 注入依赖 + 调用日志。`selectBySeams` 依赖传入网格里的视角列表生成 rows，模拟 B1 只看到可用视角。 */
function makeDeps(over = {}) {
  const log = over.log ?? [];
  const coverageCalls = [];
  const seen = { selectPayloads: [], renderPoses: null, grid: null };

  const deps = {
    diagnoseSample: async () => {
      log.push('diagnose');
      const vh = (over.vh ?? (() => makeVh()))();
      seen.grid = vh.grid;
      return { visualHull: vh };
    },
    replayCandidates: ({ model }) => {
      log.push('replay');
      return makeReplay(model, over.replay ?? {});
    },
    retakePoses: () => { log.push('poses'); return over.poses ?? POSES; },
    predictRetakeVisibility: () => { log.push('visibility'); return (over.visibility ?? (() => makeVisibility()))(); },
    planRetakes: () => { log.push('plan'); return over.plan ?? DEFAULT_PLAN; },
    makeRetakeCamera: () => ({}),
    readTruth: () => { log.push('truth'); return (over.truth ?? (() => truthModel()))(); },
    renderRetakeViews: async ({ poses }) => {
      log.push('render');
      seen.renderPoses = poses;
      return (over.render ?? ((ps) => ps.map((p) => ({
        photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: 8, h: 8,
        cam: { dir: dirOf(p.photoId), cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
        mask: new Uint8Array(64), colorImg: new Uint8Array(8 * 8 * 3), method: 'stub-render',
      }))))(poses);
    },
    coverageFor: over.coverage ?? makeCoverageFor(coverageCalls),
    inspectCandidateSeams: () => ({ reason: 'ok', groups: [] }),
    measureSeamProfile: () => ({ state: 'unclear', score: 0, reason: 'stub', offsetPx: null }),
    selectBySeams: (payload) => {
      log.push('select');
      seen.selectPayloads.push(payload);
      if (over.select) return over.select(payload);
      const ids = payload.grid.colorViews.map((v) => v.photoId);
      const rows = payload.replay.candidates.map((c) => ({
        id: c.id, eligible: true, reason: 'ok', score: 0.9,
        groups: [{
          key: `new|${c.id}`, change: 'new',
          observations: ids.map((pid) => ({
            photoId: pid, dir: dirOf(pid), state: 'strong', why: 'ok',
            frame: { p0: [0, 0], p1: [1, 0], cross: [0, 1] }, profile: { state: 'seam', score: 0.8, reason: 'ok', offsetPx: 0 },
          })),
        }],
      }));
      return { selectedId: ids.length > 1 ? 'candidate-1' : null, rows };
    },
    scoreReplay: ({ replay }) => {
      log.push('score');
      if (over.score) return over.score(replay);
      const base = { partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 };
      const m = (a, b) => ({ partOnly: a, partColor: a, connection: b, position: 0.5 });
      const candidates = replay.candidates.map((c, i) => ({
        id: c.id, kind: c.kind, removedIds: c.removedIds, addedIds: c.addedIds, evidence: c.evidence, physical: c.physical,
        metrics: i === 0 ? m(0.6, 0.55) : m(0.4, 0.45), improved: i === 0, validImproved: i === 0, missed: i === 0,
      }));
      return {
        ok: true, baseline: base, selected: { ...base },
        bestCandidate: { id: 'candidate-1', metrics: candidates[0].metrics }, bestPhysical: null,
        counts: { total: 2, supported: 0, valid: 2, improved: 1, validImproved: 1, missed: 1 },
        rejections: { 'unseen-seam': 2 }, candidates,
        connectionImprovedValid: 1, bothMetricsImproved: 1, bothMetricsImprovedValid: 1,
      };
    },
  };
  return { deps, log, seen, coverageCalls };
}

function runOne(deps, spec = SPEC) {
  return runRetakeSuite({
    specs: [spec], catalog: CATALOG, deps, renderSize: RENDER_SIZE,
    now: () => '2026-01-01T00:00:00.000Z', command: 'node tools/eval-retakes.mjs --suite',
  });
}

// ── 调用顺序与预算 ──────────────────────────────────────────────────────────

test('每样本顺序：诊断 → 重放 → 规划(poses/visibility/plan) → 渲染(读真值) → 7 次选择 → 一次评分', async () => {
  const { deps, log } = makeDeps();
  await runOne(deps);
  assert.deepEqual(log, [
    'diagnose', 'replay', 'poses', 'visibility', 'plan', 'truth', 'render',
    'select', 'select', 'select', 'select', 'select', 'select', 'select', 'score',
  ]);
  assert.ok(log.indexOf('plan') < log.indexOf('truth'), '机位规划必须先于读真值');
  assert.ok(log.indexOf('truth') < log.indexOf('render'), '渲染在读真值之后');
  assert.ok(log.indexOf('render') < log.indexOf('select'), '必须先渲染再选择');
  assert.equal(log.filter((x) => x === 'truth').length, 1, '真值只读一次');
  assert.equal(log.filter((x) => x === 'render').length, 1, '推荐与固定共用一次去重渲染');
  assert.equal(log.filter((x) => x === 'select').length, 7, '七种配置各调用一次 selectBySeams');
  assert.equal(log[log.length - 1], 'score', '评分在全部选择之后');
  assert.equal(log.filter((x) => x === 'score').length, 1, '只评分一次');
});

test('七配置的追加张数为 0/1/2/3 × 固定与推荐，且渲染机位去重', async () => {
  const { deps, seen } = makeDeps();
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.deepEqual(s.configurations.map((c) => c.key), [...CONFIG_KEYS]);
  assert.deepEqual(s.configurations.map((c) => c.views.extra), [0, 1, 2, 3, 1, 2, 3]);
  assert.deepEqual(s.configurations.map((c) => c.kind), ['original', 'fixed', 'fixed', 'fixed', 'recommended', 'recommended', 'recommended']);
  // 推荐 3 + 固定 3，互不重复 → 去重渲染 6 张，一次。
  assert.deepEqual(seen.renderPoses.map((p) => p.photoId), POSE_IDS);
  assert.equal(s.render.poses.length, POSE_IDS.length);
  assert.deepEqual(s.render.methods, ['stub-render']);
  assert.equal(s.render.size, RENDER_SIZE);
});

test('buildConfigs 展开七种配置且顺序稳定', () => {
  const configs = buildConfigs(DEFAULT_PLAN);
  assert.deepEqual(configs.map((c) => c.key), [...CONFIG_KEYS]);
  assert.deepEqual(configs[0], { key: 'original', kind: 'original', budget: 0, extraPhotoIds: [] });
  assert.deepEqual(configs[3].extraPhotoIds, DEFAULT_PLAN.fixed);
  assert.deepEqual(configs[6].extraPhotoIds, DEFAULT_PLAN.recommended);
});

// ── 选择只拿几何与像素网格；视角追加不写原网格 ────────────────────────────────

test('selectBySeams 只拿到 replay / catalog / grid 与注入的 B1/B2 像素函数（不拿真值/标签）', async () => {
  const { deps, seen } = makeDeps();
  await runOne(deps);
  for (const payload of seen.selectPayloads) {
    assert.deepEqual(Object.keys(payload).sort(),
      ['catalog', 'grid', 'inspectCandidateSeams', 'measureSeamProfile', 'replay']);
    assert.equal(payload.catalog, CATALOG);
    assert.equal(payload.inspectCandidateSeams, deps.inspectCandidateSeams, 'B1 像素函数原样转交');
    assert.equal(payload.measureSeamProfile, deps.measureSeamProfile, 'B2 像素函数原样转交');
    assert.ok(Array.isArray(payload.replay.candidates));
    assert.equal(payload.truth, undefined);
  }
  assert.ok(!JSON.stringify(Object.keys(seen.selectPayloads[0].replay)).includes('truth'));
});

test('追加视角用 Object.create(grid)：保留原型投影函数、不写原网格、原机位全保留', async () => {
  const { deps, seen } = makeDeps();
  await runOne(deps);
  const grid = seen.grid;
  const originalLength = grid.colorViews.length;
  const [orig, fixed1] = seen.selectPayloads;
  assert.equal(orig.grid, grid, '原视角配置直接用原网格');
  assert.notEqual(fixed1.grid, grid, '追加视角时派生新网格');
  assert.equal(Object.getPrototypeOf(fixed1.grid), grid, '派生网格以原网格为原型');
  assert.equal(fixed1.grid.colorViews.length, originalLength + 1, '原机位全保留并追加 1 张');
  assert.deepEqual(fixed1.grid.colorViews.slice(0, originalLength).map((v) => v.photoId),
    grid.colorViews.map((v) => v.photoId));
  assert.equal(fixed1.grid.colorViews[originalLength].photoId, DEFAULT_PLAN.fixed[0]);
  // 非枚举投影函数沿原型链原样复用。
  assert.equal(fixed1.grid.projectVoxelToView, grid.projectVoxelToView);
  assert.equal(fixed1.grid.get(0, 0, 0), grid.get(0, 0, 0));
  // 原网格未被写入。
  assert.equal(grid.colorViews.length, originalLength);
  // 派生网格的 colorViews 不进入 JSON（不可枚举）。
  assert.ok(!JSON.stringify(fixed1.grid).includes('colorViews'));
});

test('extendGrid 空追加返回原件；合计超 B1 8 视角上限显式失败', async () => {
  const grid = makeGrid();
  assert.equal(extendGrid(grid, []), grid);

  // 原视角 6 + 固定 3 = 9 > 8 → 失败。
  const six = ['a', 'b', 'c', 'd', 'e', 'f'];
  const { deps } = makeDeps({ vh: () => makeVh({ photoIds: six }) });
  const report = await runOne(deps);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /视角上限/);
});

// ── 指标与弃权 ──────────────────────────────────────────────────────────────

test('相对 0 张增量：0 张弃权保持 replay.selected，其余选中候选-1 → 差值四指标', async () => {
  const { deps } = makeDeps();
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, true);
  const [orig, fixed1] = s.configurations;
  assert.equal(orig.selection.abstained, true);
  assert.deepEqual(orig.selection.metrics, s.production.metrics, '弃权时保持生产 selected 指标');
  assert.deepEqual(orig.selection.delta, { partOnly: 0, partColor: 0, connection: 0, position: 0 });
  assert.equal(fixed1.selection.selectedId, 'candidate-1');
  assert.deepEqual(fixed1.selection.metrics, { partOnly: 0.6, partColor: 0.6, connection: 0.55, position: 0.5 });
  assert.equal(fixed1.selection.delta.partOnly, 0.1);
  assert.equal(fixed1.selection.delta.connection, 0.05);
  assert.equal(s.targets.count, 1);
  assert.deepEqual(s.targets.ids, ['candidate-1']);
});

test('全程弃权是合法输出：样本仍 ok、差值全 0、summary 记录无提升', async () => {
  const { deps } = makeDeps({
    select: ({ replay }) => ({
      selectedId: null,
      rows: replay.candidates.map((c) => ({
        id: c.id, eligible: false, reason: 'insufficient-independent-views', score: 0,
        groups: [{ key: `new|${c.id}`, change: 'new', observations: [] }],
      })),
    }),
  });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, true, '弃权不是失败');
  for (const c of s.configurations) {
    assert.equal(c.selection.abstained, true);
    assert.deepEqual(c.selection.metrics, s.production.metrics);
    assert.deepEqual(c.selection.delta, { partOnly: 0, partColor: 0, connection: 0, position: 0 });
  }
  assert.deepEqual(report.summary.abstainedAll, [SPEC.id]);
  assert.deepEqual(report.summary.noGain, [SPEC.id]);
  assert.equal(report.summary.anyGain, false);
  assert.deepEqual(report.summary.failed, []);
});

// ── 覆盖：预测用规划机位、实测从 rows 提取、目标子集同一口径 ───────────────────

test('预测覆盖用规划机位、实测覆盖从 selectBySeams rows 提取，且都经同一个 coverageFor', async () => {
  const { deps, coverageCalls } = makeDeps();
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  const byKey = new Map(s.configurations.map((c) => [c.key, c]));
  // 预测：候选-1 需 photo-a + retake-0-30；候选-2 需 retake-0-30 + retake-15-30。
  assert.equal(byKey.get('original').coverage.predicted.covered, 0);
  assert.equal(byKey.get('recommended-1').coverage.predicted.covered, 1);
  assert.equal(byKey.get('recommended-2').coverage.predicted.covered, 2);
  assert.equal(byKey.get('fixed-1').coverage.predicted.covered, 0);
  // 实测：rows 把当前可用视角全部当强观测；fixed-1 只有正背共线视角（photo-a 与 retake-45-30
  // 的 dir 点积绝对值=1），按「正背不互证」不算覆盖；fixed-2 引入非共线视角后两候选均覆盖。
  assert.equal(byKey.get('original').coverage.actual.covered, 0);
  assert.equal(byKey.get('fixed-1').coverage.actual.covered, 0);
  assert.equal(byKey.get('fixed-2').coverage.actual.covered, 2);
  assert.equal(byKey.get('recommended-1').coverage.actual.covered, 2);
  // 目标子集只含候选-1。
  assert.deepEqual(byKey.get('recommended-1').targets.ids, ['candidate-1']);
  assert.equal(byKey.get('recommended-1').targets.predicted.total, 1);
  assert.equal(byKey.get('recommended-1').targets.predicted.covered, 1);
  assert.equal(byKey.get('original').targets.predicted.covered, 0);
  // coverageFor 至少被「空 / 单张 / 两张」机位各调一次，且目标调用只含 1 个候选。
  const photoSets = coverageCalls.map((c) => c.photoIds.join(','));
  assert.ok(photoSets.includes(''));
  assert.ok(photoSets.includes('retake-0-30'));
  assert.ok(photoSets.includes('retake-0-30,retake-15-30'));
  assert.ok(coverageCalls.some((c) => c.ids.length === 1));
});

test('JSON 保留预测与实测 coveredIds 及事后目标 id，且不含模型/像素/网格', async () => {
  const { deps } = makeDeps();
  const report = await runOne(deps);
  const text = JSON.stringify(report);
  assert.doesNotThrow(() => assertNoHeavy(report));
  assert.ok(!text.includes('colorImg'));
  assert.ok(!text.includes('"mask"'));
  assert.ok(!text.includes('"grid"'));
  const s = report.samples[SPEC.id];
  assert.ok(Array.isArray(s.predicted.candidates[0].groups[0].visibleIn));
  assert.ok(Array.isArray(s.configurations[1].coverage.predicted.coveredIds));
  assert.ok(Array.isArray(s.configurations[1].coverage.actual.coveredIds));
  assert.ok(Array.isArray(s.configurations[1].actual.candidates[0].groups[0].visibleIn));
  assert.deepEqual(s.targets.ids, ['candidate-1']);
  assert.equal(report.schema, REPORT_SCHEMA);
});

// ── B3 真实回包形状：观测不含 frame，但几何可测仍应计入 ─────────────────────

test('实测覆盖按 B1 契约取数：B3 回包省略 frame 时，state 非 unusable 仍计为几何可测', async () => {
  // 模拟真实 B3：observations 只有 photoId/dir/state/why/profile，没有 frame。
  const select = ({ replay, grid }) => {
    const ids = grid.colorViews.map((v) => v.photoId);
    const rows = replay.candidates.map((c) => ({
      id: c.id, eligible: true, reason: 'ok', score: 0.9,
      groups: [{
        key: `new|${c.id}`, change: 'new',
        observations: ids.map((pid) => ({
          photoId: pid, dir: dirOf(pid), state: 'strong', why: 'ok',
          profile: { state: 'unclear', score: 0.1, reason: 'stub', offsetPx: null },
        })),
      }],
    }));
    return { selectedId: ids.length > 1 ? 'candidate-1' : null, rows };
  };
  const { deps, seen } = makeDeps({ select });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, true);
  // 回包确实没有 frame。
  for (const payload of seen.selectPayloads) {
    for (const row of payload.replay.candidates) assert.ok(row);
  }
  const byKey = new Map(s.configurations.map((c) => [c.key, c]));
  // 有 frame 时 fixed-2 实测 2/2；省略 frame 后必须同样为 2（否则会被误判为全零）。
  assert.equal(byKey.get('fixed-2').coverage.actual.covered, 2);
  assert.equal(byKey.get('recommended-1').coverage.actual.covered, 2);
  // 像素 profile 全为 unclear，但几何覆盖只看 state/dir：几何可测与像素支持分开。
  assert.deepEqual(byKey.get('fixed-2').seam.profileCounts.unclear >= 1, true);
  // 0 张预测/实测一致性校验也通过（未误报）。
  assert.ok(s.originalCoverage.predicted.coveredIds.length === 0);
});

test('实测方向与渲染相机不一致时显式失败', async () => {
  // 渲染相机的 dir 与观测 dir（fixture 用 DIRS）不一致 → 对齐异常。
  const render = (poses) => poses.map((p) => ({
    photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: 8, h: 8,
    cam: { dir: [0, 0, 1], cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
    mask: new Uint8Array(64), colorImg: new Uint8Array(8 * 8 * 3), method: 'stub-render',
  }));
  const report = await runOne(makeDeps({ render }).deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, false);
  assert.match(s.error, /实测方向与渲染相机不一致/);
});

test('0 张配置预测与实测几何覆盖不一致时显式失败（不硬编码）', async () => {
  // 原网格有 2 张非共线视角；预测只声明 photo-a（预测 0），但真实 rows 同时给出 photo-a/photo-b
  // （实测覆盖 2）→ 对齐异常。
  const visibility = () => ({
    views: [{ photoId: 'photo-a', dir: DIRS['photo-a'], existing: true }, ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false }))],
    candidates: [
      { id: 'candidate-1', groups: [{ key: 'new|1', visibleIn: ['photo-a'] }] },
      { id: 'candidate-2', groups: [{ key: 'new|2', visibleIn: ['photo-a'] }] },
    ],
  });
  const { deps } = makeDeps({ viz: undefined, visibility, vh: () => makeVh({ photoIds: ['photo-a', 'photo-b'] }) });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, false);
  assert.match(s.error, /0 张配置预测与实测几何覆盖不一致/);
});

// ── 缺输入 / 判据 / 对齐异常必须失败 ─────────────────────────────────────────

const failureCases = [
  { name: 'rows 与候选不一一对应', over: { select: ({ replay }) => ({ selectedId: null, rows: replay.candidates.map((c) => ({ id: c.id, eligible: true, reason: 'ok', score: 0, groups: [] })).slice(1) }) }, match: /一一对应/ },
  { name: 'selectedId 不在候选里', over: { select: ({ replay }) => ({ selectedId: 'candidate-999', rows: replay.candidates.map((c) => ({ id: c.id, eligible: true, reason: 'ok', score: 0, groups: [] })) }) }, match: /不在 rows|不在候选/ },
  { name: '规划推荐张数不足', over: { plan: { recommended: ['retake-0-30', 'retake-15-30'], fixed: DEFAULT_PLAN.fixed } }, match: /应为 3 张/ },
  { name: '规划机位不在 retakePoses', over: { plan: { recommended: ['ghost', 'retake-15-30', 'retake-30-30'], fixed: DEFAULT_PLAN.fixed } }, match: /不在 retakePoses/ },
  { name: '渲染张数与请求不符', over: { render: (poses) => [{ photoId: poses[0].photoId, w: 8, h: 8, cam: { dir: [0, 0, 1] }, mask: new Uint8Array(64), colorImg: new Uint8Array(192), method: 'm' }] }, match: /不符/ },
  { name: '渲染缺 method', over: { render: (poses) => poses.map((p) => ({ photoId: p.photoId, w: 8, h: 8, cam: { dir: dirOf(p.photoId) }, mask: new Uint8Array(64), colorImg: new Uint8Array(192) })) }, match: /method/ },
  { name: '渲染夹带模型零件', over: { render: (poses) => poses.map((p) => ({ photoId: p.photoId, w: 8, h: 8, cam: { dir: dirOf(p.photoId) }, mask: new Uint8Array(64), colorImg: new Uint8Array(192), method: 'm', parts: [] })) }, match: /夹带/ },
  { name: '真值为空', over: { truth: () => ({ format: FORMAT, parts: [] }) }, match: /真值无效/ },
  { name: '可见性候选 id 不在重放', over: { visibility: () => ({ views: [{ photoId: 'photo-a', dir: [0, 0, 1], existing: true }], candidates: [{ id: 'candidate-999', groups: [] }] }) }, match: /不在重放候选/ },
  { name: '可见性视角方向非法', over: { visibility: () => ({ views: [{ photoId: 'photo-a', dir: [0, 0], existing: true }], candidates: [] }) }, match: /dir/ },
  { name: '覆盖回包自相矛盾', over: { coverage: () => ({ coveredIds: ['a', 'b'], covered: 5, total: 2 }) }, match: /covered=5|不一致/ },
  { name: 'Visual Hull 降级', over: { vh: () => ({ ...makeVh(), degraded: true, reason: 'no-color' }) }, match: /降级/ },
  { name: '网格缺彩色视角', over: { vh: () => { const v = makeVh(); return { ...v, grid: makeGrid({ photoIds: [] }) }; } }, match: /彩色视角/ },
];

for (const c of failureCases) {
  test(`必须显式失败：${c.name}`, async () => {
    const report = await runOne(makeDeps(c.over).deps);
    const s = report.samples[SPEC.id];
    assert.equal(s.ok, false, `应失败：${c.name}`);
    assert.match(s.error, c.match);
    assert.deepEqual(report.summary.failed, [SPEC.id]);
  });
}

test('双指标提升的 split 候选若不在可见性覆盖行内，按对齐异常失败', async () => {
  // 可见性只给候选-1；评分却把候选-2 也算作双指标提升的 split → 预测漏行。
  const visibility = () => ({
    views: [{ photoId: 'photo-a', dir: [0, 0, 1], existing: true }, ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false }))],
    candidates: [{ id: 'candidate-1', groups: [{ key: 'new|1', visibleIn: ['photo-a', 'retake-0-30'] }] }],
  });
  const score = (replay) => {
    const base = { partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 };
    const m = { partOnly: 0.6, partColor: 0.6, connection: 0.55, position: 0.5 };
    const candidates = replay.candidates.map((c) => ({
      id: c.id, kind: c.kind, removedIds: c.removedIds, addedIds: c.addedIds, evidence: c.evidence, physical: c.physical,
      metrics: m, improved: true, validImproved: true, missed: true,
    }));
    return {
      ok: true, baseline: base, selected: { ...base }, bestCandidate: { id: 'candidate-1', metrics: m }, bestPhysical: null,
      counts: { total: 2, supported: 0, valid: 2, improved: 2, validImproved: 2, missed: 2 },
      rejections: {}, candidates, connectionImprovedValid: 2, bothMetricsImproved: 2, bothMetricsImprovedValid: 2,
    };
  };
  const { deps } = makeDeps({ visibility, score });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, false);
  assert.match(s.error, /不在可见性覆盖行内|对齐异常/);
});

test('评分模块抛错时失败样本、其余样本继续', async () => {
  const { deps } = makeDeps({ score: () => { const e = new Error('评分失败·E_EVAL'); e.code = 'E_EVAL'; throw e; } });
  const second = { ...SPEC, id: 't-sample-2', photos: 'mem://p2.json' };
  const report = await runRetakeSuite({ specs: [SPEC, second], catalog: CATALOG, deps, now: () => 'T' });
  assert.deepEqual(report.summary.failed, ['t-sample', 't-sample-2']);
  assert.equal(report.summary.scored, 0);
});

// ── 形状校验（纯函数）────────────────────────────────────────────────────────

test('validatePoses / validatePlan / validateCoverage 的拒绝路径', () => {
  assert.throws(() => validatePoses([]), /非空/);
  assert.throws(() => validatePoses([{ photoId: 'a', az: 0, el: 0 }, { photoId: 'a', az: 1, el: 0 }]), /重复/);
  assert.throws(() => validatePoses([{ photoId: 'a', az: NaN, el: 0 }]), /az\/el/);
  assert.deepEqual(validatePoses([{ photoId: 'a', az: 0, el: 15, extra: 1 }]), [{ photoId: 'a', az: 0, el: 15 }]);

  const known = new Set(['a', 'b', 'c']);
  assert.throws(() => validatePlan({ recommended: ['a', 'b'], fixed: ['a', 'b', 'c'] }, known), /应为 3 张/);
  assert.throws(() => validatePlan({ recommended: ['a', 'b', 'b'], fixed: ['a', 'b', 'c'] }, known), /重复/);
  assert.throws(() => validatePlan({ recommended: ['a', 'b', 'z'], fixed: ['a', 'b', 'c'] }, known), /不在 retakePoses/);

  assert.throws(() => validateCoverage({ coveredIds: ['a'], covered: 2, total: 2 }), /不一致/);
  assert.throws(() => validateCoverage({ coveredIds: [], covered: 1, total: 0 }), /非负|超过|不一致/);
  assert.deepEqual(validateCoverage({ coveredIds: ['a'], covered: 1, total: 3 }), { covered: 1, total: 3, coveredIds: ['a'] });
});

test('validateColorViews 拒绝缺像素 / 形状不符', () => {
  const poses = [{ photoId: 'r1', az: 0, el: 30 }];
  assert.throws(() => validateColorViews([], poses), /不符/);
  assert.throws(() => validateColorViews([{ photoId: 'r1', method: 'm', w: 4, h: 4, cam: { dir: [0, 0, 1] } }], poses), /w\/h/);
  assert.throws(() => validateColorViews([{ photoId: 'r1', method: 'm', w: 8, h: 8, cam: { dir: [0, 0, 1] }, mask: new Uint8Array(1), colorImg: new Uint8Array(192) }], poses), /mask/);
  assert.doesNotThrow(() => validateColorViews([{ photoId: 'r1', method: 'm', w: 8, h: 8, cam: { dir: [0, 0, 1] }, mask: new Uint8Array(64), colorImg: new Uint8Array(192) }], poses));
});

test('validateVisibility 要求 visibleIn 都落在 views 里', () => {
  const replay = makeReplay(baselineModel());
  assert.throws(() => validateVisibility({
    views: [{ photoId: 'p', dir: [0, 0, 1], existing: true }],
    candidates: [{ id: 'candidate-1', groups: [{ key: 'k', visibleIn: ['ghost'] }] }],
  }, replay), /不在 views/);
  assert.doesNotThrow(() => validateVisibility(makeVisibility(), replay));
});

// ── 模块装配 ────────────────────────────────────────────────────────────────

test('loadRetakeModules 缺模块报 MODULE_MISSING，接口不符原样报错', async () => {
  const empty = path.join(TMP, 'no-retakes');
  fs.mkdirSync(empty, { recursive: true });
  await assert.rejects(loadRetakeModules({ dir: empty }), (err) => {
    assert.equal(err.code, 'MODULE_MISSING');
    assert.match(err.message, /retake-visibility\.mjs/);
    assert.match(err.message, /retake-render\.mjs/);
    return true;
  });

  const full = path.join(TMP, 'full-retakes');
  fs.mkdirSync(full, { recursive: true });
  for (const { file, exports: names } of RETAKE_MODULES) {
    fs.writeFileSync(path.join(full, file), names.map((n) => `export function ${n}() { return '${n}'; }`).join('\n'));
  }
  const mods = await loadRetakeModules({ dir: full });
  assert.deepEqual(Object.keys(mods).sort(), [
    'coverageFor', 'makeRetakeCamera', 'planRetakes', 'predictRetakeVisibility',
    'renderRetakeViews', 'retakePoses',
  ]);
  assert.equal(mods.retakePoses(), 'retakePoses');

  const wrong = path.join(TMP, 'wrong-retakes');
  fs.mkdirSync(wrong, { recursive: true });
  fs.writeFileSync(path.join(wrong, 'retake-visibility.mjs'), 'export const predictRetakeVisibility = () => null;\n');
  fs.writeFileSync(path.join(wrong, 'retake-planner.mjs'), 'export const retakePoses = () => [];\nexport const planRetakes = () => ({});\nexport const coverageFor = () => ({});\n');
  fs.writeFileSync(path.join(wrong, 'retake-render.mjs'), 'export const renderRetakeViews = () => {};\n');
  await assert.rejects(loadRetakeModules({ dir: wrong }), /retake-visibility\.mjs 没有导出函数 makeRetakeCamera/);
});

// ── 中文 Markdown 与报告落盘 ────────────────────────────────────────────────

test('Markdown 呈现规划、覆盖、四指标与增量、审计、局限与披露，且不含像素/模型', async () => {
  const { deps } = makeDeps();
  const report = await runOne(deps);
  const md = formatRetakeMarkdown(report);
  for (const section of [
    '机位规划（推荐与固定）', '逐配置：几何覆盖与四指标', '双审计与拒因',
    '逐模型明细', '样本性质与不声称的事', '离线口径与局限',
  ]) assert.ok(md.includes(section), `缺少小节：${section}`);
  assert.match(md, /固定对照/);
  assert.match(md, /推荐机位/);
  assert.match(md, /预测覆盖/);
  assert.match(md, /实测覆盖/);
  assert.match(md, /目标预测/);
  assert.match(md, /候选-1|`candidate-1`/);
  assert.match(md, /Part-only/);
  assert.match(md, /0\.1000/);
  assert.match(md, /弃权/);
  assert.match(md, /不声称/);
  assert.match(md, /模拟/);
  assert.match(md, /合成/);
  assert.ok(!md.includes('colorImg'));
  assert.ok(!md.includes('"parts"'));
  assert.doesNotThrow(() => assertNoHeavy(report, 'report'));
});

test('stdout 摘要简短且含覆盖与增量', async () => {
  const { deps } = makeDeps();
  const report = await runOne(deps);
  const text = formatStdoutSummary(report);
  assert.match(text, /Phase 18-C/);
  assert.match(text, /覆盖/);
  assert.ok(text.split('\n').length < 10);
});

test('失败样本在 Markdown 中如实写出原因', async () => {
  const { deps } = makeDeps({ truth: () => ({ format: FORMAT, parts: [] }) });
  const report = await runOne(deps);
  const md = formatRetakeMarkdown(report);
  assert.match(md, /\*\*失败\*\*/);
  assert.match(md, /真值无效/);
});

test('writeReportFiles 只写显式指定的 json/md、无 BOM', async () => {
  const { deps } = makeDeps();
  const report = await runOne(deps);
  const written = writeReportFiles(report, {
    json: 'out/phase18c/eval/test-report.json', md: 'out/phase18c/eval/test-report.md', rootDir: TMP,
  });
  const dir = path.join(TMP, 'out', 'phase18c', 'eval');
  assert.deepEqual(written, [path.join(dir, 'test-report.json'), path.join(dir, 'test-report.md')]);
  for (const file of ['test-report.json', 'test-report.md']) {
    const buf = fs.readFileSync(path.join(dir, file));
    assert.notEqual(buf[0], 0xef, `${file} 不得带 BOM`);
    assert.notEqual(buf[1], 0xbb, `${file} 不得带 BOM`);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'test-report.json'), 'utf8')[0], '{');
  assert.equal(fs.readFileSync(path.join(dir, 'test-report.md'), 'utf8')[0], '#');
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'test-report.json'), 'utf8'));
  assert.equal(parsed.schema, REPORT_SCHEMA);
  assert.doesNotThrow(() => assertNoHeavy(parsed));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['test-report.json', 'test-report.md']);
});

// ── CLI 子进程 ──────────────────────────────────────────────────────────────

test('CLI --help 退出 0 并打印用法', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Phase 18-C/);
  assert.equal(USAGE.trim(), r.stdout.trim());
});

test('CLI 缺 --suite 退出 2，未知模型退出 2', () => {
  const noSuite = spawnSync(process.execPath, [SCRIPT, '--json', 'out/phase18c/eval/never.json'], { encoding: 'utf8' });
  assert.equal(noSuite.status, 2);
  assert.match(noSuite.stderr, /--suite/);
  const unknown = spawnSync(process.execPath, [SCRIPT, '--suite', '--models', 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知模型/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'out/phase18c/eval/never.json')), '失败时不得落盘');
});

test('内置样本集合与 BUDGET/RENDER_SIZE/上限常量稳定', () => {
  assert.deepEqual(selectSpecs(['lantern']).map((s) => s.id), ['lantern']);
  assert.equal(BUDGET, 3);
  assert.equal(RENDER_SIZE, 640);
  assert.equal(MAX_B1_VIEWS, 8);
  assert.deepEqual([...CONFIG_KEYS].length, 7);
});
