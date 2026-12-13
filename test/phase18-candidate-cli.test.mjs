// Phase 18-A —— 离线候选可达性 CLI 的独立测试。
//
// 覆盖范围（全部只测本工具，不依赖候选重放/评分模块的真实实现、不跑真实照片诊断）：
//   · 参数解析：--help / --suite / --models 子集 / 未知参数 / 缺实参 / 空集；
//   · 输入校验：Visual Hull 缺失或降级、重放/评分回包不合接口、基线被篡改；
//   · 报告组装：诊断→重放→真值→评分的顺序（真值只在重放后读）、无增益是正常输出、
//     JSON 不含完整模型或网格、空样本集必须失败；
//   · 中文 Markdown：逐模型四种结果、主要计数、证据拒因、离线单步与「不声称提精度」；
//   · 报告落盘：只写显式指定的 json/md，不碰无关文件；
//   · 动态加载：候选模块缺席时报 MODULE_MISSING，就位后可加载并校验导出名；
//   · CLI 子进程：--help 退出 0，缺 --suite / 未知模型退出非 0。
//
// 测试用注入依赖（deps）代替真实诊断与候选模块，因此不会读写 examples/bench 的照片，
// 也不会因为候选模块尚未就位而失败。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  ROOT, USAGE, SUITE_MODELS, MD_CANDIDATE_LIMIT,
  parseCliArgs, selectSpecs, validateVisualHull, validateReplay, validateScore,
  assertBaselineUnchanged, stripHeavy, assertNoHeavy,
  loadCandidateModules, runReachabilitySuite,
  formatReachabilityMarkdown, formatStdoutSummary, writeReportFiles,
} from '../tools/eval-candidate-reachability.mjs';

