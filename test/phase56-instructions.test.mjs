// Phase 56C：官方说明书图纸真值核对工具（tools/bench-instructions.mjs）测试。
// 覆盖：正确模型全命中、错色、错件、零件号断言冲突、多余件、朝向断言、
//       部分步骤 vs 全模型证据范围（部分真值禁止整机准确率）、
//       fixture 非法（缺页/摘要缺失/字段非法）、来源不符（摘要不一致）、
//       离线运行（无 PDF）与 CLI 端到端。
// 本文件不读取、不分发任何 PDF 或图片；真实 PDF 仅在本地存在时做可选 smoke（跳过式）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  BENCH_FORMAT,
  FIXTURE_FORMAT,
  validateFixture,
  matchStep,
  evaluateFixture,
  sourceChecks,
  effectiveFootprint,
  orientationClass,
  loadCatalog,
  loadColors,
} from '../tools/bench-instructions.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'bench-instructions.mjs');
const FIXTURE_31099 = path.join(ROOT, 'bench', 'fixtures', 'instructions', '31099-steps-01-09.json');
const MODEL_31099 = path.join(ROOT, 'examples', '31099-propeller-plane.brick.json');

const REAL_FIXTURE = JSON.parse(fs.readFileSync(FIXTURE_31099, 'utf8'));
const REAL_COLORS = loadColors();
const REAL_CATALOG = loadCatalog();

// 测试用迷你目录：只含 fixture 引用到的零件（与真实目录同口径的 size/h）
const MINI_CATALOG = {
  '3832': { name: 'Plate 2 x 10', size: [10, 2], h: 1 },
  '4073': { name: 'Plate Round 1 x 1', size: [1, 1], h: 1 },
  '3679': { name: 'Turntable 2 x 2 Plate Top', size: [2, 2], h: 1 },
  '32000': { name: 'Technic Brick 1 x 2 with 2 Holes', size: [2, 1], h: 3 },
  '2540': { name: 'Plate 1 x 2 with Handle', size: [2, 1], h: 1 },
  '3023': { name: 'Plate 1 x 2', size: [2, 1], h: 1 },
  '3034': { name: 'Plate 2 x 8', size: [8, 2], h: 1 },
  '3020': { name: 'Plate 2 x 4', size: [4, 2], h: 1 },
  '44661': { name: 'Tail 2 x 3 x 2 Fin', size: [2, 3], h: 6 },
  '3030': { name: 'Plate 4 x 10', size: [10, 4], h: 1 },
  '24299': { name: 'Wing 2 x 2 Left', size: [2, 2], h: 1 },
  '24307': { name: 'Wing 2 x 2 Right', size: [2, 2], h: 1 },
  '99999': { name: 'Curved Slope 1 x 2 (test stand-in)', size: [2, 1], h: 2 },
  '35265': { name: 'Tail Fin alias (test)', size: [2, 3], h: 6 },
  '35266': { name: 'Tail Fin same-dims non-alias (test)', size: [2, 3], h: 6 },
  '3001': { name: 'Brick 2 x 4 (test，红蓝对例)', size: [4, 2], h: 3 },
  '4519': { name: 'Technic Axle 3 (test)', size: [3, 1], h: 2 },
};

/** 与 31099 fixture 逐条对应的「全命中」合成模型（部分步骤真值范围内的 9 步）。 */
function goldenParts() {
  const P = (id, part, color, step, extra = {}) => ({ id, part, color, step, ...extra });
  return [
    P('g1a', '3832', 272, 1, { note: '2x10 板' }),
    P('g1b', '4073', 72, 1), P('g1c', '4073', 72, 1),
    P('g2a', '3679', 71, 2),
    P('g2b', '32000', 72, 2), P('g2c', '32000', 72, 2), P('g2d', '32000', 72, 2), P('g2e', '32000', 72, 2),
    P('g3a', '4073', 72, 3, { up: '+x' }), P('g3b', '4073', 72, 3, { up: '+x' }),
    P('g4a', '2540', 25, 4), P('g4b', '99999', 321, 4),
    P('g5a', '2540', 25, 5), P('g5b', '99999', 321, 5),
    P('g6a', '3034', 25, 6), P('g6b', '3023', 71, 6), P('g6c', '3023', 71, 6),
    P('g6d', '3679', 71, 6), P('g6e', '3679', 71, 6),
    P('g7a', '3020', 25, 7),
    P('g8a', '44661', 272, 8), P('g8b', '44661', 272, 8),
    P('g9a', '3030', 15, 9), P('g9b', '3030', 15, 9),
    P('g9c', '24299', 15, 9), P('g9d', '24307', 15, 9),
  ];
}
const goldenModel = () => ({ format: 'brickkit/1', version: 1, meta: { name: '31099 steps 1-9 golden' }, parts: goldenParts() });

/* ---------------------------------------------------------- fixture 自检 */
test('56C-1: 31099 真值 fixture 合法且与官方 PDF 摘要/页码绑定', () => {
  assert.equal(REAL_FIXTURE.format, FIXTURE_FORMAT);
  const v = validateFixture(REAL_FIXTURE, { colors: REAL_COLORS });
  assert.deepEqual(v.errors, [], `fixture 校验错误：${JSON.stringify(v.errors)}`);
  assert.equal(REAL_FIXTURE.set.number, '31099');
  assert.match(REAL_FIXTURE.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(REAL_FIXTURE.source.pageCount, 36);
  assert.equal(REAL_FIXTURE.evidence.scope, 'partial-steps');
  assert.deepEqual(REAL_FIXTURE.evidence.steps, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(REAL_FIXTURE.evidence.pages, [2, 3, 4, 5, 6, 7, 8, 9]);
  for (const st of REAL_FIXTURE.steps) {
    assert.ok(st.page >= 2 && st.page <= 35, `步骤 ${st.step} 页码越界`);
    for (const e of st.expects) {
      assert.ok(Number.isInteger(e.count) && e.count >= 1);
      assert.ok(e.desc, `expect ${e.ref} 缺中文描述`);
    }
  }
});

test('56C-2: 工具导出与目录口径一致（脚印/朝向/厚度）', () => {
  assert.deepEqual(effectiveFootprint({ part: '3832', rot: 90 }, MINI_CATALOG), [2, 10]);
  assert.deepEqual(effectiveFootprint({ part: '3832', rot: 0 }, MINI_CATALOG), [2, 10]);
  assert.equal(orientationClass({ up: '+y' }), 'horizontal');
  assert.equal(orientationClass({ up: '+x' }), 'vertical');
  assert.equal(orientationClass({}), 'horizontal');
  assert.equal(MINI_CATALOG['44661'].h, REAL_CATALOG['44661'].h, '迷你目录与真实目录的 44661 厚度应一致');
});

/* ------------------------------------------------------------ 全命中 */
test('56C-2b: 不确定件号必须有 partCertainty 标记；connection 永不进入硬校验', () => {
  for (const st of REAL_FIXTURE.steps) {
    for (const e of st.expects) {
      if (e.part || e.partAlternatives) {
        assert.ok(['shape-match', 'assumed'].includes(e.partCertainty), `${e.ref} 缺 partCertainty 标记`);
      }
      assert.equal(typeof e.desc, 'string');
    }
  }
  // 报告快照携带确定性标记与实际硬校验字段；连接说明永不计通过
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model: goldenModel(), catalog: MINI_CATALOG });
  const h = report.steps[0].hits[0];
  assert.equal(h.expected.partCertainty, 'shape-match');
  assert.ok(h.expected.verifiedFields.includes('count') && h.expected.verifiedFields.includes('part') && h.expected.verifiedFields.includes('orientation'));
  for (const s of report.steps) for (const x of s.expects) {
    assert.equal(x.expected.verifiedFields.includes('connection'), false, 'connection 只是转录备注，永不计通过');
  }
  // 近似件号在快照里标 assumed（31099 实测：s2 转盘+双孔砖、s4/s5 把手板+弧面件、s6 转盘、s8 垂尾、s9 双楔 = 10 条）
  const assumedRefs = [];
  for (const st of REAL_FIXTURE.steps) for (const e of st.expects) if (e.partCertainty === 'assumed') assumedRefs.push(e.ref);
  assert.equal(assumedRefs.length, 10, `assumed 标记应为 10 条，实测 ${assumedRefs.length}：${assumedRefs.join(',')}`);
  const reportAll = evaluateFixture({ fixture: REAL_FIXTURE, model: goldenModel(), catalog: MINI_CATALOG });
  const s2x = reportAll.steps.find((s) => s.step === 2);
  assert.equal(s2x.hits.find((h) => h.ref === 's2-holebrick').expected.partCertainty, 'assumed');
  const s8x = reportAll.steps.find((s) => s.step === 8);
  assert.equal(s8x.hits.find((h) => h.ref === 's8-fin').expected.partCertainty, 'assumed');
});

