// Phase 18-B / 任务 B4 —— 离线砖缝选择 A/B 评测 CLI 的独立测试。
//
// 覆盖范围（不跑真实照片诊断、不依赖三个 18-B 模块的真实实现）：
//   · 顺序铁律：诊断 → 重放 → 选择 B → 读真值 → 评分；选择器只拿到 replay/catalog/grid，
//     选择抛错时真值一次都没被读过；
//   · A/B 结果匹配：A 取 scoreReplay().selected、B 取选中候选的 metrics（不重算），
//     差值、双指标/物理可行参照集、弃权（selectedId = null）保持 A；
//   · 判据/对齐异常必须失败：rows 非一一对应、selectedId 不在候选、未标 eligible、
//     物理不可行、双审计不过、真值空、Visual Hull 降级、缺彩色视角；
//   · 形状校验与瘦身：观测状态/测量结论自洽、观测上限与 omitted 披露、重复 id；
//   · 模块装配：动态加载（含 MODULE_MISSING）与 bindSeamSelect 的实参转发；
//   · 中文 Markdown：A/B 四指标与差值、计数、18-A 60 个定位、双审计披露、局限；
//   · 报告落盘：只写显式指定的 json/md、无 BOM、无模型/网格/像素；
//   · CLI 子进程：--help 退出 0、缺 --suite / 未知模型退出 2。
//
// 双审计用真实 `validate`（真实目录 + 单件模型），因此也顺带核对「基线既存 step-order
// 告警保留并披露、只有新增结构性告警才判失败」。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { FORMAT } from '../src/core/core.js';
import {
  ROOT, USAGE, METRIC_KEYS, SEAM_MODULES, MAX_OBS_PER_ROW, PHASE18A_BOTH_IMPROVED_VALID,
  loadSuiteCatalog, selectSpecs,
  reasonCounts, slimObservation, slimSeamRow, validateSeamSelection, auditModel,
  assertCandidateAlignsWithBaseline, loadSeamModules, bindSeamSelect,
  runSeamSuite, formatSeamMarkdown, formatStdoutSummary, writeReportFiles,
} from '../tools/eval-seam-selection.mjs';
import { assertNoHeavy as assertNoHeavyFrom18A } from '../tools/eval-candidate-reachability.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-seam-selection.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `phase18b-eval-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

/** 真实目录（双审计要用真实件定义；只读一次）。 */
const CATALOG = loadSuiteCatalog();

// ── 夹具：注入用的模型 / 网格 / 重放 / 选择 / 评分 ─────────────────────────────

const PART = (over = {}) => ({ id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, color: 1, step: 1, ...over });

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

const baselineModel = () => ({ format: FORMAT, parts: [PART()] });
const truthModel = () => ({ format: FORMAT, parts: [PART({ color: 2 })] });

/** 每次新建：grid 上有方法、colorViews 带彩色图，不能被 JSON 克隆。 */
function makeVh(over = {}) {
  return {
    enabled: true,
    degraded: false,
    strategyUsed: 'visual-hull',
    voxelCount: 7,
    dimsSource: 'command-line',
    model: baselineModel(),
    grid: {
      xStuds: 6, yPlates: 4, zStuds: 6,
      get() { return null; }, idx() { return 0; }, inBounds() { return true; },
      colorViews: [{ photoId: 'photo-a', colorImg: { w: 2, h: 2 } }],
    },
    ...over,
  };
}

function makeCandidate(id, { part = '3001', addedId = 'p9', valid = true, supported = false } = {}) {
  return {
    id,
    kind: 'split',
    model: { format: FORMAT, parts: [{ id: addedId, part, at: [1, 0, 0], rot: 0, color: 2, step: 1 }] },
    removedIds: ['p1'],
    addedIds: [addedId],
    evidence: { supported, reason: supported ? 'ok' : 'unseen-seam', score: null },
    physical: { valid, reasons: valid ? [] : ['overlap'] },
  };
}

function makeReplay(model, over = {}) {
  return {
    baseline: model,
    selected: model,
    search: { attempted: 2, examined: 0, accepted: 0, rejected: { evidence: 2 }, regions: [] },
    candidates: [makeCandidate('candidate-1'), makeCandidate('candidate-2')],
    ...over,
  };
}

