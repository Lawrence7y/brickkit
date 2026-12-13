// Phase 18-D / 任务 D1 —— 离线「原 B3 vs 新决策」对照 CLI 的独立测试。
//
// 不跑真实照片诊断、不依赖 D2/D3/D4 的真实实现（全部注入），只验证本工具的接线与口径：
//   · 调用顺序：诊断 → 重放 → 规划 → 渲染(读真值) → 7×（原 B3 → D2 → D3 → D4）→ 一次评分；
//   · 新决策函数只拿到当前这一步的 replay / grid / catalog / rows，没有真值、标签、分数、
//     目标 id、历史结果或未来图片；
//   · 配置映射：用 CONFIG_KEYS 与真实追加机位（网格前缀 + 报告 extraPoses）双重核对；
//   · 分支隔离：0 张结果是 fixed / recommended 两支共同起点，弃权不当作已有选择；
//   · 只允许「旧行 eligible + 物理可行 split」或 null；选中模型必须再过一次双审计；
//   · 事后 join：rows 的 metrics / covered / target 全部来自 C 报告，弃权分数 = replay.selected；
//   · --trace-only 不需要 D2/D3/D4，只统计原算法并逐条区分 B3 拒因 / 排名落选 / 选中；
//   · 失败必须显式（决策越界、回包不合法、双审计不过、机位对不上），集成失败非零退出；
//   · Markdown 简表、报告落盘与 CLI 子进程。
//
// 临时文件只落 out/phase18d/eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FORMAT } from '../src/core/core.js';
import { ROOT, loadSuiteCatalog, METRIC_KEYS } from '../tools/eval-candidate-reachability.mjs';
import {
  USAGE, REPORT_SCHEMA, TRACE_CONFIG, DECISION_MODULES, BRANCH_OF, EXTRA_COUNT,
  validateEvidenceScores, validateDecision, assertProposalAllowed, extraPhotoIdsOf,
  createSelectionState, wrapRetakeDeps, mergeRanking,
  loadDecisionModules, splitTraceOnly, runRankingEval, formatRankingMarkdown,
  formatStdoutSummary, writeReportFiles,
} from '../tools/eval-retake-ranking.mjs';
import { CONFIG_KEYS, RENDER_SIZE, runRetakeSuite } from '../tools/eval-retakes.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-retake-ranking.mjs');
const TMP_ROOT = path.join(ROOT, 'out', 'phase18d', 'eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `ranking-${process.pid}-`));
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
  'photo-a': [0, 0, 1], 'photo-b': [1, 0, 0],
  'retake-0-30': [1, 0, 0], 'retake-15-30': [0, 1, 0], 'retake-30-30': [-1, 0, 0],
  'retake-45-30': [0, 0, -1], 'retake-60-30': [0, -1, 0], 'retake-75-30': [0.7, 0.7, 0],
};
const dirOf = (pid) => DIRS[pid] || [0, 0, 1];
const POSE_IDS = ['retake-0-30', 'retake-15-30', 'retake-30-30', 'retake-45-30', 'retake-60-30', 'retake-75-30'];
const POSES = POSE_IDS.map((id, i) => ({ photoId: id, az: i * 15, el: 30 }));
const PLAN = Object.freeze({
  recommended: ['retake-0-30', 'retake-15-30', 'retake-30-30'],
  fixed: ['retake-45-30', 'retake-60-30', 'retake-75-30'],
});