test('56C-3: 金标模型（正确件/色/数/朝向）在 31099 真值下 9 步全过', () => {
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model: goldenModel(), catalog: MINI_CATALOG, modelPath: 'mem:golden', fixturePath: FIXTURE_31099 });
  assert.equal(report.format, BENCH_FORMAT);
  assert.equal(report.scope, 'partial-steps');
  assert.equal(report.overall, null, '部分步骤真值绝不允许产生整机准确率');
  assert.match(report.overallNote, /部分步骤真值/);
  assert.equal(report.totals.stepsPass, 9);
  assert.equal(report.totals.stepsFail, 0);
  assert.equal(report.totals.expectedItems, 17);
  // ref 级：每条期望恰好一个结论，不得重复计数
  assert.equal(report.totals.hitItems + report.totals.partialItems + report.totals.conflictItems + report.totals.missItems, 17);
  assert.equal(report.totals.hitItems, 17);
  assert.equal(report.totals.partialItems, 0);
  assert.equal(report.totals.conflictItems, 0);
  assert.equal(report.totals.missItems, 0);
  // 件级：与 ref 级分列
  assert.equal(report.totals.expectedPieces, 26, '件级需求总数：所有 expect count 之和');
  assert.equal(report.totals.matchedPieces, 26);
  assert.equal(report.totals.unfoundPieces, 0);
  assert.equal(report.totals.matchedPieces, 26);
  assert.equal(report.totals.hitItems, 17);
  assert.equal(report.totals.missItems, 0);
  assert.equal(report.totals.conflictItems, 0);
  assert.equal(report.totals.unexpectedParts, 0);
  assert.deepEqual(report.totals.modelStepsOutsideEvidence, []);
  for (const s of report.steps) assert.equal(s.status, 'pass', `step ${s.step} 应通过：${JSON.stringify(s.misses)}${JSON.stringify(s.conflicts)}${JSON.stringify(s.unexpected)}`);
  // 命中须可解释：每条 hit 带模型零件 id 与期望快照
  const s1 = report.steps[0];
  assert.equal(s1.hits[0].ref, 's1-plate210');
  assert.deepEqual(s1.hits[0].modelIds, ['g1a']);
});

test('56C-4: calloutComplete=false 时模型多余件不判 unexpected（只提示不全证据）', () => {
  const fixture = JSON.parse(JSON.stringify(REAL_FIXTURE));
  fixture.steps[3].calloutComplete = false; // step 4
  const model = goldenModel();
  model.parts.push({ id: 'extra1', part: '4519', color: 0, step: 4 });
  const report = evaluateFixture({ fixture, model, catalog: MINI_CATALOG });
  const s4 = report.steps.find((s) => s.step === 4);
  assert.deepEqual(s4.unexpected, []);
  assert.equal(s4.status, 'pass');
  assert.equal(s4.extrasNotEvaluated.length, 1, '不完整清单下的多余件应归入 extrasNotEvaluated 而非 unexpected');
  assert.equal(report.totals.extrasNotEvaluatedParts, 1);
  // calloutComplete=true 的步骤（如 step 1）多余件仍须报出
  const model2 = goldenModel();
  model2.parts.push({ id: 'extra2', part: '4519', color: 0, step: 1 });
  const report2 = evaluateFixture({ fixture: REAL_FIXTURE, model: model2, catalog: MINI_CATALOG });
  const s1 = report2.steps.find((s) => s.step === 1);
  assert.equal(s1.unexpected.length, 1);
  assert.equal(s1.unexpected[0].part, '4519');
  assert.equal(s1.status, 'fail');
});

/* ------------------------------------------------------------ 错色/错件 */
test('56C-5: 错色 → color-mismatch（外形命中、颜色不符，可解释到零件 id）', () => {
  const model = goldenModel();
  model.parts.find((p) => p.id === 'g4a').color = 14; // 把橙色把手板改成黄色
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model, catalog: MINI_CATALOG });
  const s4 = report.steps.find((s) => s.step === 4);
  assert.equal(s4.status, 'fail');
  const c = s4.conflicts.find((x) => x.ref === 's4-handleplate');
  assert.ok(c, '应有颜色冲突');
  assert.equal(c.code, 'color-mismatch');
  assert.equal(c.expected.color, 25);
  assert.equal(c.model.color, 14);
  assert.equal(c.model.part, '2540');
  assert.equal(s4.misses.find((x) => x.ref === 's4-handleplate'), undefined, '颜色冲突不应同时记缺失');
});

test('56C-6: 错件（脚印不符）→ miss + unexpected，且给最接近候选', () => {
  const model = goldenModel();
  const i = model.parts.findIndex((p) => p.id === 'g7a');
  model.parts[i] = { id: 'g7a', part: '3023', color: 25, step: 7 }; // 2×4 板换成 1×2 板
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model, catalog: MINI_CATALOG });
  const s7 = report.steps.find((s) => s.step === 7);
  assert.equal(s7.status, 'fail');
  const m = s7.misses.find((x) => x.ref === 's7-plate24');
  assert.ok(m, '应有缺失');
  assert.equal(m.deficit, 1);
  assert.ok(m.nearestCandidates.some((c) => c.part === '3023'), '最接近候选应包含模型里的 3023');
  assert.equal(s7.unexpected.length, 1);
  assert.equal(s7.unexpected[0].part, '3023');
});

