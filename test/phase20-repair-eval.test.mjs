// Phase 20-E：离线渐进修复（多步）vs Phase 19 默认多层级生成的对照 CLI 夹具测试。
//
// 全部夹具都是本文件注入的合成控制：模型 / 网格 / 真值 / 提案源 / 打分器都在进程内构造，零真值文件、
// 零照片文件、零 out 读取。因此这里验证的是「编排、顺序、失败口径与统计」，不是准确率，也不构成
// 任何照片证据质量的声明。多步修复与选择一律用**真实**的 runProgressiveRepair / compareLocalParts /
// evaluateAgainstGroundTruth，只有 Phase 19 生成/选择用最小替身（它们的正确性由 19 的测试覆盖）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { partBoxes } from '../src/core/collision/boxes.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { runProgressiveRepair } from '../tools/progressive-repair.mjs';
import { compareLocalParts } from '../tools/local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import {
  runProgressiveRepairEval, validateProgressiveStructure, summarize,
  formatProgressiveMarkdown, formatStdoutSummary, writeReportFiles,
} from '../tools/eval-progressive-repair.mjs';
import { CATALOG } from './helpers/structure-fixture.mjs';

const AUDIT = { seamAudit: true, motionAudit: true };
const DIMS = { xStuds: 6, yPlates: 12, zStuds: 3 };
/** 合成视角：front/back 共线（|cos|=1），side 与两者正交。证据项必须是**精确 photoId**。 */
const VIEWS = [['front', [0, 0, 1]], ['side', [1, 0, 0]], ['back', [0, 0, -1]]];
const INDEX = buildMultilayerIndex(CATALOG);

const P = (id, part, color, at, rot = 0, step = 1) => ({
  id, part, color, at: [...at], rot, step, status: 'inferred',
});
/** 一堵 1×4 砖 + 压缝 1×2 砖的最小基线：单连通、零错误、无结构审计码。 */
const baselineModel = () => ({
  format: 'brickbuild',
  parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [1, 3, 0])],
});
const withPart = (model, part) => ({ ...model, parts: [...model.parts, part] });

function makeGrid(model, dims = DIMS) {
  const grid = new VoxelGrid(dims);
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
    value: VIEWS.map(([photoId, dir]) => ({ photoId, cam: { dir } })),
    writable: true, configurable: true, enumerable: false,
  });
  return grid;
}

/** 真值实体包围盒（格/片）：`compareLocalParts` 要求 dims 与 truth 完全相符。 */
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

const specOf = (truth) => ({
  id: 'fixture',
  photos: 'fixture.photos.json',
  dir: 'fixture-photos',
  dims: dimsOfTruth(truth),
  truth: 'fixture.truth.json',
  nature: 'synthetic-photos',
  truthKind: 'declared-truth',
  note: '进程内合成控制（零真值 / 零照片文件）',
});

/** 合成打分器：默认一律『支持』，证据是两条精确 photoId（非共线）。 */
const scorerWith = (evidence = ['front', 'side'], score = 0.8) => () => ({
  supported: true, score, reason: 'synthetic-pixels', evidence,
});
const emptyProposals = () => [];

const add = (part, at, color = 4, step = 2) => ({
  kind: 'add', removedIds: [], addedParts: [{ part, color, at: [...at], rot: 0, step, status: 'inferred' }],
});
const remove = (id) => ({ kind: 'remove', removedIds: [id] });

/** 一条最小 Phase 19 候选（结构对齐真实现），用于替身生成。 */
function armCandidate(base, { id, removedIds = [], addedParts = [], physical }) {
  const removed = new Set(removedIds);
  const rest = base.parts.filter((p) => !removed.has(p.id)).map((p) => ({ ...p, at: [...p.at] }));
  const added = addedParts.map((a, i) => ({
    id: `${id}-n${i + 1}`, part: a.part, color: a.color, at: [...a.at], rot: a.rot ?? 0, step: a.step ?? 1, status: 'inferred',
  }));
  return {
    id,
    kind: 'multilayer',
    model: { ...base, parts: [...rest, ...added] },
    removedIds: [...removed],
    addedIds: added.map((a) => a.id),
    physical: physical ?? { valid: true, reasons: [] },
    crossLayer: false,
  };
}