/** 每次新建：grid 的 colorViews / projectVoxelToView 不可枚举（与真实网格一致）。 */
function makeGrid({ photoIds = ['photo-a', 'photo-b'] } = {}) {
  const grid = { xStuds: 6, yPlates: 4, zStuds: 6, get: () => 0, idx: () => 0, inBounds: () => true };
  Object.defineProperty(grid, 'colorViews', {
    value: photoIds.map((pid) => ({ photoId: pid, colorImg: new Uint8Array(9) })),
    writable: true, configurable: true, enumerable: false,
  });
  Object.defineProperty(grid, 'projectVoxelToView', {
    value: (vx, vy) => [vx, vy], writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

const candidateModel = (id) => ({ format: FORMAT, parts: [PART({ id })] });
const makeCandidate = (id, { valid = true, kind = 'split' } = {}) => ({
  id, kind, model: candidateModel(`p-${id}`), removedIds: ['p1'], addedIds: [`p-${id}`],
  evidence: { supported: false, reason: 'unseen-seam', score: null },
  physical: { valid, reasons: valid ? [] : ['overlap'] },
});

/** 五条候选：1/4/5 是双指标提升的合法 split（目标），2 物理不可行，3 不是 split。 */
const CANDIDATES = () => [
  makeCandidate('candidate-1'), makeCandidate('candidate-2', { valid: false }),
  makeCandidate('candidate-3', { kind: 'grow' }), makeCandidate('candidate-4'), makeCandidate('candidate-5'),
];

function makeReplay(model, { candidates = null, accepted = 0, selected = null } = {}) {
  return {
    baseline: model,
    selected: selected ?? model,
    search: { attempted: 2, examined: 0, accepted, rejected: { evidence: 2 }, regions: [] },
    candidates: candidates ?? CANDIDATES(),
  };
}

/** 真实口径的覆盖判定：每缝两个不同机位、非共线、且机位在「原视角 ∪ 本次额外」内。 */
const norm3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return n > 0 ? [v[0] / n, v[1] / n, v[2] / n] : null; };
function makeCoverageFor() {
  return ({ visibility, photoIds }) => {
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

/** 三类目标候选（1/4/5）各需「原视角 + 一张推荐机位」；region 由 recommended-1 起才被覆盖。 */
function makeVisibility() {
  const groups = (key) => [{ key, visibleIn: ['photo-a', 'retake-0-30'] }];
  return {
    views: [
      { photoId: 'photo-a', dir: DIRS['photo-a'], existing: true },
      { photoId: 'photo-b', dir: DIRS['photo-b'], existing: true },
      ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false })),
    ],
    candidates: [
      { id: 'candidate-1', groups: groups('new|1') },
      { id: 'candidate-2', groups: groups('new|2') },
      { id: 'candidate-3', groups: groups('new|3') },
      { id: 'candidate-4', groups: groups('new|4') },
      { id: 'candidate-5', groups: groups('new|5') },
    ],
  };
}

/** 注入依赖 + 调用日志。`selectBySeams` 用传入网格里的视角生成 rows，模拟 B1 只看到可用视角。 */
function makeDeps(over = {}) {
  const log = over.log ?? [];
  const seen = { selectPayloads: [], renderPoses: null, grids: [], baseGrid: null };
  const push = (x) => log.push(x);
  const deps = {
    diagnoseSample: async () => {
      push('diagnose');
      const vh = {
        enabled: true, degraded: false, strategyUsed: 'visual-hull', voxelCount: 7, dimsSource: 'command-line',
        model: baselineModel(),
        grid: (over.grid ?? makeGrid)(),
      };
      seen.baseGrid = vh.grid;
      return { visualHull: vh };
    },
    replayCandidates: ({ model }) => { push('replay'); return makeReplay(model, over.replay ?? {}); },
    retakePoses: () => { push('poses'); return POSES; },
    predictRetakeVisibility: () => { push('visibility'); return makeVisibility(); },
    planRetakes: () => { push('plan'); return PLAN; },
    makeRetakeCamera: () => ({}),
    readTruth: () => { push('truth'); return truthModel(); },
    renderRetakeViews: ({ poses }) => {
      push('render');
      seen.renderPoses = poses;
      return poses.map((p) => ({
        photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: 8, h: 8,
        cam: { dir: dirOf(p.photoId), cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
        mask: new Uint8Array(64), colorImg: new Uint8Array(8 * 8 * 3), method: 'stub-render',
      }));
    },
    coverageFor: makeCoverageFor(),
    inspectCandidateSeams: () => ({ reason: 'ok', groups: [] }),
    measureSeamProfile: () => ({ state: 'unclear', score: 0, reason: 'stub', offsetPx: null }),
    selectBySeams: (payload) => {
      push('select');
      seen.selectPayloads.push(payload);
      seen.grids.push(payload.grid);
      if (over.select) return over.select(payload);
      const ids = payload.grid.colorViews.map((v) => v.photoId);
      // 模拟 B1：只对「本组在本配置可用视角里可见」的机位给观测（0 张预测/实测才能自洽）。
      const visibleOf = new Map(makeVisibility().candidates.map((c) => [c.id, c.groups[0].visibleIn]));
      const rows = payload.replay.candidates.map((c) => ({
        id: c.id,
        eligible: c.id !== 'candidate-5',
        reason: c.id === 'candidate-5' ? 'flat-profile' : 'supported',
        score: c.id === 'candidate-1' ? 0.9 : 0.6,
        groups: [{
          key: `new|${c.id}`, change: 'new',
          observations: ids.filter((pid) => (visibleOf.get(c.id) ?? []).includes(pid)).map((pid) => ({
            photoId: pid, dir: dirOf(pid), state: 'strong', why: 'ok',
            frame: { p0: [0, 0], p1: [1, 0], cross: [0, 1] },
            profile: { state: 'seam', score: 0.8, reason: 'ok', offsetPx: 0 },
          })),
        }],
      }));
      return { selectedId: 'candidate-1', rows };
    },
    scoreReplay: ({ replay }) => {
      push('score');
      const base = { partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 };
      const table = {
        'candidate-1': { partOnly: 0.6, partColor: 0.6, connection: 0.55, position: 0.48 },
        'candidate-2': { partOnly: 0.4, partColor: 0.45, connection: 0.45, position: 0.48 },
        'candidate-3': { partOnly: 0.55, partColor: 0.55, connection: 0.52, position: 0.51 },
        'candidate-4': { partOnly: 0.58, partColor: 0.58, connection: 0.53, position: 0.51 },
        'candidate-5': { partOnly: 0.57, partColor: 0.57, connection: 0.52, position: 0.51 },
      };
      const candidates = replay.candidates.map((c) => {
        const metrics = table[c.id] ?? base;
        const improved = metrics.partOnly > base.partOnly;
        const valid = c.physical.valid === true;
        return {
          id: c.id, kind: c.kind, removedIds: c.removedIds, addedIds: c.addedIds,
          evidence: c.evidence, physical: c.physical, metrics,
          improved, validImproved: improved && valid, missed: improved && valid && !c.evidence.supported,
        };
      });
      return {
        ok: true, baseline: { ...base }, selected: { ...base },
        bestCandidate: { id: 'candidate-1', metrics: candidates[0].metrics }, bestPhysical: null,
        counts: { total: 5, supported: 0, valid: 4, improved: 4, validImproved: 4, missed: 4 },
        rejections: { 'unseen-seam': 5 }, candidates,
        connectionImprovedValid: 4, bothMetricsImproved: 4, bothMetricsImprovedValid: 4,
      };
    },
  };
  return { deps, log, seen };
}

/** 注入的 D2/D3/D4：默认让「合法 split 里的第 4 条」被选中，可完全改写。 */
function makeDecision(over = {}) {
  const log = over.log ?? [];
  const calls = [];
  const mods = {
    calibrateSeamEvidence: ({ rows }) => {
      log.push('calibrate');
      calls.push({ label: 'calibrate', rows });
      if (over.calibrate) return over.calibrate({ rows });
      return rows.map((r) => ({ id: r.id, valid: r.eligible, score: r.eligible ? 0.8 : 0, reason: r.reason }));
    },
    assessSeamAlternatives: ({ replay, grid, catalog, rows }) => {
      log.push('alternatives');
      calls.push({ label: 'alternatives', replay, grid, catalog, rows });
      if (over.alternatives) return over.alternatives({ replay, grid, catalog, rows });
      return rows.map((r) => ({ id: r.id, valid: r.eligible, score: r.eligible ? 0.7 : 0, reason: 'ok' }));
    },
    decideRetake: ({ replay, rows, calibrated, alternatives, previousId }) => {
      log.push('decide');
      calls.push({ label: 'decide', replay, rows, calibrated, alternatives, previousId });
      if (over.decide) return over.decide({ replay, rows, calibrated, alternatives, previousId, index: calls.filter((c) => c.label === 'decide').length - 1 });
      return {
        selectedId: 'candidate-4', reason: 'stronger-independent-evidence', previousId,
        ranking: rows.filter((r) => r.eligible).map((r) => ({ id: r.id, score: 0.9 })),
      };
    },
  };
  return { mods, log, calls };
}

function runOne({ deps, mods, traceOnly = false, specs = [SPEC] } = {}) {
  return runRankingEval({
    specs, catalog: CATALOG, deps, decision: traceOnly ? null : mods, traceOnly,
    renderSize: RENDER_SIZE, now: () => '2026-01-01T00:00:00.000Z',
    command: 'node tools/eval-retake-ranking.mjs --suite',
  });
}

const sampleOf = (report) => report.samples[SPEC.id];
const configOf = (report, key) => sampleOf(report).configurations.find((c) => c.key === key);

// ── 流程与配置映射 ──────────────────────────────────────────────────────────

test('每样本顺序：诊断 → 重放 → 规划 → 渲染(读真值) → 7×(原 B3 → D2 → D3 → D4) → 一次评分', async () => {
  const { deps, log } = makeDeps();
  const { mods } = makeDecision({ log });
  await runOne({ deps, mods });
  const head = log.slice(0, 7);
  assert.deepEqual(head, ['diagnose', 'replay', 'poses', 'visibility', 'plan', 'truth', 'render']);
  assert.equal(log.filter((x) => x === 'score').length, 1, '只评分一次');
  assert.equal(log[log.length - 1], 'score', '评分在全部选择之后');
  assert.equal(log.filter((x) => x === 'select').length, 7, '七配置各调用一次原 B3');
  assert.equal(log.filter((x) => x === 'calibrate').length, 7);
  assert.equal(log.filter((x) => x === 'alternatives').length, 7);
  assert.equal(log.filter((x) => x === 'decide').length, 7);
  // 每一步的先后：原 B3 → D2 → D3 → D4。
  const order = log.slice(7, -1);
  assert.deepEqual(order, Array.from({ length: 7 }).flatMap(() => ['select', 'calibrate', 'alternatives', 'decide']));
});

test('七配置 key/kind 与 C 一致、逐配置保存原与新两支、rows 覆盖全部候选', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const report = await runOne({ deps, mods });
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.traceOnly, false);
  assert.deepEqual(report.configKeys, [...CONFIG_KEYS]);
  const s = sampleOf(report);
  assert.equal(s.ok, true, s.error);
  assert.deepEqual(s.configurations.map((c) => c.key), [...CONFIG_KEYS]);
  assert.deepEqual(s.configurations.map((c) => c.kind), ['original', 'fixed', 'fixed', 'fixed', 'recommended', 'recommended', 'recommended']);
  assert.deepEqual(s.configurations.map((c) => c.original.selectedId),
    Array(7).fill('candidate-1'), '原 B3 每次都原样返回、不被新决策覆盖');
  assert.deepEqual(s.configurations.map((c) => c.proposed.selectedId), Array(7).fill('candidate-4'));
  for (const c of s.configurations) {
    assert.equal(c.rows.length, 5, 'rows 覆盖全部候选');
    assert.deepEqual(c.rows.map((r) => r.id).sort(), ['candidate-1', 'candidate-2', 'candidate-3', 'candidate-4', 'candidate-5']);
    for (const r of c.rows) {
      for (const key of ['id', 'eligible', 'reason', 'score', 'physicalValid', 'kind', 'metrics', 'covered', 'target', 'calibrated', 'alternative']) {
        assert.ok(key in r, `rows 缺字段 ${key}`);
      }
      assert.ok(METRIC_KEYS.every((k) => typeof r.metrics[k] === 'number'));
    }
  }
  // 追加机位与报告 extraPoses 一一对应。
  assert.deepEqual(s.configurations.map((c) => c.extraPoses.map((p) => p.photoId)),
    [[], [PLAN.fixed[0]], PLAN.fixed.slice(0, 2), PLAN.fixed, [PLAN.recommended[0]], PLAN.recommended.slice(0, 2), PLAN.recommended]);
});

