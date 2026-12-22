// Phase 56D — LEGO 11001「Easy Building」小洋房 官方图纸独立样本的回归测试。
//
// 覆盖：
//   ① 生成器可复现：用 --out 写独立临时目录，逐字节比对样例且不改动样例；
//   ② 模型 validate --seam-audit --motion-audit --assembly-audit 全开时 errors=0 / warnings=0；
//   ③ 步骤编号连续（1..9）且与 steps[] 一一对应；instructionsVariant=easy-house；无照片声明；
//   ④ 独立转录 fixture 合法（来源摘要 64 hex、40 页、页码 6–11、scope=partial-steps）；
//   ⑤ 原正向断言基线：按「真实夹具中去掉玻璃期望的 17 件子集」核对 9/9 步、12/12 ref、17/17 件全命中；
//   ⑥ 反例：错色 / 缺件 / 多余件会被核对器判为 fail；
//   ⑦ 模型与夹具都不内嵌 PDF 或图片字节；
//   ⑧ 关键坐标/朝向断言（窗框花园侧、第 7 层斜面 rot270/90、烟囱屋脊、底板花外排树旁）；
//   ⑨ 真实扣合支撑测试（partsConnected：窗框↔房基砖、两层屋面↔下层/屋脊、烟囱↔屋脊、花园件↔底板/树）；
//   ⑩ 2×2 屋脊凸点组几何断言（第 7 层两斜面凸点合成 x∈{1,2},z∈{0,1}）；
//   ⑪ 旧错位负例：旧窗框/旧斜面/旧烟囱/旧底板花在坐标/朝向/屋脊几何断言下必失败；
//   ⑫ 直接用真实完整夹具（13 ref/18 件）硬断言 step3 玻璃缺件、18=17+1（禁止内存追加玻璃掩盖夹具被误删）；
//   ⑬ 玻璃 35315/60601 不伪造：模型不含玻璃件；60601 在扩展目录存在但同形与扣合均未验证；
//   ⑭ 颜色按官方 LDConfig.ldr 的**数字**映射（LEGO Colour ID → LDraw CODE）：28→2、221→5、297→297；
//       烟囱为建模代色（官方 297，落位 19）并单独登记；绿/花不再用同名拼接得到的 288/26；
//   ⑮ 错色负例：底板/绿锥用 288、花用 26（旧的同名拼接误判）均必须判 color-mismatch，正确的 2/5 必须通过；
//   ⑯ 报告改进：逐项 expected 透出颜色依据字段（colorMatch/officialColor 等）+ 独立统计
//       已匹配件中的原色/代色/颜色未确认（缺失与冲突件不计入匹配）；既有判定口径不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validate, partsConnected, partConnectors } from '../src/core/core.js';
import { mergeCatalogParts, loadCatalogOverrides } from '../src/core/catalog/merge.js';
import { validateFixture, evaluateFixture, loadCatalog, loadColors, FIXTURE_FORMAT } from '../tools/bench-instructions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_REL = 'examples/phase56-manual.brick.json';
const GEN_REL = 'scripts/gen-phase56-manual.mjs';
const FIXTURE_REL = 'bench/fixtures/instructions/new-set-11001-easy-house.json';
const MODEL_PATH = path.join(ROOT, MODEL_REL);
const GEN_PATH = path.join(ROOT, GEN_REL);
const FIXTURE_PATH = path.join(ROOT, FIXTURE_REL);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const catalog = {
  parts: mergeCatalogParts(
    readJson('catalog/parts-ldraw.json').parts,
    readJson('catalog/parts.json').parts,
    loadCatalogOverrides(path.join(ROOT, 'catalog/overrides.json')),
  ),
  colors: readJson('catalog/colors.json').colors,
};
const MODEL = readJson(MODEL_REL);
const FIXTURE = readJson(FIXTURE_REL);
const byId = (id, model = MODEL) => model.parts.find((p) => p.id === id);
const defOf = (p) => catalog.parts[p.part];

/** 判断一条 expect 是否为玻璃件（真实夹具第 18 件 s3-glass）。 */
const isGlassExpect = (e) => e.part === '35315' || e.part === '60601' || /玻璃|glass/i.test(e.desc || '');
/** 构造「已建 17 件子集正例夹具」：仅从真实夹具中剔除玻璃期望，不新增任何期望、不改动磁盘夹具。 */
const baselineFixture = () => {
  const f = JSON.parse(JSON.stringify(FIXTURE));
  for (const st of f.steps) st.expects = st.expects.filter((e) => !isGlassExpect(e));
  return f;
};

