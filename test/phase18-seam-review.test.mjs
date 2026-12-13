// Phase 18-E4 —— 离线「原 D vs E 缝复核」A/B 对照的独立测试。
//
// 不跑真实照片、不依赖 E1/E2/E3 的真实实现（全部注入），只验证本工具的接线与口径：
//   · 每配置先跑原 B3、原样返回；E 实验在包装函数内完成，D 对照与 runRankingEval 原样复现；
//   · only 原 B3 未通过且物理可行的 split 被诊断一次，同一 inspection 同步交给三通道；
//   · E1 只作硬否决（valid=false 必拒，valid=true 不参与分数）；E2 必须 valid；
//     E3 独立通过；新放行行第一评分=E3，有 gone 时第二评分=E2、否则=E3；
//   · 原 B3 eligible 行沿用 D2/D3 真实分数，不被 E 覆盖；E 初筛不等于采纳；
//   · E 用原 decideRetake 规则独立选型，previousId 按 fixed/recommended 分支隔离，弃权不带入；
//   · 选中后物理、单连通、双审计；回包无效 / 抛错 / Promise 全部显式失败；
//   · 报告形状、21 组 D/E 并列、召回 / 新放行 / 最终选中 / 拒因统计与分母为 0 的写法；
//   · Markdown、报告落盘与 CLI 退出码。
//
// 临时文件只落 out/phase18e/eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FORMAT } from '../src/core/core.js';
import { ROOT, loadSuiteCatalog, METRIC_KEYS } from '../tools/eval-candidate-reachability.mjs';
import { CONFIG_KEYS, RENDER_SIZE } from '../tools/eval-retakes.mjs';
import { runRankingEval } from '../tools/eval-retake-ranking.mjs';
import { decideRetake } from '../tools/retake-decision.mjs';
import {
  USAGE, REPORT_SCHEMA, REVIEW_MODULES, REVIEW_RULE, loadReviewModules, validateReviewResult,
  runSeamReviewEval, formatReviewMarkdown, formatStdoutSummary, writeReportFiles,
} from '../tools/eval-seam-review.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-seam-review.mjs');
const TMP_ROOT = path.join(ROOT, 'out', 'phase18e', 'eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `review-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const CATALOG = loadSuiteCatalog();

// ── 夹具：模型 / 网格 / 机位 / 可见性 / 覆盖 / 选择 / 评分 ─────────────────────

const PART = (over = {}) => ({ id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, color: 1, step: 1, ...over });
const baselineModel = () => ({ format: FORMAT, parts: [PART()] });
const truthModel = () => ({ format: FORMAT, parts: [PART({ color: 2 })] });

const SPEC = Object.freeze({
  id: 'e-sample',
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
const POSES = ['retake-0-30', 'retake-15-30', 'retake-30-30', 'retake-45-30', 'retake-60-30', 'retake-75-30']
  .map((id, i) => ({ photoId: id, az: i * 15, el: 30 }));
const PLAN = Object.freeze({
  recommended: ['retake-0-30', 'retake-15-30', 'retake-30-30'],
  fixed: ['retake-45-30', 'retake-60-30', 'retake-75-30'],
});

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

/**
 * 八条候选：
 *   1 原 B3 通过（目标）；2 原 B3 拒、E 放行（目标，无 gone）；
 *   5 原 B3 拒、E 放行但零件F1退化；6 原 B3 拒、E1 平坦否决；
 *   7 原 B3 拒、E1「失真排除」valid=true score=0.5 且有 gone（E 放行，目标）；
 *   8 原 B3 拒、E3 独立支持不足；3 物理不可行；4 非 split。
 */
const CANDIDATES = () => [
  makeCandidate('candidate-1'), makeCandidate('candidate-2'),
  makeCandidate('candidate-5'), makeCandidate('candidate-6'),
  makeCandidate('candidate-7'), makeCandidate('candidate-8'),
  makeCandidate('candidate-3', { valid: false }), makeCandidate('candidate-4', { kind: 'grow' }),
];

const REASON = Object.freeze({
  'candidate-2': 'flat-profile', 'candidate-5': 'narrow-seam', 'candidate-6': 'flat-profile',
  'candidate-7': 'narrow-seam', 'candidate-8': 'narrow-seam',
  'candidate-3': 'overlap', 'candidate-4': 'occupancy-mismatch',
});

function makeReplay(model) {
  return {
    baseline: model, selected: model,
    search: { attempted: 2, examined: 0, accepted: 0, rejected: { evidence: 8 }, regions: [] },
    candidates: CANDIDATES(),
  };
}

const norm3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return n > 0 ? [v[0] / n, v[1] / n, v[2] / n] : null; };
function makeCoverageFor() {
  return ({ visibility, photoIds }) => {
    const oldIds = visibility.views.filter((v) => v.existing).map((v) => v.photoId);
    const available = new Set([...oldIds, ...photoIds]);
    const dirById = new Map(visibility.views.map((v) => [v.photoId, v.dir]));
    const coveredIds = [];
    for (const c of visibility.candidates) {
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
      { photoId: 'photo-b', dir: DIRS['photo-b'], existing: true },
      ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false })),
    ],
    candidates: CANDIDATES().map((c) => ({
      id: c.id, groups: [{ key: `new|${c.id}`, visibleIn: ['photo-a', 'retake-0-30'] }],
    })),
  };
}

