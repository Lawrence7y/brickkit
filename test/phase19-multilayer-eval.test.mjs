// Phase 19-D —— 离线「多层级 vs 原单层候选对照」CLI 的独立单元测试。
//
// 不跑真实照片、不读 out 历史结果、不联网。多层级模块（multilayer-solver / multilayer-evidence）
// 尚未就位，因此这里**注入**小依赖验证本工具自身的接线与口径：
//   A. 无真值泄漏：诊断 → 两臂生成/决策 全部完成后才调用 readTruth；生成/选择器拿不到真值、模型名或评分标签。
//   B. 对齐：generate 的重复 id、select 的越界 id / 选中不在候选内 / 选中不可行，一律让样本失败（异常失败）。
//   C. 空集：proposed 无候选时保持基线（selectedId === null），统计与分母不除零。
//   D. 负净增：`compareLocalParts` 的负 netMatches 进入汇总与「净增 正/零/负」分列。
// 另外用真实目录 + 真实 `seamMeasurement.ownership/seamDiff` 直测缝一致性状态
// （new 要求 seam、gone 要求 solid、void 判 mismatch、未知单列），并直测 `assertValidCandidate`。
//
// 临时文件只落 out/phase19/eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { validate } from '../src/core/core.js';
import { loadSuiteCatalog, ROOT } from '../tools/eval-candidate-reachability.mjs';
import {
  REPORT_SCHEMA, MULTILAYER_LIMIT, SEAM_STATUSES, AUDIT_CODES, MULTILAYER_MODULES,
  loadMultilayerModules, validateGenerated, validateDecision, assertValidCandidate,
  defaultSeamStatus, summarizeRows, runMultilayerEval,
  formatMultilayerMarkdown, formatStdoutSummary, writeReportFiles, USAGE,
} from '../tools/eval-multilayer.mjs';

const TMP_ROOT = path.join(ROOT, 'out', 'phase19', 'eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `multilayer-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const CATALOG = loadSuiteCatalog();

// ── 常量口径 ─────────────────────────────────────────────────────────────────

test('常量与产出口径', () => {
  assert.equal(REPORT_SCHEMA, 'brickkit-phase19-multilayer-eval/1');
  assert.equal(MULTILAYER_LIMIT, 256);
  assert.deepEqual([...SEAM_STATUSES], ['match', 'mismatch', 'unknown', 'none']);
  assert.equal(AUDIT_CODES.length, 6);
  for (const code of ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
    'gravity-topple', 'stud-intrusion', 'pin-blocked']) {
    assert.ok(AUDIT_CODES.includes(code), `缺审计码 ${code}`);
  }
  assert.deepEqual(MULTILAYER_MODULES.map((m) => m.export),
    ['buildMultilayerIndex', 'generateMultilayerCandidates', 'selectMultilayer']);
  assert.match(USAGE, /--suite/);
});

test('缺模块时报 MODULE_MISSING（不在本测试目录误判）', async () => {
  await assert.rejects(
    () => loadMultilayerModules({ dir: path.join(TMP, 'no-such-dir') }),
    (err) => err && err.code === 'MODULE_MISSING',
  );
});

// ── 缝一致性：真实 ownership / seamDiff + 注入 labelUnit ─────────────────────

const brick = (id, part, at) => ({ id, part, at, rot: 0, color: 1, step: 1 });
const GRID = { xStuds: 8, yPlates: 8, zStuds: 8 };

// 3622 覆盖 x0..3；拆成 1x2(3004)@0 + 1x1(3005)@2 后 x=1 处出现新缝。
const SPAN = brick('span', '3622', [0, 0, 0]);
const LEFT = brick('left', '3004', [0, 0, 0]);
const RIGHT = brick('right', '3005', [2, 0, 0]);

function seamFor({ baselineParts, candidate, label }) {
  const units = [];
  const labelUnit = ({ unit }) => { units.push(unit); return { label }; };
  const result = defaultSeamStatus({
    candidate,
    baseline: { parts: baselineParts },
    catalog: CATALOG,
    grid: GRID,
    labelUnit,
  });
  return { result, units };
}

