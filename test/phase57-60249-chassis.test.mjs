// Phase 57D 底盘转录件号/设计号/颜色交叉核验：60249 清扫车 chassis steps 1–9（bench/fixtures/instructions/60249-chassis-6305219.json）测试。
// 全部离线：只依赖夹具、目录与（可选）本地缓存 PDF；不读取 out/，不读取任何 57C 模型/生成器/答案，不联网。
// 真实 PDF 缺失时相关 smoke 用 t.skip 跳过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FIXTURE_FORMAT,
  validateFixture,
  sourceChecks,
  inspectPdf,
  loadColors,
  loadCatalog,
  matchStep,
} from '../tools/bench-instructions.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'bench', 'fixtures', 'instructions', '60249-chassis-6305219.json');
const SOURCE_LIST = path.join(ROOT, 'bench', 'fixtures', 'instruction-sources.v1.json');
const REAL_PDF = path.join(ROOT, '.tmp', 'p57-official', '6305219.pdf');
const FIXTURE_JSON = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const SOURCE_JSON = JSON.parse(fs.readFileSync(SOURCE_LIST, 'utf8'));
const COLORS = loadColors();
const CATALOG = { ...loadCatalog() };

const ALL = FIXTURE_JSON.steps.flatMap((s) => s.expects);
const byRef = (ref) => ALL.find((e) => e.ref === ref);
const stepByNum = (n) => FIXTURE_JSON.steps.find((s) => s.step === n);
/** 造一个「模型零件」条目供负例用（matchStep 接收的是零件描述对象本身）。 */
const mPart = (id, part, color) => ({ id, part, color, at: [0, 0, 0], rot: 0 });