const observation = (over = {}) => ({
  photoId: 'photo-a',
  dir: [0, 0, 1],
  state: 'strong',
  why: 'seam-window',
  profile: { state: 'seam', score: 0.8, reason: '窄暗线', offsetPx: 0.25 },
  ...over,
});

function makeRows(replay, { eligibleIds = [], reason = 'insufficient-views' } = {}) {
  return replay.candidates.map((c) => {
    const eligible = eligibleIds.includes(c.id);
    return {
      id: c.id,
      eligible,
      reason: eligible ? 'ok' : reason,
      score: eligible ? 0.9 : 0,
      groups: [{ key: 'seam-1', change: 'new', observations: [observation()] }],
    };
  });
}

const metricsOf = (partOnly, connection = partOnly) => ({
  partOnly, partColor: partOnly, connection, position: 0.5,
});

function makeScore(replay) {
  const baseline = metricsOf(0.5);
  const candidates = replay.candidates.map((c, i) => ({
    id: c.id,
    kind: c.kind,
    removedIds: [...c.removedIds],
    addedIds: [...c.addedIds],
    evidence: { ...c.evidence },
    physical: { ...c.physical },
    // candidate-1 双指标同升且可行；candidate-2 两项都低于基线。
    metrics: i === 0 ? metricsOf(0.6, 0.55) : metricsOf(0.4, 0.45),
    improved: i === 0,
    validImproved: i === 0,
    missed: i === 0,
  }));
  return {
    ok: true,
    baseline,
    selected: { ...baseline },
    bestCandidate: { id: candidates[0].id, metrics: { ...candidates[0].metrics } },
    bestPhysical: { id: candidates[0].id, metrics: { ...candidates[0].metrics } },
    counts: { total: 2, supported: 0, valid: 2, improved: 1, validImproved: 1, missed: 1 },
    rejections: { 'unseen-seam': 2 },
    candidates,
    connectionImprovedValid: 1,
    bothMetricsImproved: 1,
    bothMetricsImprovedValid: 1,
  };
}

/** 注入依赖 + 调用日志；`selectBySeams` 收到的实参也被记下来供断言。 */
function makeDeps({ log = [], select = null, score = null, truth = null, vh = null } = {}) {
  const seen = { selectPayload: null, diagnosed: null };
  const deps = {
    diagnoseSample: async ({ spec, catalog }) => {
      log.push('diagnose');
      seen.diagnosed = { spec, catalog };
      return { visualHull: vh ? vh() : makeVh() };
    },
    replayCandidates: ({ model, catalog, grid }) => {
      log.push('replay');
      return makeReplay(model);
    },
    selectBySeams: (payload) => {
      log.push('select');
      seen.selectPayload = payload;
      return select ? select(payload.replay, payload) : { selectedId: 'candidate-1', rows: makeRows(payload.replay, { eligibleIds: ['candidate-1'] }) };
    },
    readTruth: (spec) => {
      log.push('truth');
      return truth === null ? truthModel() : truth;
    },
    scoreReplay: ({ replay }) => {
      log.push('score');
      return score ? score(replay) : makeScore(replay);
    },
  };
  return { deps, seen };
}

async function runOne(deps, spec = SPEC) {
  return runSeamSuite({
    specs: [spec],
    catalog: CATALOG,
    deps,
    now: () => '2026-01-01T00:00:00.000Z',
    command: 'node tools/eval-seam-selection.mjs --suite',
  });
}

// ── 顺序铁律：先选择、后读真值 ────────────────────────────────────────────────

test('每样本顺序为 诊断 → 重放 → 选择 → 读真值 → 评分', async () => {
  const log = [];
  const { deps } = makeDeps({ log });
  await runOne(deps);
  assert.deepEqual(log, ['diagnose', 'replay', 'select', 'truth', 'score']);
  assert.ok(log.indexOf('select') < log.indexOf('truth'), '选择必须在读真值之前');
});

test('选择器只拿到 replay / catalog / grid，不拿真值，也不拿模型文字以外的样本信息', async () => {
  const { deps, seen } = makeDeps({});
  await runOne(deps);
  assert.deepEqual(Object.keys(seen.selectPayload).sort(), ['catalog', 'grid', 'replay']);
  assert.equal(seen.selectPayload.catalog, CATALOG, '必须复用同一目录');
  assert.ok(Array.isArray(seen.selectPayload.replay.candidates));
  assert.equal(seen.selectPayload.truth, undefined);
  // replay 内部也不得夹带真值。
  assert.ok(!JSON.stringify(Object.keys(seen.selectPayload.replay)).includes('truth'));
});

