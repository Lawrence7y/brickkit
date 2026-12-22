// Phase 56C-续：31099 全册主步骤真值（31099-main.json，步骤 1–34）测试。
// 覆盖：前9步逐字复用一致性、全册结构合法性、累计件数口径、假设件号标记、
//       轮胎近似声明、翻转/镜像/子组件备注、新步骤可机器核对性、
//       离线 CLI 实跑（当前 19 件简化飞机）与跨步诊断一致性、--pdf 可选 smoke。
// 不读取、不分发任何 PDF 或图片；真实 PDF 仅在本地存在时做可选 smoke。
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
  loadCatalog,
  loadColors,
} from '../tools/bench-instructions.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'bench-instructions.mjs');
const FIXTURE_MAIN = path.join(ROOT, 'bench', 'fixtures', 'instructions', '31099-main.json');
const FIXTURE_FIRST9 = path.join(ROOT, 'bench', 'fixtures', 'instructions', '31099-steps-01-09.json');
const MODEL_31099 = path.join(ROOT, 'examples', '31099-propeller-plane.brick.json');

const MAIN = JSON.parse(fs.readFileSync(FIXTURE_MAIN, 'utf8'));
const FIRST9 = JSON.parse(fs.readFileSync(FIXTURE_FIRST9, 'utf8'));
const REAL_COLORS = loadColors();
const REAL_CATALOG = loadCatalog();

test('MAIN-1: 全册 fixture 合法：34 步、页 2-34、无空期望、scope 保持 partial-steps', () => {
  assert.equal(MAIN.format, FIXTURE_FORMAT);
  const v = validateFixture(MAIN, { colors: REAL_COLORS });
  assert.deepEqual(v.errors, [], `校验错误：${JSON.stringify(v.errors)}`);
  assert.equal(MAIN.steps.length, 34);
  assert.deepEqual(MAIN.evidence.steps, Array.from({ length: 34 }, (_, i) => i + 1));
  assert.deepEqual(MAIN.evidence.pages, Array.from({ length: 33 }, (_, i) => i + 2));
  assert.equal(MAIN.evidence.scope, 'partial-steps', '存在近似/不可网格表达项，必须保持 partial-steps');
  assert.ok(Array.isArray(MAIN.evidence.limitations) && MAIN.evidence.limitations.length >= 5, '限制必须逐条列出');
  // pageMap 与 steps/pages 一致（第3页含步骤2与3，自第4页起页码=步骤号）
  assert.equal(MAIN.evidence.pageMap.length, 34);
  for (const st of MAIN.steps) {
    const pm = MAIN.evidence.pageMap.find((p) => p.step === st.step);
    assert.ok(pm, `步骤 ${st.step} 缺 pageMap`);
    assert.equal(pm.page, st.page);
    assert.ok(st.expects.length >= 1, `步骤 ${st.step} 无期望（全册无空步骤）`);
    for (const e of st.expects) {
      assert.ok(Number.isInteger(e.count) && e.count >= 1, `${e.ref} count 非法`);
      assert.ok(e.desc, `${e.ref} 缺描述`);
    }
  }
});

test('MAIN-2: 前9步逐字复用一致性（steps/source/set 与首组夹具 deep-equal）', () => {
  assert.deepEqual(MAIN.steps.slice(0, 9), FIRST9.steps, '前9步必须与 31099-steps-01-09.json 逐字一致');
  assert.deepEqual(MAIN.source, FIRST9.source, '同一 PDF 绑定（sha256/页数）必须一致');
  assert.deepEqual(MAIN.set, FIRST9.set);
  // 逐页复验锚点：页码映射与首组夹具的 pageMap 一致
  for (const pm of FIRST9.evidence.pageMap) {
    assert.deepEqual(MAIN.evidence.pageMap.find((p) => p.step === pm.step), pm);
  }
});

