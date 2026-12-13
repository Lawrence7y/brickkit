// Phase 19-H —— 盲测结果与可达性事后对齐 CLI 的独立单元测试。
//
// 不跑真实照片、不读 out 历史、不联网。可达性模块（multilayer-reachability）与真实求解器都可能尚未
// 就位，因此这里**注入**小依赖验证本工具自身的接线与口径：
//   A. 先决策后读参考：诊断 → 两臂 generate → 两臂 select → 标 valid 复验 → 两臂 trace（全部不读参考）
//      → 之后才且只读一次参考。
//   B. 三个未命中阶段：可达但未入池的组件按签名对齐后分成「无包含区域 / 包含区域未访问 / 已访问但未命中」。
//   C. 空池：两臂无候选时保持基线、分母不除零；可达 0 时给出诚实说明（不冒充排名漏选）。
//   D. 对齐失败：trace 签名与候选不同序（长度 / 逐位不符）→ 样本失败、退出非 0。
//   E. 签名口径、阻断重叠计数、JSON/Markdown 落盘且不含整模 / 网格。
//
// 临时文件只落 out/phase19/reach-eval/。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { loadSuiteCatalog, ROOT } from '../tools/eval-candidate-reachability.mjs';
import { MULTILAYER_LIMIT } from '../tools/eval-multilayer.mjs';
import {
  REPORT_SCHEMA, MISS_STAGES, ARMS, REACH_MODULES,
  candidateSignature, signatureOfCandidate, assertTraceAligned,
  classifyCoverage, missStageOf, tallyBlockers,
  loadReachModules, runMultilayerReachEval,
  formatMultilayerReachMarkdown, formatStdoutSummary, writeReportFiles, USAGE,
} from '../tools/eval-multilayer-reach.mjs';