test('诊断收到原样的样本定义与目录（同尺寸同输入，不被替换）', async () => {
  const log = [];
  const { deps, seen } = makeDeps({ log });
  await runOne(deps);
  assert.equal(seen.diagnosed.spec, SPEC, '样本定义必须原样透传（不改尺寸、不换照片）');
  assert.equal(seen.diagnosed.spec.id, SPEC.id);
  assert.deepEqual(seen.diagnosed.spec.dims, SPEC.dims);
  assert.equal(seen.diagnosed.spec.photos, SPEC.photos);
  assert.equal(seen.diagnosed.spec.dir, SPEC.dir);
  assert.equal(seen.diagnosed.spec.truth, SPEC.truth);
  assert.equal(seen.diagnosed.catalog, CATALOG);
  // 内置样本集合不受影响（--models 子集仍走同一批 spec）。
  assert.deepEqual(selectSpecs(['lantern']).map((s) => s.id), ['lantern']);
});

test('选择抛错时真值一次都没被读取，样本失败并计入 summary', async () => {
  const log = [];
  const { deps } = makeDeps({ log, select: () => { throw new Error('缝诊断预算耗尽'); } });
  const report = await runOne(deps);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /缝诊断预算耗尽/);
  assert.deepEqual(report.summary.failed, [SPEC.id]);
  assert.ok(!log.includes('truth'), '选择失败后不得读真值');
  assert.ok(!log.includes('score'));
});

// ── A/B 结果匹配与弃权 ───────────────────────────────────────────────────────

test('A 取生产 selected、B 取选中候选的 metrics，差值按四项计算', async () => {
  const report = await runOne(makeDeps({}).deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, true);
  assert.deepEqual(s.production.metrics, { partOnly: 0.5, partColor: 0.5, connection: 0.5, position: 0.5 });
  assert.equal(s.experiment.selectedId, 'candidate-1');
  assert.deepEqual(s.experiment.metrics, { partOnly: 0.6, partColor: 0.6, connection: 0.55, position: 0.5 });
  assert.equal(s.delta.partOnly, 0.1);
  assert.equal(s.delta.connection, 0.05);
  assert.equal(s.delta.partColor, 0.1);
  assert.equal(s.gain.partOnly, true);
  assert.equal(s.gain.connection, true);
  assert.equal(s.experiment.target.eligible, true);
  assert.equal(s.experiment.target.physicalValid, true);
  assert.deepEqual(report.summary.picks, [{ sample: SPEC.id, id: 'candidate-1' }]);
});

test('选中者必须是 eligible 且物理可行；参照集与拒因分布可定位 18-A 的 60 个口径', async () => {
  const report = await runOne(makeDeps({}).deps);
  const s = report.samples[SPEC.id];
  const reference = s.candidates.filter((c) => c.bothImprovedValid);
  assert.deepEqual(reference.map((c) => c.id), ['candidate-1']);
  assert.equal(s.phase18a.bothImprovedValid, 1);
  assert.equal(s.phase18a.eligible, 1);
  assert.deepEqual(s.phase18a.eligibleIds, ['candidate-1']);
  assert.equal(s.phase18a.selected, 'candidate-1');
  assert.deepEqual(s.phase18a.rejectedReasons, {});
  assert.equal(s.countsConsistency.bothImprovedValidMatches, true);
  // 全样本拒因分布：只统计未可选者。
  assert.deepEqual(s.seam.rejectionReasons, { 'insufficient-views': 1 });
  assert.deepEqual(report.summary.rejectionReasons, { 'insufficient-views': 1 });
  assert.equal(PHASE18A_BOTH_IMPROVED_VALID.total, 60);
});

test('18-A 参照集里被拒的候选按选择器原因计数（不会退化成 unspecified）', async () => {
  const { deps } = makeDeps({
    select: (replay) => ({ selectedId: null, rows: makeRows(replay, { reason: 'insufficient-views' }) }),
  });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.phase18a.bothImprovedValid, 1);
  assert.equal(s.phase18a.eligible, 0);
  assert.deepEqual(s.phase18a.rejectedReasons, { 'insufficient-views': 1 });
  assert.match(formatSeamMarkdown(report), /"insufficient-views":1/);
});