test('缝一致性：新增缝——参考 seam 才算 match，void 判 mismatch，unknown 单列', () => {
  const candidate = { removedIds: ['span'], addedIds: ['left', 'right'], model: { parts: [LEFT, RIGHT] } };
  const asNew = seamFor({ baselineParts: [SPAN], candidate, label: 'seam' });
  assert.equal(asNew.result.status, 'match');
  assert.ok(asNew.result.newUnits > 0);
  assert.equal(asNew.result.mismatch, 0);
  assert.ok(asNew.units.every((u) => u.axis === 'x' || u.axis === 'z'), '只应有 x/z 竖直平面缝');

  assert.equal(seamFor({ baselineParts: [SPAN], candidate, label: 'void' }).result.status, 'mismatch');
  assert.equal(seamFor({ baselineParts: [SPAN], candidate, label: 'unknown' }).result.status, 'unknown');
});

test('缝一致性：消失缝——参考 solid 才算 match，seam 判 mismatch', () => {
  const candidate = { removedIds: ['left', 'right'], addedIds: ['span'], model: { parts: [SPAN] } };
  assert.equal(seamFor({ baselineParts: [LEFT, RIGHT], candidate, label: 'solid' }).result.status, 'match');
  assert.equal(seamFor({ baselineParts: [LEFT, RIGHT], candidate, label: 'seam' }).result.status, 'mismatch');
});

test('缝一致性：同占据同索引（只换 id）无变化缝 → none', () => {
  const SPAN2 = { ...SPAN, id: 'span2' };
  const candidate = { removedIds: ['span'], addedIds: ['span2'], model: { parts: [SPAN2] } };
  const { result } = seamFor({ baselineParts: [SPAN], candidate, label: 'seam' });
  assert.equal(result.status, 'none');
  assert.equal(result.newUnits, 0);
  assert.equal(result.goneUnits, 0);
});

test('缝一致性：labelUnit 抛错记为 unknown，不冒充 match', () => {
  const candidate = { removedIds: ['span'], addedIds: ['left', 'right'], model: { parts: [LEFT, RIGHT] } };
  const result = defaultSeamStatus({
    candidate, baseline: { parts: [SPAN] }, catalog: CATALOG, grid: GRID,
    labelUnit: () => { throw new Error('no grid views'); },
  });
  assert.equal(result.status, 'unknown');
});

// ── 标 valid 新方案的独立复验 ─────────────────────────────────────────────────

test('assertValidCandidate：合法单连通模型通过，断开模型失败', () => {
  const baselineModel = { parts: [brick('b1', '3020', [0, 0, 0])] };
  const baselineReport = validate(baselineModel, CATALOG, { seamAudit: true, motionAudit: true });
  assert.ok(baselineReport.ok);
  // 通过：唯一一块平板本身单连通、零错误。
  assert.doesNotThrow(() => assertValidCandidate(
    { id: 'ok', model: baselineModel }, baselineReport, CATALOG, 'unit',
  ));
  // 失败：两块互不相连 → connectedComponents !== 1。
  const disconnected = { parts: [brick('a', '3005', [0, 0, 0]), brick('b', '3005', [0, 0, 3])] };
  assert.throws(
    () => assertValidCandidate({ id: 'bad', model: disconnected }, baselineReport, CATALOG, 'unit'),
    /复验失败/,
  );
  // 失败：重叠 → validate 有错误。
  const overlap = { parts: [brick('a', '3005', [0, 0, 0]), brick('b', '3005', [0, 0, 0])] };
  assert.throws(
    () => assertValidCandidate({ id: 'bad2', model: overlap }, baselineReport, CATALOG, 'unit'),
    /复验失败/,
  );
});

// ── 汇总：负净增口径 ─────────────────────────────────────────────────────────

