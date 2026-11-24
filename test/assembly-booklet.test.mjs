// P12：逐步骤装配动力学校验（assemblyAudit）+ booklet 视觉引导升级。
//
// 本文件钉死四件事，每条都带**正例 + 反例**（只测「能报」不测「不误报」等于没测）：
//   ① insertion-blocked：上下两端被已装件夹死、且退刀/侧滑路径全堵 → 检出；调换顺序 → 消失；
//   ② step-cantilever：中间步的瞬态单凸点悬臂（≥3 格）→ 检出；压缝件同步到位 → 消失；
//   ③ 三黄金模型在 assemblyAudit 下的实测结论（零误报，或如实登记已知真实缺陷）；
//   ④ extractSubassemblies：细柱 + 顶盖 → 顶盖成为 subassembly 且有 attach 步；默认 false 行为不变；
//   ⑤ booklet 图标与角标：翻转 SVG / 旋转 SVG / 长条 [N] 角标。
//
// 开关边界（与 seamAudit 同口径）：assemblyAudit 默认关闭，只有 opts.assemblyAudit === true 才跑——
// test/core.test.mjs:194 的 `deepEqual(warnings, [])` 与 :746 对 cottage warnings 的精确断言
// 因此完全不受影响（见最后一条用例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate,
  mergeCatalogParts,
  stepPlan,
  FORMAT,
  VERSION,
} from '../src/core/core.js';
import { createBuilder, planAutoSteps } from '../src/core/builder.js';
import {
  stepViewManeuver, longPartLength, lengthBadgeHtml, flipIconSvg, rotateIconSvg, rotationHint,
} from '../src/viewer/booklet.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const codes = (list) => list.map((e) => e.code);
const auditHits = (r) => r.warnings.filter((w) => w.code === 'insertion-blocked' || w.code === 'step-cantilever');

/** 构造最小模型：所有零件默认同色同模块，只写真正要测的字段 */
function model(parts, extra = {}) {
  return {
    format: FORMAT,
    version: VERSION,
    meta: { name: '装配审计测试', front: '+z', ...(extra.meta || {}) },
    ...extra,
    parts: parts.map((p) => ({ color: 4, step: 1, ...p })),
  };
}

// ════════════════════════════════════════════════════════════════════════
// ① insertion-blocked：上下夹死 + 退刀路径全堵
// ════════════════════════════════════════════════════════════════════════
//
// 场景：4×4 底板（3958，实占 x 0..4 / z 0..4）上先立一根 1×1 柱（3005，y 1..4），
// 第 2 步扣一块 2×2 顶盖（3003，y 4..7）把柱顶封死，第 3 步才塞第二根柱（3005，y 1..4）。
// 第二根柱在 x=1 处：
//   · 下方扣在底板上（-y 底孔套 3958 的顶凸点）；
//   · 上方被顶盖压住（+y 顶凸点插进 3003 的底孔）；
//   · 正上方被顶盖封死；六个方向的 1 单位位移全部撞件。
// → 实物上只能把顶盖拆开重装，即「这一步装不进去」。
test('insertion-blocked：顶盖先装、第二根柱后塞 → 必须检出（正例）', () => {
  const bad = model([
    { id: 'base', part: '3958', at: [0, 0, 0], step: 1 },
    { id: 'pillarA', part: '3005', at: [0, 1, 0], step: 1 },
    { id: 'cap', part: '3003', at: [0, 4, 0], step: 2 },       // 2×2 顶盖正好盖在两根柱上方
    { id: 'pillarB', part: '3005', at: [1, 1, 0], step: 3 },   // 后塞的第二根柱
  ]);
  const r = validate(bad, cat, { assemblyAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'insertion-blocked');
  assert.equal(hits.length, 1, `应恰好报一条 insertion-blocked，实际 ${JSON.stringify(auditHits(r).map((w) => w.code))}`);
  assert.equal(hits[0].step, 3, '报的必须是「第 3 步装不进去」');
  assert.ok(hits[0].parts.includes('pillarB'), `必须点名 pillarB，实际 ${JSON.stringify(hits[0].parts)}`);
  assert.ok(hits[0].parts.includes('cap'), `必须点名挡住它的 cap，实际 ${JSON.stringify(hits[0].parts)}`);
  assert.match(hits[0].msg, /应改为先装/, 'msg 必须给出可操作建议（改哪一步的顺序）');
});

test('insertion-blocked 反例：先装两根柱、最后盖顶盖 → 必须不报', () => {
  const good = model([
    { id: 'base', part: '3958', at: [0, 0, 0], step: 1 },
    { id: 'pillarA', part: '3005', at: [0, 1, 0], step: 1 },
    { id: 'pillarB', part: '3005', at: [1, 1, 0], step: 2 },   // 两根柱先立好
    { id: 'cap', part: '3003', at: [0, 4, 0], step: 3 },       // 最后盖上去
  ]);
  const r = validate(good, cat, { assemblyAudit: true });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'insertion-blocked'), [],
    `改顺序后不得再报，实际 ${JSON.stringify(auditHits(r).map((w) => [w.step, w.parts]))}`);
  assert.deepEqual(codes(r.errors), [], '这份合法模型本身不得有 error');
});