test('MAIN-3: 累计件数口径自洽：26（前9步）+ 76（10-34步）= 102 件', () => {
  let first9 = 0, rest = 0;
  for (const st of MAIN.steps) {
    const n = st.expects.reduce((a, e) => a + e.count, 0);
    if (st.step <= 9) first9 += n; else rest += n;
  }
  assert.equal(first9, 26);
  assert.equal(rest, 76);
  assert.equal(first9 + rest, 102);
  // 件数只是转录口径，不得与套装库存混同：文档必须声明这一点
  assert.ok(MAIN.evidence.limitations.some((l) => l.includes('库存')), 'limitations 必须声明未把库存等同用件');
});

test('MAIN-4: 不确定件号全部有 partCertainty 标记；assumed 为逐一统计值', () => {
  let assumed = 0, shapeMatch = 0, partAsserted = 0;
  for (const st of MAIN.steps) {
    for (const e of st.expects) {
      if (e.part || e.partAlternatives) {
        partAsserted++;
        assert.ok(['shape-match', 'assumed'].includes(e.partCertainty), `${e.ref} 缺 partCertainty`);
        if (e.partCertainty === 'assumed') assumed++;
        if (e.partCertainty === 'shape-match') shapeMatch++;
      }
    }
  }
  assert.ok(partAsserted >= 20, `断言件号的期望应有 20+，实测 ${partAsserted}`);
  assert.ok(assumed >= 15, `近似假设件号应≥15，实测 ${assumed}`);
  assert.ok(shapeMatch >= 10, `外形唯一吻合件号应≥10，实测 ${shapeMatch}`);
});

test('MAIN-5: 轮胎近似、翻转/镜像/子组件事实均有明确记录', () => {
  const s29 = MAIN.steps.find((s) => s.step === 29);
  const tire = s29.expects.find((e) => e.ref === 's29-tire');
  assert.ok(tire, '步骤29应有轮胎期望');
  assert.equal(tire.color, 0);
  assert.match(tire.desc, /近似/, '轮胎必须声明网格近似');
  assert.ok(MAIN.evidence.limitations.some((l) => l.includes('轮胎')));
  // 翻转图标步骤：16/28/30
  for (const n of [16, 28, 30]) {
    const st = MAIN.steps.find((s) => s.step === n);
    assert.match(st.note || '', /翻转/, `步骤 ${n} 应记录整机翻转`);
  }
  // 镜像手性对：16 楔板、23/34 垂尾
  assert.match(MAIN.steps.find((s) => s.step === 16).expects[0].desc, /手性|镜像/);
  assert.match(MAIN.steps.find((s) => s.step === 23).expects[1].desc, /手性/);
  assert.match(MAIN.steps.find((s) => s.step === 34).expects[0].desc, /手性/);
  // 子组件与 ×2 重复组：11/12/13/14/29 有黄色局部框备注
  for (const n of [11, 12, 13, 14, 29]) {
    const st = MAIN.steps.find((s) => s.step === n);
    assert.ok((st.note && st.note.includes('局部框')) || st.expects.some((e) => (e.connection || '').includes('局部框')), `步骤 ${n} 应记录子组件`);
  }
  // 跨页合拢与「只回装」检查：34 步每页都有清单，无回装空步
  assert.ok(!MAIN.steps.some((s) => s.calloutComplete === false), '全册无 calloutComplete=false 步骤');
});

/* ----------------------------------------- 新步骤可机器核对性（局部金标） */
const EXT_CATALOG = {
  ...{ '4073': { size: [1, 1], h: 1 }, '32000': { size: [2, 1], h: 3 }, '3023': { size: [2, 1], h: 1 } },
  '3021': { size: [3, 2], h: 1 },
  '47457': { size: [2, 2], h: 3 },
};
function golden1013Parts() {
  const P = (id, part, color, step, extra = {}) => ({ id, part, color, step, ...extra });
  return [
    // 步骤1/3 的 4 颗圆板也在同一 4073 需求池里（跨步一对一按册内顺序供给）
    P('g1a', '4073', 72, 1), P('g1b', '4073', 72, 1),
    P('g3a', '4073', 72, 3, { up: '+x' }), P('g3b', '4073', 72, 3, { up: '+x' }),
    P('g10', '32000', 15, 10),
    P('g11a', '4073', 72, 11), P('g11b', '4073', 72, 11), P('g11c', '47457', 71, 11),
    P('g12a', '4073', 72, 12), P('g12b', '4073', 72, 12), P('g12c', '4073', 72, 12), P('g12d', '4073', 72, 12),
    P('g12e', '3023', 72, 12), P('g12f', '3023', 72, 12),
    P('g13a', '4073', 72, 13), P('g13b', '4073', 72, 13), P('g13c', '4073', 72, 13),
    P('g13d', '4073', 72, 13), P('g13e', '4073', 72, 13), P('g13f', '4073', 72, 13), P('g13g', '3021', 71, 13),
  ];
}