test('summarizeRows：净增正/零/负与最优净增、连接不降、缝状态分列', () => {
  const baseline = { partOnly: 0.5, partColor: 0.4, connection: 0.5, position: 0.2 };
  const rows = [
    { physicalValid: true, crossLayer: true, seamStatus: 'match', parts: { allAddedExact: true, netMatches: 2 }, metrics: { connection: 0.6 } },
    { physicalValid: false, crossLayer: false, seamStatus: 'none', parts: { allAddedExact: false, netMatches: -1 }, metrics: { connection: 0.4 } },
    { physicalValid: true, crossLayer: true, seamStatus: 'unknown', parts: { allAddedExact: false, netMatches: 0 }, metrics: { connection: 0.5 } },
  ];
  const s = summarizeRows(rows, baseline);
  assert.equal(s.total, 3);
  assert.equal(s.valid, 2);
  assert.equal(s.crossLayerTotal, 2);
  assert.equal(s.crossLayerValid, 2);
  assert.equal(s.allAddedExact, 1);
  assert.equal(s.netPositive, 1);
  assert.equal(s.netZero, 1);
  assert.equal(s.netNegative, 1);
  assert.equal(s.bestNet, 2);
  assert.equal(s.netPositiveConnectionNotDecreased, 1);
  assert.equal(s.seam.match, 1);
  assert.equal(s.seam.none, 1);
  assert.equal(s.seam.unknown, 1);
  assert.equal(summarizeRows([], baseline).bestNet, null, '空集最优净增为 null，不写 0 冒充');
});

// ── 回包对齐校验 ─────────────────────────────────────────────────────────────

const goodCandidate = (id, over = {}) => ({
  id, kind: 'multilayer', model: { parts: [brick(`${id}-p`, '3005', [0, 0, 0])] },
  removedIds: [], addedIds: [], physical: { valid: false, reasons: [] }, crossLayer: false, ...over,
});

test('validateGenerated：上限、kind、重复 id、字段形状', () => {
  assert.equal(validateGenerated({ candidates: [goodCandidate('a')], stats: {} }, 'u').count, 1);
  assert.throws(() => validateGenerated({ candidates: [goodCandidate('a'), goodCandidate('a')] }, 'u'), /id 重复/);
  assert.throws(() => validateGenerated({ candidates: [goodCandidate('a', { kind: 'split' })] }, 'u'), /kind/);
  const tooMany = Array.from({ length: MULTILAYER_LIMIT + 1 }, (_, i) => goodCandidate(`c${i}`));
  assert.throws(() => validateGenerated({ candidates: tooMany }, 'u'), /上限/);
});

test('validateDecision：非空池必须全覆盖且逐条契约', () => {
  const cands = [{ id: 'a', physical: { valid: true } }, { id: 'b', physical: { valid: false } }];
  const okRows = [
    { id: 'a', eligible: false, score: 0, reason: '未选中' },
    { id: 'b', eligible: false, score: 0.2, reason: '物理无效' },
  ];
  // 正例：全覆盖 + 逐条合法（全拒绝但各有原因）。
  assert.doesNotThrow(() => validateDecision({ selectedId: null, rows: okRows }, cands, 'u'));
  // 选中可行且 eligible。
  assert.doesNotThrow(() => validateDecision(
    { selectedId: 'a', rows: [{ ...okRows[0], eligible: true, score: 0.8, reason: '选中' }, okRows[1]] }, cands, 'u',
  ));

  // 负例：缺行 / 部分行（这是本次修复的核心：外层失败返回 rows:[] 不能被当正常弃权）。
  assert.throws(() => validateDecision({ selectedId: null, rows: [] }, cands, 'u'), /缺行|部分行|不一致/);
  assert.throws(() => validateDecision({ selectedId: null, rows: [okRows[0]] }, cands, 'u'), /缺行|部分行|不一致/);
  // 越界 id / 漏 id（数量相等但集合不符）。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [okRows[0], { ...okRows[1], id: 'z' }] }, cands, 'u',
  ), /不在候选集合内|缺行|一致/);
  // 重复 id。
  assert.throws(() => validateDecision({ selectedId: null, rows: [okRows[0], okRows[0]] }, cands, 'u'), /id 重复/);
  // eligible 非布尔。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ ...okRows[0], eligible: 'yes' }, okRows[1]] }, cands, 'u',
  ), /eligible/);
  // score 越界 / NaN / 缺失。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ ...okRows[0], score: 1.5 }, okRows[1]] }, cands, 'u',
  ), /score/);
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ ...okRows[0], score: Number.NaN }, okRows[1]] }, cands, 'u',
  ), /score/);
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ ...okRows[0], score: undefined }, okRows[1]] }, cands, 'u',
  ), /score/);
  // reason 空串 / 空白。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ ...okRows[0], reason: '  ' }, okRows[1]] }, cands, 'u',
  ), /reason/);
  // 物理无效不可标 eligible。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [okRows[0], { ...okRows[1], eligible: true }] }, cands, 'u',
  ), /物理无效.*eligible|eligible.*物理/);
  // 选中必须 eligible。
  assert.throws(() => validateDecision({ selectedId: 'a', rows: okRows }, cands, 'u'), /选中者.*eligible|选中必须/);
  // 选中越界。
  assert.throws(() => validateDecision(
    { selectedId: 'ghost', rows: okRows }, cands, 'u',
  ), /不在候选集合内/);
});