test('配置映射用真实追加机位：同分支前缀递进、原机位全保留、张数等于预算', () => {
  const bucket = { configs: [], basePhotoIds: null };
  const grid = (ids) => ({ colorViews: ids.map((photoId) => ({ photoId, colorImg: new Uint8Array(3) })) });
  assert.deepEqual(extraPhotoIdsOf(grid(['a', 'b']), bucket, 0, 'original'), []);
  assert.deepEqual(bucket.basePhotoIds, ['a', 'b']);
  const entry = (key, extraPhotoIds) => ({ key, branch: BRANCH_OF[key], extraPhotoIds });
  bucket.configs.push(entry('original', []));
  assert.deepEqual(extraPhotoIdsOf(grid(['a', 'b', 'x']), bucket, 1, 'fixed-1'), ['x']);
  bucket.configs.push(entry('fixed-1', ['x']));
  assert.deepEqual(extraPhotoIdsOf(grid(['a', 'b', 'x', 'y']), bucket, 2, 'fixed-2'), ['x', 'y']);
  bucket.configs.push(entry('fixed-2', ['x', 'y']));
  assert.deepEqual(extraPhotoIdsOf(grid(['a', 'b', 'x', 'y', 'z']), bucket, 3, 'fixed-3'), ['x', 'y', 'z']);
  // 原机位被改写 / 张数不符 / 同分支不是前缀 → 显式失败（按失败那一步的现场组装 bucket）。
  const at = (configs) => ({ configs, basePhotoIds: ['a', 'b'] });
  const first = at([entry('original', [])]);
  assert.throws(() => extraPhotoIdsOf(grid(['b', 'a', 'x']), first, 1, 'fixed-1'), /原机位顺序被改写/);
  assert.throws(() => extraPhotoIdsOf(grid(['a', 'b']), first, 1, 'fixed-1'), /没有追加视角/);
  assert.throws(() => extraPhotoIdsOf(grid(['a', 'b', 'x', 'y']), first, 1, 'fixed-1'), /追加视角数应为 1/);
  assert.throws(() => extraPhotoIdsOf(grid(['a', 'b', 'q', 'y']), at([entry('original', []), entry('fixed-1', ['x'])]), 2, 'fixed-2'),
    /同分支追加机位不是前缀递进/);
  assert.deepEqual(Object.keys(EXTRA_COUNT), [...CONFIG_KEYS]);
});