/** 构造一整套注入依赖。`log` 记录调用顺序，`truthSeen` 捕获是否把参考传给了算法。 */
function fixture({
  model = baselineModel(), truth, shape = emptyProposals, variant = emptyProposals,
  scorer = scorerWith(), oldCandidates = [], oldSelected, progressive = runProgressiveRepair,
  visualHull = null, log = [],
} = {}) {
  const base = model;
  const grid = makeGrid(base);
  const seenTruth = false;
  const deps = {
    diagnoseSample: async () => {
      log.push('diagnose');
      return {
        visualHull: visualHull ?? {
          enabled: true, degraded: false, model: base, grid, voxelCount: 1,
          dimsSource: 'declared', strategyUsed: 'fixture',
        },
      };
    },
    readTruth: () => { log.push('readTruth'); return truth; },
    compareLocalParts,
    evaluateAgainstGroundTruth,
    buildMultilayerIndex,
    generateMultilayerCandidates: () => {
      log.push('generate');
      const candidates = typeof oldCandidates === 'function' ? oldCandidates(base) : oldCandidates;
      return { candidates, stats: {} };
    },
    selectMultilayer: ({ candidates }) => {
      log.push('select');
      const rows = candidates.map((c) => ({
        id: c.id,
        eligible: c.physical.valid === true,
        score: c.physical.valid === true ? 0.9 : 0,
        reason: c.physical.valid === true ? 'synthetic-eligible' : 'synthetic-invalid',
        crossLayer: false,
        evidence: {},
      }));
      const chosen = oldSelected !== undefined ? oldSelected : (rows.find((r) => r.eligible)?.id ?? null);
      return { selectedId: chosen, rows };
    },
    runProgressiveRepair: (args) => { log.push('progressive'); return progressive(args); },
    proposeShapeRepairs: (args) => { log.push('proposeShape'); return shape(args); },
    proposeVariantRepairs: (args) => { log.push('proposeVariant'); return variant(args); },
    scoreShapeRepair: (args) => { log.push('score'); return scorer(args); },
  };
  return { deps, base, grid, truth, log, seenTruth };
}

async function evalFixture(opts) {
  const f = fixture(opts);
  const spec = specOf(f.truth);
  const report = await runProgressiveRepairEval({ specs: [spec], catalog: CATALOG, deps: f.deps });
  return { ...f, report, sample: report.samples[spec.id] };
}

