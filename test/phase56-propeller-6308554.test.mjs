// Phase 56F — 真实 31099 螺旋桨主模型（文号 6308554）官方图纸对照测试。
// 本文件测试独立夹具 bench/fixtures/instructions/31099-propeller-6308554.json：
// 连续前 9 个主步骤（步骤 1-9，原页 4-11），partial-steps 口径；事实独立取自
// 6308554 原始 PDF，未使用当前 19 件简化模型或套装库存反推。
// 离线测试不读取、不分发 PDF/图片；真实 PDF 仅本机存在时做可选 smoke（跳过式）。
// 所有报告断言均在 os.tmpdir() 临时目录实跑生成，不依赖 out/ 下任何预存报告。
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
  evaluateFixture,
  sourceChecks,
  loadCatalog,
  loadColors,
} from '../tools/bench-instructions.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'bench-instructions.mjs');
const FIXTURE = path.join(ROOT, 'bench', 'fixtures', 'instructions', '31099-propeller-6308554.json');
const MODEL = path.join(ROOT, 'examples', '31099-propeller-plane.brick.json');
const PDF = path.join(ROOT, '.tmp', 'p56-31099-official', '6308554.pdf');

const GT = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const COLORS = loadColors();
const CATALOG = loadCatalog();

/* ------------------------------------------------------------ 夹具结构与绑定 */
test('56F-1: 夹具合法、绑定 6308554 摘要/文号、partial-steps 口径连续 9 步', () => {
  assert.equal(GT.format, FIXTURE_FORMAT);
  const v = validateFixture(GT, { colors: COLORS });
  assert.deepEqual(v.errors, [], `校验错误：${JSON.stringify(v.errors)}`);
  assert.equal(GT.set.number, '31099');
  assert.equal(GT.set.docNumber, '6308554');
  assert.equal(GT.set.variant, 'propeller', 'set.variant 必须为 propeller（盒面主模型）');
  assert.match(GT.set.variantNote, /红色桨毂|6308553/);
  assert.equal(GT.source.sha256, '5530542880d3995686fc4a773c3590c48f68ba23ee2085c84f4c5c124f4589cd');
  assert.equal(GT.source.pageCount, 48);
  assert.equal(GT.source.filename, '6308554.pdf');
  assert.match(GT.source.originUrl, /^https:\/\/assets\.prod\.dbix\.i\.lego\.com\/pdf\/31099\/6308554\.pdf$/);
  assert.equal(GT.evidence.scope, 'partial-steps');
  assert.deepEqual(GT.evidence.steps, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(GT.evidence.pages, [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(GT.steps.length, 9);
  // 页映射与每步 page 一致；第 4 页含步骤 1 与 2（同页两步）
  for (const st of GT.steps) {
    const pm = GT.evidence.pageMap.find((p) => p.step === st.step);
    assert.ok(pm, `步骤 ${st.step} 缺 pageMap`);
    assert.equal(pm.page, st.page);
    assert.ok(st.expects.length >= 1, `步骤 ${st.step} 无期望`);
    assert.equal(st.calloutComplete !== false, true, `步骤 ${st.step} 清单不应缺漏`);
  }
  assert.equal(GT.evidence.pageMap.filter((p) => p.page === 4).length, 2);
});

test('56F-2: 连续性、子步骤与 ×2 重复组按页内编号保留', () => {
  // 步骤号连续无漏
  assert.deepEqual(GT.steps.map((s) => s.step), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // 子步骤：5/6 的黄色 1-2 分格、9 的 1-2-3 阶段
  for (const n of [5, 6]) assert.match(GT.steps.find((s) => s.step === n).note, /子步骤|1|2/);
  assert.match(GT.steps.find((s) => s.step === 9).note, /1-2-3|子阶段/);
  // ×2 重复组：步骤 7 的 1×4 光面板 ×2、步骤 8 三组各 ×2、步骤 9 倒弧面 ×2
  assert.equal(GT.steps.find((s) => s.step === 7).expects[0].count, 2);
  assert.ok(GT.steps.find((s) => s.step === 8).expects.every((e) => e.count === 2));
  assert.equal(GT.steps.find((s) => s.step === 9).expects.find((e) => e.ref.endsWith('curved')).count, 2);
  // calloutComplete=false 不存在（本范围零件清单完整）
  assert.ok(!GT.steps.some((s) => s.calloutComplete === false));
});

test('56F-3: 全部件号均有 partCertainty 与目录实物核对，形状唯一吻合用 shape-match', () => {
  let asserted = 0, shapeMatch = 0, assumed = 0;
  for (const st of GT.steps) for (const e of st.expects) {
    assert.ok(e.ref && Number.isInteger(e.count) && e.count >= 1, `${e.ref} 基本字段非法`);
    assert.ok(e.desc, `${e.ref} 缺描述`);
    if (e.part || e.partAlternatives) {
      asserted++;
      assert.ok(['shape-match', 'assumed'].includes(e.partCertainty), `${e.ref} 缺 partCertainty`);
      assert.ok(!(e.part && e.partAlternatives), `${e.ref} part 与 partAlternatives 互斥`);
      if (e.part) assert.ok(CATALOG[e.part], `${e.ref} 件号 ${e.part} 不在目录`);
      if (e.partCertainty === 'shape-match') shapeMatch++;
      if (e.partCertainty === 'assumed') assumed++;
    }
  }
  assert.equal(asserted, GT.steps.reduce((a, s) => a + s.expects.length, 0), '本夹具全部期望均断言件号');
  assert.ok(shapeMatch >= 10, `形状唯一吻合件应≥10，实测 ${shapeMatch}`);
  assert.ok(assumed >= 2, `近似/手性不确定件应≥2，实测 ${assumed}`);
  // 不确定性说明必须存在
  assert.ok(GT.evidence.confidenceNotes && GT.evidence.confidenceNotes.length > 100);
  assert.ok(Array.isArray(GT.evidence.limitations) && GT.evidence.limitations.length >= 5);
});

test('56F-4: 未使用模型/库存反推——夹具内每条期望均有独立转录描述', () => {
  // 每条期望的 desc 必须自带图纸可见事实（凸点/颜色/零件框/箭头），不得含「模型」「库存」「BOM」等反推词
  const forbidden = /从模型反推|按库存|由库存|BOM|19 件模型|简化模型/;
  for (const st of GT.steps) for (const e of st.expects) {
    assert.ok(!forbidden.test(e.desc), `${e.ref} desc 含反推词：${e.desc}`);
    assert.ok(!forbidden.test(st.note || ''), `步骤 ${st.step} note 含反推词`);
  }
  // 来源方法明确声明独立转录
  assert.match(GT.evidence.method, /独立|未使用|6308554/);
});

/* ------------------------------------------------------ 来源核验（注入式） */
test('56F-5: sourceChecks 注入式全过（摘要/页数/套装号/文号/步骤号）', () => {
  const coverText = '31099';
  const pageTexts = Array.from({ length: 48 }, (_, i) => `${i + 1}`);
  pageTexts[0] = '31099';
  pageTexts[47] = '©2020 The LEGO Group. 6308554';
  for (const st of GT.steps) {
    const t = `${st.step}`;
    pageTexts[st.page - 1] = pageTexts[st.page - 1].includes(t) ? pageTexts[st.page - 1] : `${pageTexts[st.page - 1]} ${t}`;
  }
  const checks = sourceChecks(GT, { sha256: GT.source.sha256, pageCount: 48, coverText, pageTexts });
  for (const c of checks.filter((x) => x.severity === 'fatal')) assert.equal(c.ok, true, `${c.code}: ${c.detail}`);
  assert.equal(checks.find((c) => c.code === 'doc-number').ok, true);
  const stepChecks = checks.filter((c) => c.code.startsWith('step-number'));
  assert.equal(stepChecks.length, 9);
  assert.ok(stepChecks.every((c) => c.ok), '9 个步骤号文本核验应全命中');
});

/* ------------------------------------------------------ 纯函数评估（离线） */
test('56F-6: evaluateFixture 离线 partial 口径与跨步诊断独立', () => {
  const model = fs.readFileSync(MODEL, 'utf8');
  const m = JSON.parse(model);
  const report = evaluateFixture({ fixture: GT, model: m, catalog: CATALOG, modelPath: MODEL, fixturePath: FIXTURE, modelVariant: 'propeller' });
  assert.equal(report.format, BENCH_FORMAT);
  assert.equal(report.scope, 'partial-steps');
  assert.equal(report.overall, null, 'partial-steps 绝不输出整机准确率');
  assert.equal(report.variant.comparable, true, '显式 propeller 变体应与真值一致');
  assert.equal(report.source.provided, false);
  assert.equal(report.totals.stepsEvaluated, 9);
  assert.equal(report.totals.expectedItems, GT.steps.reduce((a, s) => a + s.expects.length, 0));
  assert.equal(report.totals.expectedPieces, GT.steps.reduce((a, s) => a + ecount(s), 0));
  // ref 级与件级各自闭合
  assert.equal(report.totals.hitItems + report.totals.partialItems + report.totals.conflictItems + report.totals.missItems, report.totals.expectedItems);
  assert.equal(report.totals.matchedPieces + report.totals.conflictPieces + report.totals.unfoundPieces, report.totals.expectedPieces);
  // 跨步诊断一对一不复用同件
  const usedIds = report.crossStepDiagnosis.refs.flatMap((r) => r.matchedPieces.map((x) => x.modelId));
  assert.equal(new Set(usedIds).size, usedIds.length);
  assert.equal(report.crossStepDiagnosis.purpose, 'diagnostic-only');
  // 无件号断言的 ref 必须被显式列为未评，不得静默忽略
  const uneval = report.crossStepDiagnosis.unevaluatedRefs.map((r) => r.ref);
  for (const st of GT.steps) for (const e of st.expects) {
    if (!e.part && !e.partAlternatives) assert.ok(uneval.includes(e.ref), `${e.ref} 无件号应列入 unevaluatedRefs`);
  }
});

function ecount(st) { return st.expects.reduce((a, e) => a + e.count, 0); }

/* ------------------------------------- 图纸对应件类型 / 手性数量回归（本次更正核心） */
test('56F-4a: 步骤 3/4 同为白色异形带缺口翼板 14181（4×9），非灰色 4×6 / 白色 2×12', () => {
  const s3 = GT.steps.find((s) => s.step === 3).expects;
  const s4 = GT.steps.find((s) => s.step === 4).expects;
  assert.equal(s3.length, 1); assert.equal(s4.length, 1);
  for (const e of [...s3, ...s4]) {
    assert.equal(e.part, '14181');
    assert.equal(e.color, 15, '白色主板');
    assert.equal(e.partCertainty, 'shape-match');
    assert.deepEqual(e.footprint, [[9, 4]]);
    assert.deepEqual(e.heightPlates, [1]);
    assert.match(CATALOG['14181'].name, /Wing\s+4\s+x\s+9\s+with\s+Stud\s+Notches/, '目录实物图定义须为带缺口翼板');
  }
  // 原误判件号不得再出现
  for (const bad of ['3032', '3035', '3795']) {
    assert.ok(![...s3, ...s4].some((e) => e.part === bad || (e.partAlternatives || []).includes(bad)), `${bad} 不应出现在步骤 3/4`);
  }
});

test('56F-4b: 步骤 5/6 各一白楔板(24299/24307) + 蓝 1×6 光面板(6636)，非灰支架/1×8-10 梁', () => {
  const s5 = GT.steps.find((s) => s.step === 5).expects;
  const s6 = GT.steps.find((s) => s.step === 6).expects;
  assert.equal(s5.length, 2); assert.equal(s6.length, 2);
  // 左右楔板各一：步骤 5=24299 左，步骤 6=24307 右（几何证据：24299.dat 凸点列 x=-10、24307.dat x=+10；p7/p8 零件框宽边对齐后凸点左/右列）
  assert.equal(s5.find((e) => /wedge/.test(e.ref)).part, '24299');
  assert.equal(s6.find((e) => /wedge/.test(e.ref)).part, '24307');
  assert.match(CATALOG['24299'].name, /Left/);
  assert.match(CATALOG['24307'].name, /Right/);
  const wedges = [...s5, ...s6].filter((e) => /wedge/.test(e.ref));
  assert.equal(wedges.length, 2);
  assert.ok(wedges.every((e) => e.color === 15 && e.partCertainty === 'assumed' && e.footprint[0][0] === 2 && e.footprint[0][1] === 2));
  // 各一条蓝色 1×6 光面板 6636，非 1×8/10 梁
  const tiles = [...s5, ...s6].filter((e) => /tile/.test(e.ref));
  assert.equal(tiles.length, 2);
  assert.ok(tiles.every((e) => e.part === '6636' && e.color === 321 && e.partCertainty === 'shape-match' && e.footprint[0][0] === 6 && e.footprint[0][1] === 1));
  assert.match(CATALOG['6636'].name, /Tile.*1 x 6/);
});

test('56F-4b1: 楔板手性几何证据可复核（24299.dat 凸点 x=-10 / 24307.dat x=+10）', () => {
  const fs2 = fs;
  const p24299 = path.join(ROOT, 'catalog', 'ldraw', 'parts', '24299.dat');
  const p24307 = path.join(ROOT, 'catalog', 'ldraw', 'parts', '24307.dat');
  assert.ok(fs2.existsSync(p24299) && fs2.existsSync(p24307));
  const t24299 = fs2.readFileSync(p24299, 'utf8');
  const t24307 = fs2.readFileSync(p24307, 'utf8');
  assert.match(t24299, /Wing\s+2\s+x\s+2\s+Left/);
  assert.match(t24307, /Wing\s+2\s+x\s+2\s+Right/);
  // 两凸点列 stug-1x2.dat 的 x 偏移：左件 -10，右件 +10
  assert.match(t24299, /1\s+16\s+-10\s+0\s+0[^\n]*stug-1x2\.dat/);
  assert.match(t24307, /1\s+16\s+10\s+0\s+0[^\n]*stug-1x2\.dat/);
  // 共用同一斜楔子件，右件以 x 镜像放置（镜像在 s\24299s01.dat 行的变换矩阵 -1 0 0）
  assert.ok(t24299.includes('s\\24299s01.dat') && t24307.includes('s\\24299s01.dat'));
  assert.match(t24307, /1\s+16\s+0\s+0\s+0\s+-1\s+0\s+0/);
  // 拼图证据在 .tmp（非入库）且夹具已记录该复核路径与结论
  assert.match(GT.evidence.method, /wedge-review\.png/);
  assert.match(GT.evidence.confidenceNotes, /x=-10.*x=\+10.*p7.*p8/s);
});

test('56F-4c: 步骤 7 为较短蓝色 1×4 光面板 2431 ×2，非 1×8/10', () => {
  const e = GT.steps.find((s) => s.step === 7).expects[0];
  assert.equal(e.part, '2431');
  assert.equal(e.count, 2);
  assert.equal(e.color, 321);
  assert.deepEqual(e.footprint, [[4, 1]]);
  assert.deepEqual(e.heightPlates, [1]);
  assert.match(CATALOG['2431'].name, /Tile.*1 x 4/);
});

test('56F-4d: 步骤 8 六件=3023×2 + 41769×2(右) + 41770×2(左)，手性分别断言不可混', () => {
  const s8 = GT.steps.find((s) => s.step === 8).expects;
  assert.equal(s8.length, 3);
  assert.equal(s8.reduce((a, e) => a + e.count, 0), 6, '步骤 8 共六件');
  const byPart = Object.fromEntries(s8.map((e) => [e.part, e]));
  assert.equal(byPart['3023'].count, 2);
  assert.equal(byPart['41769'].count, 2, '右向翼板 41769 ×2');
  assert.equal(byPart['41770'].count, 2, '左向翼板 41770 ×2');
  assert.match(CATALOG['41769'].name, /Right/);
  assert.match(CATALOG['41770'].name, /Left/);
  assert.ok(byPart['41769'].color === 321 && byPart['41770'].color === 321);
  assert.ok(byPart['41769'].partCertainty === 'shape-match' && byPart['41770'].partCertainty === 'shape-match');
  // 手性不可混成任一候选，也不得把一侧写成 3710 直板
  assert.ok(!s8.some((e) => e.part === '3710' || e.partAlternatives), '不得出现 3710 直板或手性别名混用');
  assert.ok(!byPart['41769'].ref.includes('left') && !byPart['41770'].ref.includes('right'), 'refs 手性标注须与件号一致');
});

test('56F-4e: 步骤 9=3710×1 + 3795×1(2×6,6排凸点) + 24201×2 倒弧面（非铰链/2×8）', () => {
  const s9 = GT.steps.find((s) => s.step === 9).expects;
  assert.equal(s9.length, 3);
  const byPart = Object.fromEntries(s9.map((e) => [e.part, e]));
  assert.deepEqual(Object.keys(byPart).sort(), ['24201', '3710', '3795']);
  assert.equal(byPart['3710'].count, 1);
  assert.deepEqual(byPart['3710'].footprint, [[4, 1]]);
  assert.equal(byPart['3795'].count, 1);
  assert.deepEqual(byPart['3795'].footprint, [[6, 2]], '2×6 板=6 排凸点×2 排');
  assert.match(CATALOG['3795'].name, /Plate.*2 x 6/);
  assert.equal(byPart['24201'].count, 2);
  assert.deepEqual(byPart['24201'].heightPlates, [2]);
  assert.match(CATALOG['24201'].name, /Slope.*Curved.*Inverted/, '目录实物图为倒转弧面砖，非铰链');
  for (const e of s9) assert.equal(e.color, 321);
  // 原误判件号不得再出现
  assert.ok(!s9.some((e) => e.part === '3034' || /hinge/.test(e.ref)));
});

/* ------------------------------------------------------------ CLI 离线实跑 */
test('56F-7: CLI 离线实跑（当前 19 件简化飞机）——报告结构/口径自洽，差异可解释', async () => {
  assert.ok(fs.existsSync(MODEL), '示例模型应存在（只读）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56f-cli-'));
  const outReport = path.join(tmp, 'report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL, '--fixture', FIXTURE, '--variant', 'propeller', '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.format, BENCH_FORMAT);
    assert.equal(report.source.provided, false, '离线模式');
    assert.equal(report.variant.comparable, true, '显式 --variant propeller 应与真值一致');
    assert.equal(report.scope, 'partial-steps');
    assert.equal(report.overall, null);
    assert.equal(report.totals.stepsEvaluated, 9);
    // 不锁精确分数：简化模型本就不应按图纸逐步对齐；只要求差异可解释
    for (const m of report.steps.flatMap((s) => s.misses)) {
      assert.ok(m.expected && Array.isArray(m.nearestCandidates), 'miss 必须可解释');
    }
    for (const c of report.steps.flatMap((s) => s.conflicts)) {
      assert.ok(c.expected && c.model, 'conflict 必须双侧明细');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56F-8: CLI --steps 过滤只评指定步骤并降级 partial', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56f-steps-'));
  const outReport = path.join(tmp, 'report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL, '--fixture', FIXTURE, '--variant', 'propeller', '--steps', '1-2', '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code));
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.deepEqual(report.steps.map((s) => s.step), [1, 2]);
    assert.equal(report.totals.stepsEvaluated, 2);
    assert.equal(report.scope, 'partial-steps');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ------------------------------------------- 真实 PDF smoke（本地存在才跑） */
test('56F-9: CLI --pdf 真实 6308554 对照（本地存在官方 PDF 才跑，否则 skip）', async (t) => {
  if (!fs.existsSync(PDF)) return t.skip('本地无 .tmp/p56-31099-official/6308554.pdf：跳过，不影响日常测试');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56f-pdf-'));
  const outReport = path.join(tmp, 'report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL, '--fixture', FIXTURE, '--variant', 'propeller', '--pdf', PDF, '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    assert.ok(fs.existsSync(outReport), '非零退出必须伴随报告落盘（差异而非崩溃）');
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.source.provided, true);
    assert.equal(report.source.sha256, GT.source.sha256);
    assert.equal(report.source.pageCount, 48);
    assert.equal(report.variant.comparable, true, '真实 PDF 对照也应显式 --variant propeller');
    assert.equal(report.overall, null);
    for (const c of report.source.checks.filter((x) => x.severity === 'fatal')) {
      assert.equal(c.ok, true, `来源核验 ${c.code} 失败：${c.detail}`);
    }
    assert.equal(report.totals.stepsEvaluated, 9);
    assert.equal(report.overall, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('56F-10: 临时目录实跑报告与夹具口径一致（不依赖 out/ 预存报告）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56f-report-'));
  const outReport = path.join(tmp, 'report.json');
  const hasPdf = fs.existsSync(PDF);
  try {
    const args = [CLI, MODEL, '--fixture', FIXTURE, '--variant', 'propeller', '--out', outReport, '--quiet'];
    if (hasPdf) args.push('--pdf', PDF);
    const res = await execFileAsync(process.execPath, args).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    assert.ok(fs.existsSync(outReport), '实跑报告应落盘到临时目录');
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    // 原断言（与是否有 PDF 无关）：格式/范围/口径/摘要/造型/步数
    assert.equal(report.format, BENCH_FORMAT);
    assert.equal(report.scope, 'partial-steps');
    assert.equal(report.overall, null);
    assert.equal(report.totals.stepsEvaluated, 9);
    assert.equal(report.source.sha256, GT.source.sha256, '摘要来自夹具声明');
    assert.equal(report.fixture.set.variant, 'propeller');
    assert.equal(report.variant.comparable, true, '实跑报告须用 --variant propeller 复算');
    assert.equal(report.variant.model, 'propeller');
    if (hasPdf) {
      // 真实 PDF 路径：实测来源核验（细微差异另由 56F-9 覆盖，缺少时其 t.skip）
      assert.equal(report.source.provided, true);
      assert.equal(report.source.pageCount, 48);
      for (const c of report.source.checks.filter((x) => x.severity === 'fatal')) {
        assert.equal(c.ok, true, `实跑报告来源核验 ${c.code} 失败`);
      }
    } else {
      // 无 PDF 路径：离线运行同样验证 source.provided=false 与摘要/造型/范围
      assert.equal(report.source.provided, false, '无 PDF 时应为离线来源核验');
      assert.equal(report.source.pageCount, null);
      assert.ok(report.source.checks.some((c) => c.code === 'pdf-not-provided'), '离线报告应标注未实测 PDF');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