const BASE_METRICS = Object.freeze({ partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 });
const SCORE_TABLE = Object.freeze({
  'candidate-1': { partOnly: 0.60, partColor: 0.60, connection: 0.55, position: 0.48 },
  'candidate-2': { partOnly: 0.70, partColor: 0.70, connection: 0.70, position: 0.60 },
  'candidate-5': { partOnly: 0.40, partColor: 0.45, connection: 0.55, position: 0.50 },
  'candidate-6': { partOnly: 0.65, partColor: 0.65, connection: 0.60, position: 0.55 },
  'candidate-7': { partOnly: 0.62, partColor: 0.62, connection: 0.58, position: 0.55 },
  'candidate-8': { partOnly: 0.90, partColor: 0.90, connection: 0.90, position: 0.90 },
  'candidate-3': { partOnly: 0.80, partColor: 0.80, connection: 0.80, position: 0.80 },
  'candidate-4': { partOnly: 0.80, partColor: 0.80, connection: 0.80, position: 0.80 },
});

/** 注入依赖 + 选择 / 诊断调用记录。`selectBySeams` 只对原 B3 的 candidate-1 标 eligible。 */
function makeDeps(over = {}) {
  const seen = { selectPayloads: [], inspected: [], grids: [] };
  const table = over.metrics ?? SCORE_TABLE;
  const deps = {
    diagnoseSample: async () => {
      const grid = (over.grid ?? makeGrid)();
      return { visualHull: {
        enabled: true, degraded: false, strategyUsed: 'visual-hull', voxelCount: 7, dimsSource: 'command-line',
        model: baselineModel(), grid,
      } };
    },
    replayCandidates: ({ model }) => makeReplay(model),
    retakePoses: () => POSES,
    predictRetakeVisibility: () => makeVisibility(),
    planRetakes: () => PLAN,
    makeRetakeCamera: () => ({}),
    readTruth: () => truthModel(),
    renderRetakeViews: ({ poses }) => poses.map((p) => ({
      photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: 8, h: 8,
      cam: { dir: dirOf(p.photoId), cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
      mask: new Uint8Array(64), colorImg: new Uint8Array(8 * 8 * 3), method: 'stub-render',
    })),
    coverageFor: makeCoverageFor(),
    measureSeamProfile: () => ({ state: 'unclear', score: 0, reason: 'stub', offsetPx: null }),
    inspectCandidateSeams: (input) => {
      seen.inspected.push(input);
      const groups = [{ key: `new|${input.candidate.id}`, change: 'new', observations: [] }];
      if (input.candidate.id === 'candidate-7') {
        groups.push({ key: `gone|${input.candidate.id}`, change: 'gone', observations: [] });
      }
      return { reason: 'ok', groups };
    },
    selectBySeams: (payload) => {
      seen.selectPayloads.push(payload);
      seen.grids.push(payload.grid);
      // 模拟 B1：只对「本组在本配置可用视角里可见」的机位给观测，否则 0 张的
      // 预测覆盖与实测覆盖会不一致（C 会按对齐异常失败）。
      const available = payload.grid.colorViews.map((v) => v.photoId);
      const visibleOf = new Map(makeVisibility().candidates.map((c) => [c.id, c.groups[0].visibleIn]));
      const rows = payload.replay.candidates.map((c) => {
        const eligible = c.id === 'candidate-1';
        const observations = available
          .filter((pid) => (visibleOf.get(c.id) ?? []).includes(pid))
          .map((pid) => ({
            photoId: pid, dir: dirOf(pid), state: 'strong', why: 'ok',
            frame: { p0: [0, 0], p1: [1, 0], cross: [0, 1] },
            profile: { state: 'seam', score: 0.8, reason: 'ok', offsetPx: 0 },
          }));
        return {
          id: c.id, eligible, reason: eligible ? 'supported' : (REASON[c.id] ?? 'unsupported'),
          score: eligible ? 0.9 : 0,
          groups: [{ key: `new|${c.id}`, change: 'new', observations }],
        };
      });
      return { selectedId: 'candidate-1', rows };
    },
    scoreReplay: ({ replay }) => {
      const candidates = replay.candidates.map((c) => {
        const metrics = { ...(table[c.id] ?? BASE_METRICS) };
        const improved = metrics.partOnly > BASE_METRICS.partOnly;
        const valid = c.physical.valid === true;
        return {
          id: c.id, kind: c.kind, removedIds: c.removedIds, addedIds: c.addedIds,
          evidence: c.evidence, physical: c.physical, metrics,
          improved, validImproved: improved && valid, missed: false,
        };
      });
      return {
        ok: true, baseline: { ...BASE_METRICS }, selected: { ...BASE_METRICS },
        bestCandidate: { id: 'candidate-1', metrics: { ...SCORE_TABLE['candidate-1'] } }, bestPhysical: null,
        counts: { total: 8, supported: 0, valid: 6, improved: 5, validImproved: 5, missed: 0 },
        rejections: { 'unseen-seam': 8 }, candidates,
        connectionImprovedValid: 5, bothMetricsImproved: 5, bothMetricsImprovedValid: 5,
      };
    },
  };
  return { deps, seen };
}

/** 注入 D2/D3/D4：D2/D3 对原 B3 eligible 行给真实（可预期）分数，D4 用原实现。 */
function makeDecision(over = {}) {
  const calls = [];
  const mods = {
    calibrateSeamEvidence: ({ rows }) => (over.calibrate
      ? over.calibrate({ rows })
      : rows.map((r) => ({ id: r.id, valid: r.eligible === true, score: r.eligible ? 0.9 : 0, reason: r.eligible ? 'supported' : 'ineligible' }))),
    assessSeamAlternatives: ({ rows }) => (over.alternatives
      ? over.alternatives({ rows })
      : rows.map((r) => ({ id: r.id, valid: r.eligible === true, score: r.eligible ? 0.9 : 0, reason: 'ok' }))),
    decideRetake: (input) => {
      calls.push(input);
      return (over.decide ?? decideRetake)(input);
    },
  };
  return { mods, calls };
}

/** E1/E2/E3 注入：c6 平坦否决、c7「失真排除」score=0.5 且有 gone、c8 E3 不支持。 */
function makeReview(over = {}) {
  const calls = [];
  const answer = (label, input) => {
    calls.push({ label, input });
    if (over[label]) return over[label](input);
    if (label === 'reviewFlatEvidence') {
      if (input.candidate.id === 'candidate-6') return { valid: false, score: 0, reason: 'flat-not-excluded' };
      if (input.candidate.id === 'candidate-7') return { valid: true, score: 0.5, reason: 'flat-contrast-lost' };
      return { valid: true, score: 0.9, reason: 'no-flat-conflict' };
    }
    if (label === 'reviewRemovedSeams') {
      if (input.candidate.id === 'candidate-7') return { valid: true, score: 0.90, reason: 'gone-supported' };
      return { valid: true, score: 0.95, reason: 'no-gone-seam' };
    }
    if (input.candidate.id === 'candidate-8') return { valid: false, score: 0, reason: 'insufficient-independent-views' };
    return { valid: true, score: input.candidate.id === 'candidate-2' ? 0.98 : 0.97, reason: 'supported' };
  };
  return {
    mods: {
      reviewFlatEvidence: (i) => answer('reviewFlatEvidence', i),
      reviewRemovedSeams: (i) => answer('reviewRemovedSeams', i),
      reviewNewSeams: (i) => answer('reviewNewSeams', i),
    },
    calls,
  };
}

function runOne({ deps = null, decision = null, review = null, specs = [SPEC], metrics = null } = {}) {
  const d = deps ?? makeDeps(metrics ? { metrics } : {}).deps;
  const m = decision ?? makeDecision().mods;
  const r = review ?? makeReview().mods;
  return runSeamReviewEval({
    specs, catalog: CATALOG, deps: d, decision: m, review: r, renderSize: RENDER_SIZE,
    now: () => '2026-01-01T00:00:00.000Z', command: 'node tools/eval-seam-review.mjs --suite',
  });
}

const sampleOf = (report) => report.samples[SPEC.id];
const configOf = (report, key) => sampleOf(report).configurations.find((c) => c.key === key);
const rowOf = (config, id) => config.rows.find((r) => r.id === id);

// ── 形状与 D 原样复现 ────────────────────────────────────────────────────────

test('报告形状：每样本 configurations 为 7 项数组，original 是原 D、proposed 是 E', async () => {
  const report = await runOne();
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.deepEqual(report.configKeys, [...CONFIG_KEYS]);
  const s = sampleOf(report);
  assert.equal(s.ok, true, s.error);
  assert.deepEqual(s.configurations.map((c) => c.key), [...CONFIG_KEYS]);
  assert.deepEqual(s.configurations.map((c) => c.kind), ['original', 'fixed', 'fixed', 'fixed', 'recommended', 'recommended', 'recommended']);
  for (const c of s.configurations) {
    assert.equal(c.rows.length, 8);
    for (const branch of [c.original, c.proposed]) {
      for (const key of ['selectedId', 'metrics', 'reason', 'previousId', 'ranking', 'audit']) {
        assert.ok(key in branch, `${c.key} 的 D/E 缺 ${key}`);
      }
      assert.ok(METRIC_KEYS.every((k) => typeof branch.metrics[k] === 'number'));
    }
    for (const r of c.rows) {
      for (const key of ['id', 'kind', 'physicalValid', 'metrics', 'covered', 'target', 'eligible',
        'reviewEligible', 'flat', 'removal', 'localization', 'inspectionReason', 'reviewReason']) {
        assert.ok(key in r, `${c.key}/${r.id} 缺 rows.${key}`);
      }
    }
    // 原 B3 选择始终是 candidate-1，E 从不变动原选择。
    assert.equal(c.original.selectedId, 'candidate-1');
    assert.equal(c.proposed.selectedId, 'candidate-2');
  }
  assert.deepEqual(s.configurations.map((c) => c.proposed.previousId),
    [null, 'candidate-2', 'candidate-2', 'candidate-2', 'candidate-2', 'candidate-2', 'candidate-2']);
  assert.deepEqual(s.configurations.map((c) => c.original.previousId),
    [null, 'candidate-1', 'candidate-1', 'candidate-1', 'candidate-1', 'candidate-1', 'candidate-1']);
});

test('D 对照与 runRankingEval 原样复现（逐配置 original === D 的 proposed）', async () => {
  const review = await runOne();
  const dReport = await runRankingEval({
    specs: [SPEC], catalog: CATALOG, deps: makeDeps().deps, decision: makeDecision().mods,
    renderSize: RENDER_SIZE, now: () => '2026-01-01T00:00:00.000Z',
  });
  const dConfigs = dReport.samples[SPEC.id].configurations;
  assert.deepEqual(sampleOf(review).configurations.map((c) => c.original), dConfigs.map((c) => c.proposed));
  assert.deepEqual(sampleOf(review).production, dReport.samples[SPEC.id].production);
});

// ── 诊断范围与三通道接线 ─────────────────────────────────────────────────────

test('只诊断原 B3 未通过且物理可行的 split；同一 inspection 同步交给三通道', async () => {
  const { deps, seen } = makeDeps();
  const review = makeReview();
  await runOne({ deps, review: review.mods });
  const ids = new Set(seen.inspected.map((x) => x.candidate.id));
  assert.deepEqual([...ids].sort(), ['candidate-2', 'candidate-5', 'candidate-6', 'candidate-7', 'candidate-8']);
  // 每配置每个候选只诊断一次（7 配置 × 5 候选）。
  assert.equal(seen.inspected.length, 7 * 5);
  for (const input of seen.inspected) {
    assert.deepEqual(Object.keys(input).sort(), ['candidate', 'catalog', 'grid', 'model']);
    assert.deepEqual(input.model, baselineModel());
  }
  const perCandidate = review.calls.filter((c) => c.input.candidate.id === 'candidate-7');
  assert.equal(perCandidate.length, 7 * 3, 'c7 每配置都被三通道各调用一次');
  const inspections = new Set(perCandidate.map((c) => c.input.inspection));
  assert.equal(inspections.size, 7, '同一候选同配置的三通道共享同一 inspection 对象');
  for (const call of review.calls) {
    assert.deepEqual(Object.keys(call.input).sort(), ['candidate', 'catalog', 'grid', 'inspection', 'model']);
    assert.equal(call.input.model.parts.length, 1, '只给几何/像素，不含真值指标');
  }
});

test('E 副本行：原 eligible 保留、新放行才加 eligible；原 B3 行不被覆盖', async () => {
  const report = await runOne();
  const c = configOf(report, 'recommended-3');
  assert.equal(rowOf(c, 'candidate-1').eligible, true, '原 B3 eligible 仍是 true');
  assert.equal(rowOf(c, 'candidate-1').reviewEligible, false, '原 eligible 行不进入新放行集合');
  for (const id of ['candidate-2', 'candidate-5', 'candidate-7']) {
    assert.equal(rowOf(c, id).eligible, false, `${id} 在原 B3 行仍未通过`);
    assert.equal(rowOf(c, id).reviewEligible, true, `${id} 应被 E 初筛放行`);
  }
  for (const id of ['candidate-6', 'candidate-8']) {
    assert.equal(rowOf(c, id).reviewEligible, false);
  }
  assert.equal(rowOf(c, 'candidate-6').flat.valid, false);
  assert.equal(rowOf(c, 'candidate-6').flat.reason, 'flat-not-excluded');
  assert.equal(rowOf(c, 'candidate-8').localization.valid, false);
  assert.equal(rowOf(c, 'candidate-8').localization.reason, 'insufficient-independent-views');
  // 物理不可行 / 非 split 不诊断。
  for (const id of ['candidate-3', 'candidate-4']) {
    assert.equal(rowOf(c, id).inspectionReason, null);
    assert.equal(rowOf(c, id).reviewReason, 'not-inspected');
  }
  // 原 B3 的 calibrated/alternative 仍是 D2/D3（原样保留）。
  assert.equal(rowOf(c, 'candidate-1').calibrated.score, 0.9);
  assert.equal(rowOf(c, 'candidate-1').alternative.score, 0.9);
});

// ── 组合规则：E1 硬否决、E2 必须 valid、E3 第一评分、gone 时取 E2 ────────────

test('E1 失真排除（valid=true score=0.5）不被永久封顶：c7 仍放行，第一评分取 E3.score', async () => {
  const decision = makeDecision();
  const review = makeReview();
  const report = await runOne({ decision: decision.mods, review: review.mods });
  const c = configOf(report, 'recommended-3');
  const row = rowOf(c, 'candidate-7');
  assert.equal(row.flat.valid, true);
  assert.equal(row.flat.score, 0.5, 'E1 原始分数保留在 JSON');
  assert.equal(row.reviewEligible, true, 'E1 只作硬否决，不能永久封顶');
  const eCall = decision.calls.find((x) => x.rows.some((r) => r.id === 'candidate-7' && r.eligible));
  const first = eCall.calibrated.find((x) => x.id === 'candidate-7');
  const second = eCall.alternatives.find((x) => x.id === 'candidate-7');
  assert.equal(first.score, 0.97, '第一评分 = E3.score（不是 E1 的 0.5）');
  assert.equal(first.reason, 'E3:supported');
  assert.equal(second.score, 0.90, '有 gone 时第二评分取 E2.score');
  assert.equal(second.reason, 'E2:gone-supported');
});

test('无 gone 时第二评分取 E3；E1 有效平坦否决或 E3 不支持必拒', async () => {
  const decision = makeDecision();
  const report = await runOne({ decision: decision.mods });
  const c = configOf(report, 'recommended-3');
  const eCall = decision.calls.find((x) => x.rows.some((r) => r.id === 'candidate-2' && r.eligible));
  const first = eCall.calibrated.find((x) => x.id === 'candidate-2');
  const second = eCall.alternatives.find((x) => x.id === 'candidate-2');
  assert.equal(first.score, 0.98);
  assert.equal(second.score, 0.98, '无 gone 时第二评分 = E3.score');
  assert.equal(rowOf(c, 'candidate-6').reviewEligible, false, 'E1 valid=false 必拒');
  assert.equal(rowOf(c, 'candidate-8').reviewEligible, false, 'E3 valid=false 必拒');
  assert.ok(rowOf(c, 'candidate-6').reviewReason.includes('flat:flat-not-excluded'));
  assert.ok(rowOf(c, 'candidate-8').reviewReason.includes('localization:insufficient-independent-views'));
});

test('三通道独立运行：E1 拒绝时 E2/E3 仍被调用并保留全部拒因', async () => {
  const review = makeReview();
  const decision = makeDecision();
  await runOne({ decision: decision.mods, review: review.mods });
  const forC6 = review.calls.filter((c) => c.input.candidate.id === 'candidate-6');
  assert.equal(forC6.length, 7 * 3, 'c6 每配置三通道都跑，不在 E1 拒绝处截断');
  assert.deepEqual([...new Set(forC6.map((c) => c.label))].sort(),
    ['reviewFlatEvidence', 'reviewNewSeams', 'reviewRemovedSeams']);
});

// ── E 选择与分支隔离 ────────────────────────────────────────────────────────

test('previousId 按 fixed/recommended 分支隔离，0 张是共同起点，弃权不带入', async () => {
  const sequence = ['candidate-2', 'candidate-2', null, 'candidate-2', 'candidate-2', 'candidate-2', 'candidate-2'];
  let eIndex = 0;
  const decide = (input) => {
    const isE = input.rows.some((r) => r.id === 'candidate-2' && r.eligible === true);
    if (!isE) {
      return { selectedId: 'candidate-1', reason: 'd-stub', ranking: input.rows.filter((r) => r.eligible).map((r) => ({ id: r.id, score: 0.9 })) };
    }
    const selectedId = sequence[eIndex++];
    return {
      selectedId, reason: `e-${eIndex - 1}`,
      ranking: input.rows.filter((r) => r.eligible).map((r) => ({ id: r.id, score: 0.9 })),
    };
  };
  const report = await runOne({ decision: makeDecision({ decide }).mods });
  const previous = sampleOf(report).configurations.map((c) => c.proposed.previousId);
  assert.deepEqual(previous, [null, 'candidate-2', 'candidate-2', null, 'candidate-2', 'candidate-2', 'candidate-2']);
  assert.equal(sampleOf(report).configurations[2].proposed.abstained, true);
  assert.deepEqual(sampleOf(report).configurations[2].proposed.metrics, sampleOf(report).production);
  for (const k of METRIC_KEYS) assert.equal(sampleOf(report).configurations[2].proposed.delta[k], 0);
});

test('弃权（E）与 D 一样有指标；null 不给审计对象', async () => {
  const decide = () => ({ selectedId: null, reason: 'abstain-all', ranking: [] });
  const report = await runOne({ decision: makeDecision({ decide }).mods });
  for (const c of sampleOf(report).configurations) {
    assert.equal(c.proposed.selectedId, null);
    assert.equal(c.proposed.abstained, true);
    assert.deepEqual(c.proposed.metrics, sampleOf(report).production);
    assert.equal(c.proposed.audit, null);
    assert.equal(c.proposed.reviewAdmitted.length, 3, '初筛放行仍如实记录，不等于采纳');
  }
});

test('E 选中模型必须物理可行、split 且双审计通过，否则样本失败', async () => {
  const decide = () => ({ selectedId: 'candidate-1', reason: 'x', ranking: [{ id: 'candidate-1', score: 0.9 }] });
  const okReport = await runOne({ decision: makeDecision({ decide }).mods });
  assert.equal(sampleOf(okReport).ok, true, sampleOf(okReport).error);
  assert.ok(sampleOf(okReport).configurations[0].proposed.audit.ok);

  const badCandidate = () => CANDIDATES().map((c) => (c.id === 'candidate-1'
    ? { ...c, model: { format: FORMAT, parts: [{ ...PART({ id: 'p-x' }), part: 'no-such-part-999' }] } } : c));
  const bad = makeDeps();
  bad.deps.replayCandidates = ({ model }) => ({ ...makeReplay(model), candidates: badCandidate() });
  const failed = await runOne({ deps: bad.deps, decision: makeDecision({ decide }).mods });
  assert.equal(sampleOf(failed).ok, false);
  assert.match(sampleOf(failed).error, /双审计未通过|物理|行/);
});

// ── 无效回包 / 抛错 / Promise / 缺模块 / 空集 ────────────────────────────────

test('三通道回包无效、抛错或返回 Promise 都让样本显式失败', async () => {
  const cases = [
    { review: { reviewFlatEvidence: () => ({ valid: 'yes', score: 0, reason: 'x' }) }, re: /valid 不是布尔值/ },
    { review: { reviewRemovedSeams: () => ({ valid: true, score: 1.5, reason: 'x' }) }, re: /score 不在 0\.\.1/ },
    { review: { reviewNewSeams: () => { throw new Error('boom'); } }, re: /抛错：boom/ },
    { review: { reviewNewSeams: () => Promise.resolve({ valid: true, score: 1, reason: 'x' }) }, re: /Promise/ },
  ];
  for (const c of cases) {
    const review = { ...makeReview().mods, ...c.review };
    const report = await runOne({ review });
    const s = sampleOf(report);
    assert.equal(s.ok, false);
    assert.match(s.error, c.re);
    assert.deepEqual(s.configurations, []);
    assert.deepEqual(report.summary.failed, [SPEC.id]);
  }
  assert.throws(() => validateReviewResult({ valid: true, score: 0.5, reason: 'x', details: [] }, 'x'), /details 不是对象/);
});

test('loadReviewModules：动态加载三模块；任一缺失报 MODULE_MISSING', async () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'mods-'));
  await assert.rejects(() => loadReviewModules({ dir }), (err) => err.code === 'MODULE_MISSING');
  const bodies = REVIEW_MODULES.map(({ file, export: name }) => [
    file, `export function ${name}() { return { valid: true, score: 0.5, reason: "stub" }; }`,
  ]);
  for (const [file, body] of bodies.slice(0, 2)) fs.writeFileSync(path.join(dir, file), `${body}\n`);
  await assert.rejects(() => loadReviewModules({ dir }), /seam-localization\.mjs/);
  for (const [file, body] of bodies) fs.writeFileSync(path.join(dir, file), `${body}\n`);
  const mods = await loadReviewModules({ dir });
  assert.deepEqual(Object.keys(mods).sort(), ['reviewFlatEvidence', 'reviewNewSeams', 'reviewRemovedSeams']);
  assert.equal(REVIEW_MODULES.length, 3);
});