/** 参考模型绝不能被传给任何算法：只在注入回调的**入参**里做浅层身份检查。 */
function referencesTruth(args, truth) {
  if (args === truth) return true;
  if (!args || typeof args !== 'object') return false;
  for (const v of Object.values(args)) if (v === truth) return true;
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────

test('20-E 先冻结两臂再读参考：readTruth 在所有生成/选择/提案/打分之后，且只生成一次', async () => {
  const truth = withPart(baselineModel(), P('C', '3005', 4, [0, 3, 0]));
  const shape = ({ model }) => (model.parts.length === 2 ? [add('3005', [0, 3, 0])] : []);
  const f = await evalFixture({ truth, shape, oldCandidates: (base) => [armCandidate(base, { id: 'm1', addedParts: [{ part: '3005', color: 4, at: [0, 3, 0], step: 2 }] })] });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.equal(f.report.summary.failed.length, 0);

  // 顺序：诊断 → 生成（一次）→ 选择 → 渐进修复（含提案/打分）→ 之后才读参考。
  assert.equal(f.log.filter((x) => x === 'generate').length, 1, 'Phase 19 只生成一次');
  const idx = (name) => f.log.indexOf(name);
  const truthAt = idx('readTruth');
  for (const before of ['diagnose', 'generate', 'select', 'progressive', 'proposeShape', 'score']) {
    assert.ok(idx(before) >= 0, `缺少步骤 ${before}`);
    assert.ok(truthAt > idx(before), `readTruth 必须在 ${before} 之后`);
  }
  assert.equal(f.log.at(-1), 'readTruth');

  // 分组回归（端到端）：旧 multilayer 既不进 shape 也不进 variant，但全池/有效照旧；外形增删只进 shape。
  assert.equal(f.sample.old.summary.total, 1);
  assert.equal(f.sample.old.summary.valid, 1);
  assert.equal(f.sample.old.summary.shape.total, 0, '旧 multilayer 不得进 shape 组');
  assert.equal(f.sample.old.summary.variant.total, 0, '旧 multilayer 不得进 variant 组（不能把 multilayer 误当 variant）');
  assert.equal(f.sample.proposed.summary.shape.total, 1, '外形增删只进 shape');
  assert.equal(f.sample.proposed.summary.variant.total, 0, '无特殊件时 variant 组为空');
});

test('20-E 参考与分数绝不传进算法：提案源 / 打分器 / 编排 / 生成 / 选择的入参都不含真值', async () => {
  const truth = withPart(baselineModel(), P('C', '3005', 4, [0, 3, 0]));
  const leaked = [];
  const probe = (label) => (args) => {
    if (referencesTruth(args, truth)) leaked.push(label);
    return undefined;
  };
  const f = fixture({
    truth,
    shape: (args) => { probe('shape')(args); return args.model.parts.length === 2 ? [add('3005', [0, 3, 0])] : []; },
    variant: (args) => { probe('variant')(args); return []; },
    scorer: (args) => { probe('score')(args); return { supported: true, score: 0.8, reason: 's', evidence: ['front', 'side'] }; },
  });
  // 编排与生成/选择也检查入参不含真值。
  const wrap = (fn, label) => (args) => { if (referencesTruth(args, truth)) leaked.push(label); return fn(args); };
  f.deps.runProgressiveRepair = wrap(runProgressiveRepair, 'progressive');
  f.deps.generateMultilayerCandidates = wrap(f.deps.generateMultilayerCandidates, 'generate');
  f.deps.selectMultilayer = wrap(f.deps.selectMultilayer, 'select');
  const report = await runProgressiveRepairEval({ specs: [specOf(truth)], catalog: CATALOG, deps: f.deps });
  assert.equal(report.samples.fixture.ok, true, report.samples.fixture.error);
  assert.deepEqual(leaked, [], `参考被传入算法：${leaked.join(', ')}`);
});

test('20-E 无效物理：物理不合格候选保留在池里、标停打照片分、不采纳，样本仍算成功', async () => {
  const truth = baselineModel();
  const shape = ({ model }) => (model.parts.length === 2 ? [add('3005', [9, 9, 9])] : []);
  const f = await evalFixture({ truth, shape });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.proposed.rounds[0].rows[0];
  assert.equal(row.physicalValid, false);
  assert.deepEqual(row.evidence, { supported: false, score: 0, reason: 'physics-invalid-not-scored', evidence: [] });
  assert.equal(row.adopted, false);
  assert.equal(f.sample.proposed.selectedId, null);
  assert.deepEqual(f.sample.proposed.selectedMetrics, f.sample.baseline, '没有任何候选被采纳 → 最终就是基线四指标');
  assert.equal(f.sample.proposed.finalNet.netMatches, 0);
  assert.equal(f.sample.revalidation.proposedValidCandidates, 0);
});

test('20-E 空池：两臂都无候选 → 保持基线、净增 0、样本成功（无增益是正常输出）', async () => {
  const truth = baselineModel();
  const f = await evalFixture({ truth, shape: emptyProposals, variant: emptyProposals, oldCandidates: [] });
  assert.equal(f.sample.ok, true, f.sample.error);
  assert.equal(f.sample.proposed.rounds.length, 1);
  assert.deepEqual(f.sample.proposed.rounds[0].rows, []);
  assert.equal(f.sample.proposed.selectedId, null);
  assert.deepEqual(f.sample.proposed.selectedMetrics, f.sample.baseline);
  assert.equal(f.sample.budget.proposedPool, 0);
  assert.equal(f.sample.proposed.summary.total, 0);
  assert.equal(f.sample.old.rows.length, 0);
  assert.equal(f.sample.proposed.finalNet.netMatches, 0);
  // 全弃权：最终净增与 selected 净增必须一致都为 0，removedColorMatches 保留且为 0。
  assert.equal(f.sample.proposed.finalNet.removedColorMatches, 0);
  assert.equal(f.sample.proposed.selected.netMatches, f.sample.proposed.finalNet.netMatches);
  assert.equal(f.sample.proposed.selected.netMatches, 0);
});

test('20-E 负净增：删掉真值里的件 → 精确净增为负、不是全新增精确，样本仍成功', async () => {
  const truth = baselineModel(); // A、B 都在真值里
  const shape = ({ model }) => (model.parts.length === 2 ? [remove('B')] : []);
  const f = await evalFixture({ truth, shape });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.proposed.rounds[0].rows[0];
  assert.equal(row.parts.removedCount, 1);
  assert.equal(row.parts.removedMatches, 1);
  assert.equal(row.parts.netMatches, -1);
  assert.equal(row.allAddedExact, false);
  assert.equal(row.onlyDelete, true);
  assert.equal(row.netPositive, false);
  assert.equal(f.sample.proposed.summary.netNegative, 1);
  assert.equal(f.sample.proposed.finalNet.netMatches, -1);
  // finalNet 保留 removedColorMatches（B 在基线与真值都是 color 4 → 移除位置与颜色都命中）。
  assert.equal(f.sample.proposed.finalNet.removedMatches, 1);
  assert.equal(f.sample.proposed.finalNet.removedColorMatches, 1);
  assert.equal(f.sample.proposed.selected.netMatches, f.sample.proposed.finalNet.netMatches);
});

test('20-E 纯删除：只删不增时 addedCount=0、allAddedExact 必须为 false（不得算全新增精确）', async () => {
  const truth = baselineModel();
  const shape = ({ model }) => (model.parts.length === 2 ? [remove('B')] : []);
  const f = await evalFixture({ truth, shape });
  const row = f.sample.proposed.rounds[0].rows[0];
  assert.equal(row.parts.addedCount, 0);
  assert.equal(row.parts.removedCount, 1);
  assert.equal(row.parts.allAddedExact, false, '纯删除不能算 allAddedExact');
  assert.equal(row.allAddedExactColor, false);
  assert.equal(Object.hasOwn(row, 'allAddedExactColor'), true, 'allAddedExactColor 必须是逐行顶层字段');
  assert.equal(f.sample.proposed.finalNet.allAddedExact, false);
  assert.equal(f.sample.proposed.finalNet.removedColorMatches, 1);
  assert.equal(f.sample.proposed.selected.netMatches, f.sample.proposed.finalNet.netMatches);
  assert.equal(row.addedParts.length, 0);
  assert.equal(row.removedParts.length, 1);
});

test('20-E finalNet 保留 removedColorMatches（与 removedMatches 独立同口径），selected.netMatches 恒等于 finalNet.netMatches（全弃权=0）', async () => {
  // 位置命中但颜色不匹配：真值里 B 是 color 1，基线是 color 4 → 移除位置命中、颜色不命中。
  const truth = {
    format: 'brickbuild',
    parts: [P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 1, [1, 3, 0])],
  };
  const drop = await evalFixture({ truth, shape: ({ model }) => (model.parts.length === 2 ? [remove('B')] : []) });
  assert.equal(drop.sample.ok, true, drop.sample.error);
  const dn = drop.sample.proposed.finalNet;
  assert.equal(Object.hasOwn(dn, 'removedColorMatches'), true, 'finalNet 必须保留 removedColorMatches');
  assert.equal(typeof dn.removedColorMatches, 'number');
  assert.equal(dn.removedMatches, 1, '移除位置命中真值件');
  assert.equal(dn.removedColorMatches, 0, 'B 基线与真值颜色不同 → 移除位置命中但颜色不命中');
  assert.equal(dn.netMatches, -1);
  assert.equal(drop.sample.proposed.selected.netMatches, dn.netMatches);
  // 逐行顶层仍是布尔字段 allAddedExactColor（不从 parts 深嵌）。
  for (const row of drop.sample.proposed.rounds.flatMap((r) => r.rows)) {
    assert.equal(Object.hasOwn(row, 'allAddedExactColor'), true);
    assert.equal(typeof row.allAddedExactColor, 'boolean');
  }

  // 颜色匹配的移除：removedColorMatches 跟着变 1，仍与 removedMatches 独立记录。
  const same = await evalFixture({ truth: baselineModel(), shape: ({ model }) => (model.parts.length === 2 ? [remove('B')] : []) });
  const sn = same.sample.proposed.finalNet;
  assert.equal(sn.removedMatches, 1);
  assert.equal(sn.removedColorMatches, 1);
  assert.equal(same.sample.proposed.selected.netMatches, sn.netMatches);
  assert.equal(sn.netMatches, -1);
});