test('弃权（selectedId = null）时 B 保持 A、差值为 0、不构成任何提升', async () => {
  const log = [];
  const { deps } = makeDeps({
    log,
    select: (replay) => ({ selectedId: null, rows: makeRows(replay, { reason: 'flat-region' }) }),
  });
  const report = await runOne(deps);
  const s = report.samples[SPEC.id];
  assert.equal(s.ok, true);
  assert.equal(s.experiment.abstained, true);
  assert.equal(s.experiment.selectedId, null);
  assert.equal(s.experiment.target, null);
  assert.deepEqual(s.experiment.metrics, s.production.metrics);
  for (const key of METRIC_KEYS) assert.equal(s.delta[key], 0);
  assert.deepEqual(s.gain, { partOnly: false, connection: false });
  assert.deepEqual(report.summary.abstained, [SPEC.id]);
  assert.deepEqual(report.summary.noGain, [SPEC.id]);
  assert.deepEqual(report.summary.picks, []);
  assert.equal(report.summary.anyGain, false);
  // 弃权是正常输出：样本仍然是 ok，退出码由 failed 决定。
  assert.deepEqual(report.summary.failed, []);
});

// ── 判据 / 对齐异常必须失败 ──────────────────────────────────────────────────

const failureCases = [
  {
    name: 'rows 与候选不是一一对应',
    select: (replay) => ({ selectedId: null, rows: makeRows(replay).slice(1) }),
    match: /一一对应/,
  },
  {
    name: 'selectedId 不在候选里',
    select: (replay) => ({ selectedId: 'candidate-999', rows: makeRows(replay) }),
    match: /不在 rows/,
  },
  {
    name: '选中行未标 eligible',
    select: (replay) => ({ selectedId: 'candidate-2', rows: makeRows(replay, { eligibleIds: ['candidate-1'] }) }),
    match: /eligible/,
  },
  {
    name: '观测状态不在枚举内',
    select: (replay) => ({
      selectedId: null,
      rows: makeRows(replay).map((r) => ({
        ...r, groups: [{ key: 's', change: 'new', observations: [observation({ state: 'maybe' })] }],
      })),
    }),
    match: /state 不在/,
  },
];

for (const c of failureCases) {
  test(`判据异常必须失败：${c.name}`, async () => {
    const report = await runOne(makeDeps({ select: c.select }).deps);
    const s = report.samples[SPEC.id];
    assert.equal(s.ok, false);
    assert.match(s.error, c.match);
    assert.deepEqual(report.summary.failed, [SPEC.id]);
  });
}

test('选中候选物理不可行时失败', async () => {
  const replay2 = (model) => makeReplay(model, {
    candidates: [makeCandidate('candidate-1', { valid: false }), makeCandidate('candidate-2')],
  });
  const { deps } = makeDeps({ score: null });
  const deps2 = {
    ...deps,
    replayCandidates: ({ model }) => replay2(model),
    selectBySeams: (payload) => ({
      selectedId: 'candidate-1',
      rows: makeRows(payload.replay, { eligibleIds: ['candidate-1'] }),
    }),
  };
  const report = await runOne(deps2);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /physical\.valid/);
});

test('实际 B 的双审计不通过时失败（未知件号 → 结构错误）', async () => {
  const replay2 = (model) => makeReplay(model, {
    candidates: [makeCandidate('candidate-1', { part: 'nope-999' }), makeCandidate('candidate-2')],
  });
  const { deps } = makeDeps({});
  const deps2 = {
    ...deps,
    replayCandidates: ({ model }) => replay2(model),
    selectBySeams: (payload) => ({
      selectedId: 'candidate-1',
      rows: makeRows(payload.replay, { eligibleIds: ['candidate-1'] }),
    }),
  };
  const report = await runOne(deps2);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /双审计未通过/);
});

test('候选与基线件数不守恒时失败（对齐异常）', async () => {
  const replay2 = (model) => makeReplay(model, {
    candidates: [{ ...makeCandidate('candidate-1'), removedIds: [], addedIds: ['p9'] }, makeCandidate('candidate-2')],
  });
  const { deps } = makeDeps({});
  const deps2 = {
    ...deps,
    replayCandidates: ({ model }) => replay2(model),
    selectBySeams: (payload) => ({
      selectedId: 'candidate-1',
      rows: makeRows(payload.replay, { eligibleIds: ['candidate-1'] }),
    }),
  };
  const report = await runOne(deps2);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /未对齐/);
});