test('insertion-blocked 反例：单侧扣合（顶盖只扣一根柱）不算堵死', () => {
  // 只有一根柱撑顶盖：顶盖可以先装（它只扣这一颗柱顶），柱也能从侧面/上方自由进入。
  const single = model([
    { id: 'base', part: '3958', at: [0, 0, 0], step: 1 },
    { id: 'pillarA', part: '3005', at: [0, 1, 0], step: 1 },
    { id: 'cap', part: '3022', at: [0, 4, 0], step: 2 },       // 2×2 板只压在一根柱上
    { id: 'free', part: '3005', at: [3, 1, 3], step: 3 },      // 远处散件，与顶盖无关
  ]);
  const r = validate(single, cat, { assemblyAudit: true });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'insertion-blocked'), [],
    '单侧扣合的件可以从上方压入，不得报堵死');
});

// ════════════════════════════════════════════════════════════════════════
// ② step-cantilever：中间步的瞬态悬臂
// ════════════════════════════════════════════════════════════════════════
//
// 场景：4×4 底板 + 一根 3005 柱（y 1..4），第 2 步在柱顶放一块 1×4 砖（3010，x 0..4）横着外伸 3 格、
// 只压住 1 颗凸点。第 8 步在臂端压一块 2×3 砖（3002）把它锁死。
// 第 2 步那页翻到时，这段 4 格长的单凸点臂是悬着的（要等 6 步之后才被压住）
// → 检出；把压缝件提前到第 3 步 → 消失。
function cantileverModel(capStep) {
  return model([
    { id: 'base', part: '3958', at: [0, 0, 0], step: 1 },
    { id: 'post', part: '3005', at: [0, 1, 0], step: 1 },
    { id: 'arm', part: '3010', at: [0, 4, 0], step: 2 },       // 1×4 砖：x 0..4、z 0..1、y 4..7
    { id: 'press', part: '3002', at: [0, 7, 0], step: capStep }, // 压缝件（2×3，盖住臂根与臂身）
  ]);
}

test('step-cantilever：第 2 步的 4 格单凸点臂迟迟不被压住 → 必须检出（正例）', () => {
  const r = validate(cantileverModel(8), cat, { assemblyAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'step-cantilever');
  assert.equal(hits.length, 1, `应恰好报一条 step-cantilever，实际 ${JSON.stringify(auditHits(r).map((w) => [w.code, w.step, w.parts]))}`);
  assert.equal(hits[0].step, 2, '报的必须是「第 2 步刚放上去就悬着」');
  assert.ok(hits[0].parts.includes('arm'), `必须点名 arm，实际 ${JSON.stringify(hits[0].parts)}`);
  assert.match(hits[0].msg, /第 \d+ 步才被上层压住/, 'msg 必须说明它要等到第几步才被锁死');
});

test('step-cantilever 反例：压缝件下一步就到 → 正常工艺，不得报', () => {
  const r = validate(cantileverModel(3), cat, { assemblyAudit: true });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'step-cantilever'), [],
    `压缝件紧跟着就装是正常工艺，不得报，实际 ${JSON.stringify(auditHits(r).map((w) => [w.step, w.parts]))}`);
});