test('20-E 多步基线：每轮相对当轮基线重算净增，最终对初始单列，多步不当作同一基线', async () => {
  const truth = {
    format: 'brickbuild',
    parts: [
      P('A', '3010', 4, [0, 0, 0]), P('B', '3004', 4, [1, 3, 0]),
      P('C', '3005', 4, [0, 3, 0]), P('D', '3005', 4, [0, 6, 0]),
    ],
  };
  const shape = ({ model }) => {
    if (model.parts.length === 2) return [add('3005', [0, 3, 0])];
    if (model.parts.length === 3) return [add('3005', [0, 6, 0])];
    return [];
  };
  const f = await evalFixture({ truth, shape });
  assert.equal(f.sample.ok, true, f.sample.error);
  const rounds = f.sample.proposed.rounds;
  assert.equal(rounds.length, 3, '两步被采纳后第三轮空提案，如实记录并停止');
  assert.deepEqual(rounds.map((r) => r.selectedId !== null), [true, true, false]);
  assert.notEqual(rounds[1].baseline.partOnly, f.sample.baseline.partOnly, '第二轮基线四指标必须不同于初始');
  // 每轮候选净增相对当轮基线各 +1，而不是相对初始累加。
  assert.equal(rounds[0].rows[0].parts.netMatches, 1);
  assert.equal(rounds[1].rows[0].parts.netMatches, 1);
  // 最终对初始单列：两处新增各命中一次 → 净增 2。
  assert.equal(f.sample.proposed.finalNet.netMatches, 2);
  assert.equal(f.sample.proposed.finalNet.addedMatches, 2);
  assert.equal(f.sample.proposed.finalNet.addedColorMatches, 2);
  assert.equal(f.sample.proposed.finalNet.removedColorMatches, 0);
  assert.equal(f.sample.proposed.finalNet.allAddedExact, true);
  assert.equal(f.sample.proposed.selected.netMatches, f.sample.proposed.finalNet.netMatches);
  assert.equal(f.sample.proposed.selectedId, rounds[1].selectedId);
});