test('MAIN-6: 步骤10-13 金标片段全过（新增条目可机器核对）', () => {
  const model = { meta: { name: 'golden 10-13' }, parts: golden1013Parts() };
  const report = evaluateFixture({ fixture: MAIN, model, catalog: EXT_CATALOG, modelPath: 'mem:golden', fixturePath: FIXTURE_MAIN });
  for (const n of [10, 11, 12, 13]) {
    const s = report.steps.find((x) => x.step === n);
    assert.equal(s.status, 'pass', `step ${n} 应通过：${JSON.stringify(s.misses)}${JSON.stringify(s.conflicts)}${JSON.stringify(s.unexpected)}`);
  }
  // 其余步骤在该片段模型下必须仍是 fail/未命中，不因金标片段虚报
  // （步骤3 也恰好被 g3a/g3b 满足：2×4073 横插 = 该步全部期望）
  const passSteps = report.steps.filter((s) => s.status === 'pass').map((s) => s.step);
  assert.deepEqual(passSteps, [3, 10, 11, 12, 13]);
  assert.equal(report.totals.stepsPass, 5);
  assert.equal(report.scope, 'partial-steps');
  assert.equal(report.overall, null);
});

test('MAIN-7: 跨步诊断在金标片段上一对一命中且不越权', () => {
  const model = { meta: { name: 'golden 10-13' }, parts: golden1013Parts() };
  const report = evaluateFixture({ fixture: MAIN, model, catalog: EXT_CATALOG });
  const cx = report.crossStepDiagnosis;
  assert.equal(cx.purpose, 'diagnostic-only');
  const usedIds = cx.refs.flatMap((r) => r.matchedPieces.map((m) => m.modelId));
  assert.equal(new Set(usedIds).size, usedIds.length, '跨步一对一不得复用同件');
  // 步骤10-13 的 17 件需求应全部跨步找回
  let found1013 = 0, demand1013 = 0;
  for (const r of cx.refs) {
    if (r.sourceStep >= 10 && r.sourceStep <= 13) { demand1013 += r.count; found1013 += r.matchedPieces.length; }
  }
  assert.equal(demand1013, 17);
  assert.equal(found1013, 17, `步骤10-13 需求应跨步全找回，实测 ${found1013}/${demand1013}`);
});

test('MAIN-8: 来源核验逻辑对全册页码覆盖成立（注入式单测）', () => {
  const pdfInfo = {
    sha256: MAIN.source.sha256, pageCount: 36,
    coverText: '31099 3 in 1',
    pageTexts: Array.from({ length: 36 }, (_, i) => {
      if (i === 0) return '31099 3 in 1';
      if (i === 35) return 'LEGO and the LEGO logo are trademarks of the LEGO Group. 6308553';
      if (i === 2) return '2x 3 1x 4x 2 3'; // 第3页含步骤2与3
      return `${i + 1 - 1} x`; // 第N页文本含步骤号 N-1（i 从 0 起：第2页→'1'，第34页→'33'？）——下方精确处理
    }),
  };
  // 修正页文本：自第4页起第N页含步骤号N
  for (let p = 4; p <= 34; p++) pdfInfo.pageTexts[p - 1] = `${p} x`;
  pdfInfo.pageTexts[1] = '2x 1x 1 2'; // 第2页含步骤1
  const checks = sourceChecks(MAIN, pdfInfo);
  for (const c of checks.filter((x) => x.severity === 'fatal')) assert.equal(c.ok, true, `${c.code}: ${c.detail}`);
  // 步骤号软核验全部命中
  const stepChecks = checks.filter((c) => c.code.startsWith('step-number'));
  assert.equal(stepChecks.length, 34);
  assert.ok(stepChecks.every((c) => c.ok === true), '34 个步骤号文本核验应全部命中');
});