test('报告 extraPoses 与网格追加不一致时整体失败（不静默）', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const state = createSelectionState();
  const cReport = await runRetakeSuite({
    specs: [SPEC], catalog: CATALOG, deps: wrapRetakeDeps(deps, { state, mods }), renderSize: RENDER_SIZE,
    now: () => '2026-01-01T00:00:00.000Z',
  });
  // 未篡改时正常对齐。
  assert.equal(mergeRanking(cReport, { state, traceOnly: false }).samples[SPEC.id].ok, true);
  // 伪造「报告说追加 A，网格说追加 B」→ 必须整体失败。
  const fake = JSON.parse(JSON.stringify(cReport));
  fake.samples[SPEC.id].configurations[1].extraPoses[0].photoId = 'retake-00-00';
  assert.throws(() => mergeRanking(fake, { state, traceOnly: false }), /追加机位与网格不一致/);
  // 配置顺序被打乱也必须失败。
  const swapped = JSON.parse(JSON.stringify(cReport));
  const cfgs = swapped.samples[SPEC.id].configurations;
  [cfgs[1], cfgs[2]] = [cfgs[2], cfgs[1]];
  assert.throws(() => mergeRanking(swapped, { state, traceOnly: false }), /配置顺序与 CONFIG_KEYS 不符/);
});