test('20-E 证据拒因：物理可行但证据不足 → 不采纳、保留原因，不当作样本失败', async () => {
  const truth = withPart(baselineModel(), P('C', '3005', 4, [0, 3, 0]));
  const shape = ({ model }) => (model.parts.length === 2 ? [add('3005', [0, 3, 0])] : []);
  const scorer = () => ({ supported: false, score: 0, reason: 'invisible-change' });
  const f = await evalFixture({ truth, shape, scorer });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.proposed.rounds[0].rows[0];
  assert.equal(row.physicalValid, true);
  assert.equal(row.evidence.supported, false);
  assert.ok(row.evidence.reason.includes('invisible-change'), row.evidence.reason);
  assert.equal(row.adopted, false);
  assert.equal(f.sample.proposed.selectedId, null);
  assert.equal(f.sample.proposed.summary.evidenceRejected['invisible-change'], 1);
});

test('20-E 特殊件（variant）仅作检索机会：即使打分器称支持也不自动采纳', async () => {
  const truth = baselineModel();
  const variant = ({ model }) => (model.parts.length === 2
    ? [{ kind: 'variant', removedIds: ['B'], addedParts: [{ part: '3005', color: 4, at: [1, 3, 0], rot: 0, step: 1, status: 'inferred' }] }]
    : []);
  const f = await evalFixture({ truth, shape: emptyProposals, variant, scorer: scorerWith(['front', 'side']) });
  assert.equal(f.sample.ok, true, f.sample.error);
  const row = f.sample.proposed.rounds[0].rows[0];
  assert.equal(row.kind, 'variant');
  assert.equal(row.evidence.supported, false);
  assert.ok(row.evidence.reason.includes('indistinguishable-kind'), row.evidence.reason);
  assert.equal(row.adopted, false);
  assert.equal(f.sample.proposed.selectedId, null);
});