const SCRIPT = path.join(ROOT, 'tools', 'eval-candidate-reachability.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), `phase18-cli-${process.pid}-`));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ── 夹具：假的 Visual Hull / 重放 / 评分回包 ─────────────────────────────────

const part = (over = {}) => ({ id: 'p1', part: '3001', at: [0, 0, 0], color: 1, rot: 0, up: '+y', snot: 0, ...over });

/** 每次新建：grid 上有方法，不能被 JSON 克隆（会丢函数）。 */
function makeVh(over = {}) {
  return {
    enabled: true,
    degraded: false,
    strategyUsed: 'visual-hull',
    voxelCount: 99,
    dimsSource: 'command-line',
    model: { meta: { name: 'fake' }, parts: [part()] },
    grid: {
      xStuds: 6, yPlates: 6, zStuds: 2,
      get() { return null; }, idx() { return 0; }, inBounds() { return true; },
    },
    ...over,
  };
}

function makeReplay(model) {
  return {
    baseline: model,
    selected: model,
    search: { attempted: 4, examined: 1, accepted: 0, rejected: { unchanged: 2, evidence: 2 }, regions: [] },
    candidates: [{
      id: 'cand-1',
      kind: 'split',
      model: { parts: [part({ id: 'p2', at: [0, 0, 1] })] },
      removedIds: ['p1'],
      addedIds: ['p2'],
      evidence: { supported: true, reason: 'seam', score: 0.4 },
      physical: { valid: true, reasons: [] },
    }],
  };
}

function makeScore() {
  const selected = { partOnly: 0.5, partColor: 0.4, connection: 0.2, position: 0.3 };
  const best = { partOnly: 0.6, partColor: 0.45, connection: 0.22, position: 0.3 };
  return {
    baseline: { partOnly: 0.5, partColor: 0.4, connection: 0.2, position: 0.3 },
    selected,
    bestCandidate: { id: 'cand-1', metrics: best },
    bestPhysical: { id: 'cand-1', metrics: best },
    counts: { total: 1, supported: 1, valid: 1, improved: 1, validImproved: 1, missed: 0 },
    // 连接 F1 提升 / 双指标同升（物理可行）—— scoreReplay 的顶层汇总。
    connectionImprovedValid: 1,
    bothMetricsImprovedValid: 1,
    rejections: { unchanged: 2 },
    candidates: [{
      id: 'cand-1', kind: 'split', removedIds: ['p1'], addedIds: ['p2'],
      evidence: { supported: true, reason: 'seam', score: 0.4 },
      physical: { valid: true, reasons: [] },
      metrics: best,
    }],
  };
}

function makeNoGainScore() {
  return {
    baseline: { partOnly: 0.5, partColor: 0.4, connection: 0.2, position: 0.3 },
    selected: { partOnly: 0.5, partColor: 0.4, connection: 0.2, position: 0.3 },
    bestCandidate: null,
    bestPhysical: null,
    counts: { total: 2, supported: 0, valid: 0, improved: 0, validImproved: 0, missed: 0 },
    rejections: { evidence: 2, unchanged: 1 },
    candidates: [],
  };
}

function depsWith({ log = [], vh = () => makeVh(), score = makeScore, replay = () => null } = {}) {
  return {
    diagnoseSample: async ({ spec }) => { log.push(`diagnose:${spec.id}`); return { visualHull: vh(spec) }; },
    replayCandidates: ({ model }) => { log.push('replay'); return replay(model) ?? makeReplay(model); },
    readTruth: (spec) => { log.push('truth'); return { parts: [part({ color: 1 })] }; },
    scoreReplay: ({ replay: r }) => { log.push('score'); return score(r); },
  };
}

const memo = (fn) => { let p = null; return () => (p ??= fn()); };

/** 正常增益报告（两个样本，供格式化测试复用）。 */
const gainReport = memo(() => runReachabilitySuite({
  models: ['lantern', 'mecha'], catalog: {}, deps: depsWith(), now: () => 'T',
}));

// ── 1) 套件定义 ─────────────────────────────────────────────────────────────

test('套件只含三个样本，尺寸与 Phase 17 参考一致', () => {
  assert.deepEqual(SUITE_MODELS.map((m) => m.id), ['lantern', 'cottage', 'mecha']);
  const dims = Object.fromEntries(SUITE_MODELS.map((m) => [m.id, `${m.dims.xStuds}x${m.dims.zStuds}x${m.dims.yPlates}`]));
  assert.deepEqual(dims, { lantern: '10x10x36', cottage: '8x8x29', mecha: '12x6x29' });
  // 三个样本都必须有真实照片清单、照片目录与真值路径。
  for (const m of SUITE_MODELS) {
    assert.ok(m.photos && m.dir && m.truth, `${m.id} 缺少来源路径`);
    assert.ok(['real-photos', 'synthetic-photos'].includes(m.nature), `${m.id} nature 未标注`);
    assert.ok(m.truthKind && m.note, `${m.id} 缺少真值类型或说明`);
  }
  assert.equal(SUITE_MODELS.find((m) => m.id === 'lantern').truthKind, 'reconstructed-reference');
});

// ── 2) 参数解析 ─────────────────────────────────────────────────────────────

test('--help / -h 直接返回帮助，不要求其它参数', () => {
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.equal(parseCliArgs(['-h']).help, true);
  assert.equal(parseCliArgs(['--help', '--models', 'nope']).help, true);
  for (const key of ['--suite', '--models', '--json', '--md', '--help']) {
    assert.ok(USAGE.includes(key), `USAGE 必须说明 ${key}`);
  }
});

test('--suite 可单独使用；子集与输出路径被正确解析', () => {
  assert.deepEqual(parseCliArgs(['--suite']), {
    help: false, suite: true, models: null, json: null, md: null, pretty: false,
  });
  const args = parseCliArgs(['--suite', '--models', 'lantern,mecha', '--json', 'out/r.json', '--md', 'out/r.md', '--pretty']);
  assert.equal(args.suite, true);
  assert.deepEqual(args.models, ['lantern', 'mecha']);
  assert.equal(args.json, 'out/r.json');
  assert.equal(args.md, 'out/r.md');
  assert.equal(args.pretty, true);
});

test('未知参数 / 缺实参 / 空集 / 未知模型 一律报错', () => {
  assert.throws(() => parseCliArgs(['--suite', '--nope']), /未知参数/);
  assert.throws(() => parseCliArgs(['--suite', '--json']), /缺少实参/);
  assert.throws(() => parseCliArgs(['--suite', '--json', '--md', 'x.md']), /缺少实参/);
  assert.throws(() => parseCliArgs(['--suite', '--models', '']), /空集/);
  assert.throws(() => parseCliArgs(['--suite', '--models', ' , , ']), /空集/);
  assert.throws(() => selectSpecs(['lantern', 'unknown']), /未知模型/);
  assert.throws(() => selectSpecs([]), /空集/);
  assert.deepEqual(selectSpecs(null).map((s) => s.id), ['lantern', 'cottage', 'mecha']);
  assert.deepEqual(selectSpecs(['mecha']).map((s) => s.id), ['mecha']);
});

// ── 3) 输入 / 回包校验 ──────────────────────────────────────────────────────

test('Visual Hull 缺失、未启用或降级都被拒绝', () => {
  const meta = validateVisualHull(makeVh(), 'lantern');
  assert.equal(meta.enabled, true);
  assert.equal(meta.parts, 1);
  assert.deepEqual(meta.gridDims, { xStuds: 6, yPlates: 6, zStuds: 2 });
  assert.throws(() => validateVisualHull(null, 'x'), /无效/);
  assert.throws(() => validateVisualHull(makeVh({ enabled: false, reason: 'not-run' }), 'x'), /未启用/);
  assert.throws(() => validateVisualHull(makeVh({ degraded: true, reason: 'empty-voxel-hull' }), 'x'), /降级/);
  assert.throws(() => validateVisualHull(makeVh({ model: { parts: [] } }), 'x'), /model\.parts/);
  assert.throws(() => validateVisualHull(makeVh({ grid: { xStuds: 6 } }), 'x'), /grid/);
});

test('重放回包校验：接口字段、唯一 id、候选完整模型', () => {
  const model = { parts: [part()] };
  const replay = makeReplay(model);
  assert.equal(validateReplay(replay, 'x').count, 1);
  assert.throws(() => validateReplay({ ...replay, candidates: null }, 'x'), /candidates/);
  assert.throws(() => validateReplay({ ...replay, search: { ...replay.search, accepted: 2 } }, 'x'), /accepted/);
  assert.throws(() => validateReplay({ ...replay, search: { ...replay.search, attempted: -1 } }, 'x'), /attempted/);
  assert.throws(() => validateReplay({ ...replay, baseline: null }, 'x'), /baseline/);
  assert.throws(() => validateReplay({
    ...replay,
    candidates: [replay.candidates[0], { ...replay.candidates[0] }],
  }, 'x'), /重复/);
  assert.throws(() => validateReplay({
    ...replay,
    candidates: [{ ...replay.candidates[0], model: null }],
  }, 'x'), /完整候选模型/);
  assert.throws(() => validateReplay({
    ...replay,
    candidates: [{ ...replay.candidates[0], evidence: { supported: 'yes' } }],
  }, 'x'), /evidence\.supported/);
});

test('重放不得修改输入基线', () => {
  const model = { parts: [part()] };
  assert.doesNotThrow(() => assertBaselineUnchanged(model, makeReplay(model).baseline, 'x'));
  const altered = { parts: [part({ at: [1, 0, 0] })] };
  assert.throws(() => assertBaselineUnchanged(model, altered, 'x'), /改变了输入基线/);
});

test('评分回包校验：四个指标、counts 六项、best 形状', () => {
  assert.doesNotThrow(() => validateScore(makeScore(), 'x'));
  assert.doesNotThrow(() => validateScore(makeNoGainScore(), 'x'));
  assert.throws(() => validateScore({ ...makeScore(), baseline: { partOnly: 1 } }, 'x'), /baseline/);
  assert.throws(() => validateScore({ ...makeScore(), counts: { total: 1 } }, 'x'), /counts\./);
  assert.throws(() => validateScore({ ...makeScore(), bestCandidate: { id: 'c' } }, 'x'), /bestCandidate/);
  assert.throws(() => validateScore({ ...makeScore(), rejections: [] }, 'x'), /rejections/);
});

// ── 4) 报告摘要 / 禁重字段 ──────────────────────────────────────────────────

test('stripHeavy 去掉对象形态的模型/网格/真值，但保留来源路径字符串', () => {
  const raw = {
    baseline: { parts: [part()] },
    grid: { xStuds: 6 },
    truth: { parts: [part()] },
    // 任何带零件数组的对象都被当成模型包装，整块置 null。
    wrapper: { parts: [part()], note: 'x' },
    note: 'keep',
    source: { truth: 'examples/x.brick.json', note: 'keep' },
  };
  const out = stripHeavy(raw);
  assert.equal(out.baseline, null);
  assert.equal(Object.hasOwn(out, 'grid'), false);
  assert.equal(Object.hasOwn(out, 'truth'), false);
  assert.equal(out.wrapper, null);
  assert.equal(out.note, 'keep');
  assert.deepEqual(out.source, { truth: 'examples/x.brick.json', note: 'keep' });
  assert.doesNotThrow(() => assertNoHeavy(out));
  assert.throws(() => assertNoHeavy({ wrap: { model: { parts: [part()] } } }), /完整模型/);
  assert.throws(() => assertNoHeavy({ wrap: { grid: { xStuds: 6 } } }), /被禁止的字段/);
});

// ── 5) 套件执行：顺序、结构、失败与无增益 ───────────────────────────────────

test('诊断→重放→真值→评分：真值只在重放完成后读取', async () => {
  const log = [];
  const report = await runReachabilitySuite({
    models: ['lantern', 'mecha'], catalog: {}, deps: depsWith({ log }), now: () => 'T',
  });
  assert.deepEqual(log, [
    'diagnose:lantern', 'replay', 'truth', 'score',
    'diagnose:mecha', 'replay', 'truth', 'score',
  ]);
  assert.equal(report.generatedAt, 'T');
  assert.equal(report.summary.scored, 2);
  assert.deepEqual(report.summary.failed, []);

  const s = report.samples.lantern;
  assert.equal(s.ok, true);
  assert.equal(s.source.photos, 'examples/lantern.photos.gt.json');
  assert.deepEqual(s.source.dims, { xStuds: 10, zStuds: 10, yPlates: 36 });
  assert.equal(s.source.bom, false);
  assert.equal(s.source.priors, false);
  assert.equal(s.search.accepted, 0);
  assert.deepEqual(s.counts, { total: 1, supported: 1, valid: 1, improved: 1, validImproved: 1, missed: 0 });
  assert.equal(s.connectionImprovedValid, 1);
  assert.equal(s.bothMetricsImprovedValid, 1);
  assert.deepEqual(s.countsConsistency, { missedWithinValidImproved: true, validImprovedWithinImproved: true });
  assert.equal(s.bestCandidate.id, 'cand-1');
  assert.equal(s.candidates.length, 1);
  assert.equal(s.delta.partOnly, 0); // selected 与 baseline 同为 0.5；delta 是生产选择相对基线的变化
  // 报告不得携带完整模型 / 网格 / 真值。
  assertNoHeavy(report);
  const text = JSON.stringify(report);
  assert.equal(text.includes('"rot"'), false);
  assert.equal(text.includes('"grid"'), false);
});

test('诊断无效时样本失败、不读真值，且继续跑其它样本', async () => {
  const log = [];
  const deps = depsWith({
    log,
    vh: (spec) => (spec.id === 'lantern' ? { enabled: false, reason: 'rectangular-profile-sufficient' } : makeVh()),
  });
  const report = await runReachabilitySuite({ models: ['lantern', 'mecha'], catalog: {}, deps, now: () => 'T' });
  assert.equal(report.samples.lantern.ok, false);
  assert.match(report.samples.lantern.error, /无效|未启用/);
  assert.equal(report.samples.mecha.ok, true);
  assert.deepEqual(report.summary.failed, ['lantern']);
  assert.equal(report.summary.scored, 1);
  // lantern 在诊断处就失败，真值绝不能已被读取。
  assert.equal(log.includes('diagnose:lantern'), true);
  assert.equal(log.filter((x) => x === 'truth').length, 1);
  assert.equal(log.indexOf('truth') > log.indexOf('replay'), true);
});

test('空样本集必须失败', async () => {
  await assert.rejects(
    runReachabilitySuite({ specs: [], catalog: {}, deps: depsWith() }),
    /空集/,
  );
});

test('结果无增益是正常输出：不失败、标 noGain', async () => {
  const log = [];
  const report = await runReachabilitySuite({
    models: ['lantern'], catalog: {}, deps: depsWith({ log, score: makeNoGainScore }), now: () => 'T',
  });
  assert.equal(report.samples.lantern.ok, true);
  assert.deepEqual(report.summary.failed, []);
  assert.equal(report.summary.anyGain, false);
  assert.equal(report.summary.improved, 0);
  assert.deepEqual(report.summary.noGain, ['lantern']);
  assert.equal(report.samples.lantern.bestCandidate, null);
  const md = formatReachabilityMarkdown(report);
  assert.ok(md.includes('无增益'), '无增益应被如实标注');
  assert.ok(md.includes('（无）'), '没有最优候选时不能看起来像有数');
});

// ── 6) 中文 Markdown / 终端摘要 ─────────────────────────────────────────────

test('Markdown 逐模型四种结果、计数、拒因与离线口径齐全', async () => {
  const md = formatReachabilityMarkdown(await gainReport());
  for (const must of [
    '# Phase 18-A', '基线（Visual Hull）', '生产单步选择', '离线最优候选', '离线最优物理可行',
    'Part-only', 'Part+Color', 'Connection', 'Position',
    'improved', 'validImproved', 'missed', '证据拒因', '`{"unchanged":2}`',
    '连接提升（物理可行）', '双指标同升',
    '离线单步', 'bestPhysical', '不声称', '真实照片', '合成照片',
    // 漏选口径必须明写：物理可行才计入 missed。
    'validImproved && !supported', '物理不可行的候选不计入 missed', 'missed ⊆ validImproved',
  ]) {
    assert.ok(md.includes(must), `Markdown 缺少：${must}`);
  }
  // 不允许出现「可提升精度」这类正面声称；本工具只写「不声称能提升重建精度」。
  assert.equal(md.includes('提升精度'), false);
  assert.equal(md.includes('自动提精度'), false);
  // 四种结果各自都要有数据，不能都是破折号。
  const fourRows = md.split('\n').filter((l) => l.startsWith('| `lantern` |')
    && /基线（Visual Hull）|生产单步选择|离线最优候选|离线最优物理可行/.test(l));
  assert.equal(fourRows.length, 4, `lantern 应有四种结果行，实际 ${fourRows.length}`);
  for (const r of fourRows) assert.ok(/0\.5000|0\.6000/.test(r), `结果行缺数据：${r}`);
});

test('Markdown / 终端摘要对空样本集报错', () => {
  assert.throws(() => formatReachabilityMarkdown({ samples: {}, models: [] }), /空集/);
  assert.throws(() => formatStdoutSummary({ samples: {}, models: [] }), /空集/);
});

test('终端摘要含模型、指标与计数', async () => {
  const out = formatStdoutSummary(await gainReport());
  for (const must of ['Phase 18-A', 'lantern', 'mecha', '基线 Part-only', 'improved=', 'validImproved=', 'missed=']) {
    assert.ok(out.includes(must), `终端摘要缺少：${must}`);
  }
});

test('漏选口径自检：旧口径（missed 超出 validImproved）被标为不符', async () => {
  const oldDefinition = () => ({
    ...makeScore(),
    counts: { total: 3, supported: 1, valid: 2, improved: 2, validImproved: 1, missed: 2 },
  });
  const report = await runReachabilitySuite({
    models: ['lantern'], catalog: {}, deps: depsWith({ score: oldDefinition }), now: () => 'T',
  });
  assert.equal(report.samples.lantern.countsConsistency.missedWithinValidImproved, false);
  assert.equal(report.samples.lantern.countsConsistency.validImprovedWithinImproved, true);
  const md = formatReachabilityMarkdown(report);
  assert.ok(md.includes('不符'));
  assert.ok(md.includes('missed 超出 validImproved'));
});

test('Markdown 逐候选表有上限，并提示完整明细在 JSON', async () => {
  const many = () => {
    const base = makeScore();
    return {
      ...base,
      candidates: Array.from({ length: 40 }, (_, i) => ({
        id: `c${String(i).padStart(2, '0')}`,
        kind: 'split',
        evidence: { supported: false, reason: 'x', score: 0 },
        physical: { valid: true, reasons: [] },
        metrics: { partOnly: 0.5 + i / 1000, partColor: 0.4, connection: 0.2, position: 0.3 },
      })),
    };
  };
  const report = await runReachabilitySuite({
    models: ['lantern'], catalog: {}, deps: depsWith({ score: many }), now: () => 'T',
  });
  const md = formatReachabilityMarkdown(report);
  const rows = md.split('\n').filter((l) => /^\| `c\d{2}` \|/.test(l));
  assert.equal(rows.length, MD_CANDIDATE_LIMIT);
  assert.ok(md.includes(`仅列前 ${MD_CANDIDATE_LIMIT} 条`));
  assert.ok(md.includes('完整 40 条'));
  // JSON 仍保留全部 40 条（报告对象本身不受 Markdown 上限影响）。
  assert.equal(report.samples.lantern.candidates.length, 40);
});

// ── 7) 报告落盘 ─────────────────────────────────────────────────────────────

test('writeReportFiles 只写指定文件，JSON 可解析且无完整模型', async () => {
  const dir = path.join(TMP, 'write');
  fs.mkdirSync(dir, { recursive: true });
  const sentinel = path.join(dir, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'keep-me', 'utf8');

  const report = await gainReport();
  const written = writeReportFiles(report, { json: 'nested/report.json', md: 'nested/report.md', rootDir: dir });
  assert.deepEqual(written.map((p) => path.relative(dir, p)), [
    path.join('nested', 'report.json'),
    path.join('nested', 'report.md'),
  ]);

  const jsonText = fs.readFileSync(path.join(dir, 'nested', 'report.json'), 'utf8');
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.schema, 'brickkit-phase18-candidate-reachability/1');
  assertNoHeavy(parsed);
  assert.equal(jsonText.includes('"grid"'), false);
  assert.ok(fs.readFileSync(path.join(dir, 'nested', 'report.md'), 'utf8').includes('# Phase 18-A'));
  // 无关文件保持原样。
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep-me');
  // 顶层只多了 nested 目录。
  assert.deepEqual(fs.readdirSync(dir).sort(), ['nested', 'sentinel.txt']);
});