test('空集必须显式失败：--models 空集与 specs 空集', async () => {
  await assert.rejects(() => runSeamReviewEval({ models: [] }), /空集/);
  await assert.rejects(
    () => runSeamReviewEval({ specs: [], deps: makeDeps().deps, decision: makeDecision().mods, review: makeReview().mods }),
    /空集/,
  );
});

// ── 汇总与 Markdown ─────────────────────────────────────────────────────────

test('统计：旧初筛 / 新放行 / 最终选中分开计数，模型数与配置数分开', async () => {
  const report = await runOne();
  const summary = report.summary;
  assert.equal(summary.modelCount, 1, '模型按样本去重');
  assert.equal(summary.configurations, 7);
  assert.equal(summary.configurationsPerModel, 7);
  // target = split + physical valid + 零件/连接同时严格高于基线：1/2/6/7/8 共 5 条。
  const tr = summary.targetRecall;
  assert.equal(tr.denominator, 5);
  assert.equal(tr.eligible, 1, '旧初筛只数 eligible（c1）');
  assert.equal(tr.eligibleOrReview, 3, '新总通过 = c1 + 新放行 c2/c7');
  assert.equal(tr.originalSelected, 1);
  assert.equal(tr.proposedSelected, 1);
  assert.equal(tr.rates.eligible, 0.2);
  assert.equal(tr.rates.eligibleOrReview, 0.6);
  // 每配置放行 2/5/7 三条 → 7 配置共 21 行（含非目标）。
  assert.equal(summary.admitted.total, 21);
  assert.equal(summary.admitted.doubleUp, 14, 'c2/c7 双升');
  assert.equal(summary.admitted.notDoubleUp, 7, 'c5 非双升');
  assert.equal(summary.admitted.partConnectionDecline, 7, 'c5 零件F1 低于基线');
  assert.equal(summary.admitted.anyMetricDecline, 7, 'c5 四项里零件F1 下降');
  assert.equal(summary.admitted.notTarget, 7, 'c5 不在覆盖∩target 内，但仍计入分母');
  assert.equal(summary.admitted.adoptedRegressed, 0, 'E 选 c2，不是退化新增');
  assert.equal(summary.admitted.notInspected, 14, 'c3 物理不可行 + c4 非 split，7 配置各 2 条');
  // 推荐 3 张是同批 21 行的配置切片，不是去重候选。
  const rec = summary.admitted.recommended3;
  assert.equal(rec.total, 3);
  assert.equal(rec.anyMetricDecline, 1);
  assert.equal(rec.partConnectionDecline, 1);
  assert.equal(rec.notTarget, 1);
  assert.equal(rec.adoptedRegressed, 0);
  assert.deepEqual(summary.selection.original, { total: 7, sameUp: 7, regression: 0, abstained: 0, other: 0 });
  assert.deepEqual(summary.selection.proposed, { total: 7, sameUp: 7, regression: 0, abstained: 0, other: 0 });
  assert.equal(summary.rejectionReasons['flat:flat-not-excluded'], 7);
  assert.equal(summary.rejectionReasons['localization:insufficient-independent-views'], 7);
});