test('20-E 降级 / 无效 Visual Hull → 显式失败，不静默空跑', async () => {
  const truth = baselineModel();
  const f = await evalFixture({ truth, visualHull: { enabled: true, degraded: true, reason: 'synthetic-degraded' } });
  assert.equal(f.sample.ok, false);
  assert.ok(f.sample.error.includes('Visual Hull'), f.sample.error);
  assert.deepEqual(f.report.summary.failed, ['fixture']);
});

test('20-E 回调抛错 → stats.errors 非空 → 显式失败（不把异常当弃权）', async () => {
  const truth = baselineModel();
  const f = await evalFixture({ truth, shape: () => { throw new Error('boom-proposer'); } });
  assert.equal(f.sample.ok, false);
  assert.ok(f.sample.error.includes('stats.errors 非空'), f.sample.error);
  assert.ok(f.sample.error.includes('boom-proposer'), f.sample.error);
});

// ── 逐条结构 / 一致性校验（注入坏回包，validator 必须显式失败）────────────────

function goodRepair() {
  const base = baselineModel();
  const grid = makeGrid(base);
  return runProgressiveRepair({
    model: base, catalog: CATALOG, grid, index: INDEX,
    proposeShapeRepairs: ({ model }) => (model.parts.length === 2 ? [add('3005', [0, 3, 0])] : []),
    proposeVariantRepairs: emptyProposals,
    scoreShapeRepair: scorerWith(),
    limit: 256, maxSteps: 3,
  });
}
const cloneRepair = (r) => JSON.parse(JSON.stringify({ baseline: r.baseline, selected: r.selected, rounds: r.rounds, stats: r.stats }));

test('20-E 坏回包一律显式失败：重复 id / 预算超限 / 轮次基线不一致 / 最终不对应 / 越界选中 / 非法接受 / 无效分数 / acceptedIds 不一致 / 选特殊件 / 弃权后继续 / 单或重复 photoId', () => {
  const base = baselineModel();
  const mutations = [
    ['候选 id 重复', (c) => { c.rounds[0].candidates.push(JSON.parse(JSON.stringify(c.rounds[0].candidates[0]))); }, 'id 重复'],
    ['预算超限', (c) => { c.stats.limit = 255; c.stats.attempted = 260; c.stats.valid = 260; c.stats.invalid = 0; c.stats.remainingBudget = 0; }, '超过预算上限'],
    ['轮次基线不一致', (c) => { c.rounds[1].baseline = c.baseline; }, '与上一步选择不一致'],
    ['最终模型不对应', (c) => { c.selected = c.baseline; }, '最终 selected 与最后一轮选择不一致'],
    ['越界选中', (c) => { c.rounds[0].selectedId = 'nope'; }, '不在候选内'],
    ['非法接受', (c) => {
      const cand = c.rounds[0].candidates[0];
      cand.physical = { valid: false, reasons: ['overlap'] };
      cand.evidence = { supported: false, score: 0, reason: 'physics-invalid-not-scored', evidence: [] };
    }, '不是物理可行'],
    ['无效分数', (c) => { c.rounds[0].candidates[0].evidence = { supported: true, score: 2, reason: 'x', evidence: ['front', 'side'] }; }, '无效分数'],
    ['acceptedIds 不一致', (c) => { c.stats.acceptedIds = []; }, 'acceptedIds'],
    ['选中特殊件 variant', (c) => { c.rounds[0].candidates[0].kind = 'variant'; }, '特殊件'],
    ['选中特殊件 round', (c) => { c.rounds[0].candidates[0].kind = 'round'; }, '特殊件'],
    ['弃权后继续下一轮', (c) => {
      c.rounds[0].selectedId = null;
      c.rounds[0].selected = JSON.parse(JSON.stringify(c.rounds[0].baseline));
    }, '弃权后必须停止'],
    ['照片支持仅一条 photoId', (c) => { c.rounds[0].candidates[0].evidence.evidence = ['front']; }, 'photoId'],
    ['照片支持重复 photoId', (c) => { c.rounds[0].candidates[0].evidence.evidence = ['front', 'front']; }, 'photoId'],
    ['照片支持空 photoId', (c) => { c.rounds[0].candidates[0].evidence.evidence = ['front', '']; }, 'photoId'],
  ];
  for (const [label, mutate, expected] of mutations) {
    const repair = cloneRepair(goodRepair());
    mutate(repair);
    assert.throws(
      () => validateProgressiveStructure(repair, { model: base, catalog: CATALOG }),
      (err) => String(err.message).includes(expected),
      `${label} 应显式失败并提到「${expected}」`,
    );
  }
  // 未变形的真实回包必须通过。
  assert.doesNotThrow(() => validateProgressiveStructure(cloneRepair(goodRepair()), { model: base, catalog: CATALOG }));
});