test('validateDecision：真空池合法，越界 / 非空池空 rows 拒绝', () => {
  // 真空池：不选任何东西是合法弃权。
  assert.doesNotThrow(() => validateDecision({ selectedId: null, rows: [] }, [], 'u'));
  // 真空池却带 rows / 选中 → 拒绝。
  assert.throws(() => validateDecision(
    { selectedId: null, rows: [{ id: 'x', eligible: false, score: 0, reason: 'r' }] }, [], 'u',
  ), /空候选池/);
  assert.throws(() => validateDecision({ selectedId: 'x', rows: [] }, [], 'u'), /空候选池/);
  // 非空池全拒绝但逐条有原因 → 合法。
  const allRejected = [{ id: 'a', physical: { valid: false } }, { id: 'b', physical: { valid: false } }];
  assert.doesNotThrow(() => validateDecision({
    selectedId: null,
    rows: [
      { id: 'a', eligible: false, score: 0, reason: 'ambiguous' },
      { id: 'b', eligible: false, score: 0.5, reason: 'no-evidence' },
    ],
  }, allRejected, 'u'));
});

// ── 注入式整链：无真值泄漏 / 空集 / 对齐失败 / 负净增 ─────────────────────────

const SPEC = Object.freeze({
  id: 'unit',
  photos: 'unit.photos.json',
  dir: 'unit-photos',
  dims: Object.freeze({ xStuds: 8, zStuds: 8, yPlates: 8 }),
  truth: 'unit.truth.json',
  nature: 'synthetic-photos',
  truthKind: 'declared-truth',
  note: '注入单元测试样本（非真实照片）',
});

const BASELINE = { parts: [brick('base-1', '3020', [0, 0, 0])] };
const BL_METRICS = { partOnly: 0.5, partColor: 0.4, connection: 0.3, position: 0.2 };

const grid = {
  xStuds: 8, yPlates: 8, zStuds: 8,
  get: () => false, idx: () => 0, inBounds: () => false,
  colorViews: [], projectVoxelToView: () => [0, 0],
};

const visualHull = {
  enabled: true, degraded: false, strategyUsed: 'test', reason: null, voxelCount: 1,
  model: BASELINE, grid, dimsSource: 'declared',
};

const report = (metrics, yaw = 0) => ({
  partIdentity: { partOnly: { f1: metrics.partOnly }, strict: { f1: metrics.partColor } },
  connectionGraph: { overall: { f1: metrics.connection } },
  poseAlignment: { positionAccuracy: metrics.position, transform: { yaw, mirrorX: false, mirrorZ: false, translationPlatesY: [0, 0, 0] } },
});

const partRow = (id, netMatches, allAddedExact) => ({
  id, addedCount: 1, removedCount: 1, addedMatches: Math.max(0, netMatches), removedMatches: 0,
  allAddedExact, netMatches, added: [], removed: [],
});