test('rows 的 metrics / covered / target 严格事后来自 C 报告', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const report = await runOne({ deps, mods });
  const c0 = configOf(report, 'original');
  const c3 = configOf(report, TRACE_CONFIG);
  // 0 张：本次配置没有可用补拍视角，五个候选都不形成覆盖。
  assert.deepEqual(c0.rows.filter((r) => r.covered).map((r) => r.id), []);
  // 推荐 3 张：覆盖是实测口径（全部候选），target 只有物理可行且双指标提升的 split。
  assert.deepEqual(c3.rows.filter((r) => r.covered).map((r) => r.id).sort(),
    ['candidate-1', 'candidate-2', 'candidate-3', 'candidate-4', 'candidate-5']);
  assert.deepEqual(c3.rows.filter((r) => r.target).map((r) => r.id).sort(), ['candidate-1', 'candidate-4', 'candidate-5']);
  assert.deepEqual(c3.coverageTarget, { candidates: 5, covered: 5, target: 3, coveredTarget: 3 });
  // 指标来自 C 的候选评分（不重算）：与 `samples[id].configurations[..].rows` 一一对应。
  const scored = new Map(report.samples[SPEC.id].configurations
    .flatMap((c) => c.rows.map((r) => [r.id, r.metrics])));
  assert.equal(scored.size, 5);
  assert.deepEqual(scored.get('candidate-1'), { partOnly: 0.6, partColor: 0.6, connection: 0.55, position: 0.48 });
  // 原、新两支的差值与生产基线一致（弃权分支的分数按定义来自 replay.selected）。
  for (const c of report.samples[SPEC.id].configurations) {
    for (const branch of [c.original, c.proposed]) {
      if (!branch) continue;
      for (const k of METRIC_KEYS) {
        const want = Math.round((branch.metrics[k] - report.samples[SPEC.id].production[k]) * 10000) / 10000;
        assert.equal(branch.delta[k], want, `${c.key} ${k} 差值应按生产基线的 4 位取整`);
      }
    }
  }
});

// ── 隔离：决策函数只看当前这一步 ────────────────────────────────────────────

test('新决策函数只拿到 replay / grid / catalog / rows，不含真值、样本名或分数', async () => {
  const { deps, seen } = makeDeps();
  const { mods, calls } = makeDecision();
  await runOne({ deps, mods });
  const cals = calls.filter((c) => c.label === 'calibrate');
  const alts = calls.filter((c) => c.label === 'alternatives');
  const decs = calls.filter((c) => c.label === 'decide');
  for (const c of cals) assert.deepEqual(Object.keys(c).sort(), ['label', 'rows']);
  for (const c of alts) assert.deepEqual(Object.keys(c).sort(), ['catalog', 'grid', 'label', 'replay', 'rows']);
  for (const c of decs) assert.deepEqual(Object.keys(c).sort(), ['alternatives', 'calibrated', 'label', 'previousId', 'replay', 'rows']);
  // 原 B3 的回包与真值无关：replay 上没有任何 truth / metrics / target 字段。
  for (const c of alts) {
    assert.equal(c.replay.truth, undefined);
    assert.equal(c.replay.metrics, undefined);
    assert.ok(!JSON.stringify(Object.keys(c.replay)).match(/truth|score|target/i));
  }
  // grid 是当前配置的网格：0 张是原网格，之后逐步追加；不是「未来」机位。
  assert.equal(seen.grids[0], seen.baseGrid);
  assert.equal(seen.grids[1].colorViews.length, seen.baseGrid.colorViews.length + 1);
  assert.equal(seen.grids[1].colorViews[seen.baseGrid.colorViews.length].photoId, PLAN.fixed[0]);
  assert.equal(seen.baseGrid.colorViews.length, 2, '原网格未被写入');
});

test('calibrated / alternatives 按 rows 同序同 id 转交给 D4', async () => {
  const { deps } = makeDeps();
  const { mods, calls } = makeDecision();
  await runOne({ deps, mods });
  for (const c of calls.filter((x) => x.label === 'decide')) {
    const rowIds = c.rows.map((r) => r.id);
    assert.deepEqual(c.calibrated.map((x) => x.id), rowIds);
    assert.deepEqual(c.alternatives.map((x) => x.id), rowIds);
    for (const item of [...c.calibrated, ...c.alternatives]) {
      assert.ok(item.score >= 0 && item.score <= 1);
      assert.equal(typeof item.valid, 'boolean');
      assert.equal(typeof item.reason, 'string');
    }
  }
});

// ── 分支隔离与 previousId ─────────────────────────────────────────────────