test('新增中「最终采纳且退化」单列：E 选退化非目标 c5 时按配置各计一次', async () => {
  const decide = (input) => {
    const isE = input.rows.some((r) => r.id === 'candidate-2' && r.eligible === true);
    const selectedId = isE ? 'candidate-5' : 'candidate-1';
    return {
      selectedId, reason: 'stub',
      ranking: input.rows.filter((r) => r.eligible).map((r) => ({ id: r.id, score: 0.9 })),
    };
  };
  const report = await runOne({ decision: makeDecision({ decide }).mods });
  const summary = report.summary;
  assert.equal(summary.selection.proposed.regression, 7, 'E 每次都选中零件F1 下降的 c5');
  assert.equal(summary.admitted.anyMetricDecline, 7);
  assert.equal(summary.admitted.adoptedRegressed, 7, '21 组里每次采纳的正是退化新增');
  assert.equal(summary.admitted.recommended3.adoptedRegressed, 1, '推荐 3 张切片只计一次');
  const c3 = configOf(report, 'recommended-3');
  const row = rowOf(c3, 'candidate-5');
  assert.equal(row.reviewEligible, true);
  assert.equal(row.target, false, 'c5 不是双升目标，但仍进入新放行统计');
  assert.equal(c3.proposed.selectedId, 'candidate-5');
  assert.ok(c3.proposed.delta.partOnly < 0);
});