test('20-E summarize：净增分类、全新增精确+颜色、只删除、实际采纳分别计数', () => {
  const rows = [
    { physicalValid: true, kind: 'add', parts: { netMatches: 2, allAddedExact: true, addedCount: 2, addedColorMatches: 2, removedCount: 0 }, metrics: { connection: 1 }, netPositiveConnectionNotDecreased: true, adopted: true, evidence: null },
    { physicalValid: true, kind: 'remove', parts: { netMatches: -1, allAddedExact: false, addedCount: 0, addedColorMatches: 0, removedCount: 1 }, metrics: { connection: 0.5 }, netPositiveConnectionNotDecreased: false, adopted: false, evidence: null },
    { physicalValid: true, kind: 'variant', parts: { netMatches: 0, allAddedExact: false, addedCount: 0, addedColorMatches: 0, removedCount: 0 }, metrics: { connection: 0.5 }, netPositiveConnectionNotDecreased: false, adopted: false, evidence: { supported: false, reason: 'indistinguishable-kind：variant' } },
  ];
  const s = summarize(rows);
  assert.equal(s.total, 3);
  assert.equal(s.valid, 3);
  assert.equal(s.netPositive, 1);
  assert.equal(s.netNegative, 1);
  assert.equal(s.allAddedExact, 1);
  assert.equal(s.allAddedExactColor, 1);
  assert.equal(s.onlyDelete, 1);
  assert.equal(s.adopted, 1);
  assert.equal(s.bestNet, 2);
  assert.equal(s.shape.total, 2);
  assert.equal(s.variant.total, 1);
  assert.equal(s.shape.adopted, 1);
  assert.equal(s.evidenceRejected['indistinguishable-kind'], 1);
});