function makeCandidate(id, { valid = false, crossLayer = true, removedIds = ['base-1'], addedIds = [`add-${id}`], metrics }) {
  const added = brick(`add-${id}`, '3005', [0, 1, 0]);
  return {
    id, kind: 'multilayer',
    model: { parts: addedIds.length ? [added] : [brick('base-1', '3020', [0, 0, 0])] },
    removedIds, addedIds, physical: { valid, reasons: [] }, crossLayer,
    _metrics: metrics,
  };
}

function buildDeps({
  calls = [], newCandidates = [], decision = null, rowsById = new Map(),
  modelMetrics = new Map(), truth = { parts: [brick('t1', '3020', [0, 0, 0])] },
  seamStatusOf = (ctx) => ({ status: ctx.candidate.id.includes('neg') ? 'mismatch' : 'match', newUnits: 1, goneUnits: 0, match: 1, mismatch: 0, unknown: 0 }),
  oldReplay,
  generateOverride = null,
  decisionOverride = null,
} = {}) {
  const log = (name, fn) => (...args) => { calls.push(name); return fn(...args); };

  const replay = oldReplay || {
    baseline: BASELINE,
    selected: BASELINE,
    search: { attempted: 2, examined: 2, accepted: 0, rejected: {}, regions: [] },
    candidates: [
      { id: 'o1', kind: 'split', model: BASELINE, removedIds: [], addedIds: [], evidence: { supported: true, reason: '', score: null }, physical: { valid: true, reasons: [] } },
      { id: 'o2', kind: 'grow', model: BASELINE, removedIds: [], addedIds: [], evidence: { supported: false, reason: 'no-evidence', score: 0 }, physical: { valid: false, reasons: ['overlap'] } },
    ],
  };
  const defaultOldRows = new Map([
    ['o1', partRow('o1', 0, false)],
    ['o2', partRow('o2', -1, false)],
  ]);

  const evaluate = (model) => {
    if (model === BASELINE || model === replay.baseline || model === replay.selected) return report(BL_METRICS);
    const metrics = modelMetrics.get(model) || BL_METRICS;
    return report(metrics, model._yaw ?? 0);
  };

  const deps = {
    diagnoseSample: log('diagnoseSample', async () => ({ visualHull })),
    replayCandidates: log('replayCandidates', () => replay),
    compareLocalParts: log('compareLocalParts', ({ replay: r }) => ({
      origin: [0, 0, 0],
      rows: r.candidates.map((c) => rowsById.get(c.id) || defaultOldRows.get(c.id) || partRow(c.id, 0, false)),
    })),
    createSeamReference: log('createSeamReference', () => ({ origin: [0, 0, 0], labelUnit: () => ({ label: 'seam' }) })),
    evaluateAgainstGroundTruth: log('evaluateAgainstGroundTruth', evaluate),
    readTruth: log('readTruth', () => truth),
    buildMultilayerIndex: log('buildMultilayerIndex', () => ({ variants: [], at: null, stats: {} })),
    generateMultilayerCandidates: log('generateMultilayerCandidates',
      generateOverride || (() => ({ candidates: newCandidates, stats: { attempted: newCandidates.length } }))),
    // 真实接口：非空池必须逐条给出 eligible / score / reason，空池才允许 rows=[]。
    selectMultilayer: log('selectMultilayer', decisionOverride
      || (() => decision || {
        selectedId: null,
        rows: newCandidates.map((c) => ({ id: c.id, eligible: false, score: 0, reason: 'not-selected' })),
      })),
    seamStatusOf: log('seamStatusOf', seamStatusOf),
  };
  return { deps, replay };
}

function newCandidatesDefault() {
  return [
    makeCandidate('n1', { crossLayer: true, metrics: { partOnly: 0.6, partColor: 0.5, connection: 0.35, position: 0.25 } }),
    makeCandidate('neg', { crossLayer: false, removedIds: [], addedIds: ['add-neg'], metrics: { partOnly: 0.4, partColor: 0.35, connection: 0.31, position: 0.19 } }),
  ];
}