test('56D-1: generator writes to an independent temp dir and matches the committed example byte-for-byte', () => {
  const before = fs.readFileSync(MODEL_PATH, 'utf8');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase56-manual-'));
  const out = path.join(tmp, 'nested', 'model.brick.json');
  const r = spawnSync(process.execPath, [GEN_PATH, '--out', out], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.ok(fs.existsSync(out), '生成器未写入 --out 指定路径');
  assert.equal(fs.readFileSync(out, 'utf8'), before, '生成器输出与提交样例不一致（请重新运行 node scripts/gen-phase56-manual.mjs）');
  assert.equal(fs.readFileSync(MODEL_PATH, 'utf8'), before, '测试不得改动样例文件');
  assert.match(r.stdout, /validate ok: true errors: 0 warnings: 0/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('56D-2: model passes validate with seam/motion/assembly audits all on, 0 errors / 0 warnings', () => {
  const res = validate(MODEL, catalog, { assemblyAudit: true, motionAudit: true, seamAudit: true });
  assert.deepEqual(res.errors, [], JSON.stringify(res.errors));
  assert.deepEqual(res.warnings, [], JSON.stringify(res.warnings));
  assert.equal(res.ok, true);
  assert.equal(res.stats.parts, 17);
  assert.equal(res.stats.connectedComponents, 1);
});

test('56D-3: step numbers are continuous (1..9), match steps[], variant is easy-house, no photo claims', () => {
  const used = [...new Set(MODEL.parts.map((p) => p.step))].sort((a, b) => a - b);
  assert.deepEqual(used, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(MODEL.steps.map((s) => s.n), used, 'steps[] 必须与 parts[].step 一一对应');
  for (const p of MODEL.parts) {
    assert.ok(Number.isInteger(p.step) && p.step >= 1, `${p.id} step 非法`);
    assert.ok(catalog.parts[p.part], `${p.id} 使用了目录外零件 ${p.part}`);
    assert.ok(catalog.colors[String(p.color)], `${p.id} 使用了颜色表外颜色 ${p.color}`);
  }
  assert.equal(MODEL.meta.photos, undefined, '该样本不依赖照片，不得声称有照片证据');
  assert.equal(MODEL.meta.photosJson, undefined);
  assert.equal(MODEL.meta.instructionsVariant, 'easy-house');
  assert.match(MODEL.meta.sourceUrl, /lego\.com\/.*11001/);
  assert.match(MODEL.meta.description, /Easy Building/);
  assert.equal(MODEL.meta.sourceSet, '11001');
  assert.ok(Array.isArray(MODEL.meta.provenance?.unverified) && MODEL.meta.provenance.unverified.length >= 3);
  assert.equal(MODEL.steps[0].title, '绿色 4×4 底板 + 黄色 2×4 砖', '步骤 1 是砖 3001，不是板');
});

test('56D-4: independent fixture is structurally valid and bound to the official PDF metadata', () => {
  assert.equal(FIXTURE.format, FIXTURE_FORMAT);
  const v = validateFixture(FIXTURE, { colors: loadColors() });
  assert.deepEqual(v.errors, [], JSON.stringify(v.errors));
  assert.equal(FIXTURE.set.number, '11001');
  assert.match(FIXTURE.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(FIXTURE.source.pageCount, 40);
  assert.equal(FIXTURE.source.filename, '11001.pdf');
  assert.match(FIXTURE.source.originUrl, /lego\.com\/.*building-instructions\/11001/);
  assert.equal(FIXTURE.evidence.scope, 'partial-steps');
  assert.deepEqual(FIXTURE.evidence.steps, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(FIXTURE.evidence.pages, [6, 7, 8, 9, 10, 11]);
  for (const st of FIXTURE.steps) {
    assert.ok(st.page >= 6 && st.page <= 11, `步骤 ${st.step} 页码应在 6–11`);
    assert.equal(st.calloutComplete, true);
    for (const e of st.expects) {
      assert.ok(Number.isInteger(e.count) && e.count >= 1);
      assert.ok(e.desc, `expect ${e.ref} 缺中文描述`);
      // 玻璃期望由另一人新增（18 件夹具），可能不带 partCertainty；已建 17 件基线不受影响
      if (!isGlassExpect(e)) {
        assert.ok(['shape-match', 'assumed'].includes(e.partCertainty), `${e.ref} 缺 partCertainty 标记`);
      }
    }
  }
});

test('56D-5: baseline (glass stripped) check passes all 9 steps / 12 refs / 17 pieces, overall null', () => {
  const report = evaluateFixture({
    fixture: baselineFixture(),
    model: MODEL,
    catalog: loadCatalog(),
    pdfInfo: null,
    modelPath: MODEL_REL,
    fixturePath: FIXTURE_REL,
  });
  assert.equal(report.scope, 'partial-steps');
  assert.equal(report.overall, null, '部分步骤真值不得输出整机准确率');
  assert.equal(report.totals.stepsEvaluated, 9);
  assert.equal(report.totals.stepsPass, 9, JSON.stringify(report.steps.filter((s) => s.status !== 'pass')));
  assert.equal(report.totals.expectedItems, 12);
  assert.equal(report.totals.hitItems, 12);
  assert.equal(report.totals.missItems, 0);
  assert.equal(report.totals.conflictItems, 0);
  assert.equal(report.totals.unexpectedParts, 0);
  assert.equal(report.source.provided, false);
  assert.equal(report.source.checks[0].code, 'pdf-not-provided');
  for (const s of report.steps) {
    for (const h of s.hits) {
      assert.equal(h.expected.verifiedFields.includes('connection'), false, 'connection 不得进入硬校验');
    }
  }
});

test('56D-6: wrong colour, missing piece or extra piece makes the check fail (negative controls)', () => {
  const base = loadCatalog();
  const clone = () => JSON.parse(JSON.stringify(MODEL));
  const wrongColor = clone();
  wrongColor.parts.find((p) => p.id === 'floorBrick').color = 4;
  let rep = evaluateFixture({ fixture: baselineFixture(), model: wrongColor, catalog: base, pdfInfo: null });
  assert.equal(rep.steps[0].status, 'fail');
  // 带 placements 的同位同件号纯错色必须精确归因为 color-mismatch：
  // 不得降级为 miss、不得被 placement-mismatch 掩盖、不得滑入 unexpected
  const s1 = rep.steps[0];
  const colorConflict = s1.conflicts.find((c) => c.ref === 's1-floor24' && c.code === 'color-mismatch');
  assert.ok(colorConflict, '错色 floorBrick 必须记 color-mismatch：' + JSON.stringify(s1.conflicts));
  assert.equal(colorConflict.expected.color, 14);
  assert.equal(colorConflict.model.color, 4);
  assert.equal(s1.misses.some((m) => m.ref === 's1-floor24'), false, '纯错色不得另记 miss（ref 不重复计数）');
  assert.equal(s1.unexpected.some((u) => u.id === 'floorBrick'), false, '错色件不得同时记 unexpected');

  // 同理纯错件：同位同色同尺寸但件号不同 → part-mismatch 精确归因
  // （3011 不在目录；选用同为 4×2×3 砖的 3779 保证脚印/厚度过滤通过，仅错件号）
  const wrongPart = clone();
  const fp = wrongPart.parts.find((p) => p.id === 'floorBrick');
  fp.part = '3779';
  rep = evaluateFixture({ fixture: baselineFixture(), model: wrongPart, catalog: base, pdfInfo: null });
  const s1p = rep.steps[0];
  assert.equal(s1p.status, 'fail');
  const partConflict = s1p.conflicts.find((c) => c.ref === 's1-floor24' && c.code === 'part-mismatch');
  assert.ok(partConflict, '纯错件必须记 part-mismatch：' + JSON.stringify(s1p.conflicts));
  assert.equal(partConflict.model.part, '3779');
  assert.equal(s1p.misses.some((m) => m.ref === 's1-floor24'), false, '纯错件不得另记 miss');

  const missing = clone();
  missing.parts = missing.parts.filter((p) => p.id !== 'windowFrame');
  rep = evaluateFixture({ fixture: baselineFixture(), model: missing, catalog: base, pdfInfo: null });
  assert.equal(rep.steps[2].status, 'fail');
  assert.ok(rep.steps[2].misses.length >= 1);
  const extra = clone();
  extra.parts.push({ ...byId('flowerBase', extra), id: 'extraFlower' });
  rep = evaluateFixture({ fixture: baselineFixture(), model: extra, catalog: base, pdfInfo: null });
  assert.equal(rep.steps[8].status, 'fail');
  assert.ok(rep.steps[8].unexpected.length >= 1);
});

test('56D-7: fixture and model embed no PDF or image bytes (only digests/metadata)', () => {
  const raw = fs.readFileSync(FIXTURE_PATH, 'utf8');
  assert.equal(raw.includes('%PDF-'), false);
  assert.equal(/data:image\//.test(raw), false);
  assert.equal(raw.includes('base64,'), false);
  const modelRaw = fs.readFileSync(MODEL_PATH, 'utf8');
  assert.equal(modelRaw.includes('%PDF-'), false);
  assert.equal(/data:image\//.test(modelRaw), false);
  const reportPath = path.join(ROOT, 'out/phase56/newset/check-new-set.json');
  if (fs.existsSync(reportPath)) {
    const rr = fs.readFileSync(reportPath, 'utf8');
    assert.equal(rr.includes('%PDF-'), false);
    assert.equal(/data:image\//.test(rr), false);
  }
});

test('56D-8: key coordinates and orientations match the official drawing', () => {
  assert.deepEqual(byId('windowFrame').at, [1, 4, 1], '窗框须在花园侧墙线 z=1');
  assert.deepEqual(byId('roofLeft2').at, [0, 14, 0]);
  assert.equal(byId('roofLeft2').rot, 270, '第 2 层左斜面朝 −x 下倾');
  assert.deepEqual(byId('roofRight2').at, [2, 14, 0]);
  assert.equal(byId('roofRight2').rot, 90, '第 2 层右斜面朝 +x 下倾');
  assert.deepEqual(byId('chimneyCone').at, [1, 17, 0], '烟囱压屋脊 2×2 凸点组一格');
  assert.deepEqual(byId('treeCone').at, [3, 1, 3]);
  assert.deepEqual(byId('flowerTop').at, [3, 4, 3], '花顶在绿锥上');
  assert.deepEqual(byId('flowerBase').at, [2, 1, 3], '底板花在花园外排、树旁');
  // 第 6 层仍是正确的两端外挑（复核确认不必改）
  assert.equal(byId('roofLeft1').rot, 270);
  assert.equal(byId('roofRight1').rot, 90);
});

test('56D-9: real snap support — corrected parts actually clutch onto their drawn supports', () => {
  const connected = (a, b) => partsConnected(byId(a), defOf(byId(a)), byId(b), defOf(byId(b)));
  assert.equal(connected('windowFrame', 'floorBrick'), true, '窗框须真扣在房基砖上');
  assert.equal(connected('roofLeft2', 'roofLeft1'), true, '第 2 层左斜面须真扣在第 6 层左檐上');
  assert.equal(connected('roofLeft2', 'roofCrown'), true, '第 2 层左斜面须真扣在屋脊砖上');
  assert.equal(connected('roofRight2', 'roofRight1'), true, '第 2 层右斜面须真扣在第 6 层右檐上');
  assert.equal(connected('roofRight2', 'roofCrown'), true, '第 2 层右斜面须真扣在屋脊砖上');
  assert.equal(connected('chimneyCone', 'roofLeft2'), true, '烟囱须真扣在屋脊凸点上');
  assert.equal(connected('flowerBase', 'base'), true, '底板花须真扣在绿底板上');
  assert.equal(connected('treeCone', 'base'), true, '绿锥树须真扣在绿底板上');
  assert.equal(connected('flowerTop', 'treeCone'), true, '顶花须真扣在绿锥上');
});

test('56D-10: the two step-7 slopes form a 2x2 ridge stud group at x∈{1,2}, z∈{0,1}', () => {
  const cells = new Set();
  for (const id of ['roofLeft2', 'roofRight2']) {
    const p = byId(id);
    for (const s of partConnectors(p, defOf(p)).studs) {
      assert.equal(s.dir, '+y');
      cells.add(`${Math.round(s.pos[0] - 0.5)},${Math.round(s.pos[2] - 0.5)}`);
    }
  }
  assert.deepEqual([...cells].sort(), ['1,0', '1,1', '2,0', '2,1'], '屋脊顶须为 2×2 凸点组');
  // 烟囱中心正落在该组的一格上
  const cone = byId('chimneyCone');
  assert.ok(cells.has(`${cone.at[0]},${cone.at[2]}`), '烟囱须落在屋脊 2×2 组内');
});

test('56D-11: old misplaced positions/orientations are rejected by the new assertions', () => {
  // 旧窗框在背墙：坐标断言失败
  const oldWindow = [...byId('windowFrame').at];
  assert.notDeepEqual(oldWindow, [1, 4, 0], '当前窗框已修正，不得再是旧背墙位');
  // 旧第 2 层斜面 rot0/180 不产生 2×2 屋脊组
  const ridgeCells = (rotL, rotR) => {
    const cells = new Set();
    for (const [id, rot] of [['roofLeft2', rotL], ['roofRight2', rotR]]) {
      const p = { ...byId(id), rot };
      for (const s of partConnectors(p, defOf(p)).studs) cells.add(`${Math.round(s.pos[0] - 0.5)},${Math.round(s.pos[2] - 0.5)}`);
    }
    return [...cells].sort();
  };
  assert.deepEqual(ridgeCells(270, 90), ['1,0', '1,1', '2,0', '2,1']);
  assert.notDeepEqual(ridgeCells(0, 180), ['1,0', '1,1', '2,0', '2,1'], '旧 rot0/180 不产生 2×2 屋脊组');
  // 旧烟囱/旧底板花坐标被坐标断言排除
  assert.notDeepEqual(byId('chimneyCone').at, [0, 17, 0]);
  assert.notDeepEqual(byId('flowerBase').at, [2, 1, 2]);
});

test('56D-12: real 18-piece fixture hard-asserts step3 glass miss (18=17+1), no in-memory addition', () => {
  // 直接读真实夹具，禁止「缺了就追加」：若夹具被误删玻璃，以下硬断言全部失败。
  const allExpects = FIXTURE.steps.flatMap((st) => st.expects);
  assert.equal(allExpects.length, 13, '真实夹具应有 13 条 ref');
  assert.equal(allExpects.reduce((a, e) => a + e.count, 0), 18, '真实夹具应为 18 件图纸');
  const step3 = FIXTURE.steps.find((s) => s.step === 3);
  const glass = step3.expects.filter(isGlassExpect);
  assert.equal(glass.length, 1, '步骤 3 必须含且仅含一条玻璃期望 s3-glass');
  assert.equal(glass[0].ref, 's3-glass');
  assert.equal(glass[0].part, '35315');
  assert.equal(glass[0].installed, false, '玻璃期望须如实标为未装入');
  assert.equal(FIXTURE.set.variant, 'easy-house', '夹具须声明变体，消除 variant-missing');
  const report = evaluateFixture({
    fixture: FIXTURE,
    model: MODEL,
    catalog: loadCatalog(),
    pdfInfo: null,
    modelPath: MODEL_REL,
    fixturePath: FIXTURE_REL,
  });
  assert.equal(report.totals.stepsEvaluated, 9);
  assert.equal(report.totals.stepsPass, 8, '当前应为 8/9 步（step3 因玻璃缺件 fail）');
  assert.equal(report.totals.stepsFail, 1);
  assert.equal(report.totals.expectedItems, 13);
  assert.equal(report.totals.hitItems, 12, '已建 17 件仍全部命中');
  assert.equal(report.totals.missItems, 1, '须明确 1 件缺失');
  assert.equal(report.totals.expectedPieces, 18);
  assert.equal(report.totals.matchedPieces, 17);
  assert.equal(report.totals.unfoundPieces, 1);
  const step3Report = report.steps.find((s) => s.step === 3);
  assert.equal(step3Report.status, 'fail');
  assert.equal(step3Report.misses.length, 1);
  assert.ok(isGlassExpect(step3Report.misses[0].expected || {}), '缺失项须是玻璃件');
  // variant-missing 已消除：夹具 set.variant 与模型 meta.instructionsVariant 均声明 easy-house（见 56D-3 与上方硬断言）
});

test('56D-13: no fabricated glass interface — 35315/60601 not installed, 60601 in extended catalog but unverified', () => {
  const ids = MODEL.parts.map((p) => p.part);
  assert.equal(ids.includes('35315'), false, '目录缺失的 35315 不得伪造装入');
  assert.equal(ids.includes('60601'), false, '60601 同形与扣合未验证，不得伪造装入/伪造接口');
  // 60601 在扩展目录（parts-ldraw.json，合并入 catalog.parts）中存在，但 antistudSource=assumed ⇒ 扣合未验证
  assert.ok(catalog.parts['60601'], '60601 应存在于扩展目录');
  assert.equal(catalog.parts['60601'].antistudSource, 'assumed', '60601 的扣合接口为 assumed，未验证');
  assert.equal(catalog.parts['35315'], undefined, '35315 不应在合并目录中');
  const text = MODEL.meta.description + JSON.stringify(MODEL.meta.provenance.unverified);
  assert.match(text, /35315/);
  assert.match(text, /60601/);
  assert.match(text, /未装|缺失|待核实/);
});

/* ------------------------------- 56F：颜色按官方 LDConfig.ldr 数字映射（含代色登记） */
/**
 * 解析夹具内嵌的官方 LDConfig.ldr 逐字摘录：注释行「// LEGOID <数字> - <LEGO 名>」
 * + 紧邻的「!COLOUR <LDraw 名> CODE <数字>」行。与官方解析器同正则，**按数字建映射**。
 */
function parseLdConfig(lines) {
  const map = new Map();
  let pending = null;
  for (const L of lines) {
    const m = L.match(/\/\/\s*LEGOID\s+(\d+)\s*-\s+(.+?)\s*$/);
    if (m) { pending = { legoId: Number(m[1]), legoName: m[2] }; continue; }
    const c = L.match(/^0\s+!COLOUR\s+(\S+)\s+CODE\s+(\d+)\s+VALUE\s+(#\w+)/);
    if (c) {
      assert.ok(pending, 'LDConfig 摘录出现无 LEGOID 的颜色行');
      map.set(pending.legoId, { legoId: pending.legoId, legoName: pending.legoName, ldrawName: c[1], code: Number(c[2]), value: c[3] });
      pending = null;
    }
  }
  return map;
}
const LDCONFIG = parseLdConfig(FIXTURE.evidence.colourMapping.ldConfigExcerpt);
const allExpects = FIXTURE.steps.flatMap((st) => st.expects);
const expectByRef = (ref) => allExpects.find((e) => e.ref === ref);

test('56F-14: colours follow the official LDConfig numeric map (28→2, 221→5, 297→297); proxy recorded explicitly', () => {
  // 官方数字映射（离线回归：解析夹具内逐字摘录的官方 LDConfig 行）
  assert.equal(LDCONFIG.get(28).code, 2, 'LEGO Colour ID 28（Dark Green）→ LDraw CODE 2（Green）');
  assert.equal(LDCONFIG.get(28).ldrawName, 'Green');
  assert.equal(LDCONFIG.get(221).code, 5, 'LEGO Colour ID 221（Bright Purple）→ LDraw CODE 5（Dark_Pink）');
  assert.equal(LDCONFIG.get(297).code, 297, 'LEGO Colour ID 297（Warm Gold）→ LDraw CODE 297（Pearl_Gold）');
  assert.equal(LDCONFIG.get(141).code, 288, 'LDraw CODE 288（Dark_Green）对应 LEGO 141（Earth Green）');
  // 不能只做同名拼接：LEGO Dark Green(28) 的 LDraw 名是 Green，而 LDraw Dark_Green(288) 属于 LEGO 141
  const byName = [...LDCONFIG.values()].filter((r) => r.ldrawName.replace(/_/g, ' ') === 'Dark Green');
  assert.equal(byName.length, 1);
  assert.equal(byName[0].code, 288, '同名拼接会把 LEGO Dark Green 接到 288——被纠正的错误');
  assert.notEqual(byName[0].code, LDCONFIG.get(28).code, '数字映射与同名拼接结论不同，回归必须走数字');

  // 逐条：LEGO Colour ID → 官方 CODE → 夹具色号；代色件除外
  for (const e of allExpects) {
    assert.ok(Number.isInteger(e.legoColorId), `${e.ref} 缺 LEGO Colour ID`);
    const row = LDCONFIG.get(e.legoColorId);
    assert.ok(row, `${e.ref} 的 LEGO Colour ID ${e.legoColorId} 不在官方 LDConfig 摘录中`);
    assert.equal(e.legoColorName, row.legoName, `${e.ref} LEGO 颜色名应与官方一致`);
    assert.equal(e.ldrawColorName, row.ldrawName, `${e.ref} LDraw 颜色名应与官方一致`);
    if (e.colorMatch === 'proxy') {
      // 建模代色：实际官方色号单独登记，落位色是代色
      assert.equal(e.officialColor.ldrawCode, row.code, `${e.ref} 应单列实际官方色号 ${row.code}`);
      assert.equal(e.officialColor.legoColorId, e.legoColorId);
      assert.equal(e.proxyColor, e.color, `${e.ref} 落位色应等于登记的代色`);
      assert.ok(catalog.colors[String(e.color)], `${e.ref} 代色必须在本地色表内`);
      assert.notEqual(e.color, row.code, '代色不得等于官方色号（此处官方 297 本地不可表达）');
    } else {
      assert.equal(e.color, row.code, `${e.ref} 色号应为官方 LDConfig CODE ${row.code}`);
      assert.ok(catalog.colors[String(e.color)], `${e.ref} 色号必须在本地色表内`);
    }
  }
  // 烟囱：官方 297 在本地色表不可表达 → 落位用代色 19，且夹具如实声明「不是完整原色还原」
  const gold = expectByRef('s8-goldcone');
  assert.equal(gold.colorMatch, 'proxy');
  assert.equal(gold.color, 19);
  assert.equal(gold.officialColor.ldrawCode, 297);
  assert.notEqual(gold.color, gold.officialColor.ldrawCode, '代色落位色必须与所记官方色不同');
  // 不硬断言「目录永远没有 297」：若日后本地色表合法新增 297，本用例仍应成立（只校验代色≠官方色）
  assert.equal(byId('chimneyCone').color, gold.color, '模型落位色必须与夹具声明的代色一致');
  assert.match(FIXTURE.evidence.colourMapping.proxyNote, /不是完整原色还原/);
  // 旧的同名拼接误判色号不得再出现
  const used = new Set(allExpects.map((e) => e.color));
  assert.equal(used.has(288), false, '本样本无 LEGO 141（Earth Green），不得出现 288');
  assert.equal(used.has(26), false, '花已按官方数字映射落到 5，不得再用 26');
  // 模型与夹具颜色一致（底板/绿锥 2、花 5、黄 14、橙 25、窗框 70、烟囱代色 19）
  assert.equal(byId('base').color, 2);
  assert.equal(byId('treeCone').color, 2);
  assert.equal(byId('flowerTop').color, 5);
  assert.equal(byId('flowerBase').color, 5);
  assert.equal(byId('chimneyCone').color, 19);
  for (const p of MODEL.parts) {
    const exp = allExpects.find((e) => e.part === p.part && e.count >= 1);
    assert.ok(exp, `${p.id} 的件号 ${p.part} 应对应夹具期望`);
  }
});

test('56F-15: wrong colours (old 288/26 name-join mistakes) are rejected; corrected 2/5 pass', () => {
  const base = loadCatalog();
  const clone = () => JSON.parse(JSON.stringify(MODEL));
  const expectFail = (mutated, stepIdx, ref, code) => {
    const rep = evaluateFixture({ fixture: baselineFixture(), model: mutated, catalog: base, pdfInfo: null });
    const st = rep.steps[stepIdx];
    assert.equal(st.status, 'fail', `${ref} 错色必须判 fail`);
    const c = st.conflicts.find((x) => x.ref === ref && x.code === code);
    assert.ok(c, `${ref} 错色必须记 ${code}：${JSON.stringify(st.conflicts)}`);
    return c;
  };
  // 底板用旧的 288（同名拼接误判）→ color-mismatch
  const c1 = clone(); c1.parts.find((p) => p.id === 'base').color = 288;
  expectFail(c1, 0, 's1-base44', 'color-mismatch');
  // 绿锥用旧的 288 → color-mismatch
  const c2 = clone(); c2.parts.find((p) => p.id === 'treeCone').color = 288;
  expectFail(c2, 7, 's8-greencone', 'color-mismatch');
  // 花用旧的 26（Magenta 近似）→ color-mismatch
  const c3 = clone(); c3.parts.find((p) => p.id === 'flowerTop').color = 26;
  expectFail(c3, 8, 's9-flower', 'color-mismatch');
  // 烟囱改成官方色号 297：本地色表无此色 → 不得「假装精确色」，仍应为代色 19 才通过
  const c4 = clone(); c4.parts.find((p) => p.id === 'chimneyCone').color = 297;
  const rep4 = evaluateFixture({ fixture: baselineFixture(), model: c4, catalog: base, pdfInfo: null });
  assert.equal(rep4.steps[7].status, 'fail', '烟囱用官方 297（本地色表无）不得判通过');
  // 反向：现行配色必须全通过（保证负例不是「恒失败」）
  const rep5 = evaluateFixture({ fixture: baselineFixture(), model: MODEL, catalog: base, pdfInfo: null });
  assert.equal(rep5.totals.stepsPass, 9, JSON.stringify(rep5.steps.filter((s) => s.status !== 'pass')));
  assert.equal(rep5.totals.conflictItems, 0);
  assert.equal(rep5.totals.unexpectedParts, 0);
});

test('56F-16: report exposes colour evidence per item and tallies exact/proxy/unconfirmed matched pieces', () => {
  const base = loadCatalog();
  const rep = evaluateFixture({
    fixture: FIXTURE, model: MODEL, catalog: base, pdfInfo: null,
    modelPath: MODEL_REL, fixturePath: FIXTURE_REL,
  });
  // 真实小屋：17 件已匹配 = 16 件原色 + 1 件代色（烟囱）；玻璃为第 18 件缺失，不计入任何颜色桶
  assert.deepEqual(rep.totals.colourEvidence, {
    exact: 16, proxy: 1, unconfirmed: 0, 'no-colour': 0, matchedPieces: 17,
  });
  assert.equal(rep.totals.matchedPieces, 17, '已匹配件数不变');
  assert.equal(rep.totals.unfoundPieces, 1, '玻璃仍是第 18 件缺失');
  // 逐项透出颜色依据字段：烟囱命中项须带 colorMatch=proxy 与实际官方色号 297
  const goldHit = rep.steps.find((s) => s.step === 8).hits.find((h) => h.ref === 's8-goldcone');
  assert.ok(goldHit, '烟囱应为命中');
  assert.equal(goldHit.expected.color, 19);
  assert.equal(goldHit.expected.colorMatch, 'proxy');
  assert.equal(goldHit.expected.officialColor.ldrawCode, 297);
  assert.equal(goldHit.expected.legoColorId, 297);
  assert.equal(goldHit.expected.ldrawColorName, 'Pearl_Gold');
  assert.match(goldHit.expected.colorBasis, /建模代色/);
  // 命中项的 refs 也要带颜色分级
  const goldRef = rep.steps.find((s) => s.step === 8).refs.find((r) => r.ref === 's8-goldcone');
  assert.equal(goldRef.colourEvidence, 'proxy');
  // 缺失件（玻璃）不得计入任何颜色桶
  const glassMiss = rep.steps.find((s) => s.step === 3).misses.find((m) => m.ref === 's3-glass');
  assert.ok(glassMiss, '玻璃仍应报缺失');
  const step3 = rep.steps.find((s) => s.step === 3);
  assert.equal(step3.colourEvidence.matchedPieces, 1, '步骤 3 只匹配到窗框 1 件');
  assert.equal(step3.colourEvidence.exact + step3.colourEvidence.proxy + step3.colourEvidence.unconfirmed
    + step3.colourEvidence['no-colour'], step3.colourEvidence.matchedPieces, '颜色桶之和必须等于已匹配件数');
  // 冲突件不计入匹配，也不进颜色桶：把烟囱改成别的颜色 → 该件变冲突，proxy 计数归零
  const wrong = JSON.parse(JSON.stringify(MODEL));
  wrong.parts.find((p) => p.id === 'chimneyCone').color = 70;
  const rep2 = evaluateFixture({ fixture: FIXTURE, model: wrong, catalog: base, pdfInfo: null });
  assert.equal(rep2.totals.colourEvidence.proxy, 0, '冲突件不得计入代色');
  assert.equal(rep2.totals.colourEvidence.matchedPieces, 16, '冲突件不得计入已匹配');
  assert.equal(rep2.totals.matchedPieces, 16, '既有匹配计数不受颜色统计影响');
  // 增量字段不得改变既有判定口径：overall / 退出码语义 / 跨步诊断
  assert.equal(rep.overall, null, '部分步骤真值仍不出整机准确率');
  assert.equal(rep.scope, 'partial-steps');
  assert.ok(rep.crossStepDiagnosis, '跨步诊断仍存在');
  assert.equal(rep.totals.stepsPass, 8, '步级判定不变（step3 因玻璃缺失 FAIL）');
  assert.equal(rep.totals.expectedPieces, 18);
});