test('Markdown：21 组 D/E 并列、召回 / 新放行 / 最终选中 / 拒因 / 新规则与局限', async () => {
  const report = await runOne();
  const md = formatReviewMarkdown(report);
  for (const token of ['原(D)', '新(E)', '零件F1', '连接F1', 'Δ零件F1', 'Δ连接F1',
    '覆盖且双升的目标召回', '旧初筛', '新总通过', '新放行', '非双升', '最终选中', '新拒因分布',
    'E1 只作硬否决', '离线口径与局限', '任一指标下降', '最终采纳且退化',
    '任一零件或连接F1下降', 'reviewEligible', '分母为 0']) {
    assert.ok(md.includes(token), `Markdown 缺 ${token}`);
  }
  // 21 个配置 × 2 支 = 42 条数据行（每配置恰好两行）。
  const branchRows = md.split('\n').filter((line) => /^\| `e-sample` \| `[^`]+` \| (原\(D\)|新\(E\)) \|/.test(line));
  assert.equal(branchRows.length, 7 * 2, '1 个模型 × 7 配置 × D/E 两支');
  assert.match(md, /`original`/);
  assert.match(md, /`fixed-1`/);
  assert.match(md, /`recommended-3`/);
  const stdout = formatStdoutSummary(report);
  assert.match(stdout, /Phase 18-E4/);
});

test('分母为零时明确写「分母为 0」，不硬编码比例', async () => {
  const report = await runOne({ metrics: {} });
  const md = formatReviewMarkdown(report);
  assert.equal(report.summary.targetRecall.denominator, 0);
  assert.ok(md.includes('分母为 0，不适用'));
  assert.ok(!/\bNaN\b|Infinity/.test(md));
  const report2 = await runOne({ metrics: SCORE_TABLE });
  assert.ok(!formatReviewMarkdown(report2).includes('分母为 0，不适用 0/'), '有分母时不应误写零分母');
});

// ── 落盘 / CLI ─────────────────────────────────────────────────────────────

test('writeReportFiles 只写显式指定的 JSON / Markdown（无 BOM），报告不含模型', async () => {
  const report = await runOne();
  const json = path.join(TMP, 'report.json');
  const md = path.join(TMP, 'report.md');
  assert.deepEqual(writeReportFiles(report, { json, md }), [json, md]);
  const raw = fs.readFileSync(json);
  assert.notEqual(raw[0], 0xef, '不得写 BOM');
  const parsed = JSON.parse(raw.toString('utf8'));
  assert.equal(parsed.schema, REPORT_SCHEMA);
  assert.equal(parsed.samples[SPEC.id].configurations.length, 7);
  const text = JSON.stringify(parsed);
  assert.ok(!/"parts":\s*\[/.test(text), '不得夹带完整模型');
  assert.ok(!/colorImg|mask/.test(text), '不得夹带像素');
});

test('CLI：--help 退出 0 且与 USAGE 一致；缺 --suite 与未知模型退出 2', () => {
  const help = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.equal(USAGE.trim(), help.stdout.trim());
  const noSuite = spawnSync(process.execPath, [SCRIPT, '--json', path.join(TMP, 'never.json')], { encoding: 'utf8' });
  assert.equal(noSuite.status, 2);
  assert.match(noSuite.stderr, /--suite/);
  assert.ok(!fs.existsSync(path.join(TMP, 'never.json')), '参数失败时不得落盘');
  const unknown = spawnSync(process.execPath, [SCRIPT, '--suite', '--models', 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知模型/);
  assert.ok(REVIEW_RULE.conflictRule.includes('E1 只作硬否决'));
});
