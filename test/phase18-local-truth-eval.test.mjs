// Phase 18-F3 —— 离线「F 标签诊断」CLI 的独立测试。
//
// 不跑真实照片、不读 out 历史结果。两条主线：
//   A. **契约测试用真实 F 模块**：`local-part-truth.compareLocalParts`、
//      `reference-seams.createSeamReference`、`local-seam-metrics.evaluateLocalSeams`
//      都在真实夹具（目录内真实零件、真实 dims）上跑一遍，核对本工具的校验层接受真实回包、
//      逐单位标签 / 排除原因 / 混淆矩阵 / F1 逐件匹配明细都原样保留（F4 只按它自己文档化的
//      `measureSeamProfile` 注入口替换像素读取，`labelUnit` 是真实 F2 的参考标注函数）。
//   B. **接线与口径**：18-E 管线原样复现，七次选择 + 统一评分之后才做 F 诊断；wrapper 只记录
//      （原 replay、每配置 payload.grid、原选择回包 rows）并原样返回；F1 每样本一次、F4 只对
//      该配置的物理可行 split；逐 id 严格对齐；汇总分母、去重与 unknown / void 的口径。
//
// 临时文件只落 out/phase18f/eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { FORMAT } from '../src/core/core.js';
import { ROOT, loadSuiteCatalog, METRIC_KEYS } from '../tools/eval-candidate-reachability.mjs';
import { CONFIG_KEYS, RENDER_SIZE } from '../tools/eval-retakes.mjs';
import { decideRetake } from '../tools/retake-decision.mjs';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { createSeamReference } from '../tools/reference-seams.mjs';
import { evaluateLocalSeams } from '../tools/local-seam-metrics.mjs';
import {
  USAGE, REPORT_SCHEMA, SEAM_STATUSES, TRACE_CONFIG, F_MODULES, F_LIMITS, seamClassOf,
  loadLocalTruthModules, validateLocalPartsResult, validateSeamReference, validateLocalSeamsResult,
  runLocalTruthEval, diagnoseSampleTruth, summarizeLocalTruth, formatLocalTruthMarkdown,
  formatStdoutSummary, writeReportFiles,
} from '../tools/eval-local-truth.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-local-truth.mjs');
const TMP_ROOT = path.join(ROOT, 'out', 'phase18f', 'eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `local-truth-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const CATALOG = loadSuiteCatalog();

// ── 真实夹具：只用目录里的真实零件、真实 dims（让 F1/F2 的几何核对真跑）────────────

// 3622 = Brick 1 x 3（占 x 0..3），3005 = Brick 1 x 1（占 x 3..4）：两者拼成 4 x 1 x 3。
const DIMS = Object.freeze({ xStuds: 4, zStuds: 1, yPlates: 3 });
const part = (id, partNo, at, over = {}) => ({ id, part: partNo, at, rot: 0, color: 1, step: 1, ...over });
const TRUTH = () => ({ format: FORMAT, parts: [part('t0', '3622', [0, 0, 0]), part('t1', '3005', [3, 0, 0])] });
const BASELINE = (sid) => ({ format: FORMAT, parts: [part(`${sid}:p1`, '3622', [0, 0, 0])] });

/**
 * 六条候选（真实 delta，F1 会逐件核对）：
 *   1  split/valid，加 3622 于参考处 → 新增 1 中 1、移除 1 中 1、全匹配、净增 0（原 B3 通过）
 *   2  split/valid，加 3005+3622 → 新增 2 中 2、移除 1 中 1、全匹配、净增 +1
 *   5  split/valid，同 1 的模型（E 复核放行后由 E 选中）
 *   6  split/valid，同 1 的模型，但 B1 没有任何新增观测 → changeStatus = none
 *   3  split/物理不可行，加 3005 在参考没有的地方 → 不全匹配、净增 -1
 *   4  grow，保留 p1 再加 3005 → 全匹配、净增 +1
 */
const CANDIDATE_SPECS = Object.freeze([
  Object.freeze({ n: 1, kind: 'split', valid: true, added: [part('n1', '3622', [0, 0, 0])], removed: ['p1'] }),
  Object.freeze({ n: 2, kind: 'split', valid: true, added: [part('n1', '3005', [3, 0, 0]), part('n2', '3622', [0, 0, 0])], removed: ['p1'] }),
  Object.freeze({ n: 5, kind: 'split', valid: true, added: [part('n1', '3622', [0, 0, 0])], removed: ['p1'] }),
  Object.freeze({ n: 6, kind: 'split', valid: true, added: [part('n1', '3622', [0, 0, 0])], removed: ['p1'] }),
  Object.freeze({ n: 3, kind: 'split', valid: false, added: [part('n1', '3005', [0, 1, 0])], removed: ['p1'] }),
  Object.freeze({ n: 4, kind: 'grow', valid: true, added: [part('n3', '3005', [3, 0, 0])], removed: [] }),
]);

/** 每个候选的 B1 观测单位：x=2 是真实砖缝（seam）、x=0 是实心、x=3 是参考外侧（void）。 */
const UNIT_OF = Object.freeze({
  1: { axis: 'x', x: 2, y: 2, z: 0, plane: 3 },   // 参考：3622 | 3005 → 不同实体 → seam
  2: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 },   // 参考：同一件内 → solid
  5: { axis: 'x', x: 3, y: 2, z: 0, plane: 4 },   // 参考：3005 | 空 → void
  6: null,                                        // 没有任何观测 → none
  3: null,
  4: null,
});
const candidateId = (sid, n) => `${sid}:c${n}`;

const DIRS = {
  'photo-a': [0, 1, 0], 'photo-b': [1, 0, 0],
  'retake-0-30': [1, 0, 0], 'retake-15-30': [0, 1, 0], 'retake-30-30': [-1, 0, 0],
  'retake-45-30': [0, 0, -1], 'retake-60-30': [0, -1, 0], 'retake-75-30': [0.7, 0.7, 0],
};
/** 照片 id 形如 `f-a:photo-b`；方向按去掉样本前缀后的名字查表。 */
const dirOf = (pid) => DIRS[String(pid).split(':').pop()] ?? [0, 0, 1];
const POSES = ['retake-0-30', 'retake-15-30', 'retake-30-30', 'retake-45-30', 'retake-60-30', 'retake-75-30']
  .map((id, i) => ({ photoId: id, az: i * 15, el: 30 }));
const PLAN = Object.freeze({
  recommended: ['retake-0-30', 'retake-15-30', 'retake-30-30'],
  fixed: ['retake-45-30', 'retake-60-30', 'retake-75-30'],
});
const W = 8, H = 8;
const sampleOfModel = (model) => String(model.parts[0].id).split(':')[0];