test('step-cantilever 反例：竖直叠柱（水平跨度 < 3 格）不吃弯矩，不得报', () => {
  const r = validate(model([
    { id: 'base', part: '3958', at: [0, 0, 0], step: 1 },
    { id: 'p1', part: '3005', at: [0, 1, 0], step: 1 },
    { id: 'p2', part: '3005', at: [0, 4, 0], step: 2 },        // 单凸点接上去，但只在正上方
    { id: 'p3', part: '3005', at: [0, 7, 0], step: 6 },
  ]), cat, { assemblyAudit: true });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'step-cantilever'), [],
    '竖直叠柱的重力沿凸点轴线，不需要抗弯');
});

// ════════════════════════════════════════════════════════════════════════
// ③ 三黄金模型：零误报（以本机实测为准）
// ════════════════════════════════════════════════════════════════════════
//
// 实测结论（P12，2026-11-05）：
//   · cottage（75 件 / 14 步）：0 条
//   · trex（41 件 / 5 步）：0 条
//   · lantern v10（88 件 / 16 步）：1 条 insertion-blocked，**是真实缺陷**而不是误报——
//     第 16 步才装 p041（2×2 托座，y 27..28），它的下方是第 15 步的 p040（同款 2×2），
//     上方是第 15 步整块扣好的顶盖十字（p075/p076/p078）；正上方被顶盖封死，
//     四个侧向 1 格位移又撞上四条对角柱（p066..p069，step 12）。
//     实测把 p041 挪到第 15 步（与顶盖同一步、排在它之前）后该条立即消失，
//     说明判据抓住的是**顺序问题**而不是几何噪声。
//     这条不修模型文件（examples/* 不在本任务的文件边界内），只把结论钉在测试里。
test('三黄金模型零误报：cottage / trex 在 assemblyAudit 下必须一条不报', () => {
  for (const file of ['examples/cottage.brick.json', 'examples/trex.reconstructed.brick.json']) {
    const r = validate(readJSON(file), cat, { assemblyAudit: true });
    assert.deepEqual(auditHits(r).map((w) => [w.code, w.step, w.parts]), [],
      `${file} 实测零误报，判据若报出东西说明收得太松`);
  }
});

test('三黄金模型：lantern v10 只报已知的那一条真实顺序缺陷（p041 早于顶盖）', () => {
  const r = validate(readJSON('examples/lantern.reconstructed.v10.brick.json'), cat, { assemblyAudit: true });
  const hits = auditHits(r);
  assert.equal(hits.length, 1, `v10 实测只有 1 条，实际 ${JSON.stringify(hits.map((w) => [w.code, w.step]))}`);
  assert.equal(hits[0].code, 'insertion-blocked');
  assert.equal(hits[0].step, 16);
  assert.ok(hits[0].parts.includes('p041'), `必须点名 p041，实际 ${JSON.stringify(hits[0].parts)}`);
  assert.ok(hits[0].parts.includes('p040'), '必须点名下方母体 p040');
  assert.equal(r.ok, true, '这条顺序问题是 warning，不改变 ok 结论');
});

test('三黄金模型：v10 把 p041 提前到第 15 步后，该条必须消失（因果反例）', () => {
  const m = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const fixed = structuredClone(m);
  fixed.parts.find((p) => p.id === 'p041').step = 15;
  const r = validate(fixed, cat, { assemblyAudit: true });
  assert.deepEqual(auditHits(r).map((w) => [w.code, w.step, w.parts]), [],
    '把封口件的顺序挪开之后不得再报——否则判据不是「顺序」判据');
});