test('真值缺失 / 为空时失败', async () => {
  const report = await runOne(makeDeps({ truth: { format: FORMAT, parts: [] } }).deps);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /真值无效/);
});

test('Visual Hull 降级时失败', async () => {
  const report = await runOne(makeDeps({ vh: () => makeVh({ degraded: true, reason: 'no-color' }) }).deps);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /降级/);
});

test('网格缺彩色视角时失败（拒绝把缺输入当成弃权）', async () => {
  const vh = () => {
    const v = makeVh();
    return { ...v, grid: { ...v.grid, colorViews: [] } };
  };
  const report = await runOne(makeDeps({ vh }).deps);
  assert.equal(report.samples[SPEC.id].ok, false);
  assert.match(report.samples[SPEC.id].error, /彩色视角/);
});

test('评分模块抛错时失败样本、其余样本继续', async () => {
  const log = [];
  const { deps } = makeDeps({ log, score: () => { const e = new Error('评分失败·E_EVAL'); e.code = 'E_EVAL'; throw e; } });
  const second = { ...SPEC, id: 't-sample-2', photos: 'mem://photos2.json' };
  const report = await runSeamSuite({ specs: [SPEC, second], catalog: CATALOG, deps, now: () => 'T' });
  assert.equal(report.summary.failed.length, 2);
  assert.equal(report.summary.scored, 0);
  assert.equal(report.summary.totalCandidates, 0);
  assert.deepEqual(report.summary.failed, ['t-sample', 't-sample-2']);
});

// ── 双审计与基线告警披露 ─────────────────────────────────────────────────────

test('基线既存 step-order 告警保留并披露，不算失败', async () => {
  const reversed = {
    format: FORMAT,
    parts: [
      { id: 'top', part: '3001', at: [0, 3, 0], rot: 0, color: 1, step: 1 },
      { id: 'bot', part: '3001', at: [0, 0, 0], rot: 0, color: 1, step: 2 },
    ],
  };
  const baselineAudit = auditModel({ model: reversed, catalog: CATALOG });
  assert.ok(baselineAudit.warnings['step-order'] >= 1, '夹具必须真的带 step-order 告警');
  const audit = auditModel({ model: reversed, catalog: CATALOG, baselineWarnings: baselineAudit.warnings });
  assert.equal(audit.ok, true);
  assert.deepEqual(audit.reasons, []);
  assert.deepEqual(audit.newWarningCodes, []);
  assert.equal(audit.connectedComponents, 1);
  // 若基线告警未被声明，同样的 step-order 会被视为新增 → 失败。
  const strict = auditModel({ model: reversed, catalog: CATALOG, baselineWarnings: { 'step-order': 0, unrelated: 1 } });
  assert.equal(strict.ok, true, 'step-order 属于一贯允许的基线码');
  const versionAudit = auditModel({ model: { ...reversed, version: '0.0' }, catalog: CATALOG, baselineWarnings: {} });
  assert.deepEqual(versionAudit.newWarningCodes, ['version']);
  assert.equal(versionAudit.ok, false);
});

test('报告在双审计区块披露基线与实际 B 的告警码', async () => {
  const report = await runOne(makeDeps({}).deps);
  const md = formatSeamMarkdown(report);
  assert.match(md, /双审计与基线告警披露/);
  assert.match(md, /基线固有告警/);
  const s = report.samples[SPEC.id];
  assert.equal(typeof s.audit.baselineWarnings, 'object');
  assert.equal(s.audit.applied.ok, true);
  assert.deepEqual(s.audit.applied.errors, []);
  assert.equal(s.audit.applied.connectedComponents, 1);
});

test('assertCandidateAlignsWithBaseline 承认合法增删、拒绝错位', () => {
  const baseline = { parts: [PART()] };
  assert.equal(assertCandidateAlignsWithBaseline(baseline, makeCandidate('c')), true);
  assert.throws(() => assertCandidateAlignsWithBaseline(baseline, {
    ...makeCandidate('c'), model: { format: FORMAT, parts: [] },
  }), /件数不守恒/);
  const declaredButAbsent = makeCandidate('c');
  assert.throws(() => assertCandidateAlignsWithBaseline(baseline, {
    ...declaredButAbsent, addedIds: ['declared-only'],
  }), /addedIds/);
});