test('0 张是 fixed / recommended 共同起点；弃权不当作已有选择', async () => {
  const { deps } = makeDeps();
  const sequence = ['candidate-1', 'candidate-4', null, 'candidate-4', 'candidate-1', 'candidate-4', 'candidate-4'];
  const { mods, calls } = makeDecision({
    decide: ({ rows, previousId, index }) => ({
      selectedId: sequence[index], previousId, reason: `step-${index}`,
      ranking: rows.filter((r) => r.eligible && r.id !== 'candidate-5').map((r) => ({ id: r.id, score: 0.9 })),
    }),
  });
  const report = await runOne({ deps, mods });
  const decs = calls.filter((c) => c.label === 'decide');
  assert.deepEqual(decs.map((c) => c.previousId), [null, 'candidate-1', 'candidate-4', null, 'candidate-1', 'candidate-1', 'candidate-4']);
  const s = sampleOf(report);
  assert.deepEqual(s.configurations.map((c) => c.proposed.previousId),
    [null, 'candidate-1', 'candidate-4', null, 'candidate-1', 'candidate-1', 'candidate-4']);
  // fixed-3（index 3）上一步 fixed-2 弃权 → previousId 仍是 null，不是「已有选择」。
  assert.equal(s.configurations[3].proposed.previousId, null);
  assert.equal(s.configurations[3].proposed.abstained, false);
  // fixed-2 弃权：分数按定义等于 replay.selected，差值为 0，不是提升。
  const abstained = s.configurations[2].proposed;
  assert.equal(abstained.abstained, true);
  assert.deepEqual(abstained.metrics, s.production);
  for (const k of METRIC_KEYS) assert.equal(abstained.delta[k], 0);
  assert.deepEqual(abstained.regressed, []);
  assert.equal(abstained.audit, null, '弃权没有新模型可审计');
  assert.ok(abstained.deltaVsOriginal.partOnly < 0, '弃权相对原 B3 是退步，如实记录');
});

// ── 允许集与双审计 ────────────────────────────────────────────────────────

test('只允许旧行 eligible + 物理可行的 split 或 null：越界必须显式失败', async () => {
  const cases = [
    { id: 'candidate-5', re: /未标 eligible/ },
    { id: 'candidate-2', re: /physical.valid 不为 true/ },
    { id: 'candidate-3', re: /不是 split/ },
  ];
  for (const c of cases) {
    const { deps } = makeDeps();
    const { mods } = makeDecision({
      decide: ({ rows }) => ({ selectedId: c.id, reason: 'x', ranking: rows.map((r) => ({ id: r.id, score: 0.5 })) }),
    });
    const report = await runOne({ deps, mods });
    const s = sampleOf(report);
    assert.equal(s.ok, false, `${c.id} 应让样本失败`);
    assert.match(s.error, c.re);
    assert.deepEqual(report.summary.failed, [SPEC.id]);
  }
});

test('选中模型必须再通过完整双审计，不通过即失败', async () => {
  const { deps } = makeDeps({
    replay: {
      candidates: CANDIDATES().map((c) => (c.id === 'candidate-4'
        ? { ...c, model: { format: FORMAT, parts: [{ ...PART({ id: 'p-x' }), part: 'no-such-part-999' }] } }
        : c)),
    },
  });
  const { mods } = makeDecision({
    decide: ({ rows }) => ({ selectedId: 'candidate-4', reason: 'x', ranking: rows.map((r) => ({ id: r.id, score: 0.5 })) }),
  });
  const report = await runOne({ deps, mods });
  const s = sampleOf(report);
  assert.equal(s.ok, false);
  assert.match(s.error, /双审计未通过/);
});

test('回包校验：长度 / id 归属 / 分数范围 / selectedId 不在 ranking 都显式失败', async () => {
  const rows = CANDIDATES().map((c) => ({ id: c.id, eligible: true, reason: 'ok', score: 0.5, groups: [] }));
  assert.throws(() => validateEvidenceScores([{ id: 'candidate-1', valid: true, score: 0.5, reason: 'x' }], rows, 'calibrateSeamEvidence'), /长度/);
  assert.throws(() => validateEvidenceScores(
    rows.map((r) => ({ id: r.id === 'candidate-1' ? 'nope' : r.id, valid: true, score: 0.5, reason: 'x' })), rows, 'x',
  ), /不在 rows 里/);
  assert.throws(() => validateEvidenceScores(
    rows.map((r) => ({ id: r.id, valid: true, score: 1.5, reason: 'x' })), rows, 'x',
  ), /不在 0..1/);
  const ok = { selectedId: 'candidate-1', reason: 'x', ranking: [{ id: 'candidate-1', score: 0.6 }] };
  assert.deepEqual(validateDecision(ok, rows), { selectedId: 'candidate-1', reason: 'x', ranking: [{ id: 'candidate-1', score: 0.6 }] });
  assert.throws(() => validateDecision({ ...ok, ranking: [{ id: 'candidate-4', score: 0.6 }] }, rows), /不在 ranking 里/);
  assert.throws(() => validateDecision({ ...ok, ranking: [{ id: 'zzz', score: 0.6 }] }, rows), /不在 rows 里/);
  assert.throws(() => validateDecision({ selectedId: null, reason: 'x', ranking: [{ id: 'candidate-1', score: 0.6 }, { id: 'candidate-1', score: 0.7 }] }, rows), /id 重复/);
  assert.throws(() => validateDecision({ selectedId: 42, reason: 'x', ranking: [] }, rows), /selectedId/);
});