test('整链：无真值泄漏 + 两臂口径 + JSON 不含整模/网格', async () => {
  const calls = [];
  const newCandidates = newCandidatesDefault();
  const rowsById = new Map([
    ['n1', partRow('n1', 1, true)],
    ['neg', partRow('neg', -1, false)],
  ]);
  const modelMetrics = new Map(newCandidates.map((c) => [c.model, c._metrics]));
  const { deps } = buildDeps({ calls, newCandidates, rowsById, modelMetrics });

  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps, now: () => '2026-01-01T00:00:00.000Z' });

  // 真值读取必须晚于两边生成 + 决策。
  const idx = (name) => calls.indexOf(name);
  assert.ok(idx('diagnoseSample') < idx('readTruth'), '诊断先于读真值');
  assert.ok(idx('replayCandidates') < idx('readTruth'), '原臂重放先于读真值');
  assert.ok(idx('generateMultilayerCandidates') < idx('readTruth'), '生成先于读真值');
  assert.ok(idx('selectMultilayer') < idx('readTruth'), '决策先于读真值');
  assert.equal(calls.filter((c) => c === 'readTruth').length, 1, '每样本只读一次真值');

  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.baseline.partOnly, 0.5);
  assert.equal(sample.old.selectedId, null);
  assert.equal(sample.proposed.selectedId, null);
  assert.equal(sample.old.rows.length, 2);
  assert.equal(sample.proposed.rows.length, 2);
  assert.equal(sample.budget.candidateLimit, 256);
  assert.equal(sample.budget.oldPool, 2);
  assert.equal(sample.budget.proposedPool, 2);
  assert.equal(sample.budget.prefix, 2);
  assert.equal(sample.proposed.summary.crossLayerTotal, 1);
  assert.equal(sample.proposed.summary.netPositive, 1);
  assert.equal(sample.proposed.summary.netNegative, 1);
  assert.equal(sample.proposed.rows.find((r) => r.id === 'n1').seamStatus, 'match');
  // 局部件描述只留 {id,part,at,rot,color}。
  const desc = sample.proposed.rows[0].addedParts[0];
  assert.deepEqual(Object.keys(desc).sort(), ['at', 'color', 'id', 'part', 'rot']);

  // JSON 不得含完整模型 / 网格 / 真值：重跑 assertNoHeavy 的等价检查。
  const text = JSON.stringify(rep);
  assert.ok(!text.includes('"model"'), '报告不应含 model 字段');
  assert.equal(sample.source.partAccurate, true);
  assert.equal(sample.source.bom, false);
  assert.equal(sample.source.priors, false);

  // 生成 / 选择器只拿到 model/grid/catalog/index/limit/candidates，拿不到真值或模型名。
  // （用注入桩已断言顺序；此处再确认样本未被真值影响。）
  assert.equal(sample.alignment.referenceOrigin[0], 0);
});

test('整链：空候选集保持基线，分母不除零', async () => {
  const { deps } = buildDeps({ newCandidates: [] });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.proposed.selectedId, null);
  assert.equal(sample.proposed.selected.keptBaseline, true);
  assert.equal(sample.proposed.selectedMetrics.partOnly, BL_METRICS.partOnly);
  assert.equal(sample.proposed.summary.total, 0);
  assert.equal(sample.proposed.equalBudget.total, 0);
  assert.equal(sample.budget.prefix, 0);
  assert.equal(rep.summary.proposedSelected.length, 0);
});

test('整链：选中越界 → 样本失败（对齐异常）', async () => {
  const { deps } = buildDeps({
    newCandidates: [makeCandidate('n1', { crossLayer: true })],
    decision: { selectedId: 'ghost', rows: [{ id: 'n1', eligible: false, score: 0, reason: '未选中' }] },
  });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  assert.equal(rep.samples.unit.ok, false);
  assert.deepEqual(rep.summary.failed, ['unit']);
  assert.match(rep.samples.unit.error, /不在候选集合内|对齐/);
});