// ════════════════════════════════════════════════════════════════════════
// ④ extractSubassemblies
// ════════════════════════════════════════════════════════════════════════
//
// 细柱 + 顶盖夹具（用 createBuilder 保证零穿模、真扣合）：
//   6×6 底板 + 三块 2×4 板铺出的地面（让顶盖不接地、也不超过全模型一半）
//   1×1 柱 3 节（3005 ×3，高 9 片，截面 1×1）
//   柱顶 7 件顶盖（3020/3023/3022 组合，全部扣在柱顶上）
function columnCapBuilder() {
  const b = createBuilder({ catalog: cat, meta: { name: '细柱顶盖', front: '+z' } });
  b.add('3958', 4, { at: [0, 0, 0], step: 1 });
  b.add('3020', 4, { at: [6, 0, 0], step: 1 });
  b.add('3020', 4, { at: [6, 0, 2], step: 1 });
  b.add('3020', 4, { at: [6, 0, 4], step: 1 });
  b.add('3020', 4, { at: [0, 0, 6], step: 1 });
  b.add('3020', 4, { at: [4, 0, 6], step: 1 });
  b.add('3020', 4, { at: [8, 0, 6], step: 1 });
  let prev = b.add('3005', 4, { at: [0, 1, 0], step: 1 });
  prev = b.add('3005', 4, { on: prev.id, stud: 0, step: 1 });
  prev = b.add('3005', 4, { on: prev.id, stud: 0, step: 1 });
  const A = b.add('3020', 15, { at: [0, 10, 0], step: 2 });
  b.add('3023', 15, { on: A.id, stud: 6, step: 2 });
  b.add('3023', 15, { on: A.id, stud: 7, step: 2 });
  const B = b.add('3022', 15, { on: A.id, stud: 2, step: 2 });
  const C = b.add('3020', 15, { on: B.id, stud: 0, step: 2 });
  b.add('3022', 15, { on: C.id, stud: 0, step: 2 });
  return b;
}

test('extractSubassemblies=true：细柱上的顶盖成为 subassembly，并生成 attach 步', () => {
  const b = columnCapBuilder();
  const res = b.autoStep({ force: true, extractSubassemblies: true });
  assert.equal(res.stepOrderWarnings, 0, '重排后不得有 step-order 警告');
  assert.equal(res.extracted.length, 1, `应提取出 1 个顶盖模块，实际 ${JSON.stringify(res.extracted.map((e) => e.moduleId))}`);
  const cap = res.extracted[0];
  assert.ok(cap.parts.length >= 6, `顶盖至少 6 件，实际 ${cap.parts.length}`);
  assert.ok(cap.columnHeight >= 9, `立柱必须 ≥9 片，实际 ${cap.columnHeight}`);

  const m = b.model();
  const mod = (m.modules || []).find((x) => x.id === cap.moduleId);
  assert.ok(mod, '提取出的模块必须写进 model.modules');
  assert.equal(mod.subassembly, true, '必须是 subassembly:true');

  const attach = (m.steps || []).find((s) => s.attach === cap.moduleId);
  assert.ok(attach, `必须有一个 attach 步指向 ${cap.moduleId}，实际 ${JSON.stringify(m.steps)}`);
  // 成员件必须真的落在装配步之前（否则 validate 报 attach-order）
  assert.ok(m.parts.filter((p) => p.module === cap.moduleId).every((p) => p.step < attach.n),
    '顶盖零件必须在 attach 步之前装好（先拼子组件再整体扣上）');

  const v = validate(m, cat);
  assert.equal(v.ok, true, `提取后的模型必须仍然合法：${JSON.stringify(v.errors.slice(0, 2))}`);
  assert.deepEqual(v.warnings.map((w) => w.code), ['scattered-parts'],
    '只允许既有的 scattered-parts（那几块延伸地面的板不与主体扣合，是夹具本身的特性）');
});

test('extractSubassemblies=false（默认）：行为与既有 autoStep 逐位一致', () => {
  const b = columnCapBuilder();
  const plain = b.autoStep({ force: true });                 // 默认 extractSubassemblies=false
  assert.deepEqual(plain.extracted, [], '默认不得提取任何子组件');
  const m = b.model();
  assert.equal(m.modules, undefined, '默认不得凭空写 modules[]');
  assert.equal((m.steps || []).some((s) => s.attach), false, '默认不得生成 attach 步');
});

test('extractSubassemblies：纯叠砖模型（没有细柱）不得凭空拆出子组件', () => {
  // 4×4 底板 + 四层 2×4 砖错缝叠成的小塔：没有「截面 ≤2×2、高 ≥9 片」的细柱
  const b = createBuilder({ catalog: cat, meta: { name: '叠砖塔' } });
  b.add('3958', 4, { at: [0, 0, 0], step: 1 });
  for (let i = 0; i < 4; i++) {
    b.add('3001', 4, { at: [i % 2 ? 0 : 1, 1 + i * 3, 1], step: 2 + i });
  }
  const res = b.autoStep({ force: true, extractSubassemblies: true });
  assert.deepEqual(res.extracted, [], '没有细柱的模型不得被拆成子组件');
});