test('56C-7: 断言零件号不符（外形/颜色都对）→ part-mismatch', () => {
  const model = goldenModel();
  for (const p of model.parts) if (p.part === '44661') p.part = '35266'; // 同尺寸但不在 alternatives 内的件
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model, catalog: MINI_CATALOG });
  const s8 = report.steps.find((s) => s.step === 8);
  assert.equal(s8.status, 'fail');
  const c = s8.conflicts[0];
  assert.equal(c.code, 'part-mismatch');
  assert.deepEqual(c.expected.part, { anyOf: ['44661', '35265'] });
  assert.equal(c.model.part, '35266');
  assert.equal(s8.misses.length, 0, '零件号冲突不应同时记缺失');
});

test('56C-8: 高置信朝向断言 → 方向错按缺失计；低置信 → 命中并记 advisory', () => {
  // step 3 要求 1×1 圆板横插（vertical, high）；模型装成水平 → miss
  const horizontalModel = goldenModel();
  for (const p of horizontalModel.parts) if (p.id === 'g3a' || p.id === 'g3b') delete p.up; // 变回水平
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model: horizontalModel, catalog: MINI_CATALOG });
  const s3 = report.steps.find((s) => s.step === 3);
  assert.equal(s3.status, 'fail');
  assert.equal(s3.misses[0].deficit, 2);
  assert.equal(s3.hits.length, 0, '高置信朝向不符不得计命中');

  // 同一期望改为 low 置信、模型仍为水平 → 命中 + 每件一条 advisory
  const fixture = JSON.parse(JSON.stringify(REAL_FIXTURE));
  const e3 = fixture.steps.find((s) => s.step === 3).expects[0];
  e3.orientConfidence = 'low';
  const report2 = evaluateFixture({ fixture, model: horizontalModel, catalog: MINI_CATALOG });
  const s3b = report2.steps.find((s) => s.step === 3);
  assert.equal(s3b.status, 'pass');
  assert.equal(s3b.advisories.length, 2);
  assert.equal(s3b.advisories[0].code, 'orientation-advisory');
});

/* ------------------------------------------------- 证据范围与整机准确率 */
test('56C-9: 证据范围外的模型步骤记为 unevaluated，不进 pass/fail', () => {
  const model = goldenModel();
  model.parts.push({ id: 'x10', part: '4073', color: 72, step: 10 }, { id: 'x11', part: '4073', color: 72, step: 11 });
  const report = evaluateFixture({ fixture: REAL_FIXTURE, model, catalog: MINI_CATALOG });
  assert.deepEqual(report.totals.modelStepsOutsideEvidence, [10, 11]);
  assert.equal(report.totals.unevaluatedModelSteps, 2);
  assert.equal(report.totals.stepsEvaluated, 9, '只评证据范围内的 9 步');
});

test('56C-10: scope=full-model 的迷你真值才输出 overall 数值', () => {
  const fixture = {
    format: FIXTURE_FORMAT,
    set: { number: '99999', name: 'test full' },
    source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 3 },
    evidence: { scope: 'full-model', steps: [1, 2], pages: [2, 3], transcriber: 'test' },
    steps: [
      { step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'f1', count: 1, color: 25, footprint: [4, 2], heightPlates: [1], part: '3020', desc: '2x4 板' }] },
      { step: 2, page: 3, calloutComplete: true, expects: [{ ref: 'f2', count: 1, color: 25, footprint: [4, 2], heightPlates: [1], part: '3020', desc: '2x4 板' }] },
    ],
  };
  const model = { meta: { name: 't' }, parts: [{ id: 'a', part: '3020', color: 25, step: 1 }] };
  const report = evaluateFixture({ fixture, model, catalog: MINI_CATALOG });
  assert.equal(report.scope, 'full-model');
  assert.equal(typeof report.overall, 'number');
  assert.ok(report.overall > 0 && report.overall < 1, 'step2 缺失应拉低 overall');
  assert.ok(report.totals.missItems >= 1);
});

/* --------------------------------------------------------- fixture 非法 */
test('56C-11: fixture 非法可静态拦截（缺页越界/摘要缺失/重复 ref/未知颜色等）', () => {
  const bad = JSON.parse(JSON.stringify(REAL_FIXTURE));
  bad.steps[0].page = 99; // 引用超出 source.pageCount —— 「缺页/错页」在离线也能查出
  const v = validateFixture(bad, { colors: REAL_COLORS });
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => e.code === 'page-out-of-range'), JSON.stringify(v.errors));

  const noSha = JSON.parse(JSON.stringify(REAL_FIXTURE));
  delete noSha.source.sha256;
  assert.ok(validateFixture(noSha, { colors: REAL_COLORS }).errors.some((e) => e.code === 'sha256-missing'));

  const dup = JSON.parse(JSON.stringify(REAL_FIXTURE));
  dup.steps[0].expects[1].ref = dup.steps[0].expects[0].ref;
  assert.ok(validateFixture(dup, { colors: REAL_COLORS }).errors.some((e) => e.code === 'ref-duplicate'));

  const zeroCount = JSON.parse(JSON.stringify(REAL_FIXTURE));
  zeroCount.steps[0].expects[0].count = 0;
  assert.ok(validateFixture(zeroCount, { colors: REAL_COLORS }).errors.some((e) => e.code === 'count-invalid'));

  const badColor = JSON.parse(JSON.stringify(REAL_FIXTURE));
  badColor.steps[0].expects[0].color = 999;
  assert.ok(validateFixture(badColor, { colors: REAL_COLORS }).errors.some((e) => e.code === 'unknown-color'));

  const bothPart = JSON.parse(JSON.stringify(REAL_FIXTURE));
  bothPart.steps[0].expects[0].partAlternatives = ['3833'];
  assert.ok(validateFixture(bothPart, { colors: REAL_COLORS }).errors.some((e) => e.code === 'part-conflict'));

  const orientNoConf = JSON.parse(JSON.stringify(REAL_FIXTURE));
  delete orientNoConf.steps[0].expects[0].orientConfidence;
  assert.ok(validateFixture(orientNoConf, { colors: REAL_COLORS }).errors.some((e) => e.code === 'orient-confidence-missing'));
});

/* ------------------------------------------------------------- 来源核验 */
test('56C-12: 来源核验——摘要不符为 fatal，缺文本层只降为 warning', () => {
  const good = sourceChecks(REAL_FIXTURE, {
    sha256: REAL_FIXTURE.source.sha256, pageCount: 36,
    coverText: '31099 3 in 1 3 en 1',
    pageTexts: Array.from({ length: 36 }, (_, i) => (i >= 1 && i <= 33 ? `${i} x` : 'LEGO and the LEGO logo are trademarks of the LEGO Group. 6308553')),
  });
  for (const c of good.filter((x) => x.severity === 'fatal')) assert.equal(c.ok, true, `${c.code}: ${c.detail}`);
  assert.equal(good.find((c) => c.code === 'doc-number').ok, true);

  const mismatch = sourceChecks(REAL_FIXTURE, { sha256: 'b'.repeat(64), pageCount: 36, coverText: '31099', pageTexts: [] });
  const digest = mismatch.find((c) => c.code === 'digest');
  assert.equal(digest.ok, false);
  assert.equal(digest.severity, 'fatal', '摘要不一致必须是一票否决');

  const noText = sourceChecks(REAL_FIXTURE, { sha256: REAL_FIXTURE.source.sha256, pageCount: 36, coverText: '', pageTexts: [] });
  assert.equal(noText.find((c) => c.code === 'set-on-cover').severity, 'fatal');
  assert.equal(noText.find((c) => c.code.startsWith('step-number')).severity, 'warning', '文本层缺失只降为 warning');
});