test('整链：非空池却返回 rows:[]（外层失败）→ 样本失败，不再误当弃权', async () => {
  // 正是本次联调实证的缺陷：非空候选池 + { selectedId:null, rows:[] } 曾被当成正常弃权。
  const { deps } = buildDeps({
    newCandidates: [makeCandidate('n1', { crossLayer: true })],
    decision: { selectedId: null, rows: [] },
  });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  assert.equal(rep.samples.unit.ok, false, '非空池的 rows:[] 必须失败');
  assert.deepEqual(rep.summary.failed, ['unit']);
  assert.match(rep.samples.unit.error, /缺行|部分行|不一致/);
});

test('整链：选中可行且 eligible 的候选 → 成功采纳', async () => {
  const chosen = {
    id: 'v', kind: 'multilayer', model: { parts: [brick('v', '3005', [0, 0, 0])] },
    removedIds: [], addedIds: ['v'], physical: { valid: true, reasons: [] }, crossLayer: false,
    _metrics: { partOnly: 0.62, partColor: 0.5, connection: 0.4, position: 0.3 },
  };
  const modelMetrics = new Map([[chosen.model, chosen._metrics]]);
  const rowsById = new Map([['v', partRow('v', 1, true)]]);
  const { deps } = buildDeps({
    newCandidates: [chosen],
    rowsById,
    modelMetrics,
    decision: { selectedId: 'v', rows: [{ id: 'v', eligible: true, score: 0.7, reason: '选中' }] },
  });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.proposed.selectedId, 'v');
  assert.equal(sample.proposed.selectedMetrics.partOnly, 0.62);
  assert.equal(sample.proposed.selected.keptBaseline, false);
  assert.deepEqual(rep.summary.proposedSelected, ['unit']);
  // 可行且被选中者必须 eligible，且进有效子集。
  assert.equal(sample.proposed.rows[0].eligible, true);
  assert.equal(sample.proposed.validSubset.total, 1);
});

test('整链：生成重复 id → 样本失败', async () => {
  const dup = [makeCandidate('dup', {}), makeCandidate('dup', {})];
  const { deps } = buildDeps({
    generateOverride: () => ({ candidates: dup, stats: {} }),
  });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  assert.equal(rep.samples.unit.ok, false);
  assert.match(rep.samples.unit.error, /id 重复/);
});

test('整链：选中标 valid 但复验不通过 → 样本失败', async () => {
  // 构造一个 physical.valid=true 但模型断开（validate connectedComponents !== 1）的候选。
  const bad = {
    id: 'badv', kind: 'multilayer',
    model: { parts: [brick('x1', '3005', [0, 0, 0]), brick('x2', '3005', [0, 0, 4])] },
    removedIds: ['base-1'], addedIds: ['x1', 'x2'],
    physical: { valid: true, reasons: [] }, crossLayer: true,
  };
  const { deps } = buildDeps({
    newCandidates: [bad],
    decision: { selectedId: 'badv', rows: [{ id: 'badv', eligible: true, score: 0.9, reason: '选中' }] },
  });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  assert.equal(rep.samples.unit.ok, false);
  assert.match(rep.samples.unit.error, /复验失败/);
});

test('整链：负净增在汇总与 Markdown 中如实出现', async () => {
  const neg = [makeCandidate('neg', { crossLayer: true, removedIds: [], addedIds: ['add-neg'], metrics: { partOnly: 0.3, partColor: 0.2, connection: 0.2, position: 0.1 } })];
  const rowsById = new Map([['neg', partRow('neg', -2, false)]]);
  const { deps } = buildDeps({ newCandidates: neg, rowsById });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.proposed.summary.netNegative, 1);
  assert.equal(sample.proposed.summary.bestNet, -2);
  assert.equal(sample.proposed.rows[0].parts.netMatches, -2);
  const md = formatMultilayerMarkdown(rep);
  assert.match(md, /净增 正\/零\/负/);
  assert.match(md, /候选生成上限/);
  assert.match(formatStdoutSummary(rep), /proposed/);
});