test('extractSubassemblies：不破坏既有族标记（错缝咬合组仍整组同一步）', () => {
  // alternatingCore 写下的「错缝咬合组#…」必须仍被 planAutoSteps 当作不可拆原子组。
  // 这条守住「扩展 extractSubassemblies 时不破坏 atomsOf 的族机制」。
  const b = createBuilder({ catalog: cat, meta: { name: '错缝核' } });
  b.alternatingCore(4, { x0: 0, z0: 0, w: 4, d: 4, y: 0, h: 3, parity: 0, step: 1 });
  const withExtract = planAutoSteps(b.model(), cat, { force: true, extractSubassemblies: true });
  const without = planAutoSteps(b.model(), cat, { force: true });
  assert.equal(withExtract.steps, without.steps, '没有细柱时提取开关不得改变步数');
  assert.deepEqual(withExtract.extracted, []);
  // 同一族的零件必须仍在同一步
  const byId = new Map(withExtract.model.parts.map((p) => [p.id, p]));
  const grouped = withExtract.model.parts.filter((p) => /错缝咬合组#/.test(p.note || ''));
  assert.ok(grouped.length > 0, '夹具必须真的产生了族标记');
  const fam = new Set(grouped.map((p) => (/(错缝咬合组#[^\s（）()]+)/.exec(p.note) || [])[1]));
  for (const f of fam) {
    const steps = new Set(grouped.filter((p) => p.note.includes(f)).map((p) => byId.get(p.id).step));
    assert.equal(steps.size, 1, `族 ${f} 的零件必须仍在同一步，实际分到 ${JSON.stringify([...steps])}`);
  }
});

// ════════════════════════════════════════════════════════════════════════
// ⑤ booklet 视觉引导：翻转 / 旋转图标 + 长条 [N] 角标
// ════════════════════════════════════════════════════════════════════════

test('booklet 翻转图标：相邻两步 el 符号翻转 → stepViewManeuver 给 flip，SVG 含翻转图形', () => {
  // 俯视 28 → 仰视 -30：这正是 booklet isUnderStep 产生的跳变
  const m = stepViewManeuver({ az: 35, el: 28 }, { az: 35, el: -30 });
  assert.equal(m.kind, 'flip');
  assert.match(m.text, /翻转模型/);
  const svg = flipIconSvg(m.text);
  assert.match(svg, /^<svg /, '必须是内联 SVG，不依赖新增 CSS 类');
  assert.match(svg, /aria-label="翻转模型/);
  assert.match(svg, /stroke-dasharray/, '翻转图标要画出翻转轴');

  // 反例：首步没有上一页视角 / 俯仰不变 / 只有 az 变化，都不是翻转
  assert.equal(stepViewManeuver(null, { az: 35, el: 28 }), null);
  assert.equal(stepViewManeuver({ az: 35, el: 28 }, { az: 35, el: 28 }), null);
  assert.equal(stepViewManeuver({ az: 35, el: 28 }, { az: 125, el: 28 })?.kind, 'rotate');
});

test('booklet 旋转图标：|Δaz| ≥ 60° → 给出角度并与 rotationHint 一致；< 60° 不提示', () => {
  for (const [from, to, deg] of [[35, 125, 90], [35, 215, 180], [35, 305, 270], [305, 35, 90]]) {
    const m = stepViewManeuver({ az: from, el: 28 }, { az: to, el: 28 });
    assert.equal(m.kind, 'rotate', `${from}→${to} 应提示旋转`);
    assert.equal(m.deg, deg, `${from}→${to} 的角度`);
    // 复用 rotationHint：两处对「差多少度」的判断必须永远一致
    assert.equal(rotationHint(from, to), `↻ ${deg}°`);
    const svg = rotateIconSvg(m.deg);
    assert.match(svg, /^<svg /);
    assert.match(svg, /aria-label="旋转模型 \d+°/);
  }
  // < 60°：小角度抖动不该提示（否则每页都在闪图标）
  assert.equal(stepViewManeuver({ az: 30, el: 28 }, { az: 50, el: 28 }), null);
  assert.equal(stepViewManeuver({ az: 35, el: 28 }, { az: 35, el: 28 }), null);
});

test('长条 [N] 角标：max(size) ≥ 4 且 min(size) ≤ 2 才加，N = 最长边格数', () => {
  assert.equal(longPartLength(cat.parts['3010']), 4, '3010 是 1×4 → [4]');
  assert.equal(longPartLength(cat.parts['3001']), 4, '3001 是 2×4 → [4]');
  assert.equal(longPartLength(cat.parts['3021']), null, '3021 是 2×3 → 最长 3 < 4，不加');
  assert.equal(longPartLength(cat.parts['3958']), null, '3958 是 6×6，两向都 >2，是平板不是长条');
  assert.equal(longPartLength(cat.parts['3005']), null, '3005 是 1×1');
  assert.equal(longPartLength(null), null);
  assert.equal(longPartLength({}), null);

  const html = lengthBadgeHtml(4);
  assert.match(html, /\[4\]/, '角标文本必须是 [N]');
  assert.match(html, /position:absolute/, '绝对定位必须走内联 style（style.css 不归本任务）');
  assert.match(html, /top:-\.4cqw/, '要贴在缩略图右上角');
  assert.equal(lengthBadgeHtml(3), '', '不足 4 格不加角标');
  assert.equal(lengthBadgeHtml(null), '');
});

test('booklet 图标是纯 DOM：不触发渲染（渲染次数由 pickStepViews 决定，本次未改）', async () => {
  // 用源码层面的不变量断言：图标函数不引用 THREE / this.r / shot()
  const src = fs.readFileSync(path.join(ROOT, 'src/viewer/booklet.js'), 'utf8');
  for (const name of ['flipIconSvg', 'rotateIconSvg', 'lengthBadgeHtml', 'stepViewManeuver', 'longPartLength']) {
    const at = src.indexOf(`export function ${name}`);
    assert.ok(at > 0, `缺少 ${name}`);
    const body = src.slice(at, src.indexOf('\n}\n', at) + 3);
    for (const forbidden of ['this.r', 'THREE', '.render(', 'shot(', 'partThumb(']) {
      assert.equal(body.includes(forbidden), false, `${name} 不得调用 ${forbidden}（图标必须零渲染开销）`);
    }
  }
});

// ════════════════════════════════════════════════════════════════════════
// ⑥ 开关边界：默认关闭
// ════════════════════════════════════════════════════════════════════════
test('开关边界：不传 assemblyAudit 时两个新 code 一条都不出现', () => {
  const files = [
    'examples/lantern.reconstructed.v10.brick.json',
    'examples/cottage.brick.json',
    'examples/trex.reconstructed.brick.json',
  ];
  for (const file of files) {
    const r = validate(readJSON(file), cat);
    assert.deepEqual(auditHits(r).map((w) => w.code), [],
      `${file} 默认必须完全跳过组装审计（core.test.mjs 对 warnings 有精确断言）`);
  }
  // 显式 false 与不传等价
  const off = validate(readJSON('examples/cottage.brick.json'), cat, { assemblyAudit: false });
  assert.deepEqual(auditHits(off).map((w) => w.code), []);
});

test('步骤计划完整性：assemblyAudit 不改变 validate 的其它结论', () => {
  const m = readJSON('examples/cottage.brick.json');
  const plain = validate(m, cat);
  const audited = validate(m, cat, { assemblyAudit: true });
  assert.deepEqual(codes(audited.errors), codes(plain.errors), 'errors 必须逐位不变');
  assert.equal(audited.ok, plain.ok);
  // cottage 的既有 warning（collision-incomplete）必须原样保留
  assert.deepEqual(audited.warnings.map((w) => w.code), plain.warnings.map((w) => w.code));
  // stats 也不得被审计污染
  assert.deepEqual(audited.stats, plain.stats);
  // 步骤计划里的子组件信息必须仍然可读（cottage 有 roof 子组件）
  const plan = stepPlan(m);
  assert.equal(plan.subs.get('roof')?.attachStep, 15);
});