/* --------------------------------------------------------- 结构与格式 */
test('57D-chassis-1: 夹具格式合法（brickkit-instructions-gt/1）且校验零错误零警告', () => {
  assert.equal(FIXTURE_JSON.format, FIXTURE_FORMAT);
  const v = validateFixture(FIXTURE_JSON, { colors: COLORS });
  assert.deepEqual(v.errors, [], `fixture 校验错误：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.warnings, [], `fixture 校验警告：${JSON.stringify(v.warnings)}`);
});

test('57D-chassis-2: 来源绑定官方页面与实际 PDF 链接、摘要、页数、variant 沿用清单', () => {
  const s = FIXTURE_JSON.source;
  assert.equal(s.kind, 'lego-official-pdf');
  assert.equal(s.originUrl, 'https://www.lego.com/en-us/service/building-instructions/60249');
  assert.equal(s.pdfUrl, 'https://assets.prod.dbix.i.lego.com/pdf/60249/6305219.pdf');
  assert.match(s.sha256, /^[0-9a-f]{64}$/);
  assert.equal(s.pageCount, 48);
  const src = SOURCE_JSON.sources.find((x) => x.set && x.set.number === '60249');
  assert.ok(src, '来源清单应含 60249');
  assert.equal(FIXTURE_JSON.set.variant, src.set.variant);
  assert.equal(FIXTURE_JSON.set.docNumber, src.docNumber);
  assert.equal(FIXTURE_JSON.set.variant, '60249-street-sweeper-6305219');
});

test('57D-chassis-3: scope=partial-steps；步骤 1-9，页码与步骤号分开', () => {
  const ev = FIXTURE_JSON.evidence;
  assert.equal(ev.scope, 'partial-steps');
  assert.deepEqual(ev.steps, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(ev.pages, [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const expectedMap = { 1: 5, 2: 6, 3: 8, 4: 9, 5: 10, 6: 13, 7: 14, 8: 15, 9: 16 };
  for (const m of ev.pageMap) {
    assert.equal(m.page, expectedMap[m.step], `步骤 ${m.step} 起始页应为 ${expectedMap[m.step]}`);
    assert.notEqual(m.page, m.step, '起始页码不得当作步骤号');
  }
  const span = Object.fromEntries(ev.stepPageSpans.map((x) => [x.step, x.pages]));
  assert.deepEqual(span[2], [6, 7], '第2步跨 p6-7');
  assert.deepEqual(span[5], [10, 11, 12], '第5步跨 p10-12');
});

/* --------------------------------------------------------- 转录内容 */
test('57D-chassis-4: 每步零件框与期望齐备；数量/颜色/外形/连接/元素号/design 号/依据齐备', () => {
  assert.equal(FIXTURE_JSON.steps.length, 9);
  const seenRefs = new Set();
  for (const st of FIXTURE_JSON.steps) {
    assert.equal(st.calloutComplete, true, `步骤 ${st.step} 应有零件框`);
    assert.ok(st.note && st.note.trim(), `步骤 ${st.step} 缺 note`);
    assert.ok(Array.isArray(st.expects) && st.expects.length > 0, `步骤 ${st.step} 缺 expects`);
    for (const e of st.expects) {
      assert.ok(!seenRefs.has(e.ref), `ref 重复：${e.ref}`);
      seenRefs.add(e.ref);
      assert.ok(Number.isInteger(e.count) && e.count >= 1, `${e.ref} count 非法`);
      assert.ok(Number.isInteger(e.color) && e.color in COLORS, `${e.ref} color 非法`);
      assert.ok(e.desc && e.desc.trim(), `${e.ref} 缺外形描述`);
      assert.ok(e.connection && e.connection.trim(), `${e.ref} 缺连接说明`);
      assert.ok(/^\d{6,8}$/.test(String(e.elementNumber || '')), `${e.ref} 缺合法 elementNumber`);
      assert.ok(/^\d{4,6}$/.test(String(e.designId || '')), `${e.ref} 缺合法 designId`);
      assert.ok(e.partBasis && e.partBasis.trim(), `${e.ref} 缺件号判定依据`);
      // 57D：件号不再留空——每条都要有可核验的 part + 确定性标记
      assert.ok(e.part !== undefined, `${e.ref} 件号不应留空（element→design 已核实）`);
      assert.ok(['element-design-match', 'assumed'].includes(e.partCertainty), `${e.ref} partCertainty 非法：${e.partCertainty}`);
      assert.ok(CATALOG[e.part], `${e.ref} part ${e.part} 不在目录`);
    }
  }
});

test('57D-chassis-5: 首版误判已修正——步骤1黑砖1×2/灰板2×10、步骤2透明红36、步骤5十字轴孔、步骤7/9浅灰71', () => {
  const black = byRef('s1-black-tech-1x2');
  assert.equal(black.part, '32000'); assert.equal(black.partCertainty, 'element-design-match');
  assert.equal(black.elementNumber, '3200026'); assert.deepEqual(black.footprint, [2, 1]);
  const plate = byRef('s1-darkgray-plate-2x10');
  assert.equal(plate.elementNumber, '4210678'); assert.deepEqual(plate.footprint, [10, 2]);
  assert.equal(plate.part, '3832'); assert.equal(plate.partCertainty, 'element-design-match');

  const red = byRef('s2-red-trans-1x1');
  assert.equal(red.elementNumber, '6252042'); assert.equal(red.color, 36, '透明红应为色 36');
  assert.equal(red.designId, '28554');

  const axle = byRef('s5-green-1x2-axle-hole');
  assert.equal(axle.elementNumber, '6206248');
  assert.ok(axle.desc.includes('十字轴孔') && axle.desc.includes('非侧凸点'), '第5步绿1×2应记十字轴孔非侧凸点');

  assert.equal(byRef('s7-lightgray-wheel-pin').color, 71, '第7步应浅灰 71');
  assert.equal(byRef('s9-lightgray-wedge').color, 71, '第9步应浅灰 71');
});

test('57D-chassis-6: 步骤3共2类4件（弧面×2 + 棕黄居中单凸点×2）；跨页不重复', () => {
  const st3 = stepByNum(3);
  assert.equal(st3.expects.length, 2);
  const wedge = st3.expects.find((e) => e.ref === 's3-gray-wedge-2stud');
  const tan = st3.expects.find((e) => e.ref === 's3-tan-plate-1stud');
  assert.equal(wedge.count, 2); assert.equal(wedge.elementNumber, '4494475');
  assert.equal(tan.count, 2); assert.equal(tan.elementNumber, '6092587');
  assert.ok(tan.desc.includes('居中单凸点'), '棕黄件应为居中单凸点');
  // 跨页步骤零件只出现一次
  const refs = ALL.map((e) => e.ref);
  assert.equal(refs.filter((r) => r.startsWith('s2-')).length, 3);
  assert.equal(refs.filter((r) => r.startsWith('s5-')).length, 3);
});

test('57D-chassis-7: 件号判定分级——13 条 element-design-match + 2 条 assumed + 0 留空', () => {
  const withPart = ALL.filter((e) => e.part !== undefined);
  const exact = withPart.filter((e) => e.partCertainty === 'element-design-match');
  const assumed = withPart.filter((e) => e.partCertainty === 'assumed');
  const blank = ALL.filter((e) => e.part === undefined);
  assert.equal(exact.length, 13, `element-design-match 应为 13，实际 ${exact.length}`);
  assert.equal(assumed.length, 2, `assumed 应为 2，实际 ${assumed.length}`);
  assert.equal(blank.length, 0, `件号留空应为 0，实际 ${blank.length}`);
  for (const e of assumed) {
    assert.ok(e.partBasis.includes('assumed') || e.partBasis.includes('等价'), `${e.ref} assumed 缺依据`);
    assert.notEqual(e.part, e.designId, `${e.ref} assumed 条目的 part 应与 LEGO design 号区分`);
  }
  // 关键件号（element→design 映射结果）
  const expectPart = {
    's1-black-tech-1x2': '32000', 's1-darkgray-plate-2x10': '3832',
    's2-green-plate-1x4': '3710', 's2-yellow-hinge': '48336', 's2-red-trans-1x1': '3024',
    's3-gray-wedge-2stud': '47457', 's3-tan-plate-1stud': '15573',
    's4-red-tile-1x4': '2431', 's5-green-1x1-brick': '3005', 's5-green-4x4-plate': '3031',
    's5-green-1x2-axle-hole': '32064', 's6-green-plate-4x8': '3035',
    's7-lightgray-wheel-pin': '6157', 's8-black-1x2-plate': '3023', 's9-lightgray-wedge': '30363',
  };
  for (const [ref, part] of Object.entries(expectPart)) assert.equal(byRef(ref).part, part, `${ref} part 应为 ${part}`);
  // 不可靠的「元素号前缀截断」结果不得再出现
  for (const bad of ['44944', '60925', '42115', '4509', '62520', '42106', '42773']) {
    assert.ok(!withPart.some((e) => e.part === bad), `不得再使用前缀截断得到的错误件号 ${bad}`);
  }
});

test('57D-chassis-8: 翻转/翻回步骤有说明；不填 placements', () => {
  assert.ok(stepByNum(7).note.includes('翻转'));
  assert.ok(stepByNum(9).note.includes('翻回'));
  assert.equal(FIXTURE_JSON.evidence.coordinateSystem.used, false);
  for (const st of FIXTURE_JSON.steps) {
    for (const e of st.expects) assert.equal(e.placements, undefined, `${e.ref} 不应有 placements`);
  }
});

test('57D-chassis-9: 颜色都在目录；footprint/heightPlates 与目录件号几何一致', () => {
  for (const st of FIXTURE_JSON.steps) {
    for (const e of st.expects) {
      if (e.footprint !== undefined) {
        assert.ok(e.footprint.every((n) => Number.isInteger(n) && n >= 1), `${e.ref} footprint 非法`);
      }
      if (e.heightPlates !== undefined) assert.ok(Number.isInteger(e.heightPlates) && e.heightPlates >= 1, `${e.ref} heightPlates 非法`);
      const def = CATALOG[e.part];
      assert.ok(def, `${e.ref} part ${e.part} 不在目录`);
      if (e.footprint !== undefined) {
        assert.deepEqual([...e.footprint].sort((a, b) => a - b), [...def.size].sort((a, b) => a - b),
          `${e.ref} footprint 应与目录 ${e.part} 的 size ${JSON.stringify(def.size)} 一致`);
      }
      if (e.heightPlates !== undefined) {
        assert.equal(e.heightPlates, def.h, `${e.ref} heightPlates 应等于目录 ${e.part} 的 h=${def.h}`);
      }
    }
  }
  assert.ok(Object.keys(CATALOG).length > 0, '目录应可加载');
});

/* ------------------------------------------- 57D/57E：element→design→color 交叉核验 */
/**
 * 解析官方 LDConfig.ldr 的逐字摘录（夹具 evidence.colourMapping.ldConfigExcerpt）：
 * 注释行 `// LEGOID <数字> - <LEGO 颜色名>` + 紧邻的 `!COLOUR <LDraw 名> CODE <数字> …` 行。
 * 与 tools/ 一致的正则；**按数字建映射**，绝不做同名拼接。
 */
function parseLdConfig(lines) {
  const map = new Map();
  let pending = null;
  for (const L of lines) {
    const m = L.match(/\/\/\s*LEGOID\s+(\d+)\s*-\s*(.+?)\s*$/);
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
const LDCONFIG = parseLdConfig(FIXTURE_JSON.evidence.colourMapping.ldConfigExcerpt);

test('57E-chassis-10: 颜色按官方 LDConfig.ldr 数字映射——LEGO Colour ID 28 → LDraw CODE 2；141 → 288（本套装未用）', () => {
  // 离线回归：直接解析夹具内逐字摘录的官方 LDConfig.ldr 行，证明 28→2 与 141→288
  assert.ok(LDCONFIG.size >= 10, 'LDConfig 摘录行数不足');
  assert.equal(LDCONFIG.get(28).code, 2, 'LEGO Colour ID 28（Dark Green）必须映射到 LDraw CODE 2');
  assert.equal(LDCONFIG.get(28).legoName, 'Dark Green');
  assert.equal(LDCONFIG.get(28).ldrawName, 'Green');
  assert.equal(LDCONFIG.get(141).code, 288, 'LEGO Colour ID 141（Earth Green）才映射到 LDraw CODE 288');
  assert.equal(LDCONFIG.get(141).legoName, 'Earth Green');
  assert.equal(LDCONFIG.get(141).ldrawName, 'Dark_Green');
  // 不能只做同名拼接：LDraw 名与 LEGO 名在这两行并不对应，按名拼接会得到相反结论
  const byName = [...LDCONFIG.values()].filter((r) => r.ldrawName.replace(/_/g, ' ') === 'Dark Green');
  assert.equal(byName.length, 1, '按 LDraw 名找 Dark Green 应只命中一行');
  assert.equal(byName[0].code, 288, '同名拼接会把 LEGO Dark Green 接到 LDraw Dark_Green(288)——正是被纠正的错误');
  assert.notEqual(byName[0].code, LDCONFIG.get(28).code, '数字映射与同名拼接在本例结论不同，回归须走数字');
  // 其余用色的数字映射（绿 2 / 黑 0 / 红 4 / 黄 14 / 透红 36 / 浅灰 71 / 深灰 72 / 沙色 19）
  const expectMap = { 26: 0, 28: 2, 24: 14, 41: 36, 194: 71, 5: 19, 21: 4, 199: 72 };
  for (const [legoId, code] of Object.entries(expectMap)) {
    assert.equal(LDCONFIG.get(Number(legoId)).code, code, `LEGO Colour ID ${legoId} 应映射到 LDraw CODE ${code}`);
  }
});

test('57E-chassis-10b: 15 条全部补 LEGO Colour ID，并与官方数字映射逐条对齐；本套装无 288', () => {
  const greenRefs = ['s2-green-plate-1x4', 's5-green-1x1-brick', 's5-green-4x4-plate', 's5-green-1x2-axle-hole', 's6-green-plate-4x8'];
  for (const e of ALL) {
    assert.ok(Number.isInteger(e.legoColorId), `${e.ref} 缺 LEGO Colour ID`);
    const row = LDCONFIG.get(e.legoColorId);
    assert.ok(row, `${e.ref} 的 LEGO Colour ID ${e.legoColorId} 不在官方 LDConfig 摘录中`);
    assert.equal(row.code, e.color, `${e.ref} 色号应为官方 LDConfig CODE ${row.code}`);
    assert.equal(e.legoColorName, row.legoName, `${e.ref} LEGO 颜色名应与 LDConfig 一致`);
    assert.equal(e.ldrawColorName, row.ldrawName, `${e.ref} LDraw 颜色名应与 LDConfig 一致`);
    assert.equal(COLORS[String(e.color)].name.replace(/ /g, '_'), row.ldrawName,
      `${e.ref} 本地色表 ${e.color} 的名称应与 LDConfig LDraw 名一致`);
  }
  for (const ref of greenRefs) {
    assert.equal(byRef(ref).color, 2, `${ref} 应为 LDraw 色 2（LEGO Colour ID 28 Dark Green）`);
    assert.equal(byRef(ref).legoColorId, 28, `${ref} 的 LEGO Colour ID 应为 28`);
  }
  assert.ok(!ALL.some((e) => e.color === 288), '本套装无 LEGO Colour ID 141（Earth Green），不得出现 LDraw 288');
  assert.equal(byRef('s1-darkgray-plate-2x10').color, 72, '深灰 2×10 板应为 72');
  assert.equal(byRef('s2-red-trans-1x1').color, 36, '透明红应为 36');
  assert.equal(byRef('s3-tan-plate-1stud').color, 19, '沙色件应为 19');
  assert.equal(byRef('s3-gray-wedge-2stud').color, 71);
  assert.equal(byRef('s7-lightgray-wheel-pin').color, 71);
  assert.equal(byRef('s9-lightgray-wedge').color, 71);
});

test('57D-chassis-11: element→design 交叉表与条目一致；来源区分官方/第三方', () => {
  const xr = FIXTURE_JSON.evidence.elementDesignCrossRef;
  assert.ok(Array.isArray(xr) && xr.length === ALL.length, '交叉表应覆盖全部 15 条');
  for (const e of ALL) {
    const row = xr.find((r) => r.ref === e.ref);
    assert.ok(row, `交叉表缺 ${e.ref}`);
    assert.equal(row.elementNumber, e.elementNumber);
    assert.equal(row.designId, e.designId);
    assert.equal(row.part, e.part);
    assert.equal(row.color, e.color);
    assert.equal(row.count, e.count);
    assert.equal(row.elementSource, 'official-pdf-p46p47', '元素号来源必须是官方 PDF');
  }
  const srcs = FIXTURE_JSON.evidence.partIdSources;
  assert.ok(srcs.some((s) => s.kind === 'official'), '应声明官方来源');
  assert.ok(srcs.some((s) => s.kind === 'third-party'), '应声明第三方来源');
  assert.ok(srcs.every((s) => s.kind && s.ref && s.note), '每个来源都要标 kind/ref/note');
  // 官方只直接给 element 号；design 映射来自第三方，须在 evidence 中如实标注
  const off = srcs.find((s) => s.kind === 'official');
  assert.ok(/element/.test(off.note), '官方来源说明应点明只直接给出 element 号');
});

test('57D-chassis-12: 范围不变——15 条期望 / 25 件（与官方零件清单数量一致）', () => {
  assert.equal(ALL.length, 15);
  assert.equal(ALL.reduce((a, e) => a + e.count, 0), 25);
  const byStep = Object.fromEntries(FIXTURE_JSON.steps.map((s) => [s.step, s.expects.reduce((a, e) => a + e.count, 0)]));
  assert.deepEqual(byStep, { 1: 2, 2: 5, 3: 4, 4: 1, 5: 7, 6: 1, 7: 2, 8: 2, 9: 1 });
});

/* ------------------------------------------------- 负例：错误件号/颜色必须被核对器判失败 */
test('57D-chassis-13: 负例——错误件号/错误颜色/近似候选件号都被核对器判不通过', () => {
  // (a) 步骤 1 用错件号（3036 = 2×6 板）必须判失败
  const wrongPlate = matchStep(stepByNum(1), [mPart('m1', '3036', 72)], CATALOG);
  assert.equal(wrongPlate.verdict, 'fail', '错误件号不得判通过');
  assert.ok(wrongPlate.refs.find((r) => r.ref === 's1-darkgray-plate-2x10').verdict !== 'hit');

  // (b) 步骤 6 用 288（Earth Green/Dark_Green，本套装并不存在该色）必须判失败
  const wrongGreen = matchStep(stepByNum(6), [mPart('m2', '3035', 288)], CATALOG);
  assert.equal(wrongGreen.verdict, 'fail', '错误绿色不得判通过');
  assert.ok(wrongGreen.conflicts.some((c) => c.code === 'color-mismatch'), '应报 color-mismatch');

  // (c) 步骤 7 用近似件 4600（Plate 2×2 with 2 Wheel Pins）不得冒充 6157
  const nearMiss = matchStep(stepByNum(7), [mPart('m3', '4600', 71)], CATALOG);
  assert.equal(nearMiss.verdict, 'fail', '近似件号不得冒充已核实件号');
  assert.ok(nearMiss.refs.find((r) => r.ref === 's7-lightgray-wheel-pin').verdict !== 'hit');

  // (d) 步骤 3 用前缀截断得到的错误件号（44944）必须判失败
  const prefixGuess = matchStep(stepByNum(3), [mPart('m4', '44944', 71)], CATALOG);
  assert.equal(prefixGuess.verdict, 'fail', '前缀截断件号不得判通过');

  // (e) 反向：全部件号/颜色正确的步骤必须判通过（保证上面的负例不是靠「恒失败」蒙混）
  const ok1 = matchStep(stepByNum(1), [mPart('g1', '32000', 0), mPart('g2', '3832', 72)], CATALOG);
  assert.equal(ok1.verdict, 'pass', '正确件号/颜色的步骤应通过');
  const ok7 = matchStep(stepByNum(7), [mPart('g3', '6157', 71), mPart('g4', '6157', 71)], CATALOG);
  assert.equal(ok7.verdict, 'pass', '正确件号/颜色的步骤应通过');
  // (f) 绿色步骤用官方数字映射得到的色 2 应通过
  const ok6 = matchStep(stepByNum(6), [mPart('g5', '3035', 2)], CATALOG);
  assert.equal(ok6.verdict, 'pass', 'LEGO Colour ID 28 → LDraw 色 2 的绿色件应通过');
});

/* --------------------------------------------------------- 真实 PDF smoke（可选） */
test('57D-chassis-14: 本地缓存 PDF 存在时核对摘要/页数/封面/步骤号（缺失则 skip）', async (t) => {
  if (!fs.existsSync(REAL_PDF)) { t.skip('本地官方缓存 .tmp/p57-official/6305219.pdf 不存在'); return; }
  const info = await inspectPdf(REAL_PDF);
  assert.equal(info.sha256, FIXTURE_JSON.source.sha256);
  assert.equal(info.pageCount, FIXTURE_JSON.source.pageCount);
  const checks = sourceChecks(FIXTURE_JSON, info);
  const fatal = checks.filter((c) => c.severity === 'fatal' && !c.ok);
  assert.deepEqual(fatal, [], `来源致命核对失败：${JSON.stringify(fatal)}`);
});

test('57D-chassis-15: 本地缓存 PDF 存在时核对册末 p46/p47 文本层含本夹具的全部 element 号（缺失则 skip）', async (t) => {
  if (!fs.existsSync(REAL_PDF)) { t.skip('本地官方缓存 .tmp/p57-official/6305219.pdf 不存在'); return; }
  const info = await inspectPdf(REAL_PDF);
  const tail = `${info.pageTexts[45] || ''} ${info.pageTexts[46] || ''}`;
  for (const e of ALL) {
    assert.ok(tail.includes(String(e.elementNumber)), `官方零件清单 p46/p47 未检出 element ${e.elementNumber}`);
  }
});