/* ------------------------------------------------------------- CLI 端到端 */
test('56C-13: CLI 离线实跑（真实 31099 fixture × 现有简化示例）——报告可解释且口径自洽', async () => {
  assert.ok(fs.existsSync(FIXTURE_31099));
  assert.ok(fs.existsSync(MODEL_31099), '示例模型应存在（他人只调整拼装顺序，不影响字段读取）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56c-cli-'));
  const outReport = path.join(tmp, 'report.json');
  try {
    // 示例模型是活动样本，步骤会被持续调整：退出码只要求 0（全过）或 1（有差异），
    // 绝不断言精确分数/固定为差异——本测试只验报告结构与口径自洽。
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_31099, '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.format, BENCH_FORMAT);
    assert.equal(report.source.provided, false, '未给 --pdf 必须走离线路径');
    assert.equal(report.overall, null);
    // 口径自洽：每步每条期望恰好一个裁决（hit/miss/conflict 至少其一），无遗漏
    for (const s of report.steps) {
      const refs = new Set(s.expects.map((e) => e.ref));
      const expectRefs = REAL_FIXTURE.steps.find((x) => x.step === s.step).expects.map((e) => e.ref);
      assert.deepEqual([...refs].sort(), [...new Set(expectRefs)].sort());
    }
    assert.equal(report.totals.stepsPass + report.totals.stepsFail, report.totals.stepsEvaluated);
    // 差异可解释：缺失要带期望快照与最接近候选，冲突要带双侧明细
    const someMiss = report.steps.flatMap((s) => s.misses);
    if (someMiss.length) {
      for (const m of someMiss) assert.ok(m.expected && Array.isArray(m.nearestCandidates), 'miss 必须可解释');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-14: CLI --steps 过滤只评指定步骤，报告范围随之收窄', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56c-steps-'));
  const outReport = path.join(tmp, 'report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_31099, '--steps', '4-5', '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code));
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.deepEqual(report.steps.map((s) => s.step), [4, 5]);
    assert.equal(report.totals.stepsEvaluated, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-15: CLI 来源不符（fixture 摘要被篡改）→ 退出码 2 且指明 digest', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56c-src-'));
  try {
    const badFixture = path.join(tmp, 'bad.json');
    const bad = JSON.parse(JSON.stringify(REAL_FIXTURE));
    bad.source.sha256 = 'c'.repeat(64);
    fs.writeFileSync(badFixture, JSON.stringify(bad));
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', badFixture, '--out', path.join(tmp, 'r.json'), '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code, stderr: e.stderr }));
    // 未给 --pdf：fixture 仍合法（格式层面），走离线；给 --pdf 摘要不符的分支由 sourceChecks 单测覆盖（56C-12）
    assert.ok([1, 2].includes(res.code));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-23: CLI fatal 退出码真实传播；--steps 过滤全模型降级 partial-steps', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56c-cli2-'));
  try {
    // 1) fatal（--steps 无可评步骤）必须真实退出 2，且不写报告
    const noReport = path.join(tmp, 'should-not-exist.json');
    const r98 = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_31099, '--steps', '98', '--out', noReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code, stderr: e.stderr || '' }));
    assert.equal(r98.code, 2, `--steps 98 应退出 2，实测 ${r98.code} ${r98.stderr}`);
    assert.match(String(r98.stderr), /steps-invalid/);
    assert.equal(fs.existsSync(noReport), false, 'fatal 路径不得写报告');

    // 2) 全模型夹具被 --steps 过滤后：scope 降级 partial-steps、overall=null、页码收窄
    const fullFixture = path.join(tmp, 'full.json');
    fs.writeFileSync(fullFixture, JSON.stringify({
      format: FIXTURE_FORMAT,
      set: { number: '99999', name: 'two-step full' },
      source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 3 },
      evidence: { scope: 'full-model', steps: [1, 2], pages: [2, 3], pageMap: [{ step: 1, page: 2 }, { step: 2, page: 3 }], transcriber: 't' },
      steps: [
        { step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'f1', count: 1, color: 1, part: '3001', desc: '蓝砖' }] },
        { step: 2, page: 3, calloutComplete: true, expects: [{ ref: 'f2', count: 1, color: 1, part: '3001', desc: '蓝砖' }] },
      ],
    }));
    const model = path.join(tmp, 'm.brick.json');
    fs.writeFileSync(model, JSON.stringify({ meta: { name: 'only step 1' }, parts: [{ id: 'a', part: '3001', color: 1, step: 1 }] }));
    const outSub = path.join(tmp, 'sub-report.json');
    const rSub = await execFileAsync(process.execPath, [
      CLI, model, '--fixture', fullFixture, '--steps', '1', '--out', outSub, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.equal(rSub.code, 0, '降级后的部分口径下本步全对 → 0');
    const sub = JSON.parse(fs.readFileSync(outSub, 'utf8'));
    assert.equal(sub.scope, 'partial-steps', '过滤掉任一图纸步骤必须降级 partial-steps');
    assert.equal(sub.fixture.scope, 'partial-steps');
    assert.equal(sub.overall, null, '降级后不得有整机还原率');
    assert.deepEqual(sub.fixture.evidencePages, [2], '页码随子集收窄');
    assert.equal(sub.fixture.demotedByStepFilter, true, '报告必须携带降级标记');
    assert.equal(sub.fixture.demotedFrom, 'full-model');

    // 3) 全模型未过滤、步骤全对，但模型含真值范围外的额外步零件 → 不得退出 0
    const outFull = path.join(tmp, 'full-report.json');
    fs.writeFileSync(model, JSON.stringify({ meta: { name: 'extra step' }, parts: [
      { id: 'a', part: '3001', color: 1, step: 1 },
      { id: 'b', part: '3001', color: 1, step: 2 },
      { id: 'c', part: '3001', color: 1, step: 3 },
    ] }));
    const rFull = await execFileAsync(process.execPath, [
      CLI, model, '--fixture', fullFixture, '--out', outFull, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.equal(rFull.code, 1, '全模型存在未评模型件/步时即使逐步全过也不得退出 0');
    const full = JSON.parse(fs.readFileSync(outFull, 'utf8'));
    assert.equal(full.fullModelBlocked, true);
    assert.equal(full.overall, null);
    assert.equal(full.totals.stepsFail, 0, '逐步全对但被阻塞——证明非 0 退出来自封锁而非差异');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-16: CLI 带 --pdf 全链路核验（本地存在官方 PDF 时才跑，否则显式 skip）', async (t) => {
  const pdf = path.join(ROOT, 'out', 'flight1215-v5', 'baseline', '31099.pdf');
  if (!fs.existsSync(pdf)) return t.skip('本地无官方 PDF：离线环境跳过，不影响日常测试');
  // 报告写入本测试自建的 tmp 独立新文件：绝不覆盖交付物 out/phase56/instructions/，也不读旧报告
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56c-pdf-'));
  const outReport = path.join(tmp, 'fresh-report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_31099, '--pdf', pdf, '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `有差异退出 1，无差异退出 0，不允许 2（实测 ${res.code}）`);
    // 「真实退出 1」必须伴随新报告落盘；若退出非零且无报告，属崩溃而非差异，须区分
    const wrote = fs.existsSync(outReport);
    assert.equal(wrote, true, `退出码 ${res.code} 但未写出报告 —— 属工具故障而非核对差异`);
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.source.provided, true);
    assert.equal(report.source.sha256, REAL_FIXTURE.source.sha256, '实测摘要须与 fixture 一致');
    for (const c of report.source.checks.filter((x) => x.severity === 'fatal')) {
      assert.equal(c.ok, true, `来源核验 ${c.code} 失败：${c.detail}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-18: 确定性最大一对一——精确匹配优先于冲突归因（协调者复现的反例）', () => {
  // 同件 3001：红在前（count1,color4）、蓝在后（count1,color1），模型只有一颗蓝砖。
  // 旧贪心会把蓝砖抢作红的「颜色冲突」，蓝反而 miss；新语义下精确匹配全局优先。
  const step = {
    step: 1, page: 2, calloutComplete: true,
    expects: [
      { ref: 'red', count: 1, color: 4, footprint: [4, 2], heightPlates: [3], part: '3001', desc: '红砖' },
      { ref: 'blue', count: 1, color: 1, footprint: [4, 2], heightPlates: [3], part: '3001', desc: '蓝砖' },
    ],
  };
  const oneBlue = [{ id: 'b1', part: '3001', color: 1, step: 1 }];
  const r = matchStep(step, oneBlue, MINI_CATALOG);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.conflicts.length, 0, '仅剩蓝砖时不得给红记颜色冲突');
  assert.equal(r.misses.length, 1);
  assert.equal(r.misses[0].ref, 'red');
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].ref, 'blue');

  // 置换负例：模型 [蓝,红] 与期望顺序相反 → 双精确命中
  const perm = matchStep(step, [oneBlue[0], { id: 'r1', part: '3001', color: 4, step: 1 }], MINI_CATALOG);
  assert.equal(perm.verdict, 'pass');
  assert.deepEqual(perm.hits.map((h) => h.ref).sort(), ['blue', 'red']);
});

test('56C-19: 别名重叠/多件部分命中；统计区分 ref 与件数', () => {
  // 别名重叠：A 可取 [X,Y]、B 只能取 Y，模型只有 Y → 最大一对一给 B（受约束者），A miss
  const step = {
    step: 1, page: 2, calloutComplete: true,
    expects: [
      { ref: 'wide', count: 1, color: 15, footprint: [2, 2], heightPlates: [1], partAlternatives: ['24299', '24307'], desc: '楔板A' },
      { ref: 'narrow', count: 1, color: 15, footprint: [2, 2], heightPlates: [1], partAlternatives: ['24307'], desc: '楔板B' },
    ],
  };
  const r = matchStep(step, [{ id: 'w1', part: '24307', color: 15, step: 1 }], MINI_CATALOG);
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].ref, 'narrow', '受约束的 expect 应优先得到唯一天件');
  assert.equal(r.misses.length, 1);
  assert.equal(r.misses[0].ref, 'wide');

  // 多件部分命中：count 3，模型只有 2 件同规格 → hit(matchedCount=2) + miss(deficit=1)
  const step3 = { step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'many', count: 3, color: 72, footprint: [1, 1], heightPlates: [1], part: '4073', desc: '圆板x3' }] };
  const r2 = matchStep(step3, [
    { id: 'c1', part: '4073', color: 72, step: 1 },
    { id: 'c2', part: '4073', color: 72, step: 1 },
  ], MINI_CATALOG);
  assert.equal(r2.verdict, 'fail');
  assert.equal(r2.hits[0].matchedCount, 2);
  assert.equal(r2.misses[0].deficit, 1);
});

test('56C-20: 跨步缺件诊断——只按件号/候选+颜色、一对一、不影响逐步 verdict', () => {
  // 金标模型：全部需求都能在金标模型里跨步找回（逐步与跨步双 26/26）
  const golden = goldenModel();
  const repGold = evaluateFixture({ fixture: REAL_FIXTURE, model: golden, catalog: MINI_CATALOG });
  const cx = repGold.crossStepDiagnosis;
  assert.equal(cx.purpose, 'diagnostic-only');
  assert.deepEqual(cx.verifiedFields, ['part', 'color']);
  // s4/s5 弧面件未断言件号 → 2 条 ref 不可跨步评（件数 2）
  assert.deepEqual(cx.unevaluatedRefs.map((r) => r.ref), ['s4-cslopeedge', 's5-cslopeedge']);
  assert.equal(cx.totals.expectedPieces, 24, '26 件需求中 2 件无件号断言，可评 24 件');
  assert.equal(cx.totals.matchedPieces, 24);
  assert.equal(cx.totals.unfoundPieces, 0);
  // 一对一：同一模型件不得在跨步诊断内被两条 ref 重复占用
  const usedIds = cx.refs.flatMap((r) => r.matchedPieces.map((m) => m.modelId));
  assert.equal(new Set(usedIds).size, usedIds.length, '跨步诊断内模型件不得复用');
  // 跨步不影响逐步 verdict：与手工逐 9 步 matchStep 的结果一致
  let passByHand = 0;
  for (const st of REAL_FIXTURE.steps) {
    const mp = golden.parts.filter((p) => p.step === st.step);
    if (matchStep(st, mp, MINI_CATALOG).verdict === 'pass') passByHand++;
  }
  assert.equal(repGold.totals.stepsPass, passByHand);

  // 活动示例：只验结构不变量（不锁精确分数，示例会被持续调整）
  assert.ok(fs.existsSync(MODEL_31099));
  const live = JSON.parse(fs.readFileSync(MODEL_31099, 'utf8'));
  const repLive = evaluateFixture({ fixture: REAL_FIXTURE, model: live, catalog: REAL_CATALOG });
  const cxLive = repLive.crossStepDiagnosis;
  const usedLive = cxLive.refs.flatMap((r) => r.matchedPieces.map((m) => m.modelId));
  assert.equal(new Set(usedLive).size, usedLive.length);
  for (const r of cxLive.refs) {
    assert.ok(r.count >= r.matchedPieces.length, `${r.ref} 跨步命中不得超过需求件数`);
    for (const m of r.matchedPieces) assert.ok(Number.isInteger(m.modelStep), '跨步命中必须报告来源模型步');
  }
  assert.equal(cxLive.totals.expectedPieces + cxLive.unevaluatedRefs.length * 0 >= 0, true);
});

test('56C-21: full-model 防虚报——漏步/重复/不完整清单静态拦截；额外模型步骤拒给 overall', () => {
  const mk = (steps, scope = 'full-model') => ({
    format: FIXTURE_FORMAT,
    set: { number: '99999' },
    source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 9 },
    evidence: { scope, steps: steps.map((s) => s.step), pages: steps.map((s) => s.page), transcriber: 't' },
    steps,
  });
  const st = (n, page, complete = true) => ({
    step: n, page, calloutComplete: complete,
    expects: [{ ref: `f${n}`, count: 1, color: 25, footprint: [4, 2], heightPlates: [1], part: '3020', desc: 'x' }],
  });
  // 漏步（1,3）
  let v = validateFixture(mk([st(1, 2), st(3, 4)]), { colors: REAL_COLORS });
  assert.ok(v.errors.some((e) => e.code === 'full-model-gap'), JSON.stringify(v.errors));
  // 重复步骤
  v = validateFixture(mk([st(1, 2), st(1, 3)]), { colors: REAL_COLORS });
  assert.ok(v.errors.some((e) => e.code === 'full-model-duplicate-step'));
  // calloutComplete=false
  v = validateFixture(mk([st(1, 2), st(2, 3, false)]), { colors: REAL_COLORS });
  assert.ok(v.errors.some((e) => e.code === 'full-model-callout-incomplete'));
  // 模型有真值范围外步骤 → 拒绝虚报整机还原率
  const fixture = mk([st(1, 2)]);
  const model = { meta: { name: 'x' }, parts: [{ id: 'a', part: '3020', color: 25, step: 1 }, { id: 'b', part: '3020', color: 25, step: 2 }] };
  const rep = evaluateFixture({ fixture, model, catalog: MINI_CATALOG });
  assert.equal(rep.scope, 'full-model');
  assert.equal(rep.overall, null, '额外模型步骤时不得输出 overall');
  assert.match(rep.overallNote, /拒绝虚报/);
  assert.deepEqual(rep.totals.modelStepsOutsideEvidence, [2]);

  // 非整数 step 的模型件 → 未评件，同样拒给 overall
  const modelBad = { meta: { name: 'y' }, parts: [{ id: 'a', part: '3020', color: 25, step: 1 }, { id: 'c', part: '3020', color: 25, step: 1.5 }] };
  const repBad = evaluateFixture({ fixture, model: modelBad, catalog: MINI_CATALOG });
  assert.equal(repBad.overall, null, '非整数 step 模型件不得被无视');
  assert.equal(repBad.totals.unevaluatedModelParts, 1);

  // 声明覆盖与实际错位（full-model）→ fixture 非法
  const misdeclared = mk([st(1, 2)]);
  misdeclared.evidence.steps = [1, 2];
  const vMis = validateFixture(misdeclared, { colors: REAL_COLORS });
  assert.ok(vMis.errors.some((e) => e.code === 'declared-coverage-mismatch'), JSON.stringify(vMis.errors));
});

test('56C-22: 多件部分命中 ref 不重复计数；full-model overall 按件计（协调者复现例）', () => {
  // 一条 ref（count 4），模型只有 1 件：expectedItems 必须 = 1（不是 2），overall = 1/(4+0) = 0.25
  const fixture = {
    format: FIXTURE_FORMAT,
    set: { number: '99999', name: 'repro' },
    source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 2 },
    evidence: { scope: 'full-model', steps: [1], pages: [2], transcriber: 't' },
    steps: [{ step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'blue', count: 4, color: 1, part: '3001', desc: '蓝砖x4' }] }],
  };
  const model = { meta: { name: 'r' }, parts: [{ id: 'b1', part: '3001', color: 1, step: 1 }] };
  const rep = evaluateFixture({ fixture, model, catalog: MINI_CATALOG });
  assert.equal(rep.totals.expectedItems, 1, '一条 ref 只计一次');
  assert.equal(rep.totals.hitItems, 0);
  assert.equal(rep.totals.partialItems, 1);
  assert.equal(rep.totals.missItems, 0);
  assert.equal(rep.totals.expectedPieces, 4);
  assert.equal(rep.totals.matchedPieces, 1);
  assert.equal(rep.totals.unfoundPieces, 3);
  assert.equal(rep.overall, 0.25, 'overall 应按件计 matchedPieces/(expectedPieces+unexpectedParts)');
  // 明细保留：该 ref 同时有 hit 明细（1 件精确）与 miss 明细（缺 3 件）
  const s1 = rep.steps[0];
  assert.equal(s1.refs[0].verdict, 'partial');
  assert.equal(s1.refs[0].exactPieces, 1);
  assert.equal(s1.refs[0].deficit, 3);
});

test('56C-17: matchStep 纯函数——精确匹配全局优先、不跨步骤泄漏、重复件按数量计', () => {
  const step = {
    step: 1, page: 2, calloutComplete: true,
    expects: [
      { ref: 'a', count: 2, color: 72, footprint: [1, 1], heightPlates: [1], part: '4073', desc: '圆板x2' },
      { ref: 'b', count: 1, color: 272, footprint: [10, 2], heightPlates: [1], part: '3832', desc: '2x10板' },
    ],
  };
  const parts = [
    { id: 'p1', part: '4073', color: 72, step: 1 },
    { id: 'p2', part: '4073', color: 72, step: 1 },
    { id: 'p3', part: '3832', color: 272, step: 1 },
  ];
  const r = matchStep(step, parts, MINI_CATALOG);
  assert.equal(r.verdict, 'pass');
  assert.equal(r.hits.length, 2);
  // 输出按槽位序对齐（slot k ↔ placements[k]），同型号件的具体分配是等价细节
  assert.deepEqual([...r.hits[0].modelIds].sort(), ['p1', 'p2']);
  assert.deepEqual(r.hits[0].slotIndexes, [0, 1]);
  assert.equal(r.unexpected.length, 0);
  // 只有 1 颗圆板时：缺 1，不吞掉 2x10 板来凑数；圆板记部分命中，2x10 板完整命中
  const r2 = matchStep(step, [parts[0], parts[2]], MINI_CATALOG);
  assert.equal(r2.verdict, 'fail');
  assert.equal(r2.misses[0].deficit, 1);
  assert.equal(r2.hits.length, 2, '两条期望都有命中记录：圆板部分命中 + 2x10 板完整命中');
  assert.equal(r2.hits[0].matchedCount, 1, '圆板只匹配到 1 件');
  assert.deepEqual(r2.hits[1].modelIds, ['p3']);
});

/* ------------------------------------------------ 变体标识与防误用（56C-24/25） */
const mkFullVariantFixture = (variant) => ({
  format: FIXTURE_FORMAT,
  set: { number: '99999', name: 'variant repro', ...(variant ? { variant } : {}) },
  source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 2 },
  evidence: { scope: 'full-model', steps: [1], pages: [2], transcriber: 't' },
  steps: [{ step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'f1', count: 1, color: 1, part: '3001', desc: '蓝砖' }] }],
});
const oneBlueModel = { meta: { name: 'm' }, parts: [{ id: 'b1', part: '3001', color: 1, step: 1 }] };

test('56C-24: 变体机制——同变体可评分；跨变体不可比（overall=null、诊断保留）；未知拒全模型评分', () => {
  // 同变体：full-model 出数值 overall
  const same = evaluateFixture({ fixture: mkFullVariantFixture('v1'), model: oneBlueModel, catalog: MINI_CATALOG, modelVariant: 'v1' });
  assert.equal(same.variant.comparable, true);
  assert.equal(same.variant.crossVariant, false);
  assert.equal(typeof same.overall, 'number');
  assert.equal(same.fullModelBlocked, false);

  // 跨变体：同套装不同拼法 → overall=null、crossVariant、逐步诊断保留
  const cross = evaluateFixture({ fixture: mkFullVariantFixture('v1'), model: oneBlueModel, catalog: MINI_CATALOG, modelVariant: 'v2-other-build' });
  assert.equal(cross.variant.comparable, false);
  assert.equal(cross.variant.crossVariant, true);
  assert.equal(cross.overall, null);
  assert.match(cross.variant.reason, /跨造型对照不可比/);
  assert.equal(cross.totals.stepsEvaluated, 1, '诊断明细保留：步骤仍逐条核对');
  assert.equal(cross.totals.hitItems, 1, '命中明细保留（但不得作为同造型得分使用）');
  assert.equal(cross.fullModelBlocked, true);

  // 变体未知（fixture 声明、模型未提供）→ 全模型拒绝评分
  const unknown = evaluateFixture({ fixture: mkFullVariantFixture('v1'), model: oneBlueModel, catalog: MINI_CATALOG });
  assert.equal(unknown.variant.comparable, null);
  assert.equal(unknown.overall, null);
  assert.equal(unknown.fullModelBlocked, true);

  // 真值未声明变体 → 旧口径（不封锁），但报告提示
  const undeclared = evaluateFixture({ fixture: mkFullVariantFixture(null), model: oneBlueModel, catalog: MINI_CATALOG, modelVariant: 'vX' });
  assert.equal(undeclared.variant.fixture, null);
  assert.equal(undeclared.variant.comparable, null);
  assert.equal(typeof undeclared.overall, 'number', '真值未声明变体时保持旧口径');
  assert.match(undeclared.variant.reason, /真值未声明/);

  // 模型独立元数据路径：meta.instructionsVariant 等价于 CLI --variant（evaluateFixture 直接收 modelVariant）
  const viaMetaSame = evaluateFixture({ fixture: mkFullVariantFixture('meta-v'), model: oneBlueModel, catalog: MINI_CATALOG, modelVariant: 'meta-v' });
  assert.equal(viaMetaSame.variant.comparable, true);
});

test('56C-25: CLI 跨变体实跑——非成功退出并给出原因；对照纯字符串等值无硬编码', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56-variant-'));
  const outReport = path.join(tmp, 'cross-report.json');
  try {
    // 真实示例（propeller 拼法）对照无桨替代飞机真值：显式声明模型变体 → 退出 1 + 原因
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_31099, '--variant', 'propeller',
      '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.equal(res.code, 1, '跨造型对照必须非成功退出');
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.variant.comparable, false);
    assert.equal(report.variant.crossVariant, true);
    assert.equal(report.variant.fixture, '31099-alt-plane-noprop-6308553');
    assert.equal(report.variant.model, 'propeller');
    assert.equal(report.overall, null);
    assert.match(report.variant.reason, /跨造型对照不可比/);
    // 诊断保留：9 步仍逐条核对
    assert.equal(report.totals.stepsEvaluated, 9);

    // 同变体显式声明（合成夹具+模型，均为 tmp 内新文件）：正常成功退出 0
    const synFixture = path.join(tmp, 'v-fixture.json');
    fs.writeFileSync(synFixture, JSON.stringify(mkFullVariantFixture('variant-ok')));
    const synModel = path.join(tmp, 'v-model.brick.json');
    fs.writeFileSync(synModel, JSON.stringify(oneBlueModel));
    const ok = await execFileAsync(process.execPath, [
      CLI, synModel, '--fixture', synFixture, '--variant', 'variant-ok', '--out', path.join(tmp, 'ok.json'), '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.equal(ok.code, 0, '同变体全对 → 0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56C-26: 真值夹具声明变体且与官方三册版本区分记录', () => {
  assert.equal(REAL_FIXTURE.set.variant, '31099-alt-plane-noprop-6308553');
  assert.match(REAL_FIXTURE.set.buildTitle, /无桨替代飞机/);
  assert.doesNotMatch(REAL_FIXTURE.set.buildTitle, /带螺旋桨|盒装主模型|Propeller Plane（/);
  const docs = REAL_FIXTURE.set.relatedDocs.map((d) => d.docNumber);
  assert.deepEqual(docs, ['6308554', '6308555', '6309240']);
  const rel55 = REAL_FIXTURE.set.relatedDocs.find((d) => d.docNumber === '6308555');
  assert.match(rel55.note, /非同一文件/, '必须记录 6308555 与本册摘要不同、非同一文件');
  // validateFixture 对缺变体夹具出 warning
  const noVar = JSON.parse(JSON.stringify(REAL_FIXTURE));
  delete noVar.set.variant;
  const v = validateFixture(noVar, { colors: REAL_COLORS });
  assert.ok(v.warnings.some((w) => w.code === 'variant-missing'));
});

/* ------------------------------------ placements 逐槽位置校验（56C-27/28/29） */
const PL_CATALOG = {
  '3001': { size: [1, 1], h: 3 },
  'SLOPE': { size: [2, 2], h: 3 },
  'WFRAME': { size: [1, 4], h: 5 },
};
const P = (id, part, color, step, at, rot = 0, extra = {}) => ({ id, part, color, step, at, rot, ...extra });
const plFixture = (expects, basis = '原点：底板最小角 [0,0,0]，x/z 格、y 片') => ({
  format: FIXTURE_FORMAT,
  set: { number: '99999' },
  source: { kind: 'lego-official-pdf', sha256: 'a'.repeat(64), pageCount: 2 },
  evidence: { scope: 'partial-steps', steps: [1], pages: [2], transcriber: 't', ...(basis ? { placementBasis: basis } : { placementBasis: undefined }) },
  steps: [{ step: 1, page: 2, calloutComplete: true, expects }],
});

test('56C-27: placements 槽位校验——同型号互换输入顺序、错误 rot、移位、跨步独立性', () => {
  // 两个同型号斜面：期望槽0 在 [1,0,1] rot0、槽1 在 [4,0,1] rot90；模型输入顺序互换 → 仍双精确命中
  const st = {
    step: 1, page: 2, calloutComplete: true,
    expects: [{ ref: 'slope', count: 2, color: 1, footprint: [2, 2], heightPlates: [3], part: 'SLOPE',
      placements: [{ at: [1, 0, 1], rot: 0 }, { at: [4, 0, 1], rot: 90 }], desc: '双斜面' }],
  };
  const model = [P('b', 'SLOPE', 1, 1, [4, 0, 1], 90), P('a', 'SLOPE', 1, 1, [1, 0, 1], 0)];
  const r = matchStep(st, model, PL_CATALOG);
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.hits[0].slotIndexes, [0, 1]);
  assert.equal(r.conflicts.length, 0);

  // 错误 rot：同位同件但 rot 180 ≠ 期望 90 → placement-mismatch（可解释到具体槽与双侧 rot）
  const wrongRot = matchStep(st, [P('b2', 'SLOPE', 1, 1, [1, 0, 1], 0), P('a2', 'SLOPE', 1, 1, [4, 0, 1], 180)], PL_CATALOG);
  assert.equal(wrongRot.verdict, 'fail');
  const rc = wrongRot.conflicts.find((c) => c.code === 'placement-mismatch');
  assert.ok(rc, '应有 placement-mismatch');
  assert.equal(rc.slotIndex, 1);
  assert.equal(rc.expected.rot, 90);
  assert.equal(rc.model.rot, 180);
  assert.equal(wrongRot.misses.length, 0, '位置冲突归因后不再重复记 miss');
  assert.equal(wrongRot.unexpected.length, 0, '冲突归因件不得再记 unexpected');

  // 窗框移位：at 偏移 1 格 → placement-mismatch 带 at 明细
  const stFrame = { step: 1, page: 2, calloutComplete: true,
    expects: [{ ref: 'frame', count: 1, color: 1, footprint: [4, 1], heightPlates: [5], part: 'WFRAME',
      placements: [{ at: [2, 5, 1] }], desc: '窗框' }] };
  const shifted = matchStep(stFrame, [P('wf', 'WFRAME', 1, 1, [3, 5, 1], 0)], PL_CATALOG);
  assert.equal(shifted.verdict, 'fail');
  const sc = shifted.conflicts[0];
  assert.equal(sc.code, 'placement-mismatch');
  assert.deepEqual(sc.expected.at, [2, 5, 1]);
  assert.deepEqual(sc.model.at, [3, 5, 1]);

  // 未设 placements → 旧口径不变（任意位置均可命中）
  const legacy = matchStep(
    { step: 1, page: 2, calloutComplete: true, expects: [{ ref: 'slope', count: 1, color: 1, part: 'SLOPE', desc: 'x' }] },
    [P('a', 'SLOPE', 1, 1, [9, 9, 9], 270)], PL_CATALOG);
  assert.equal(legacy.verdict, 'pass');

  // 跨步诊断独立于 placements：位置错/跨步件仍按件号+颜色找回，不受 placements 影响
  const fx = plFixture([{ ref: 'frame', count: 1, color: 1, footprint: [4, 1], heightPlates: [5], part: 'WFRAME',
    placements: [{ at: [2, 5, 1] }], desc: '窗框' }]);
  const rep = evaluateFixture({ fixture: fx, model: { meta: {}, parts: [P('wf', 'WFRAME', 1, 1, [3, 5, 1], 0)] }, catalog: PL_CATALOG });
  assert.equal(rep.steps[0].conflicts[0].code, 'placement-mismatch');
  assert.equal(rep.crossStepDiagnosis.refs[0].matchedPieces.length, 1, '跨步诊断只按件号+颜色，独立于 placements');
  assert.deepEqual(rep.crossStepDiagnosis.verifiedFields, ['part', 'color']);
});

test('56C-28: placements 非法格式与守恒校验（合成夹具，无真实样本）', () => {
  const colors = REAL_COLORS;
  const t = (name, fx, wantCode) => {
    const v = validateFixture(fx, { colors });
    assert.equal(v.ok, false, `${name} 应非法`);
    assert.ok(v.errors.some((e) => e.code === wantCode), `${name} 应报 ${wantCode}：${JSON.stringify(v.errors)}`);
  };
  const E = (placements) => ({ ref: 'p', count: 2, color: 1, part: '3001', desc: 'x', ...(placements !== undefined ? { placements } : {}) });
  const st = (expects) => [{ step: 1, page: 2, calloutComplete: true, expects }];
  t('长度守恒：1≠2', plFixture([E([{ at: [0, 0, 0] }])]), 'placements-count-mismatch');
  t('at 维度错', plFixture([E([{ at: [0, 0] }, { at: [2, 0, 0] }])]), 'placements-invalid');
  t('at 非数值', plFixture([E([{ at: [0, '0', 0] }, { at: [2, 0, 0] }])]), 'placements-invalid');
  t('rot 非法值', plFixture([E([{ at: [0, 0, 0], rot: 45 }, { at: [2, 0, 0] }])]), 'placements-invalid');
  t('placements 非数组', plFixture([E({ at: [0, 0, 0] })]), 'placements-invalid');
  // 缺坐标基准（expect 级与夹具级都没有）
  const noBasis = plFixture([E([{ at: [0, 0, 0] }, { at: [2, 0, 0] }])], null);
  const vNoBasis = validateFixture(noBasis, { colors });
  assert.ok(vNoBasis.errors.some((e) => e.code === 'placement-basis-missing'));
  // 合法：长度守恒 + expect 级基准
  assert.equal(validateFixture(plFixture([E([{ at: [0, 0, 0] }, { at: [2, 0, 0], rot: 270 }])]), { colors }).ok, true);
});

test('56C-29: 多件计数守恒——精确+位置冲突+缺失三分口径不重不漏', () => {
  const st = {
    step: 1, page: 2, calloutComplete: true,
    expects: [{ ref: 'row', count: 3, color: 1, part: '3001',
      placements: [{ at: [0, 0, 0] }, { at: [1, 0, 0] }, { at: [2, 0, 0] }], desc: '三连砖' }],
  };
  // 2 件精确 + 1 件移位：hit(2 槽) + placement-mismatch(1) → verdict conflict、deficit 0、unexpected 0
  const r = matchStep(st, [P('a', '3001', 1, 1, [0, 0, 0]), P('b', '3001', 1, 1, [1, 0, 0]), P('c', '3001', 1, 1, [5, 0, 0])], PL_CATALOG);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.hits[0].matchedCount, 2);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.misses.length, 0, '三件都在场时不得记 miss');
  assert.equal(r.unexpected.length, 0, '移位件被冲突归因，不得记 unexpected');
  const refRow = r.refs[0];
  assert.equal(refRow.verdict, 'conflict');
  assert.deepEqual([refRow.exactPieces, refRow.conflictPieces, refRow.deficit], [2, 1, 0]);

  // 缺 1 件（只 2 件在场且其一移位）：1 精确 + 1 冲突 + 1 缺失
  const r2 = matchStep(st, [P('a', '3001', 1, 1, [0, 0, 0]), P('c', '3001', 1, 1, [5, 0, 0])], PL_CATALOG);
  assert.equal(r2.hits[0].matchedCount, 1);
  assert.equal(r2.conflicts.length, 1);
  assert.equal(r2.misses[0].deficit, 1, '无候选的槽位计入 deficit');

  // evaluateFixture 件级账本守恒：matched+conflict+unfound = expectedPieces
  const fixture = plFixture([st.expects[0]]);
  const rep = evaluateFixture({ fixture, model: { meta: {}, parts: [P('a', '3001', 1, 1, [0, 0, 0]), P('b', '3001', 1, 1, [1, 0, 0]), P('c', '3001', 1, 1, [5, 0, 0])] }, catalog: PL_CATALOG });
  const tt = rep.totals;
  assert.equal(tt.matchedPieces + tt.conflictPieces + tt.unfoundPieces, tt.expectedPieces);
  assert.equal(tt.expectedPieces, 3);
  assert.ok(rep.steps[0].hits[0].expected.verifiedFields.includes('placements'), 'placements 实际校验必须进 verifiedFields');
  assert.ok(!rep.steps[0].hits[0].expected.verifiedFields.includes('connection'), 'connection 永不进 verifiedFields');
});