/* --------------------------------------------- 离线 CLI 实跑（真实示例） */
test('MAIN-9: CLI 离线实跑全册真值 × 当前 19 件简化飞机——独立复核累计与跨步', async () => {
  assert.ok(fs.existsSync(MODEL_31099), '示例模型应存在（只读，不修改）');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56main-'));
  const outReport = path.join(tmp, 'main-report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_MAIN, '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    // 19 件简化示例不可能满足 102 件需求：差异退出 1；也不锁精确分数（示例持续被他人调整）
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.format, BENCH_FORMAT);
    assert.equal(report.source.provided, false, '离线模式');
    assert.equal(report.scope, 'partial-steps');
    assert.equal(report.overall, null);
    // 未提供 --variant：变体未确认（示例为 propeller 拼法，不得默认可比）
    assert.equal(report.variant.comparable, null);
    assert.equal(report.variant.fixture, '31099-alt-plane-noprop-6308553');
    assert.match(report.variant.reason, /未提供模型变体/);
    assert.equal(report.totals.stepsEvaluated, 34);
    assert.equal(report.totals.expectedItems, MAIN.steps.reduce((a, s) => a + s.expects.length, 0));
    assert.equal(report.totals.expectedPieces, 102);
    // 账本恒等式：ref 级与件级各自闭合
    assert.equal(report.totals.hitItems + report.totals.partialItems + report.totals.conflictItems + report.totals.missItems, report.totals.expectedItems);
    assert.equal(report.totals.matchedPieces + report.totals.conflictPieces + report.totals.unfoundPieces, 102);
    // 跨步诊断独立复核：一对一唯一性
    const usedIds = report.crossStepDiagnosis.refs.flatMap((r) => r.matchedPieces.map((m) => m.modelId));
    assert.equal(new Set(usedIds).size, usedIds.length, '跨步一对一不得复用同件');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MAIN-11: 变体标识——两夹具同变体声明，离线报告变体未确认', () => {
  assert.equal(MAIN.set.variant, '31099-alt-plane-noprop-6308553');
  assert.equal(MAIN.set.variant, FIRST9.set.variant, '两夹具必须声明同一变体（同一册）');
  assert.match(MAIN.set.buildTitle, /无桨替代飞机/);
  assert.ok(Array.isArray(MAIN.set.relatedDocs) && MAIN.set.relatedDocs.length === 3);
  // scopeNote 声明 main 指本册主步骤而非主造型
  assert.match(MAIN.evidence.scopeNote || '', /main 指本册全部主步骤/);
  assert.match(MAIN.evidence.scopeNote || '', /主造型/);
});

test('MAIN-10: CLI 带 --pdf 全册对照（本地存在官方 PDF 时才跑，否则显式 skip）', async (t) => {
  const pdf = path.join(ROOT, 'out', 'flight1215-v5', 'baseline', '31099.pdf');
  if (!fs.existsSync(pdf)) return t.skip('本地无官方 PDF：离线环境跳过');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'p56main-pdf-'));
  const outReport = path.join(tmp, 'fresh-main-report.json');
  try {
    const res = await execFileAsync(process.execPath, [
      CLI, MODEL_31099, '--fixture', FIXTURE_MAIN, '--pdf', pdf, '--out', outReport, '--quiet',
    ]).then(() => ({ code: 0 })).catch((e) => ({ code: e.code }));
    assert.ok([0, 1].includes(res.code), `退出码异常：${res.code}`);
    assert.equal(fs.existsSync(outReport), true, '非零退出必须伴随报告落盘（差异而非崩溃）');
    const report = JSON.parse(fs.readFileSync(outReport, 'utf8'));
    assert.equal(report.source.provided, true);
    assert.equal(report.source.sha256, MAIN.source.sha256);
    for (const c of report.source.checks.filter((x) => x.severity === 'fatal')) {
      assert.equal(c.ok, true, `来源核验 ${c.code} 失败：${c.detail}`);
    }
    assert.equal(report.totals.stepsEvaluated, 34, '全册 34 步全部参评');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