/** 真网格：带 w/h/mask/colorImg 与投影函数（F2 用它算可见段，F4 用它找视图）。 */
function makeGrid(sid) {
  const grid = {
    xStuds: DIMS.xStuds, yPlates: DIMS.yPlates, zStuds: DIMS.zStuds,
    get: () => 0, idx: () => 0, inBounds: () => true,
  };
  Object.defineProperty(grid, 'colorViews', {
    value: ['photo-a', 'photo-b'].map((name) => ({
      photoId: `${sid}:${name}`,
      w: W, h: H,
      mask: new Uint8Array(W * H),
      colorImg: new Uint8Array(W * H * 3),
      cam: { dir: DIRS[name], cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
    })),
    writable: true, configurable: true, enumerable: false,
  });
  Object.defineProperty(grid, 'projectVoxelToView', {
    // 让「从/到」两点都落在 8x8 画框内且像素距离 > 0（F2 的 MIN_SEG_PX）：
    // 真实参考的顶部投影正是沿 z 变化的，所以这里按 z 展开。
    value: (x, y, z) => [2 + (Math.abs(Math.round(z)) % 4), 2 + (Math.abs(Math.round(x)) % 4)],
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

const makeCandidate = (sid, spec) => ({
  id: candidateId(sid, spec.n),
  kind: spec.kind,
  model: {
    format: FORMAT,
    parts: [
      ...spec.added.map((p) => ({ ...p, id: `${sid}:${p.id}` })),
      ...BASELINE(sid).parts.filter((p) => !spec.removed.includes(p.id.slice(sid.length + 1))),
    ],
  },
  removedIds: spec.removed.map((id) => `${sid}:${id}`),
  addedIds: spec.added.map((p) => `${sid}:${p.id}`),
  evidence: { supported: false, reason: 'unseen-seam', score: null },
  physical: { valid: spec.valid, reasons: spec.valid ? [] : ['overlap'] },
});

function makeReplay(model) {
  const sid = sampleOfModel(model);
  return {
    baseline: model, selected: model,
    search: { attempted: 2, examined: 0, accepted: 0, rejected: { evidence: 6 }, regions: [] },
    candidates: CANDIDATE_SPECS.map((spec) => makeCandidate(sid, spec)),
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

const BASE_METRICS = Object.freeze({ partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 });
const PER_N = Object.freeze({
  1: { partOnly: 0.60, partColor: 0.60, connection: 0.55, position: 0.48 },
  2: { partOnly: 0.70, partColor: 0.70, connection: 0.70, position: 0.60 },
  5: { partOnly: 0.62, partColor: 0.62, connection: 0.58, position: 0.55 },
  6: { partOnly: 0.64, partColor: 0.64, connection: 0.57, position: 0.55 },
  3: { partOnly: 0.80, partColor: 0.80, connection: 0.80, position: 0.80 },
  4: { partOnly: 0.80, partColor: 0.80, connection: 0.80, position: 0.80 },
});

/** 注入 18-A..E 依赖（F 模块不在这里，见 makeF），并按事件顺序记录调用。 */
function makeDeps() {
  const log = [];
  const payloads = [];
  const grids = [];
  const deps = {
    diagnoseSample: async ({ spec }) => {
      log.push({ ev: 'diagnose', sid: spec.id });
      return {
        visualHull: {
          enabled: true, degraded: false, strategyUsed: 'visual-hull', voxelCount: 12,
          dimsSource: 'command-line', model: BASELINE(spec.id), grid: makeGrid(spec.id),
        },
      };
    },
    replayCandidates: ({ model }) => makeReplay(model),
    retakePoses: () => POSES,
    predictRetakeVisibility: ({ replay }) => {
      const sid = sampleOfModel(replay.baseline);
      return {
        views: [
          { photoId: `${sid}:photo-a`, dir: DIRS['photo-a'], existing: true },
          { photoId: `${sid}:photo-b`, dir: DIRS['photo-b'], existing: true },
          ...POSES.map((p) => ({ photoId: p.photoId, dir: dirOf(p.photoId), existing: false })),
        ],
        candidates: replay.candidates.map((c) => ({
          id: c.id, groups: [{ key: `new|${c.id}`, visibleIn: [`${sid}:photo-a`, 'retake-0-30'] }],
        })),
      };
    },
    planRetakes: () => PLAN,
    makeRetakeCamera: () => ({}),
    readTruth: (spec) => {
      log.push({ ev: 'truth', sid: spec.id });
      return TRUTH();
    },
    renderRetakeViews: ({ poses }) => poses.map((p) => ({
      photoId: p.photoId, az: p.az, el: p.el, roll: 0, w: W, h: H,
      cam: { dir: dirOf(p.photoId), cx: 0, cy: 0, cz: 0, u_axis: [1, 0, 0], v_axis: [0, 1, 0], hw: 1, hh: 1 },
      mask: new Uint8Array(W * H), colorImg: new Uint8Array(W * H * 3), method: 'stub-render',
    })),
    coverageFor: makeCoverageFor(),
    measureSeamProfile: () => ({ state: 'unclear', score: 0, reason: 'stub', offsetPx: null }),
    inspectCandidateSeams: (input) => {
      log.push({ ev: 'inspect', sid: sampleOfModel(input.model), id: input.candidate?.id });
      const unit = UNIT_OF[Number(String(input.candidate.id).split(':c')[1])];
      const available = (input.grid.colorViews ?? []).map((v) => v.photoId);
      const visibleIn = available.filter((pid) => pid.endsWith(':photo-a') || pid === 'retake-0-30');
      const observations = !unit ? [] : visibleIn.map((pid) => ({
        unit: { ...unit }, face: 'top', photoId: pid, dir: dirOf(pid),
        state: 'strong', why: 'ok',
        frame: { p0: [2, 2], p1: [3, 2], cross: [0, 1] },
        profile: { state: 'seam', score: 0.8, reason: 'ok', offsetPx: 0 },
      }));
      return { reason: 'ok', groups: [{ key: `new|${input.candidate.id}`, change: 'new', observations }] };
    },
    selectBySeams: (payload) => {
      const sid = sampleOfModel(payload.replay.baseline);
      log.push({ ev: 'select', sid });
      payloads.push(payload);
      grids.push(payload.grid);
      const available = payload.grid.colorViews.map((v) => v.photoId);
      const visibleIn = [`${sid}:photo-a`, 'retake-0-30'];
      const rows = payload.replay.candidates.map((c) => {
        const eligible = c.id === candidateId(sid, 1);
        const observations = available.filter((pid) => visibleIn.includes(pid)).map((pid) => ({
          photoId: pid, dir: dirOf(pid), state: 'strong', why: 'ok',
          frame: { p0: [0, 0], p1: [1, 0], cross: [0, 1] },
          profile: { state: 'seam', score: 0.8, reason: 'ok', offsetPx: 0 },
        }));
        return {
          id: c.id, eligible, reason: eligible ? 'supported' : 'unsupported', score: eligible ? 0.9 : 0,
          groups: [{ key: `new|${c.id}`, change: 'new', observations }],
        };
      });
      return { selectedId: candidateId(sid, 1), rows };
    },
    scoreReplay: ({ replay }) => {
      log.push({ ev: 'score', sid: sampleOfModel(replay.baseline) });
      const candidates = replay.candidates.map((c) => {
        const n = Number(String(c.id).split(':c')[1]);
        const metrics = { ...PER_N[n] };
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
        bestCandidate: { id: candidateId(sampleOfModel(replay.baseline), 2), metrics: { ...PER_N[2] } },
        bestPhysical: null,
        counts: { total: 6, supported: 0, valid: 4, improved: 4, validImproved: 3, missed: 0 },
        rejections: { 'unseen-seam': 6 }, candidates,
        connectionImprovedValid: 3, bothMetricsImproved: 2, bothMetricsImprovedValid: 1,
      };
    },
  };
  return { deps, log, payloads, grids };
}

// ── 注入的 D2/D3/D4 与 E1/E2/E3（判据本身不是本工具的测试对象）────────────────

function makeDecision() {
  return {
    calibrateSeamEvidence: ({ rows }) => rows.map((r) => ({
      id: r.id, valid: r.eligible === true, score: r.eligible ? 0.9 : 0, reason: r.eligible ? 'supported' : 'ineligible',
    })),
    assessSeamAlternatives: ({ rows }) => rows.map((r) => ({
      id: r.id, valid: r.eligible === true, score: r.eligible ? 0.9 : 0, reason: 'ok',
    })),
    decideRetake,
  };
}

/** E 只放行 c5（c2 被 E2 硬否决），于是 E 选中 c5、D 选中 c1：两支分开记录。 */
function makeReview(over = {}) {
  const calls = [];
  const answer = (label, input) => {
    calls.push({ label, input });
    if (over[label]) return over[label](input);
    if (label === 'reviewRemovedSeams') {
      return input.candidate.id.endsWith(':c2')
        ? { valid: false, score: 0, reason: 'gone-unsupported' }
        : { valid: true, score: 0.95, reason: 'no-gone-seam' };
    }
    if (label === 'reviewFlatEvidence') return { valid: true, score: 0.9, reason: 'no-flat-conflict' };
    return { valid: true, score: 0.97, reason: 'supported' };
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

// ── F 模块：真实 F1/F2/F4（F4 只注入它文档化的 measureSeamProfile）────────────────

const stubMeasure = () => ({ state: 'seam', score: 0.9, reason: 'stub', offsetPx: 0 });

function realModules(localSeams = null) {
  return {
    compareLocalParts,
    createSeamReference,
    evaluateLocalSeams: localSeams ?? ((args) => evaluateLocalSeams({ ...args, measureSeamProfile: stubMeasure })),
  };
}

/** 场景测试用的轻量 F 桩（形状与真实模块一致：labelUnit 是函数、units 是数组、excluded 是对象）。 */
function stubModules({ statusOf = ({ id }) => (id.endsWith(':c1') ? 'match' : 'mismatch'), mismatchLabel = 'solid' } = {}) {
  const calls = { parts: [], reference: [], seams: [] };
  return {
    calls,
    modules: {
      compareLocalParts: (args) => {
        calls.parts.push(args);
        const sid = sampleOfModel(args.replay.baseline);
        return {
          origin: [0, 0, 0],
          rows: CANDIDATE_SPECS.map((s) => ({
            id: candidateId(sid, s.n),
            addedCount: s.added.length, removedCount: s.removed.length,
            addedMatches: s.n === 3 ? 0 : s.added.length, removedMatches: s.removed.length,
            addedColorMatches: 0, removedColorMatches: 0,
            allAddedExact: s.n !== 3, netMatches: (s.n === 3 ? 0 : s.added.length) - s.removed.length,
            added: [{ id: `${sid}:n1`, truthId: null, colorMatch: false, reason: 'part-number' }],
            removed: [],
          })),
        };
      },
      createSeamReference: (args) => {
        calls.reference.push(args);
        return { origin: [0, 0, 0], labelUnit: () => ({ label: 'seam', reason: 'stub', visibleIn: [], segments: [] }) };
      },
      evaluateLocalSeams: (args) => {
        calls.seams.push(args);
        const rows = args.entries.map((e) => {
          const status = statusOf({ id: e.id });
          return {
            id: e.id, newStatus: status, goneStatus: 'none', changeStatus: status, visibleNew: true, anomaly: null,
            units: status === 'mismatch'
              ? [{ axis: 'x', x: 0, y: 0, z: 0, change: 'new', label: mismatchLabel, status: 'mismatch' }]
              : (status === 'match' ? [{ axis: 'x', x: 2, y: 0, z: 0, change: 'new', label: 'seam', status: 'match' }] : []),
          };
        });
        return {
          rows,
          metrics: {
            tp: 1, fp: 1, tn: 0, fn: 0, precision: 0.5, recall: 1, f1: 2 / 3,
            excluded: { total: 3, positives: 2, negatives: 1, byReason: { 'no-window': 3 }, byLabel: { seam: 2, solid: 1, void: 0, unknown: 0 } },
            duplicates: 0,
          },
        };
      },
    },
  };
}

const SPEC_OF = (id, over = {}) => Object.freeze({
  id,
  photos: `mem://${id}.photos.json`,
  dir: `mem://${id}-photos`,
  dims: DIMS,
  truth: `mem://${id}.truth.json`,
  nature: 'synthetic-photos',
  truthKind: 'declared-truth',
  note: `注入夹具（不是真实样本）${id}`,
  ...over,
});
const SPECS = [
  SPEC_OF('f-a'),
  SPEC_OF('f-b', { nature: 'real-photos', truthKind: 'reconstructed-reference' }),
];

function runOne({ specs = SPECS, deps = null, modules = null, decision = null, review = null, ...rest } = {}) {
  const made = deps ?? makeDeps();
  const mods = modules ?? realModules();
  return runLocalTruthEval({
    specs, catalog: CATALOG, deps: made.deps ?? made, modules: mods,
    decision: decision ?? makeDecision(), review: review ?? makeReview().mods,
    renderSize: RENDER_SIZE, now: () => '2026-01-01T00:00:00.000Z',
    command: 'node tools/eval-local-truth.mjs --suite', ...rest,
  }).then((report) => ({ report, made }));
}

const sampleOf = (report, sid = 'f-a') => report.samples[sid];
const configOf = (report, key, sid = 'f-a') => sampleOf(report, sid).configurations.find((c) => c.key === key);
const rowOf = (config, id) => config.rows.find((r) => r.id === id);
const PHYSICAL_SPLITS = ['c1', 'c2', 'c5', 'c6'];

// ── A. 与真实 F1 / F2 / F4 的契约 ───────────────────────────────────────────

test('契约（真实 F1）：compareLocalParts 回包被接受，逐件匹配明细与计数都保留', () => {
  const out = compareLocalParts({ replay: makeReplay(BASELINE('f-a')), truth: TRUTH(), catalog: CATALOG, dims: DIMS });
  const parsed = validateLocalPartsResult(out, 'contract/F1');
  assert.deepEqual(parsed.origin, [0, 0, 0], '真实 F1 的 origin 与 dims 同源');
  assert.equal(parsed.rows.length, CANDIDATE_SPECS.length);
  const byId = new Map(parsed.rows.map((r) => [r.id, r]));
  const c2 = byId.get('f-a:c2');
  assert.equal(c2.addedCount, 2);
  assert.equal(c2.addedMatches, 2);
  assert.equal(c2.allAddedExact, true);
  assert.equal(c2.netMatches, 1, '净增 = 新增命中 - 移除命中');
  assert.equal(c2.added.length, 2, '逐件匹配明细必须保留（可追溯零命中）');
  assert.ok(c2.added.every((m) => typeof m.id === 'string' && 'truthId' in m && 'colorMatch' in m));
  const c3 = byId.get('f-a:c3');
  assert.equal(c3.addedMatches, 0);
  assert.equal(c3.allAddedExact, false);
  assert.equal(c3.netMatches, -1);
  assert.equal(c3.added[0].reason, 'placement-or-orientation', '零命中要留下原因');
});

test('契约（真实 F2 + 真实 F4）：labelUnit 是同步函数，逐单位标签 / 排除原因 / 混淆矩阵原样保留', () => {
  const ref = createSeamReference({ truth: TRUTH(), catalog: CATALOG, dims: DIMS });
  const parsed = validateSeamReference(ref, 'contract/F2');
  assert.equal(parsed.labelUnitKind, 'function');
  assert.equal(typeof parsed.labelUnit, 'function', 'labelUnit 必须以函数原样转交 F4');
  assert.deepEqual(parsed.origin, [0, 0, 0]);

  const grid = makeGrid('f-a');
  const entries = [
    {
      id: 'f-a:c1', inspection: {
        reason: 'ok', groups: [{ change: 'new', observations: [{
          unit: { axis: 'x', x: 2, y: 2, z: 0, plane: 3 }, face: 'top', photoId: 'f-a:photo-a',
          dir: DIRS['photo-a'], state: 'strong', why: 'ok', frame: { p0: [2, 2], p1: [3, 2], cross: [0, 1] },
        }] }],
      },
    },
    {
      id: 'f-a:c2', inspection: {
        reason: 'ok', groups: [{ change: 'new', observations: [{
          unit: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 }, face: 'top', photoId: 'f-a:photo-a',
          dir: DIRS['photo-a'], state: 'strong', why: 'ok', frame: { p0: [2, 2], p1: [3, 2], cross: [0, 1] },
        }] }],
      },
    },
    {
      id: 'f-a:c5', inspection: {
        reason: 'ok', groups: [{ change: 'new', observations: [{
          unit: { axis: 'x', x: 3, y: 2, z: 0, plane: 4 }, face: 'top', photoId: 'f-a:photo-a',
          dir: DIRS['photo-a'], state: 'strong', why: 'ok', frame: { p0: [2, 2], p1: [3, 2], cross: [0, 1] },
        }] }],
      },
    },
  ];
  const out = evaluateLocalSeams({ entries, grid, labelUnit: parsed.labelUnit, measureSeamProfile: stubMeasure });
  const parsedOut = validateLocalSeamsResult(out, entries.map((e) => e.id), 'contract/F4');
  const byId = new Map(parsedOut.rows.map((r) => [r.id, r]));
  // 参考几何：x=2 是 3622|3005 之间的真缝、x=0 是同件内部实心、x=3 是参考外侧。
  assert.equal(seamClassOf(byId.get('f-a:c1')), 'match');
  assert.equal(seamClassOf(byId.get('f-a:c2')), 'mismatch-solid');
  assert.equal(seamClassOf(byId.get('f-a:c5')), 'mismatch-void', '参考外侧（void）不算参考实体冲突');
  assert.equal(byId.get('f-a:c1').visibleNew, true);
  assert.deepEqual(byId.get('f-a:c1').units.map((u) => `${u.label}/${u.status}`), ['seam/match']);
  assert.equal(byId.get('f-a:c2').units[0].label, 'solid');
  assert.equal(byId.get('f-a:c5').units[0].label, 'void');
  // 排除原因与混淆矩阵是对象，不能被压成 null。
  assert.equal(typeof parsedOut.metrics.excluded, 'object');
  assert.equal(parsedOut.metrics.excluded.total, out.metrics.excluded.total);
  assert.deepEqual(parsedOut.metrics.excluded.byReason, out.metrics.excluded.byReason);
  assert.equal(parsedOut.metrics.tp, out.metrics.tp);
  assert.equal(parsedOut.metrics.fp, out.metrics.fp);
  assert.ok(parsedOut.metrics.excludedTotal > 0, '参考没覆盖 / 不可测的观测要如实排除');
  assert.ok(parsedOut.metrics.tp >= 1, '非退化投影下真缝应被计数为 tp');
  assert.ok(parsedOut.metrics.fp >= 1, '参考实体冲突在像素层应被计数为 fp');
});

// ── B. 形状与对齐 ───────────────────────────────────────────────────────────

test('报告形状：每样本 7 组配置，rows 前八项取 18-E，parts 为 F1 行、seams 为 F4 行或 null', async () => {
  const { report } = await runOne();
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.deepEqual(report.configKeys, [...CONFIG_KEYS]);
  assert.deepEqual(report.seamStatuses, [...SEAM_STATUSES]);
  assert.deepEqual(report.models, ['f-a', 'f-b']);
  assert.equal(report.traceConfig, TRACE_CONFIG);
  for (const sid of ['f-a', 'f-b']) {
    const s = sampleOf(report, sid);
    assert.equal(s.ok, true, s.error);
    assert.deepEqual(s.configurations.map((c) => c.key), [...CONFIG_KEYS]);
    assert.deepEqual(s.configurations.map((c) => c.kind), ['original', 'fixed', 'fixed', 'fixed', 'recommended', 'recommended', 'recommended']);
    assert.deepEqual(s.configurations.map((c) => c.selectedId), CONFIG_KEYS.map(() => candidateId(sid, 5)));
    assert.deepEqual(s.configurations.map((c) => c.originalSelectedId), CONFIG_KEYS.map(() => candidateId(sid, 1)));
    for (const c of s.configurations) {
      assert.equal(c.rows.length, CANDIDATE_SPECS.length);
      for (const r of c.rows) {
        for (const key of ['id', 'kind', 'physicalValid', 'metrics', 'covered', 'target',
          'eligible', 'reviewEligible', 'parts', 'seams']) {
          assert.ok(key in r, `${c.key}/${r.id} 缺 rows.${key}`);
        }
        assert.ok(METRIC_KEYS.every((k) => typeof r.metrics[k] === 'number'));
        assert.equal(r.parts.id, r.id, 'F1 行按 id 对齐');
        if (r.kind === 'split' && r.physicalValid) assert.equal(r.seams?.id, r.id, `${r.id} 应受 F4 诊断`);
        else assert.equal(r.seams, null, `${r.id} 不是物理可行 split，不得有缝标签`);
      }
      const m = c.seamMetrics;
      assert.ok(m && typeof m.tp === 'number', `${c.key} 缺 seamMetrics`);
      assert.equal(typeof m.excluded, 'object', '排除原因保留成对象');
    }
    assert.equal(s.parts.rows.length, CANDIDATE_SPECS.length);
    assert.equal(s.allCandidates.candidates, CANDIDATE_SPECS.length, '① 全体候选每样本一次');
    assert.equal(s.physicalSplits.count, PHYSICAL_SPLITS.length, '② 物理可行 split 按样本+候选去重');
    assert.equal(s.physicalSplits.basis, TRACE_CONFIG);
    assert.equal(s.crossConfig.rows, PHYSICAL_SPLITS.length * CONFIG_KEYS.length, '③ 跨配置累计只作单列');
    assert.deepEqual(s.parts.origin, [0, 0, 0]);
    assert.deepEqual(s.reference.origin, [0, 0, 0]);
    assert.equal(s.reference.labelUnitKind, 'function');
    assert.ok(!('labelUnit' in s.reference), '函数不进 JSON，只记 labelUnitKind');
  }
});

test('F1 每样本一次、F4 每配置一次且只用该配置的网格与物理可行 split', async () => {
  const { report, made } = await runOne();
  const seamsCalls = [];
  const modules = {
    compareLocalParts, createSeamReference,
    evaluateLocalSeams: (args) => { seamsCalls.push(args); return evaluateLocalSeams({ ...args, measureSeamProfile: stubMeasure }); },
  };
  const second = await runOne({ modules });
  assert.equal(second.report.summary.failed.length, 0);
  assert.equal(seamsCalls.length, SPECS.length * CONFIG_KEYS.length, '每样本每配置一次');

  for (const sid of ['f-a', 'f-b']) {
    const perSample = seamsCalls.filter((a) => String(a.grid.colorViews[0].photoId).startsWith(`${sid}:`));
    assert.equal(perSample.length, CONFIG_KEYS.length);
    for (const call of perSample) {
      assert.deepEqual(call.entries.map((e) => e.id).sort(),
        PHYSICAL_SPLITS.map((n) => candidateId(sid, n.slice(1))).sort(), '只把该配置的物理可行 split 交给 F4');
      assert.equal(typeof call.labelUnit, 'function', 'F4 收到真实 F2 的 labelUnit 函数');
      for (const e of call.entries) assert.equal(e.inspection.reason, 'ok');
      assert.ok(made.grids.includes(call.grid) || second.made.grids.includes(call.grid), '用的是该配置 payload.grid 的同一个引用');
    }
    assert.equal(new Set(perSample.map((a) => a.grid)).size, CONFIG_KEYS.length, '7 个配置的网格互不相同');
  }
  // 配置网格按样本互不混用：样本 A 的网格首两张照片都属于 f-a。
  for (const call of seamsCalls.filter((a) => String(a.grid.colorViews[0].photoId).startsWith('f-a:'))) {
    assert.ok(call.grid.colorViews.slice(0, 2).every((v) => String(v.photoId).startsWith('f-a:')));
  }
  assert.equal(report.summary.configurations, SPECS.length * CONFIG_KEYS.length);
});

test('标签只做事后诊断：F 调用整体晚于七次选择与统一评分，且不流入任何筛选器', async () => {
  const { made } = await runOne();
  const selects = made.log.filter((e) => e.ev === 'select');
  const scores = made.log.filter((e) => e.ev === 'score');
  assert.equal(selects.length, SPECS.length * CONFIG_KEYS.length);
  assert.equal(scores.length, SPECS.length);
  // 每个样本：7 次选择在前，统一评分在后。
  for (const sid of ['f-a', 'f-b']) {
    const idx = (pred) => made.log.map((e, i) => (pred(e) ? i : -1)).filter((i) => i >= 0);
    const sel = idx((e) => e.ev === 'select' && e.sid === sid);
    const sc = idx((e) => e.ev === 'score' && e.sid === sid);
    assert.equal(sel.length, CONFIG_KEYS.length);
    assert.ok(Math.max(...sel) < Math.min(...sc), '七次选择全部完成后才统一评分');
  }
  // 记录层不把标签 / 真值塞进选择入参。
  for (const payload of made.payloads) {
    assert.deepEqual(Object.keys(payload).sort(),
      ['catalog', 'grid', 'inspectCandidateSeams', 'measureSeamProfile', 'replay']);
  }
});

test('原有选择原样返回：originalSelectedId 就是 B3 的返回值，E 不改写它', async () => {
  const { report } = await runOne();
  for (const sid of ['f-a', 'f-b']) {
    for (const c of sampleOf(report, sid).configurations) {
      assert.equal(c.originalSelectedId, candidateId(sid, 1));
      assert.equal(c.selectedId, candidateId(sid, 5), 'E 复核放行 c5 并选中它');
      assert.equal(rowOf(c, candidateId(sid, 1)).eligible, true);
      assert.equal(rowOf(c, candidateId(sid, 1)).reviewEligible, false);
      assert.equal(rowOf(c, candidateId(sid, 5)).reviewEligible, true);
      assert.equal(rowOf(c, candidateId(sid, 2)).reviewEligible, false, 'c2 被 E2 硬否决');
    }
  }
});

// ── 汇总分母、去重与 unknown / void 口径 ─────────────────────────────────────

test('分档口径：① 全体候选 ② 物理可行 split 去重 ③ 跨配置累计，三者分开计数', async () => {
  const { report } = await runOne();
  const summary = report.summary;
  assert.equal(summary.modelCount, 2);
  assert.equal(summary.samples, 2);
  assert.equal(summary.configurations, 2 * CONFIG_KEYS.length);
  assert.deepEqual(summary.failed, []);

  // ① 全体候选：每样本一次，与配置无关。夹具里每样本 6 条：c1/c2/c4/c5/c6 全匹配，c3 不全匹配。
  assert.equal(summary.candidates.total, 2 * CANDIDATE_SPECS.length);
  assert.equal(summary.candidates.parts.allAddedExact, 2 * 5);
  assert.equal(summary.candidates.parts.notAllAddedExact, 2 * 1);
  assert.equal(summary.candidates.parts.netPositive, 2 * 2, 'c2 净增 +1、c4 净增 +1');
  assert.equal(summary.candidates.parts.netNegative, 2 * 1, 'c3 净增 -1');
  assert.equal(summary.candidates.parts.netZero, 2 * 3);

  // ② 物理可行 split：按样本 + 候选去重（每样本 4 条），缝标签取推荐三张。
  assert.equal(summary.physicalSplits.total, 2 * PHYSICAL_SPLITS.length);
  assert.equal(summary.physicalSplits.basis, TRACE_CONFIG);
  assert.equal(summary.physicalSplits.parts.allAddedExact, summary.physicalSplits.total);
  assert.equal(summary.physicalSplits.parts.netPositive, 2, '只有 c2 净增 +1（c4 不是 split）');
  assert.equal(summary.physicalSplits.classes.match, 2);
  assert.equal(summary.physicalSplits.classes['mismatch-solid'], 2);
  assert.equal(summary.physicalSplits.classes['mismatch-void'], 2);
  assert.equal(summary.physicalSplits.classes.none, 2);
  assert.equal(summary.physicalSplits.contradiction, 2);
  assert.equal(summary.physicalSplits.voidMismatch, 2);
  assert.equal(summary.physicalSplits.unknownSeam, 2);
  // 交叉表的行必须完全落在这一批 8 条上。
  const crossTotal = ['allAddedExact', 'notAllAddedExact'].reduce((n, state) => (
    n + Object.values(summary.physicalSplits.cross[state]).reduce((x, y) => x + y, 0)
  ), 0);
  assert.equal(crossTotal, summary.physicalSplits.total, '交叉表分母就是去重子集');
  assert.equal(summary.physicalSplits.cross.allAddedExact.match, 2, '全匹配且缝一致是真子集');
  assert.equal(summary.physicalSplits.cross.allAddedExact['mismatch-solid'], 2);

  // ③ 跨配置累计：7 配置各算一次，只作单列记录。
  assert.equal(summary.crossConfig.rows, 2 * PHYSICAL_SPLITS.length * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.seam.match, 2 * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.seam.mismatch, 2 * CONFIG_KEYS.length * 2);
  assert.equal(summary.crossConfig.seam.none, 2 * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.contradiction, 2 * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.voidMismatch, 2 * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.unknownSeam, 2 * CONFIG_KEYS.length);

  // 切片（原始 0 张 / 推荐三张）各自统计，标清配置数与排除数。
  assert.equal(summary.slices.original.configs, 2);
  assert.equal(summary.slices.original.rows, 2 * PHYSICAL_SPLITS.length);
  assert.equal(summary.slices.original.metrics.tp, 2);
  assert.equal(summary.slices.original.metrics.fp, 2);
  assert.equal(summary.slices[TRACE_CONFIG].configs, 2, '每样本只有 1 个推荐三张配置');
  assert.equal(summary.slices[TRACE_CONFIG].metrics.tp, 2);
  assert.ok(summary.slices[TRACE_CONFIG].metrics.excluded > 0);

  assert.equal(summary.perConfig.length, 2 * CONFIG_KEYS.length, '21 组 = 样本 × 7 组');
  assert.equal(summary.perConfig[0].gridKey.split(',').length, 2, '0 张配置只有原视角');
  assert.equal(summary.perConfig[1].gridKey.split(',').length, 3, '固定 1 张多一机位');
  // E 选中的 c5 只有 void：记「参考缺实体」，不算「全匹配件仍冲突」。
  assert.deepEqual(summary.selectedVerdicts, { match: 0, contradiction: 0, void: 14, unknown: 0, none: 0 });
  assert.equal(summary.origins.mismatched, 0);
  assert.deepEqual(summary.origins.rows.map((r) => r.labelUnitKind), ['function', 'function']);
});

test('unknown / none / void 都不计算法错误：不记参考实体冲突、不算错、也不让样本失败', async () => {
  const unknown = stubModules({ statusOf: () => 'unknown' });
  const a = await runOne({ modules: unknown.modules });
  assert.deepEqual(a.report.summary.failed, [], 'unknown 不得让样本失败');
  const as = a.report.summary;
  assert.equal(as.physicalSplits.classes.unknown, 2 * PHYSICAL_SPLITS.length);
  assert.equal(as.crossConfig.classes.unknown, 2 * PHYSICAL_SPLITS.length * CONFIG_KEYS.length);
  assert.equal(as.physicalSplits.contradiction, 0, 'unknown 不是参考实体冲突');
  assert.equal(as.physicalSplits.classes['mismatch-solid'], 0);
  assert.equal(as.physicalSplits.voidMismatch, 0);
  assert.equal(as.crossConfig.contradiction, 0);
  assert.equal(as.selectedVerdicts.unknown, 14);
  assert.equal(as.slices[TRACE_CONFIG].classes.unknown, 2 * PHYSICAL_SPLITS.length);
  const md = formatLocalTruthMarkdown(a.report);
  assert.ok(md.includes('未知'));
  assert.ok(!/NaN|Infinity/.test(md));

  const voidOnly = stubModules({ mismatchLabel: 'void' });
  const b = await runOne({ modules: voidOnly.modules });
  const bs = b.report.summary;
  assert.equal(bs.failed.length, 0);
  assert.equal(bs.physicalSplits.classes['mismatch-void'], bs.physicalSplits.seam.mismatch, '全是 void 时记为参考缺实体');
  assert.equal(bs.physicalSplits.contradiction, 0, 'void 不算参考实体冲突');
  assert.equal(bs.crossConfig.contradiction, 0);
});

test('结构去重：按「样本 + 候选」计，不把照片序列当去重键', async () => {
  const { report } = await runOne();
  const stub = stubModules();
  const baseConfigs = sampleOf(report).configurations;
  const grid = makeGrid('f-a');
  const bucket = {
    sampleId: 'f-a',
    spec: SPECS[0],
    truth: TRUTH(),
    replay: makeReplay(BASELINE('f-a')),
    catalog: CATALOG,
    configs: CONFIG_KEYS.map((key) => ({
      key, grid, gridKey: 'f-a:photo-a,f-a:photo-b', rows: null, selectedId: null,
      inspect: () => ({
        reason: 'ok', groups: [{ change: 'new', observations: [{
          unit: { axis: 'x', x: 0, y: 2, z: 0, plane: 1 }, face: 'top', photoId: 'f-a:photo-a',
          dir: DIRS['photo-a'], state: 'strong', why: 'ok', frame: { p0: [2, 2], p1: [3, 2], cross: [0, 1] },
        }] }],
      }),
    })),
  };
  const sample = {
    id: 'f-a',
    configurations: CONFIG_KEYS.map((key, i) => ({
      ...baseConfigs[i], key, originalSelectedId: null, selectedId: null,
    })),
  };
  const diagnosed = diagnoseSampleTruth({ sample, bucket, spec: SPECS[0], modules: stub.modules });
  // 7 个配置共享同一网格：跨配置累计 4 × 7 行，但结构去重仍是每候选一次（4 条）。
  assert.equal(diagnosed.physicalSplits.count, PHYSICAL_SPLITS.length);
  assert.equal(diagnosed.crossConfig.rows, PHYSICAL_SPLITS.length * CONFIG_KEYS.length);
  assert.equal(diagnosed.physicalSplits.basis, TRACE_CONFIG);
  assert.equal(diagnosed.crossConfig.rows - diagnosed.physicalSplits.count, 24, '重复部分只作单列记录');
});

// ── 严格对齐与失败路径 ──────────────────────────────────────────────────────

function stubWith(over = {}) {
  const base = stubModules();
  return { ...base.modules, ...over };
}

test('id 未对齐：F1 少一条候选行 → 该样本失败、另一样本不受影响、汇总计入失败', async () => {
  const real = realModules();
  const modules = {
    ...real,
    compareLocalParts: (args) => {
      const out = real.compareLocalParts(args);
      const sid = String(args.replay.baseline.parts[0].id).split(':')[0];
      return sid === 'f-a' ? { ...out, rows: out.rows.filter((r) => !r.id.endsWith(':c3')) } : out;
    },
  };
  const { report } = await runOne({ modules });
  const bad = sampleOf(report);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /没有 F1 局部零件行/);
  assert.deepEqual(bad.configurations, []);
  assert.equal(sampleOf(report, 'f-b').ok, true);
  assert.deepEqual(report.summary.failed, ['f-a']);
  assert.equal(report.summary.scored, 1);
  assert.equal(report.summary.configurations, CONFIG_KEYS.length, '失败样本不计配置');
});

test('id 未对齐 / 状态越界 / origin 不一致 / labelUnit 不是函数 都让样本失败', async () => {
  const extra = stubWith({
    evaluateLocalSeams: (args) => ({
      rows: [...args.entries.map((e) => ({ id: e.id, newStatus: 'match', goneStatus: 'none', changeStatus: 'match', visibleNew: true, units: [] })),
        { id: 'ghost', newStatus: 'match', goneStatus: 'none', changeStatus: 'match', visibleNew: true, units: [] }],
      metrics: { tp: 1, fp: 0, tn: 0, fn: 0, precision: 1, recall: 1, f1: 1, excluded: { total: 0 } },
    }),
  });
  const a = await runOne({ modules: extra });
  assert.equal(sampleOf(a.report).ok, false);
  assert.match(sampleOf(a.report).error, /未传入的候选 ghost/);

  const missing = stubWith({
    evaluateLocalSeams: (args) => ({
      rows: args.entries.slice(0, 1).map((e) => ({ id: e.id, newStatus: 'match', goneStatus: 'none', changeStatus: 'match', visibleNew: true, units: [] })),
      metrics: { tp: 1, fp: 0, tn: 0, fn: 0, precision: 1, recall: 1, f1: 1, excluded: { total: 0 } },
    }),
  });
  const b = await runOne({ modules: missing });
  assert.equal(sampleOf(b.report).ok, false);
  assert.match(sampleOf(b.report).error, /缺少候选 .* 的缝标签行/);

  const badStatus = stubWith({
    evaluateLocalSeams: (args) => ({
      rows: args.entries.map((e) => ({ id: e.id, newStatus: 'match', goneStatus: 'none', changeStatus: 'maybe', visibleNew: true, units: [] })),
      metrics: { tp: 0, fp: 0, tn: 0, fn: 0, precision: null, recall: null, f1: null, excluded: { total: 0 } },
    }),
  });
  const c = await runOne({ modules: badStatus });
  assert.equal(sampleOf(c.report).ok, false);
  assert.match(sampleOf(c.report).error, /不是 match\/mismatch\/unknown\/none/);

  const badUnit = stubWith({
    createSeamReference: () => ({ origin: [0, 0, 0], labelUnit: 1.5 }),
  });
  const d = await runOne({ modules: badUnit });
  assert.equal(sampleOf(d.report).ok, false);
  assert.match(sampleOf(d.report).error, /labelUnit 必须是同步函数/);

  const originMismatch = stubWith({
    createSeamReference: () => ({
      origin: [0, 0, 1], labelUnit: () => ({ label: 'seam', reason: 'stub', visibleIn: [], segments: [] }),
    }),
  });
  const e = await runOne({ modules: originMismatch });
  assert.equal(sampleOf(e.report).ok, false);
  assert.match(sampleOf(e.report).error, /origin/);

  const noRows = stubWith({ compareLocalParts: () => ({ origin: [0, 0, 0], rows: null }) });
  const f = await runOne({ modules: noRows });
  assert.equal(sampleOf(f.report).ok, false);
  assert.match(sampleOf(f.report).error, /rows 不是数组/);
});

test('inspection 回包无效同样让样本失败（不静默当作 unknown）', async () => {
  const made = makeDeps();
  made.deps.inspectCandidateSeams = () => ({ reason: 'ok' });
  const { report } = await runOne({ deps: made });
  assert.equal(sampleOf(report).ok, false);
  assert.match(sampleOf(report).error, /回包无效/);
  assert.deepEqual(report.summary.failed, ['f-a', 'f-b']);
});

test('F4 报出的入口级异常如实列出（异常折成 unknown，不当作通过）', async () => {
  const real = realModules();
  const modules = {
    ...real,
    evaluateLocalSeams: (args) => {
      const out = real.evaluateLocalSeams(args);
      return {
        ...out,
        rows: out.rows.map((r) => (r.id.endsWith(':c6') ? { ...r, anomaly: 'invalid-observation' } : r)),
      };
    },
  };
  const { report } = await runOne({ modules });
  const c = configOf(report, 'recommended-3');
  const c6 = c.localSummary.anomalies.find((a) => a.id.endsWith(':c6'));
  assert.equal(c6?.anomaly, 'invalid-observation');
  const md = formatLocalTruthMarkdown(report);
  assert.match(md, /entry|F4 入口级异常|invalid-observation/);
});

test('校验函数：F1 / F2 / F4 的契约逐项核对（含 Promise、重复 id、excluded 缺 total）', () => {
  assert.throws(() => validateLocalPartsResult({ origin: [0, 0], rows: [] }, 'x'), /origin/);
  assert.throws(() => validateLocalPartsResult(Promise.resolve({}), 'x'), /Promise/);
  const okPart = { id: 'a', addedCount: 1, removedCount: 1, addedMatches: 1, removedMatches: 1, netMatches: 0, allAddedExact: true };
  assert.throws(() => validateLocalPartsResult({ origin: [0, 0, 0], rows: [{ id: 'a' }] }, 'x'), /addedCount|netMatches/);
  assert.throws(() => validateLocalPartsResult({ origin: [0, 0, 0], rows: [okPart, okPart] }, 'x'), /重复 id/);
  assert.equal(validateLocalPartsResult({ origin: [0, 0, 0], rows: [okPart] }, 'x').rows.length, 1);

  assert.throws(() => validateSeamReference({ origin: [0, 0, 0], labelUnit: 'stud' }, 'x'), /labelUnit 必须是同步函数/);
  const fnRef = validateSeamReference({ origin: [1, 2, 3], labelUnit: () => ({}) }, 'x');
  assert.equal(fnRef.labelUnitKind, 'function');
  assert.deepEqual(fnRef.origin, [1, 2, 3]);

  const entryRow = { id: 'a', newStatus: 'match', goneStatus: 'none', changeStatus: 'unknown', visibleNew: false, units: [] };
  const metrics = { tp: 1, fp: 0, tn: 1, fn: 0, precision: 1, recall: 1, f1: 1, excluded: { total: 2, byReason: { 'no-window': 2 } } };
  assert.throws(() => validateLocalSeamsResult({ rows: [entryRow], metrics }, ['a', 'b'], 'x'), /缺少候选 b/);
  assert.throws(() => validateLocalSeamsResult({ rows: [entryRow], metrics }, ['b'], 'x'), /未传入的候选 a/);
  assert.throws(() => validateLocalSeamsResult({ rows: [{ ...entryRow, visibleNew: 1 }], metrics }, ['a'], 'x'), /visibleNew/);
  assert.throws(() => validateLocalSeamsResult({ rows: [{ ...entryRow, units: 'x' }], metrics }, ['a'], 'x'), /units/);
  assert.throws(() => validateLocalSeamsResult({ rows: [entryRow], metrics: { ...metrics, excluded: { byReason: {} } } }, ['a'], 'x'), /excluded/);
  const parsed = validateLocalSeamsResult({ rows: [entryRow], metrics }, ['a'], 'x');
  assert.equal(parsed.metrics.excludedTotal, 2);
  assert.deepEqual(parsed.metrics.excluded.byReason, { 'no-window': 2 });
});

test('loadLocalTruthModules：函数内动态 import 三模块；任一缺失报 MODULE_MISSING', async () => {
  const dir = fs.mkdtempSync(path.join(TMP, 'mods-'));
  await assert.rejects(() => loadLocalTruthModules({ dir }), (err) => err.code === 'MODULE_MISSING');
  const bodies = F_MODULES.map(({ file, export: name }) => [
    file, `export function ${name}() { return { origin: [0, 0, 0], rows: [], labelUnit: () => ({}) }; }`,
  ]);
  for (const [file, body] of bodies.slice(0, 2)) fs.writeFileSync(path.join(dir, file), `${body}\n`);
  await assert.rejects(() => loadLocalTruthModules({ dir }), /local-seam-metrics\.mjs/);
  for (const [file, body] of bodies) fs.writeFileSync(path.join(dir, file), `${body}\n`);
  const mods = await loadLocalTruthModules({ dir });
  assert.deepEqual(Object.keys(mods).sort(), ['compareLocalParts', 'createSeamReference', 'evaluateLocalSeams']);
  assert.equal(F_MODULES.length, 3);
});

test('空集与未知模型必须显式失败', async () => {
  await assert.rejects(() => runLocalTruthEval({ models: [] }), /空集/);
  await assert.rejects(
    () => runLocalTruthEval({ specs: [], deps: makeDeps().deps, modules: realModules() }),
    /空集/,
  );
  await assert.rejects(
    () => runLocalTruthEval({ models: ['nope'], deps: makeDeps().deps, modules: realModules() }),
    /未知模型/,
  );
});

// ── Markdown / 落盘 / CLI ───────────────────────────────────────────────────

test('Markdown：逐样本分开、覆盖∩目标、局部/缝交叉、21 组去重指标与三档口径', async () => {
  const { report } = await runOne();
  const md = formatLocalTruthMarkdown(report);
  for (const token of ['## 样本 `f-a`', '## 样本 `f-b`', '覆盖 ∩ 目标', '旧B3 eligible', 'E 新放行',
    'E 最终选中', '局部零件全匹配', '净增', '单位标签', '参考实体冲突', '参考缺实体',
    '交叉表', '跨配置缝观测指标', '选中候选的局部正确性', 'F1 origin', 'labelUnit',
    '合成控制', '重建参考', '不把全局涨分等同于真值正确', '失败样本']) {
    assert.ok(md.includes(token), `Markdown 缺 ${token}`);
  }
  // 每样本 7 行配置（首列是样本 id）。
  const groupRows = (sid) => md.split('\n').filter((line) => line.startsWith(`| \`${sid}\` | \``));
  assert.equal(groupRows('f-a').length, 7, '21 组表里的 7 个配置行');
  assert.equal(groupRows('f-b').length, 7);
  // 七配置表按配置键开头，每样本 7 行；选中者表也是 7 行。
  const configRows = md.split('\n').filter((line) => /^\| \`(original|fixed-[123]|recommended-[123])\` \|/.test(line));
  assert.equal(configRows.length, 2 * 7 * 2, '配置表 + 选中者表各 7 行 × 2 样本');
  assert.match(md, /\| \*\*原始（0 张）小计\*\*（2 个配置） \|/);
  assert.match(md, /\| \*\*推荐三张小计\*\*（2 个配置） \|/);
  assert.ok(!/NaN|Infinity/.test(md));
  const stdout = formatStdoutSummary(report);
  assert.match(stdout, /Phase 18-F3/);
  assert.match(stdout, /③ 跨配置累计 56 行/);
  assert.match(stdout, /参考实体冲突 14（其中全匹配件仍冲突 14）/);
});

test('显示口径：参考实体冲突全数 ≠ 全匹配件仍冲突子集，且不与 void / 未知混说', async () => {
  // 让所有物理可行 split 都「不全匹配」：参考实体冲突仍存在，但 contradiction 子集为 0。
  const base = stubModules();
  const modules = {
    ...base.modules,
    compareLocalParts: (args) => {
      const out = base.modules.compareLocalParts(args);
      return { ...out, rows: out.rows.map((r) => ({ ...r, allAddedExact: false })) };
    },
  };
  const { report } = await runOne({ modules });
  const summary = report.summary;
  const solid = summary.physicalSplits.classes['mismatch-solid'];
  assert.equal(solid, 3 * SPECS.length, '每样本 3 条参考实体冲突（c2/c5/c6）');
  assert.equal(summary.physicalSplits.contradiction, 0, '零件不全匹配 → 不在「全匹配件仍冲突」子集里');
  assert.equal(summary.crossConfig.classes['mismatch-solid'], solid * CONFIG_KEYS.length);
  assert.equal(summary.crossConfig.contradiction, 0);

  const md = formatLocalTruthMarkdown(report);
  // 两个数分开出现，且交叉表把「全匹配 = 0」与总数并列。
  // 每样本 3 条参考实体冲突，全匹配件仍冲突为 0：两个数都要在自己的位置出现。
  const perSample = solid / SPECS.length;
  assert.ok(md.includes(`参考实体冲突 ${perSample}（其中全匹配件仍冲突 0）`), '样本行必须分列两个数');
  assert.ok(md.includes('| 全匹配 | 0 | 0 |'), '交叉表：全匹配行为 0 条，冲突数也为 0');
  assert.match(md, /\| ② 物理可行 split（去重） \| 参考实体冲突[^|]*\| \d+ \|/);
  assert.match(md, /\| ② 物理可行 split（去重） \| 其中「全匹配件仍冲突」[^|]*\| 0 \|/);
  assert.match(md, /\| ③ 跨配置累计 \| 参考实体冲突 \/ 其中「全匹配件仍冲突」 \| \d+ \/ 0 \|/);
  assert.ok(md.includes(`全部「参考实体冲突」共 ${solid} 条，其中不全匹配的 ${solid} 条不在 contradiction 子集里`));
  assert.ok(md.includes('参考缺实体'), 'void 要写成「参考缺实体」');
  assert.ok(!/void 是参考没(有)?结论|void.*没给结论/.test(md), 'void 不能说成「参考没结论」');
  assert.ok(md.includes('只含可判定窗口') || md.includes('只统计可判定窗口'), '要说明像素指标只覆盖可判定窗口');
  assert.ok(md.includes('不进召回分母'));
  // 不再把普通参考实体冲突叫「矛盾」。
  assert.ok(!md.includes('矛盾（实心反证）'));

  const stdout = formatStdoutSummary(report);
  assert.match(stdout, new RegExp(`参考实体冲突 ${solid}（其中全匹配件仍冲突 0）`));
  assert.match(stdout, /参考缺实体/);
  assert.match(stdout, /排除项不进召回分母/);
  assert.ok(!/矛盾/.test(stdout), 'CLI 不再用「矛盾」指代参考实体冲突');
});

test('显示口径（真实报告 JSON，只读）：140 条参考实体冲突与 0 条全匹配件仍冲突分开出现', async (t) => {
  // 协调者的三样本机读报告（只读，不重跑、不覆盖）；未生成时跳过本用例。
  const realPath = path.join(ROOT, 'out', 'phase18f', 'report.json');
  if (!fs.existsSync(realPath)) {
    t.skip('out/phase18f/report.json 尚未生成，跳过真实报告显示口径用例');
    return;
  }
  const real = JSON.parse(fs.readFileSync(realPath, 'utf8'));
  assert.equal(real.schema, REPORT_SCHEMA);
  const summary = real.summary;
  const solid = summary.physicalSplits.classes['mismatch-solid'];
  const contradict = summary.physicalSplits.contradiction;
  const md = formatLocalTruthMarkdown(real);
  const stdout = formatStdoutSummary(real);
  // 两个数必须分别出现，且不能互相顶替。
  assert.ok(md.includes(`| ② 物理可行 split（去重） | 参考实体冲突（mismatch-solid：拟新增缝落在连续实体内 / 移除参考真缝） | ${solid} |`),
    `② 行应显示参考实体冲突 ${solid}`);
  assert.ok(md.includes(`| ② 物理可行 split（去重） | 其中「全匹配件仍冲突」（allAddedExact 且 mismatch-solid 的子集） | ${contradict} |`),
    `② 行应单列全匹配件仍冲突 ${contradict}`);
  assert.ok(stdout.includes(`参考实体冲突 ${solid}（其中全匹配件仍冲突 ${contradict}）`));
  // 不再用「矛盾」指代普通参考实体冲突。
  assert.ok(!md.includes('矛盾'), 'Markdown 不再用「矛盾」指代参考实体冲突');
  assert.ok(!/矛盾/.test(stdout));
  // void 写成参考缺实体，且总表把 void 与 unknown 分开。
  assert.ok(md.includes(`| ② 物理可行 split（去重） | 参考缺实体（void）/ 参考不足或未受测（unknown + none） | ${summary.physicalSplits.voidMismatch} / ${summary.physicalSplits.unknownSeam} |`));
  // 像素指标口径：排除项不进召回分母。
  assert.ok(/只含可判定窗口|只统计可判定窗口/.test(md));
  assert.ok(stdout.includes('排除项不进召回分母'));
  assert.ok(!/NaN|Infinity/.test(md));
});
test('分母为 0 时写「不适用」，不硬编码比例', async () => {
  // 所有候选指标都等于基线 → 覆盖∩目标 为空 → 分母 0。
  const made = makeDeps();
  const flat = { ...BASE_METRICS };
  made.deps.scoreReplay = ({ replay }) => ({
    ok: true, baseline: { ...flat }, selected: { ...flat }, bestCandidate: null, bestPhysical: null,
    counts: { total: CANDIDATE_SPECS.length, supported: 0, valid: 4, improved: 0, validImproved: 0, missed: 0 },
    rejections: { 'unseen-seam': CANDIDATE_SPECS.length },
    candidates: replay.candidates.map((c) => ({
      id: c.id, kind: c.kind, removedIds: c.removedIds, addedIds: c.addedIds,
      evidence: c.evidence, physical: c.physical, metrics: { ...flat },
      improved: false, validImproved: false, missed: false,
    })),
    connectionImprovedValid: 0, bothMetricsImproved: 0, bothMetricsImprovedValid: 0,
  });
  const { report } = await runOne({ deps: made });
  assert.equal(report.samples['f-a'].targets.count, 0);
  const md = formatLocalTruthMarkdown(report);
  assert.ok(md.includes('分母为 0，不适用'));
  assert.ok(!/NaN|Infinity/.test(md));
});

test('失败样本在 Markdown 里如实列出，不美化', async () => {
  const stale = stubWith({
    createSeamReference: () => ({
      origin: [0, 0, 1], labelUnit: () => ({ label: 'seam', reason: 'stub', visibleIn: [], segments: [] }),
    }),
  });
  const { report } = await runOne({ modules: stale });
  const md = formatLocalTruthMarkdown(report);
  assert.match(md, /## 样本 `f-a`\n\n- \*\*失败\*\*：/);
  assert.match(md, /## 失败样本\n\n- `f-a`：/);
});

test('writeReportFiles 只写显式指定的 JSON / Markdown（无 BOM，不含模型/像素/真值/函数）', async () => {
  const { report } = await runOne();
  const json = path.join(TMP, 'report.json');
  const md = path.join(TMP, 'report.md');
  assert.deepEqual(writeReportFiles(report, { json, md }), [json, md]);
  const raw = fs.readFileSync(json);
  assert.notEqual(raw[0], 0xef, '不得写 BOM');
  const parsed = JSON.parse(raw.toString('utf8'));
  assert.equal(parsed.schema, REPORT_SCHEMA);
  assert.equal(parsed.samples['f-a'].configurations.length, CONFIG_KEYS.length);
  const c2row = parsed.samples['f-a'].configurations[0].rows.find((r) => r.id === 'f-a:c2');
  assert.equal(c2row.parts.netMatches, 1);
  assert.equal(c2row.parts.added.length, 2, 'JSON 里保留 F1 逐件匹配明细');
  assert.ok(Array.isArray(c2row.seams.units), 'JSON 里保留逐单位标签');
  assert.equal(typeof c2row.seams.units[0].label, 'string');
  const text = JSON.stringify(parsed);
  assert.ok(!/"parts":\s*\[/.test(text), '不得夹带完整零件数组（parts 只能是诊断对象）');
  assert.ok(!/"part":\s*"/.test(text), '不得夹带零件定义/完整模型');
  assert.equal(parsed.samples['f-a'].allCandidates.candidates, CANDIDATE_SPECS.length);
  assert.ok(!/colorImg|mask|"truth":\{|"grid":\{/.test(text), '不得夹带像素 / 真值 / 网格');
  assert.ok(!fs.existsSync(path.join(TMP, 'never.json')));
  assert.equal(summarizeLocalTruth(parsed).candidates.total, 2 * CANDIDATE_SPECS.length);
  assert.deepEqual(parsed.limits, [...F_LIMITS]);
});

test('CLI：--help 退出 0 且与 USAGE 一致；缺 --suite 与未知模型退出 2 且不落盘', () => {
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
  assert.ok(F_LIMITS.some((x) => x.includes('unknown')));
});