test('assertProposalAllowed 允许 null，拒绝未 eligible / 非 split / 新评分未通过', () => {
  const rowsById = new Map(CANDIDATES().map((c) => [c.id, { id: c.id, eligible: c.id !== 'candidate-5' }]));
  const candidatesById = new Map(CANDIDATES().map((c) => [c.id, c]));
  const cal = (valid) => ({ valid });
  const alt = (valid) => ({ valid });
  assert.equal(assertProposalAllowed({ selectedId: null, rowsById, candidatesById }), null);
  assert.ok(assertProposalAllowed({
    selectedId: 'candidate-1', rowsById, candidatesById, calibrated: cal(true), alternatives: alt(true), sampleId: 's', key: 'fixed-1',
  }));
  assert.throws(() => assertProposalAllowed({
    selectedId: 'candidate-5', rowsById, candidatesById, calibrated: cal(true), alternatives: alt(true), sampleId: 's', key: 'k',
  }), /未标 eligible/);
  assert.throws(() => assertProposalAllowed({
    selectedId: 'candidate-1', rowsById, candidatesById, calibrated: cal(false), alternatives: alt(true), sampleId: 's', key: 'k',
  }), /D2 证据质量评分未通过/);
  assert.throws(() => assertProposalAllowed({
    selectedId: 'candidate-1', rowsById, candidatesById, calibrated: cal(true), alternatives: alt(false), sampleId: 's', key: 'k',
  }), /D3 反事实视觉支持评分未通过/);
});

// ── 归因：推荐 3 张覆盖 ∩ target ───────────────────────────────────────────

test('推荐3张覆盖且 target 的候选逐条区分 B3 拒因 / 排名落选 / 选中', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const report = await runOne({ deps, mods });
  const c3 = configOf(report, TRACE_CONFIG);
  assert.equal(c3.outcomes.universe, 3, '只把「覆盖 ∩ target」当目标，不是全部可选');
  assert.deepEqual(c3.outcomes.original.selected, ['candidate-1']);
  assert.deepEqual(c3.outcomes.original.eligibleLost, ['candidate-4']);
  assert.deepEqual(c3.outcomes.original.rejectedByB3, [{ id: 'candidate-5', reason: 'flat-profile' }]);
  assert.deepEqual(c3.outcomes.original.reasonCounts, { 'flat-profile': 1 });
  assert.deepEqual(c3.outcomes.proposed.selected, ['candidate-4']);
  assert.deepEqual(c3.outcomes.proposed.rankedLost, ['candidate-1']);
  assert.ok(c3.outcomes.proposed.rejectedByNew.every((r) => r.id === 'candidate-5'));
  const trace = sampleOf(report).trace;
  assert.equal(trace.coveredTarget, 3);
  assert.equal(trace.original.selectedId, 'candidate-1');
  assert.equal(trace.original.eligible, 2);
  assert.equal(trace.original.rejected, 1);
  assert.equal(report.summary.coveredTarget, 3);
  assert.equal(report.summary.originalEligibleAmongCoveredTarget, 2);
  assert.deepEqual(report.summary.originalRejectionReasons, { 'flat-profile': 1 });
  assert.equal(report.summary.proposed.selected, 1);
});

// ── --trace-only ─────────────────────────────────────────────────────────

test('--trace-only 不需要 D2/D3/D4：不加载、不调用，proposed 全为 null，只统计原算法', async () => {
  const { deps, log } = makeDeps();
  const report = await runOne({ deps, traceOnly: true });
  assert.equal(report.traceOnly, true);
  assert.equal(log.filter((x) => x === 'calibrate' || x === 'alternatives' || x === 'decide').length, 0);
  const s = sampleOf(report);
  assert.equal(s.ok, true);
  for (const c of s.configurations) {
    assert.equal(c.proposed, null);
    assert.equal(typeof c.original.selectedId, 'string');
  }
  assert.equal(report.summary.proposed, null);
  assert.equal(s.trace.traceOnly, true);
  assert.equal(s.trace.coveredTarget, 3);
  assert.equal(s.trace.original.eligible, 2);
  assert.deepEqual(s.trace.original.reasonCounts, { 'flat-profile': 1 });
  const md = formatRankingMarkdown(report);
  assert.match(md, /--trace-only（只统计原算法 B3，不产生新决策）/);
  assert.match(md, /trace-only，不产生新决策/);
});

test('splitTraceOnly 只摘掉本工具独有的开关，其余参数照旧解析（未知参数仍然报错）', () => {
  assert.deepEqual(splitTraceOnly(['--suite', '--trace-only', '--models', 'lantern']),
    { traceOnly: true, rest: ['--suite', '--models', 'lantern'] });
  assert.deepEqual(splitTraceOnly(['--suite']), { traceOnly: false, rest: ['--suite'] });
});

// ── 动态加载 ──────────────────────────────────────────────────────────────