const TMP_ROOT = path.join(ROOT, 'out', 'phase19', 'reach-eval');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, `multilayer-reach-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

const CATALOG = loadSuiteCatalog();

// ── 常量与口径 ───────────────────────────────────────────────────────────────

test('常量与口径', () => {
  assert.equal(REPORT_SCHEMA, 'brickkit-phase19-multilayer-reach/1');
  assert.equal(MULTILAYER_LIMIT, 256);
  assert.deepEqual([...MISS_STAGES], ['noContainingRegion', 'containingUnvisited', 'visitedNotHit']);
  assert.deepEqual(ARMS.map((a) => a.arm), ['original', 'balanced']);
  assert.equal(ARMS.find((a) => a.arm === 'original').schedule, undefined, '原 19-A 不传 schedule');
  assert.equal(ARMS.find((a) => a.arm === 'balanced').schedule, 'balanced', 'balanced 显式传 schedule');
  assert.deepEqual(REACH_MODULES.map((m) => m.export),
    ['buildMultilayerIndex', 'traceMultilayerSearch', 'generateMultilayerCandidates', 'selectMultilayer', 'analyzeReachability']);
  assert.match(USAGE, /--suite/);
});

test('缺并行模块时报 MODULE_MISSING（不在本测试目录误判）', async () => {
  await assert.rejects(
    () => loadReachModules({ dir: path.join(TMP, 'no-such-dir') }),
    (err) => err && err.code === 'MODULE_MISSING',
  );
});

// ── 签名口径（与 multilayer-solver 的 candidateSignature 逐字一致）──────────────

test('candidateSignature：removedIds 排序 + addedKeys 归零网格单盒整数最小/最大角', () => {
  // 3020 = Plate 2x4，size [4,2]，h=1；放在 [0,0,0] 时单盒最小角 (0,0,0)、最大角 (4,1,2)。
  const added = [{ id: 'a1', part: '3020', at: [0, 0, 0], rot: 0, color: 7 }];
  const sig = candidateSignature(['z-removed', 'a-removed'], added, CATALOG);
  assert.equal(sig, JSON.stringify([
    ['a-removed', 'z-removed'],
    [JSON.stringify(['3020', 0, 0, 0, 4, 1, 2, 7])],
  ]));
  // y 以片计、最大角 = 最小角 + 尺寸；换位置整体平移，签名随之变化（坐标是绝对网格）。
  const moved = candidateSignature(['r'], [{ part: '3020', at: [2, 3, 1], rot: 0, color: 7 }], CATALOG);
  assert.equal(moved, JSON.stringify([['r'], [JSON.stringify(['3020', 2, 3, 1, 6, 4, 3, 7])]]));
});

test('signatureOfCandidate：从候选模型取 addedIds 对应零件', () => {
  const candidate = {
    id: 'c', removedIds: ['base-1'], addedIds: ['add-1'],
    model: { parts: [
      { id: 'base-1', part: '3020', at: [0, 0, 0], rot: 0, color: 1 },
      { id: 'add-1', part: '3020', at: [0, 0, 0], rot: 0, color: 1 },
    ] },
  };
  assert.equal(
    signatureOfCandidate(candidate, CATALOG),
    candidateSignature(['base-1'], [{ part: '3020', at: [0, 0, 0], rot: 0, color: 1 }], CATALOG),
  );
});

// ── 三阶段未命中（纯函数）────────────────────────────────────────────────────

const REGIONS = [
  { index: 0, ids: ['base-1'], visited: true },
  { index: 1, ids: ['region-two-id'], visited: false },
];

test('missStageOf：无包含区域 / 包含区域未访问 / 已访问但未命中', () => {
  assert.equal(missStageOf({ removedIds: ['nowhere'] }, REGIONS).stage, 'noContainingRegion');
  assert.equal(missStageOf({ removedIds: ['region-two-id'] }, REGIONS).stage, 'containingUnvisited');
  assert.equal(missStageOf({ removedIds: ['base-1'] }, REGIONS).stage, 'visitedNotHit');
  // 无 removedIds（纯新增无法定位）→ 不能归因到区域，按无包含区域处理。
  assert.equal(missStageOf({ removedIds: [] }, REGIONS).stage, 'noContainingRegion');
  // ids 超集（组件 ⊆ 区域 或 区域 ⊆ 组件）都算包含。
  assert.equal(missStageOf({ removedIds: ['base-1', 'extra'] }, REGIONS).stage, 'visitedNotHit');
  assert.equal(missStageOf({ removedIds: ['base-1'] }, [{ index: 9, ids: ['base-1', 'p2'], visited: true }]).stage, 'visitedNotHit');
});

test('classifyCoverage：按签名对齐，未入池分三阶段，非 eligible 不计；可达 0 说明诚实', () => {
  const S1 = candidateSignature(['base-1'], [{ part: '3020', at: [0, 0, 0], rot: 0, color: 1 }], CATALOG);
  const trace = { signatures: [S1], regions: REGIONS };
  const components = [
    { id: 'covered', removedIds: ['base-1'], signature: S1, eligible: true, physicalValid: true },
    { id: 'visnot', removedIds: ['base-1'], signature: 'SIG-X', eligible: true, physicalValid: true },
    { id: 'unvisited', removedIds: ['region-two-id'], signature: 'SIG-Y', eligible: true, physicalValid: true },
    { id: 'noregion', removedIds: ['nowhere'], signature: 'SIG-Z', eligible: true, physicalValid: true },
    { id: 'notvalid', removedIds: ['base-1'], signature: S1, eligible: true, physicalValid: false },
    { id: 'noteligible', removedIds: ['base-1'], signature: S1, eligible: false, physicalValid: true },
  ];
  const cov = classifyCoverage({ components, trace });
  assert.equal(cov.reachableValid, 4);
  assert.equal(cov.covered, 1);
  assert.equal(cov.missed, 3);
  assert.deepEqual(cov.stages, { noContainingRegion: 1, containingUnvisited: 1, visitedNotHit: 1 });
  assert.equal(cov.note, null);
  assert.deepEqual(cov.coveredIds, ['covered']);

  const empty = classifyCoverage({ components: [], trace });
  assert.equal(empty.reachableValid, 0);
  assert.equal(empty.covered, 0);
  assert.equal(empty.missed, 0);
  assert.match(empty.note, /可达且物理有效的组件为 0/, '可达 0 必须诚实说明');
});

test('tallyBlockers：颜色 / 形状 / 占据 / 超预算分列并注明重叠', () => {
  const comps = [
    { reasons: ['color'] },
    { reasons: ['shape'] },
    { reasons: ['occupancy'] },
    { reasons: ['over-budget'] },
    { reasons: ['color', 'shape'] },
  ];
  const b = tallyBlockers(comps);
  assert.equal(b.color, 2);
  assert.equal(b.shape, 2);
  assert.equal(b.occupancy, 1);
  assert.equal(b.overBudget, 1);
  assert.equal(b.multiReasonComponents, 1);
  assert.match(b.note, /重叠/);
});

// ── 注入式整链 ───────────────────────────────────────────────────────────────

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

const brick = (id, part, at, color = 1) => ({ id, part, at, rot: 0, color, step: 1 });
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
const truthModel = { parts: [brick('t1', '3020', [0, 0, 0])] };

const report = (m) => ({
  partIdentity: { partOnly: { f1: m.partOnly }, strict: { f1: m.partColor } },
  connectionGraph: { overall: { f1: m.connection } },
  poseAlignment: { positionAccuracy: m.position, transform: { yaw: 0, mirrorX: false, mirrorZ: false, translationPlatesY: [0, 0, 0] } },
});
const partRow = (id, netMatches, allAddedExact) => ({
  id, addedCount: 1, removedCount: 1, addedMatches: Math.max(0, netMatches), removedMatches: 0,
  allAddedExact, netMatches, added: [], removed: [],
});

function makeCandidate(id, { part = '3020', at = [0, 0, 0], valid = true, crossLayer = true, removedIds = ['base-1'], metrics } = {}) {
  const addedId = `add-${id}`;
  return {
    id, kind: 'multilayer',
    model: { parts: [brick(addedId, part, at)] },
    removedIds, addedIds: [addedId],
    physical: { valid, reasons: valid ? [] : ['overlap'] }, crossLayer,
    _metrics: metrics || { partOnly: 0.55, partColor: 0.45, connection: 0.35, position: 0.25 },
  };
}

function traceOf(candidates, regions, schedule = 'default', over = {}) {
  return {
    schedule,
    regions,
    signatures: candidates.map((c) => signatureOfCandidate(c, CATALOG)),
    candidateMeta: [], eligibleIds: [], protectedIds: [], stats: {},
    ...over,
  };
}

/**
 * 注入桩：`scenario` 控制两臂候选 / trace / 可达性组件与最终选择。
 *  - 'full'：两臂均有候选；original 覆盖三阶段，balanced 选中 o-b1。
 *  - 'empty'：两臂均无候选、可达组件为空（可达 0）。
 *  - 'alignFail'：original 的 trace 少一个签名（长度不一致）。
 */
function buildDeps({ calls = [], scenario = 'full' } = {}) {
  const log = (name, fn) => (...args) => { calls.push(name); return fn(...args); };

  const defaultComponents = () => {
    const S1 = signatureOfCandidate(makeCandidate('o1'), CATALOG);
    return [
      { id: 'covered', removedIds: ['base-1'], truthIds: [], signature: S1, eligible: true, physicalValid: true, reasons: [], crossLayer: true },
      { id: 'visnot', removedIds: ['base-1'], truthIds: [], signature: 'SIG-NOT-IN-POOL-1', eligible: true, physicalValid: true, reasons: [], crossLayer: true },
      { id: 'unvisited', removedIds: ['region-two-id'], truthIds: [], signature: 'SIG-NOT-IN-POOL-2', eligible: true, physicalValid: true, reasons: [], crossLayer: true },
      { id: 'noregion', removedIds: ['nowhere'], truthIds: [], signature: 'SIG-NOT-IN-POOL-3', eligible: true, physicalValid: true, reasons: ['color'], crossLayer: false },
      { id: 'notvalid', removedIds: ['base-1'], truthIds: [], signature: 'SIG-NOT-IN-POOL-4', eligible: true, physicalValid: false, reasons: ['occupancy'], crossLayer: false },
    ];
  };

  let originalCandidates = [];
  let balancedCandidates = [];
  let originalRegions = [];
  let balancedRegions = [];
  let components = [];
  let originalDecision = { selectedId: null, rows: [] };
  let balancedDecision = { selectedId: null, rows: [] };
  let originalTrace = null;
  let balancedTrace = null;

  if (scenario === 'full') {
    originalCandidates = [makeCandidate('o1'), makeCandidate('o2', { at: [1, 0, 0] })];
    balancedCandidates = [makeCandidate('b1', { at: [0, 0, 0] })];
    originalRegions = [
      { index: 0, ids: ['base-1'], visited: true },
      { index: 1, ids: ['region-two-id'], visited: false },
    ];
    balancedRegions = [{ index: 0, ids: ['base-1'], visited: true }];
    components = defaultComponents();
    originalDecision = {
      selectedId: 'o1',
      rows: [
        { id: 'o1', eligible: true, score: 0.9, reason: '选中' },
        { id: 'o2', eligible: false, score: 0, reason: '未选中' },
      ],
    };
    balancedDecision = {
      selectedId: 'b1',
      rows: [{ id: 'b1', eligible: true, score: 0.8, reason: '选中' }],
    };
    originalTrace = traceOf(originalCandidates, originalRegions, 'default');
    balancedTrace = traceOf(balancedCandidates, balancedRegions, 'balanced');
  } else if (scenario === 'empty') {
    originalCandidates = [];
    balancedCandidates = [];
    originalRegions = [];
    balancedRegions = [];
    components = [];
    originalDecision = { selectedId: null, rows: [] };
    balancedDecision = { selectedId: null, rows: [] };
    originalTrace = traceOf([], [], 'default');
    balancedTrace = traceOf([], [], 'balanced');
  } else if (scenario === 'alignFail') {
    // balanced 正常；original 的 trace 与候选不同序（少一个签名）。
    originalCandidates = [makeCandidate('o1'), makeCandidate('o2', { at: [1, 0, 0] })];
    balancedCandidates = [makeCandidate('b1', { at: [0, 0, 0] })];
    originalRegions = [{ index: 0, ids: ['base-1'], visited: true }];
    balancedRegions = [{ index: 0, ids: ['base-1'], visited: true }];
    components = [];
    originalDecision = {
      selectedId: null,
      rows: [
        { id: 'o1', eligible: false, score: 0, reason: '未选中' },
        { id: 'o2', eligible: false, score: 0, reason: '未选中' },
      ],
    };
    balancedDecision = {
      selectedId: null,
      rows: [{ id: 'b1', eligible: false, score: 0, reason: '未选中' }],
    };
    const sigs = originalCandidates.map((c) => signatureOfCandidate(c, CATALOG));
    originalTrace = { schedule: 'default', regions: originalRegions, signatures: sigs.slice(0, -1), stats: {} };
    balancedTrace = traceOf(balancedCandidates, balancedRegions, 'balanced');
  }

  // 每个候选模型的四指标：有效者用自身 metrics，其余回退基线。
  const modelMetrics = new Map();
  for (const c of [...originalCandidates, ...balancedCandidates]) modelMetrics.set(c.model, c._metrics);

  const rowsById = new Map();
  const allRows = [
    ['o1', partRow('o1', 1, true)], ['o2', partRow('o2', -1, false)],
    ['b1', partRow('b1', 2, true)],
  ];
  for (const [id, row] of allRows) rowsById.set(id, row);

  let generateCall = 0;
  return {
    diagnoseSample: log('diagnoseSample', async () => ({ visualHull })),
    buildMultilayerIndex: log('buildMultilayerIndex', () => ({ variants: [], at: null, stats: {} })),
    generateMultilayerCandidates: log('generateMultilayerCandidates', () => {
      generateCall++;
      return generateCall === 1
        ? { candidates: originalCandidates, stats: { attempted: originalCandidates.length } }
        : { candidates: balancedCandidates, stats: { attempted: balancedCandidates.length } };
    }),
    selectMultilayer: log('selectMultilayer', ({ candidates }) => (
      candidates === originalCandidates ? originalDecision : balancedDecision
    )),
    traceMultilayerSearch: log('traceMultilayerSearch', () => (
      calls.filter((c) => c === 'traceMultilayerSearch').length === 1 ? originalTrace : balancedTrace
    )),
    compareLocalParts: log('compareLocalParts', ({ replay }) => ({
      origin: [0, 0, 0],
      rows: replay.candidates.map((c) => rowsById.get(c.id) || partRow(c.id, 0, false)),
    })),
    evaluateAgainstGroundTruth: log('evaluateAgainstGroundTruth', (model) => (
      model === BASELINE ? report(BL_METRICS) : report(modelMetrics.get(model) || BL_METRICS)
    )),
    analyzeReachability: log('analyzeReachability', () => ({ origin: [0, 0, 0], components, stats: {} })),
    readTruth: log('readTruth', () => truthModel),
  };
}

test('整链：先决策后读参考 + 三阶段覆盖 + 两臂选中 + JSON 不含整模/网格', async () => {
  const calls = [];
  const deps = buildDeps({ calls, scenario: 'full' });
  const rep = await runMultilayerReachEval({ specs: [SPEC], catalog: CATALOG, deps, now: () => '2026-01-01T00:00:00.000Z' });

  const idx = (name) => calls.indexOf(name);
  assert.ok(idx('diagnoseSample') >= 0 && idx('diagnoseSample') < idx('readTruth'), '诊断先于读参考');
  assert.ok(idx('buildMultilayerIndex') < idx('readTruth'), '建索引先于读参考');
  assert.equal(calls.filter((c) => c === 'generateMultilayerCandidates').length, 2, '两臂各生成一次');
  assert.equal(calls.filter((c) => c === 'selectMultilayer').length, 2, '两臂各选择一次');
  assert.equal(calls.filter((c) => c === 'traceMultilayerSearch').length, 2, '两臂各追踪一次');
  assert.equal(calls.filter((c) => c === 'readTruth').length, 1, '每样本只读一次参考');
  for (const name of ['generateMultilayerCandidates', 'selectMultilayer', 'traceMultilayerSearch']) {
    assert.ok(idx(name) < idx('readTruth'), `${name} 必须先于读参考`);
  }
  // 生成早于选择；两臂追踪在两次选择之后。
  assert.ok(idx('generateMultilayerCandidates') < idx('selectMultilayer'), '生成先于选择');
  const firstTrace = calls.indexOf('traceMultilayerSearch');
  assert.ok(idx('selectMultilayer') < firstTrace, '选择先于追踪');

  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.baseline.partOnly, 0.5);
  assert.equal(sample.budget.candidateLimit, 256);
  assert.equal(sample.budget.originalPool, 2);
  assert.equal(sample.budget.balancedPool, 1);
  assert.equal(sample.budget.prefix, 1);

  // 两臂独立选中。
  assert.equal(sample.original.selectedId, 'o1');
  assert.equal(sample.original.selectedMetrics.partOnly, 0.55);
  assert.equal(sample.original.selected.keptBaseline, false);
  assert.equal(sample.balanced.selectedId, 'b1');
  assert.equal(sample.balanced.selectedMetrics.partOnly, 0.55);
  assert.deepEqual(rep.summary.originalSelected, ['unit']);
  assert.deepEqual(rep.summary.balancedSelected, ['unit']);

  // 两臂 trace 同序对齐。
  assert.equal(sample.original.trace.aligned, true);
  assert.equal(sample.balanced.trace.aligned, true);
  assert.equal(sample.original.trace.signatures, 2);
  assert.equal(sample.balanced.trace.signatures, 1);

  // 三阶段覆盖（original）：可达有效 4（另有 1 个 physicalValid=false 不计），覆盖 1，漏检 3。
  const cov = sample.original.coverage;
  assert.equal(cov.reachableValid, 4);
  assert.equal(cov.covered, 1);
  assert.equal(cov.missed, 3);
  assert.deepEqual(cov.stages, { noContainingRegion: 1, containingUnvisited: 1, visitedNotHit: 1 });
  assert.deepEqual(cov.coveredIds, ['covered']);

  // 可达性附属结果：阻断计数（颜色 1 / 占据 1）与组件明细。
  assert.equal(sample.reachability.blockers.color, 1);
  assert.equal(sample.reachability.blockers.occupancy, 1);
  assert.equal(sample.reachability.components.length, 5);

  // JSON 不含完整模型 / 网格 / 真值。
  const text = JSON.stringify(rep);
  assert.ok(!text.includes('"model"'), '报告不应含 model 字段');
  assert.ok(!text.includes('"grid"'), '报告不应含 grid 字段');
  assert.equal(sample.source.partAccurate, true);
  assert.equal(sample.source.bom, false);
  assert.equal(sample.source.priors, false);
});

test('整链：空池保持基线，可达 0 诚实说明，分母不除零', async () => {
  const deps = buildDeps({ scenario: 'empty' });
  const rep = await runMultilayerReachEval({ specs: [SPEC], catalog: CATALOG, deps });
  const sample = rep.samples.unit;
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.original.selectedId, null);
  assert.equal(sample.balanced.selectedId, null);
  assert.equal(sample.original.selected.keptBaseline, true);
  assert.equal(sample.original.selectedMetrics.partOnly, BL_METRICS.partOnly);
  assert.equal(sample.original.summary.total, 0);
  assert.equal(sample.balanced.summary.total, 0);
  assert.equal(sample.budget.prefix, 0);
  assert.equal(sample.original.coverage.reachableValid, 0);
  assert.match(sample.original.coverage.note, /可达且物理有效的组件为 0/);
  assert.match(sample.reachability.note, /可达且物理有效的组件为 0/);
  assert.equal(sample.reachability.blockers.multiReasonComponents, 0);
});

test('整链：trace 与候选不同序（长度不符）→ 样本失败、退出非 0 依据', async () => {
  const deps = buildDeps({ scenario: 'alignFail' });
  const rep = await runMultilayerReachEval({ specs: [SPEC], catalog: CATALOG, deps });
  assert.equal(rep.samples.unit.ok, false);
  assert.deepEqual(rep.summary.failed, ['unit']);
  assert.match(rep.samples.unit.error, /同序对齐|签名数|不一致/);
});

test('整链：trace 签名逐位不符 → 样本失败', () => {
  const candidates = [makeCandidate('o1'), makeCandidate('o2', { at: [1, 0, 0] })];
  const good = traceOf(candidates, [], 'default');
  assert.doesNotThrow(() => assertTraceAligned(good, candidates, CATALOG, 'u'));
  const bad = { ...good, signatures: [good.signatures[0], 'WRONG'] };
  assert.throws(() => assertTraceAligned(bad, candidates, CATALOG, 'u'), /同序对齐|签名/);
  // 长度不符同样失败。
  assert.throws(() => assertTraceAligned({ ...good, signatures: good.signatures.slice(1) }, candidates, CATALOG, 'u'), /签名数|不一致/);
});

test('整链：Markdown / JSON 落盘到 out/phase19/reach-eval', async () => {
  const deps = buildDeps({ scenario: 'full' });
  const rep = await runMultilayerReachEval({
    specs: [SPEC], catalog: CATALOG, deps, command: 'node tools/eval-multilayer-reach.mjs --suite',
  });
  const jsonPath = path.join(TMP, 'reach.json');
  const mdPath = path.join(TMP, 'reach.md');
  const written = writeReportFiles(rep, { json: jsonPath, md: mdPath });
  assert.equal(written.length, 2);
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(parsed.schema, REPORT_SCHEMA);
  assert.ok(!JSON.stringify(parsed).includes('"model"'), 'JSON 不含 model');
  const md = fs.readFileSync(mdPath, 'utf8');
  assert.match(md, /Phase 19-H/);
  assert.match(md, /## 逐样本对照/);
  assert.match(md, /## 可达性对齐/);
  assert.match(md, /合成控制（合成组）/);
  assert.match(formatStdoutSummary(rep), /Phase 19-H/);
});

// 样本分组：灯笼（真实照片 / 重建参考组）与合成组必须区分（用最小失败报告直测纯渲染）。
test('Markdown 分组：灯笼重建参考组与合成组区分', () => {
  const rep = {
    schema: REPORT_SCHEMA,
    generatedAt: '2026-01-01T00:00:00.000Z',
    elapsedMs: 0,
    models: ['lantern', 'cottage'],
    offlineLimits: [],
    summary: { samples: 2, scored: 0, failed: ['lantern', 'cottage'], candidateLimit: 256 },
    samples: {
      lantern: {
        id: 'lantern', ok: false, error: '注入失败',
        source: { nature: 'real-photos', truthKind: 'reconstructed-reference', note: '灯笼重建参考' },
      },
      cottage: {
        id: 'cottage', ok: false, error: '注入失败',
        source: { nature: 'synthetic-photos', truthKind: 'declared-truth', note: '小屋合成' },
      },
    },
  };
  const md = formatMultilayerReachMarkdown(rep);
  assert.match(md, /真实照片 \/ 重建参考（重建参考组）/);
  assert.match(md, /合成控制（合成组）/);
  assert.match(md, /灯笼为真实照片但参考是 v10 重建模型/);
});