// ── 形状校验与瘦身 ───────────────────────────────────────────────────────────

test('观测状态与测量结论各自枚举、不强制绑定（B1/B2 各自定义）', () => {
  const slim = slimObservation(observation({ state: 'unclear', profile: { state: 'unclear', score: 0.3, reason: '对比不足', offsetPx: null } }));
  assert.equal(slim.state, 'unclear');
  assert.equal(slim.profile.state, 'unclear');
  assert.equal(slim.profile.offsetPx, null);
  const unusable = slimObservation(observation({ state: 'unusable', profile: { state: 'unusable', score: 0, reason: '掩膜边界', offsetPx: null } }));
  assert.equal(unusable.profile.state, 'unusable');
});

test('观测瘦身：只保留声明字段，profile 缺省为 null', () => {
  const slim = slimObservation(observation({ extra: [1, 2, 3] }));
  assert.deepEqual(slim, {
    photoId: 'photo-a', dir: [0, 0, 1], state: 'strong', why: 'seam-window',
    profile: { state: 'seam', score: 0.8, reason: '窄暗线', offsetPx: 0.25 },
  });
  const flat = slimObservation(observation({ state: 'flat', profile: null }));
  assert.equal(flat.profile, null);
  assert.throws(() => slimObservation(observation({ dir: [0, 0] })), /dir/);
  assert.throws(() => slimObservation(observation({ profile: { state: 'noise', score: 1, reason: '' } })), /profile\.state/);
});

test('逐候选保留完整逐机位观测：12 条时后部关键记录仍可见', () => {
  // B1 单条候选可能给出多缝 × 多机位，后面几条往往才是决定性证据；默认上限不得把它们截掉。
  const observations = Array.from({ length: 12 }, (_, i) => observation({
    photoId: `photo-${i}`,
    state: i < 10 ? 'unusable' : 'strong',
    profile: i < 10 ? null : { state: 'seam', score: 0.7 + i / 100, reason: '窄暗线', offsetPx: i },
  }));
  const slim = slimSeamRow({
    id: 'candidate-33', eligible: true, reason: 'ok', score: 0.9,
    groups: [{ key: 'new|y|14|0|1', change: 'new', observations }],
  });
  assert.equal(MAX_OBS_PER_ROW, 1152, '上限必须是 B1 可生成量的上界 (96 + 48) * 8');
  assert.equal(slim.observationCount, 12);
  assert.equal(slim.groups[0].observations.length, 12);
  assert.equal(slim.groups[0].omitted, undefined);
  assert.equal(slim.observationsTruncated, undefined);
  const tail = slim.groups[0].observations.slice(9);
  assert.deepEqual(tail.map((o) => o.photoId), ['photo-9', 'photo-10', 'photo-11']);
  assert.equal(tail[2].profile.state, 'seam');
  assert.equal(tail[2].profile.offsetPx, 11);
});

test('逐候选观测上限（防御性护栏）：超出部分只留 omitted 与总数，绝不静默丢弃', () => {
  const observations = Array.from({ length: MAX_OBS_PER_ROW + 3 }, (_, i) => observation({ photoId: `photo-${i}` }));
  const row = { id: 'candidate-1', eligible: true, reason: 'ok', score: 1, groups: [{ key: 's', change: 'new', observations }] };
  const slim = slimSeamRow(row);
  assert.equal(slim.observationCount, MAX_OBS_PER_ROW + 3);
  assert.equal(slim.groups[0].observations.length, MAX_OBS_PER_ROW);
  assert.equal(slim.groups[0].omitted, 3);
  assert.equal(slim.observationsTruncated, true);
  // 计数必须完整：截断只减明细，不减诊断统计。
  assert.deepEqual(slim.stateCounts, { strong: MAX_OBS_PER_ROW + 3 });
  assert.deepEqual(slim.profileCounts, { seam: MAX_OBS_PER_ROW + 3 });
});