// ── 8) 候选模块动态加载 ─────────────────────────────────────────────────────

test('候选模块缺席时报 MODULE_MISSING；就位后加载函数并校验导出名', async () => {
  const empty = fs.mkdtempSync(path.join(TMP, 'mods-'));
  await assert.rejects(
    loadCandidateModules({ dir: empty }),
    (err) => err.code === 'MODULE_MISSING'
      && /candidate-replay\.mjs/.test(err.message)
      && /candidate-metrics\.mjs/.test(err.message),
  );

  const good = fs.mkdtempSync(path.join(TMP, 'mods-'));
  fs.writeFileSync(path.join(good, 'candidate-replay.mjs'), 'export function replayCandidates() { return {}; }\n', 'utf8');
  fs.writeFileSync(path.join(good, 'candidate-metrics.mjs'), 'export function scoreReplay() { return {}; }\n', 'utf8');
  const mods = await loadCandidateModules({ dir: good });
  assert.equal(typeof mods.replayCandidates, 'function');
  assert.equal(typeof mods.scoreReplay, 'function');

  // 文件名对但导出名不对 → 必须报错，不能当成可用模块。
  // 用新目录避开 ESM 缓存（同一 URL 第二次 import 不会再读文件）。
  const wrong = fs.mkdtempSync(path.join(TMP, 'mods-'));
  fs.writeFileSync(path.join(wrong, 'candidate-replay.mjs'), 'export function replayCandidates() { return {}; }\n', 'utf8');
  fs.writeFileSync(path.join(wrong, 'candidate-metrics.mjs'), 'export function somethingElse() { return {}; }\n', 'utf8');
  await assert.rejects(loadCandidateModules({ dir: wrong }), /没有导出函数 scoreReplay/);
});

// ── 9) CLI 子进程 ───────────────────────────────────────────────────────────

const runCli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], {
  cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 60000,
});

test('CLI --help 退出 0 并打印用法', () => {
  const res = runCli(['--help']);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(res.stdout.includes('用法'));
  assert.ok(res.stdout.includes('--suite'));
});

test('CLI 缺 --suite 与未知模型都退出非 0', () => {
  const noSuite = runCli([]);
  assert.notEqual(noSuite.status, 0);
  assert.match(noSuite.stderr, /--suite/);

  const unknown = runCli(['--suite', '--models', 'nope']);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /未知模型/);

  const badFlag = runCli(['--suite', '--bogus']);
  assert.notEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /未知参数/);
});