test('20-E 混合分组回归：旧 multilayer 不入 shape/variant；evidenceRejected 只计物理有效且未支持', () => {
  // 旧 Phase19 multilayer（无 evidence 字段，与 buildRow 的 old 行一致）、外形增删、特殊件混合在一起。
  const rows = [
    // 旧 Phase19 multilayer：不进任何一组，但计入全池与有效。
    { id: 'o1', kind: 'multilayer', physicalValid: true, parts: { netMatches: 0, addedCount: 0, removedCount: 0 }, adopted: false },
    { id: 'o2', kind: 'multilayer', physicalValid: false, parts: { netMatches: 0, addedCount: 0, removedCount: 0 }, adopted: false },
    // 外形增删（shape）。
    { id: 's1', kind: 'add', physicalValid: true, parts: { netMatches: 1, addedCount: 1, addedColorMatches: 1, removedCount: 0, allAddedExact: true }, adopted: true, evidence: { supported: true, score: 0.8, reason: 'supported', evidence: ['front', 'side'] } },
    { id: 's2', kind: 'trim', physicalValid: false, parts: { netMatches: 0, addedCount: 0, removedCount: 0 }, adopted: false, evidence: { supported: false, score: 0, reason: 'physics-invalid-not-scored', evidence: [] } },
    { id: 's3', kind: 'grow', physicalValid: true, parts: { netMatches: 0, addedCount: 1, addedColorMatches: 0, removedCount: 0 }, adopted: false, evidence: { supported: false, score: 0, reason: 'invisible-change', evidence: [] } },
    // 特殊件（variant / round）。
    { id: 'v1', kind: 'variant', physicalValid: true, parts: { netMatches: 0, addedCount: 0, removedCount: 0 }, adopted: false, evidence: { supported: false, score: 0, reason: 'indistinguishable-kind：variant', evidence: [] } },
    { id: 'v2', kind: 'round', physicalValid: true, parts: { netMatches: 0, addedCount: 0, removedCount: 0 }, adopted: false, evidence: { supported: false, score: 0, reason: 'indistinguishable-kind：round', evidence: [] } },
  ];
  const s = summarize(rows);
  // 全池与有效统计按全部行计（旧 multilayer 不因分组被吞掉）。
  assert.equal(s.total, 7);
  assert.equal(s.valid, 5); // o1,s1,s3,v1,v2
  assert.equal(s.netPositive, 1); // s1
  // 分组：shape 仅 3 条外形增删；variant 仅 2 条特殊件；旧 multilayer 不入两组。
  assert.equal(s.shape.total, 3);
  assert.equal(s.variant.total, 2);
  assert.equal(s.shape.total + s.variant.total, 5, '旧 multilayer 不进入 shape/variant 任何一组');
  assert.ok(s.shape.total + s.variant.total < s.total, '分组之和必须小于全池（旧 multilayer 被排除）');
  assert.equal(s.shape.valid, 2); // s1,s3
  assert.equal(s.variant.valid, 2); // v1,v2
  assert.equal(s.shape.adopted, 1); // s1
  assert.equal(s.variant.adopted, 0, '特殊件恒不采纳');
  // 证据拒因：只计物理有效且未支持；physics-invalid-not-scored 归为物理失败。
  assert.equal(s.evidenceRejected['physics-invalid-not-scored'], undefined, '物理失败不得算证据拒绝');
  assert.equal(s.evidenceRejected['invisible-change'], 1); // s3
  assert.equal(s.evidenceRejected['indistinguishable-kind'], 2); // v1,v2
});

test('20-E Markdown / stdout 渲染：中文表头、真实尝试分母、逐轮与限制都在', async () => {
  const truth = withPart(baselineModel(), P('C', '3005', 4, [0, 3, 0]));
  const shape = ({ model }) => (model.parts.length === 2 ? [add('3005', [0, 3, 0])] : []);
  const { report } = await evalFixture({ truth, shape });
  const md = formatProgressiveMarkdown(report);
  for (const needle of ['Phase 20-E', '两臂全池', '等预算前缀', '逐样本收益', '真实尝试', '逐轮', '形状 vs 特殊件', '灯笼是真实照片']) {
    assert.ok(md.includes(needle), `Markdown 缺少「${needle}」`);
  }
  const out = formatStdoutSummary(report);
  assert.ok(out.includes('proposed 尝试'));
  assert.ok(out.includes('fixture'));
});

test('20-E 只写显式指定的 json / md 文件（不碰其它文件）', async () => {
  const truth = baselineModel();
  const { report } = await evalFixture({ truth });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p20e-'));
  try {
    const jsonPath = path.join(dir, 'report.json');
    const mdPath = path.join(dir, 'report.md');
    const written = writeReportFiles(report, { json: jsonPath, md: mdPath });
    assert.deepEqual(written, [jsonPath, mdPath]);
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(parsed.schema, report.schema);
    assert.ok(fs.readFileSync(mdPath, 'utf8').startsWith('# Phase 20-E'));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['report.json', 'report.md']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('20-E --models 未知 id 直接失败，不静默退化成别的模型', async () => {
  await assert.rejects(
    () => runProgressiveRepairEval({ models: ['not-a-model'] }),
    (err) => String(err.message).includes('未知模型'),
  );
});