test('rows 重复 id / 缺失 id 都被拒绝', () => {
  const replay = makeReplay(baselineModel());
  const rows = makeRows(replay);
  assert.throws(() => validateSeamSelection({ selectedId: null, rows: [rows[0], rows[0]] }, replay), /重复/);
  assert.throws(() => validateSeamSelection({ selectedId: null, rows: [{ ...rows[0], id: undefined }, rows[1]] }, replay), /id/);
  assert.throws(() => validateSeamSelection({ selectedId: 42, rows }, replay), /selectedId/);
  assert.doesNotThrow(() => validateSeamSelection({ selectedId: 'candidate-1', rows: makeRows(replay, { eligibleIds: ['candidate-1'] }) }, replay));
});

test('拒因分布跳过可选行、空原因归入 unspecified', () => {
  const counts = reasonCounts([
    { eligible: true, reason: 'ok' },
    { eligible: false, reason: 'flat-region' },
    { eligible: false, reason: 'flat-region' },
    { eligible: false, reason: '   ' },
  ]);
  assert.deepEqual(counts, { 'flat-region': 2, unspecified: 1 });
});

// ── 模块装配：动态加载与实参转发 ─────────────────────────────────────────────

test('loadSeamModules 缺模块时报 MODULE_MISSING，就位后返回三个导出', async () => {
  const empty = path.join(TMP, 'no-modules');
  fs.mkdirSync(empty, { recursive: true });
  fs.writeFileSync(path.join(empty, 'seam-selection.mjs'), 'export const selectBySeams = () => null;\n');
  await assert.rejects(loadSeamModules({ dir: empty }), (err) => {
    assert.equal(err.code, 'MODULE_MISSING');
    assert.match(err.message, /seam-visibility\.mjs/);
    assert.match(err.message, /seam-profile\.mjs/);
    return true;
  });

  const full = path.join(TMP, 'full-modules');
  fs.mkdirSync(full, { recursive: true });
  for (const { file, export: name } of SEAM_MODULES) {
    fs.writeFileSync(path.join(full, file), `export function ${name}() { return '${name}'; }\n`);
  }
  const mods = await loadSeamModules({ dir: full });
  assert.deepEqual(Object.keys(mods).sort(), ['inspectCandidateSeams', 'measureSeamProfile', 'selectBySeams']);
  assert.equal(mods.selectBySeams(), 'selectBySeams');

  const wrong = path.join(TMP, 'wrong-export');
  fs.mkdirSync(wrong, { recursive: true });
  for (const { file, export: name } of SEAM_MODULES) {
    fs.writeFileSync(path.join(wrong, file), `export const ${name} = name => name;\n`.replace('name => name', '() => null'));
  }
  fs.writeFileSync(path.join(wrong, 'seam-profile.mjs'), 'export const measureSeam = () => null;\n');
  await assert.rejects(loadSeamModules({ dir: wrong }), /seam-profile\.mjs 没有导出函数 measureSeamProfile/);
});

test('bindSeamSelect 把两个测量函数直接转交给选择器，不缓存不改写', () => {
  const calls = [];
  const inspectCandidateSeams = () => 'inspect';
  const measureSeamProfile = () => 'profile';
  const selectBySeams = (payload) => { calls.push(payload); return { selectedId: null, rows: [] }; };
  const bound = bindSeamSelect({ selectBySeams, inspectCandidateSeams, measureSeamProfile });
  const replay = makeReplay(baselineModel());
  const catalog = CATALOG;
  const grid = makeVh().grid;
  const out = bound({ replay, catalog, grid });
  assert.deepEqual(out, { selectedId: null, rows: [] });
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['catalog', 'grid', 'inspectCandidateSeams', 'measureSeamProfile', 'replay']);
  assert.equal(calls[0].inspectCandidateSeams, inspectCandidateSeams);
  assert.equal(calls[0].measureSeamProfile, measureSeamProfile);
  assert.equal(calls[0].replay, replay);
  assert.throws(() => bindSeamSelect({ selectBySeams, inspectCandidateSeams: null, measureSeamProfile }), /inspectCandidateSeams/);
});

// ── 中文 Markdown 与报告落盘 ────────────────────────────────────────────────