test('loadDecisionModules 动态加载三个模块；全缺时报 MODULE_MISSING', async () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'mods-'));
  await assert.rejects(() => loadDecisionModules({ dir }), (err) => err.code === 'MODULE_MISSING');
  const bodies = [
    ['seam-calibration.mjs', 'export function calibrateSeamEvidence({ rows } = {}) { return (rows ?? []).map((r) => ({ id: r.id, valid: true, score: 0.5, reason: "stub" })); }'],
    ['seam-counterfactual.mjs', 'export function assessSeamAlternatives({ rows = [] } = {}) { return rows.map((r) => ({ id: r.id, valid: true, score: 0.4, reason: "stub" })); }'],
    ['retake-decision.mjs', 'export function decideRetake({ rows = [], previousId = null } = {}) { return { selectedId: previousId ?? null, reason: "stub", ranking: rows.map((r) => ({ id: r.id, score: 0.5 })) }; }'],
  ];
  for (const [file, body] of bodies) fs.writeFileSync(path.join(dir, file), `${body}\n`);
  const mods = await loadDecisionModules({ dir });
  assert.deepEqual(Object.keys(mods).sort(), ['assessSeamAlternatives', 'calibrateSeamEvidence', 'decideRetake']);
  assert.equal(DECISION_MODULES.length, 3);
});

// ── Markdown / 落盘 / CLI ─────────────────────────────────────────────────

test('Markdown 简表：每配置原/新选择、四指标、对生产基线差值、退化披露与局限', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const report = await runOne({ deps, mods });
  const md = formatRankingMarkdown(report);
  for (const token of ['零件F1', '连接F1', '颜色', '位置', 'Δ零件F1', 'Δ连接F1', '相较生产基线',
    '新旧排序对照', '退化披露', '覆盖 ∩ target', '离线口径与局限']) {
    assert.ok(md.includes(token), `Markdown 缺 ${token}`);
  }
  assert.ok(md.includes('`original`') && md.includes('`fixed-1`') && md.includes('`recommended-3`'));
  assert.match(md, /原\(B3\)/, '两支都出现');
  assert.match(md, /原选中（子集内）/, '归因表区分「子集内选中」与「本次选择」');
  assert.match(md, /新\(18-D\)/);
  // 不把模型写进 Markdown。
  assert.ok(!md.includes('"parts"'));
  const out = formatStdoutSummary(report);
  assert.match(out, /Phase 18-D/);
  assert.match(out, /覆盖 ∩ target/);
});

test('退化必须如实披露（原支与新支都算），无退化也要明确写出来', async () => {
  // 原支选中 candidate-1（position 0.48 < 生产 0.50）→ 必须披露 position 退化，且不隐藏。
  const first = makeDeps();
  const d1 = makeDecision();
  const report = await runOne({ deps: first.deps, mods: d1.mods });
  const reg = report.summary.regressions;
  assert.ok(reg.some((r) => r.branch === 'original' && r.metrics.includes('position')), '原支退化必须披露');
  assert.ok(!reg.some((r) => r.branch === 'proposed'), '新支选 candidate-4 没有低于生产基线');
  assert.match(formatRankingMarkdown(report), /低于生产基线的指标 位置/);

  // 原 B3 直接选 candidate-4（position 0.51 > 0.50）→ 没有任何退化，也必须明确写出。
  const clean = makeDeps({
    select: ({ replay }) => ({
      selectedId: 'candidate-4',
      rows: replay.candidates.map((c) => ({
        id: c.id, eligible: true, reason: 'supported', score: 0.7,
        groups: [{ key: `new|${c.id}`, change: 'new', observations: [] }],
      })),
    }),
  });
  const d2 = makeDecision({ decide: () => ({ selectedId: 'candidate-4', reason: 'same', ranking: [{ id: 'candidate-4', score: 0.7 }] }) });
  const cleanReport = await runOne({ deps: clean.deps, mods: d2.mods });
  assert.deepEqual(cleanReport.summary.regressions, []);
  assert.match(formatRankingMarkdown(cleanReport), /没有任何分支指标低于无补拍生产基线/);
});

test('writeReportFiles 只写显式指定的两个文件，无 BOM', async () => {
  const { deps } = makeDeps();
  const { mods } = makeDecision();
  const report = await runOne({ deps, mods });
  const json = path.join(TMP, 'report.json');
  const md = path.join(TMP, 'report.md');
  const written = writeReportFiles(report, { json, md });
  assert.deepEqual(written, [json, md]);
  const raw = fs.readFileSync(json);
  assert.notEqual(raw[0], 0xef, '不得写 BOM');
  assert.equal(JSON.parse(raw.toString('utf8')).schema, REPORT_SCHEMA);
  assert.equal(fs.readdirSync(TMP).filter((f) => f.startsWith('report.')).length, 2);
});

test('CLI：--help 退出 0 且与 USAGE 一致；缺 --suite 与未知模型退出 2', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.equal(USAGE.trim(), help.stdout.trim());
  const noSuite = spawnSync(process.execPath, [SCRIPT, '--json', path.join(TMP, 'never.json')], { encoding: 'utf8' });
  assert.equal(noSuite.status, 2);
  assert.match(noSuite.stderr, /--suite/);
  assert.ok(!fs.existsSync(path.join(TMP, 'never.json')), '失败时不得落盘');
  // --trace-only 不需要 D2/D3/D4，所以拼错模型能直接报「未知模型」。
  const unknown = spawnSync(process.execPath, [SCRIPT, '--suite', '--trace-only', '--models', 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知模型/);
});