test('整链：无效方案高分只进全池，不进物理可行子集（两套分母不混算）', async () => {
  // 有效方案：单块接地砖，physicalValid=true，精确净增 1、连接 0.35（≥ 基线 0.3）。
  const valid = {
    id: 'v', kind: 'multilayer', model: { parts: [brick('v', '3005', [0, 0, 0])] },
    removedIds: [], addedIds: ['v'], physical: { valid: true, reasons: [] }, crossLayer: false,
  };
  // 无效方案：分数与指标远高，但 physicalValid=false；不得进有效子集。
  const highInvalid = {
    id: 'hi', kind: 'multilayer', model: { parts: [brick('hi', '3005', [0, 0, 0])] },
    removedIds: [], addedIds: ['hi'], physical: { valid: false, reasons: ['overlap'] }, crossLayer: true,
  };
  const modelMetrics = new Map([
    [valid.model, { partOnly: 0.55, partColor: 0.45, connection: 0.35, position: 0.25 }],
    [highInvalid.model, { partOnly: 0.9, partColor: 0.9, connection: 0.9, position: 0.9 }],
  ]);
  const rowsById = new Map([['v', partRow('v', 1, true)], ['hi', partRow('hi', 5, true)]]);
  const { deps } = buildDeps({ newCandidates: [valid, highInvalid], rowsById, modelMetrics });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps });
  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);

  // 全池：两个方案都算（含无效高分）。
  assert.equal(sample.proposed.summary.total, 2);
  assert.equal(sample.proposed.summary.netPositive, 2);
  assert.equal(sample.proposed.summary.bestNet, 5);

  // 物理可行子集：只有 1 个有效方案，最优净增 1（不被无效高分的 5 顶替）。
  const v = sample.proposed.validSubset;
  assert.equal(v.total, 1);
  assert.equal(v.netPositive, 1);
  assert.equal(v.bestNet, 1);
  assert.equal(v.allAddedExact, 1);
  assert.equal(v.crossLayerValid, 0);
  assert.equal(v.netPositiveConnectionNotDecreased, 1);
  // 等预算（前 min(2,2)=2 条）再各自过滤，得到同一有效子集。
  assert.equal(sample.budget.prefix, 2);
  assert.equal(sample.proposed.equalBudgetValidSubset.total, 1);
  assert.equal(sample.proposed.equalBudgetValidSubset.bestNet, 1);
  // 原臂同样单列全池有效子集与等预算有效子集（不与全池混算）。
  assert.equal(sample.old.validSubset.total, 1);
  assert.equal(sample.old.equalBudgetValidSubset.total, 1);
  assert.equal(typeof sample.old.splitSubset.total, 'number');

  const md = formatMultilayerMarkdown(rep);
  assert.match(md, /## 每臂物理可行子集/);
  assert.match(md, /## 每臂等预算物理可行子集/);
  assert.match(md, /全池探索统计/);
});

test('整链：Markdown / JSON 落盘到 out/phase19/eval', async () => {
  const newCandidates = newCandidatesDefault();
  const rowsById = new Map([['n1', partRow('n1', 1, true)], ['neg', partRow('neg', -1, false)]]);
  const modelMetrics = new Map(newCandidates.map((c) => [c.model, c._metrics]));
  const { deps } = buildDeps({ newCandidates, rowsById, modelMetrics });
  const rep = await runMultilayerEval({ specs: [SPEC], catalog: CATALOG, deps, command: 'node tools/eval-multilayer.mjs --suite' });
  const jsonPath = path.join(TMP, 'report.json');
  const mdPath = path.join(TMP, 'report.md');
  const written = writeReportFiles(rep, { json: jsonPath, md: mdPath });
  assert.equal(written.length, 2);
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(parsed.schema, REPORT_SCHEMA);
  assert.ok(!JSON.stringify(parsed).includes('"model"'), 'JSON 不含 model');
  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /## 每臂全体（完整池）/);
  assert.match(md, /## 每臂等预算前缀/);
  assert.match(md, /## 原臂物理可行 split 子集/);
  assert.match(md, /## 算法选中者的实际收益与退化/);
});