test('Markdown 呈现 A/B 四指标与差值、计数、18-A 60 个定位、局限，且不含模型/网格/像素', async () => {
  const report = await runOne(makeDeps({}).deps);
  const md = formatSeamMarkdown(report);
  for (const section of [
    'A / B 四指标与差值', '候选、可行与可选计数', '18-A 的 60 个候选的定位',
    '双审计与基线告警披露', '逐模型明细', '离线口径与局限', '样本性质与不声称的事',
  ]) assert.ok(md.includes(section), `缺少小节：${section}`);
  assert.match(md, /\*\*A\*\*/);
  assert.match(md, /Part-only/);
  assert.match(md, /\+0\.1000/);
  assert.match(md, /不声称/);
  assert.match(md, /弃权/);
  assert.ok(!md.includes('colorImg'));
  assert.ok(!md.includes('"parts"'));
  assert.doesNotThrow(() => assertNoHeavyFrom18A(report, 'report'));
});

test('stdout 摘要简短且含 A→B 四指标与计数', async () => {
  const report = await runOne(makeDeps({}).deps);
  const text = formatStdoutSummary(report);
  assert.match(text, /Phase 18-B/);
  assert.match(text, /candidate-1/);
  assert.match(text, /可选 1/);
  assert.ok(text.split('\n').length < 12);
});

test('失败样本在 Markdown 中如实写出原因', async () => {
  const report = await runOne(makeDeps({ select: () => { throw new Error('缝诊断预算耗尽'); } }).deps);
  const md = formatSeamMarkdown(report);
  assert.match(md, /\*\*失败\*\*/);
  assert.match(md, /缝诊断预算耗尽/);
});

test('报告只含摘要：无完整模型、网格与像素；JSON 可序列化并可再断言', async () => {
  const report = await runOne(makeDeps({}).deps);
  const text = JSON.stringify(report);
  assert.doesNotThrow(() => assertNoHeavyFrom18A(report));
  assert.ok(!text.includes('colorImg'));
  assert.ok(!text.includes('"grid"'));
  assert.ok(text.includes('"bothImprovedValid"'));
  // 逐候选保留缝诊断与指标。
  const c = report.samples[SPEC.id].candidates[0];
  assert.deepEqual(Object.keys(c.seam).sort().filter((k) => k !== 'observationsTruncated'),
    ['eligible', 'groups', 'observationCount', 'profileCounts', 'reason', 'score', 'stateCounts']);
  assert.equal(c.seam.groups[0].observations[0].profile.state, 'seam');
});

test('writeReportFiles 只写显式指定的 json/md，无 BOM', async () => {
  const report = await runOne(makeDeps({}).deps);
  const jsonPath = 'out/phase18b/eval/test-report.json';
  const mdPath = 'out/phase18b/eval/test-report.md';
  const dir = path.join(TMP, 'out', 'phase18b', 'eval');
  const written = writeReportFiles(report, { json: jsonPath, md: mdPath, rootDir: TMP });
  assert.deepEqual(written, [path.join(dir, 'test-report.json'), path.join(dir, 'test-report.md')]);
  for (const file of ['test-report.json', 'test-report.md']) {
    const buf = fs.readFileSync(path.join(dir, file));
    assert.notEqual(buf[0], 0xef, `${file} 不得带 BOM`);
    assert.notEqual(buf[1], 0xbb, `${file} 不得带 BOM`);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'test-report.json'), 'utf8')[0], '{');
  assert.equal(fs.readFileSync(path.join(dir, 'test-report.md'), 'utf8')[0], '#');
  const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'test-report.json'), 'utf8'));
  assert.equal(parsed.schema, report.schema);
  assert.doesNotThrow(() => assertNoHeavyFrom18A(parsed));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['test-report.json', 'test-report.md']);
});

// ── CLI 子进程 ──────────────────────────────────────────────────────────────

test('CLI --help 退出 0 并打印用法', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Phase 18-B/);
  assert.equal(USAGE.trim(), r.stdout.trim());
});

test('CLI 缺 --suite 退出 2，未知模型退出 2', () => {
  const noSuite = spawnSync(process.execPath, [SCRIPT, '--json', 'out/phase18b/eval/never.json'], { encoding: 'utf8' });
  assert.equal(noSuite.status, 2);
  assert.match(noSuite.stderr, /--suite/);
  const unknown = spawnSync(process.execPath, [SCRIPT, '--suite', '--models', 'nope'], { encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知模型/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'out/phase18b/eval/never.json')), '失败时不得落盘');
});
