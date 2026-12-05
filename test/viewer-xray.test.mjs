// P11：3D 查看器「力学与接缝 X-Ray 透视」模式。
//
// 本文件钉死四件事：
//   ① dist/viewer.html 确实打包了开关、徽标与 seamAudit 审计调用；
//   ② 分级映射（code → Level 0..3）对真实 validate 报告的结果正确 —— 负样本 44 条、修复版 0 条；
//   ③ 徽标分级（0 条 ✓ / 最高 L0..L3 着色）符合「越严重越红」的口径；
//   ④ 真实浏览器里开关 X-Ray 后材质/边线/警示框可**完全恢复**（关掉不留残留）。
//
// 分级映射只保留一份实现：本文件直接 import `src/viewer/xray-grade.js`（生产代码本身），
// 不在测试里复制第二份常量表——否则改了分级表而测试仍过，等于没测。
// 抽取历史：该逻辑原先内联在 main.js 的 XRAY-GRADE-BEGIN/END 标记之间、由测试截取源码求值；
// 模块化后改用 import，并额外断言 main.js 没有把一份私有拷贝写回去。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validate, mergeCatalogParts } from '../src/core/core.js';
import * as xrayGrade from '../src/viewer/xray-grade.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const DIST = fs.readFileSync(path.join(ROOT, 'dist/viewer.html'), 'utf8');

/**
 * 分级实现（唯一的实现）已从 main.js 抽到 `src/viewer/xray-grade.js`。
 *
 * 这里直接 import 该模块，而不再从 main.js 源码里截取文本求值：
 *   · 抽取的目的是「不在测试里复制第二份常量表」，这一点由 import 同样满足
 *     （import 的仍是生产代码本身，改了分级表测试照样会跟着变）；
 *   · 原先的文本截取方式依赖 main.js 里的 BEGIN/END 标记，模块化后那条依赖已无意义，
 *     留着反而会让人以为分级实现仍在入口文件里。
 * 同时断言入口确实从该模块取值，防止有人把一份私有拷贝写回 main.js。
 */
function loadGradeModule() {
  const mainSrc = fs.readFileSync(path.join(ROOT, 'src/viewer/main.js'), 'utf8');
  assert.ok(
    /from\s+['"]\.\/xray-grade\.js['"]/.test(mainSrc),
    'main.js 必须从 ./xray-grade.js 导入分级实现（不允许再内联一份私有拷贝）',
  );
  assert.ok(
    !/function\s+xrayGradeReport\s*\(/.test(mainSrc),
    'main.js 不得再定义 xrayGradeReport——分级实现只有 xray-grade.js 一份',
  );
  return { ...xrayGrade };
}

// ── ① 打包产物：开关、徽标、审计调用都在 ────────────────────────────────────
test('P11 dist/viewer.html 含 X-Ray 开关、徽标与 seamAudit 审计', () => {
  assert.ok(DIST.includes('id="opt-xray"'), 'dist 必须含 <input id="opt-xray">');
  assert.ok(DIST.includes('id="xray-badge"'), 'dist 必须含 #xray-badge 徽标');
  assert.ok(/seamAudit\s*:\s*(true|!0)/.test(DIST), 'dist 必须以 seamAudit:true 调用 validate');
  assert.ok(/motionAudit\s*:\s*(true|!0)/.test(DIST), 'dist 必须同时以 motionAudit:true 调用 validate');
  assert.ok(DIST.includes('xrayByPart'), 'dist 必须打包 X-Ray 的分级归集（xrayByPart）');
  assert.ok(DIST.includes('.xray-badge'), 'dist 必须打包 .xray-badge 样式');
  // 开关在「标出推断和存疑的零件」之后（模板里的插入位置，压缩后会丢掉缩进，只校验相对次序）
  const i = DIST.indexOf('id="opt-status"'), j = DIST.indexOf('id="opt-xray"'), k = DIST.indexOf('id="opt-geom"');
  assert.ok(i >= 0 && j > i, '#opt-xray 必须排在 #opt-status 之后');
  assert.ok(k > j, '#opt-xray 必须排在 #opt-geom 之前（仍在「显示」分组内）');
});

// ── ② 分级映射：负样本 44 条 → 8×L2 + 36×L1；修复版 0 条 ────────────────────
test('P11 分级映射：负样本 44 条按 code 分成 Level 2 / Level 1，且无 L3 误判', () => {
  const { xrayGradeReport } = loadGradeModule();
  const fx = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const audit = validate(fx, CAT, { seamAudit: true, motionAudit: true });

  const raw = {};
  for (const w of audit.warnings) raw[w.code] = (raw[w.code] || 0) + 1;
  assert.deepEqual(raw, { 'seam-disconnected': 8, 'vertical-through-seam': 4, 'cantilever-single-stud': 32 },
    '负样本固化的 44 条必须原样存在（8 + 4 + 32）');

  const g = xrayGradeReport(audit);
  assert.equal(g.total, 44, `44 条全部进入分级，实际 ${g.total}`);
  assert.deepEqual(g.counts, { 0: 0, 1: 36, 2: 8, 3: 0 }, `分级计数应为 L1 36（4+32）、L2 8、无 L3，实际 ${JSON.stringify(g.counts)}`);
  assert.equal(g.maxLevel, 2, '最高级别应为 Level 2（接缝断连）');

  // 逐条对照：seam-disconnected 必须是 L2，另两类必须 L1
  for (const e of g.entries) {
    if (e.code === 'seam-disconnected') assert.equal(e.level, 2, `${e.code} 应为 L2`);
    else assert.equal(e.level, 1, `${e.code} 应为 L1`);
  }
  // 归集：每条都挂到它声明的 parts 上，且 parts 里每个 id 都能查到该 code
  assert.ok(g.byPart.size > 0, '按零件归集不能为空');
  for (const [id, v] of g.byPart) {
    assert.ok(v.messages.length > 0, `${id} 的归集必须有明细`);
    for (const m of v.messages) assert.ok(m.parts.includes(id), `${id} 的明细 ${m.code} 必须引用该零件`);
    assert.ok(v.level >= Math.min(...v.messages.map((m) => m.level)), '零件级别必须取明细里的最高级');
  }
});

test('P11 分级映射：修复后的 v10 与三黄金模型都不产生 X-Ray 条目（不误报）', () => {
  const { xrayGradeReport } = loadGradeModule();
  const v10 = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const fixed = validate(v10, CAT, { seamAudit: true, motionAudit: true });
  assert.deepEqual(fixed.warnings, [], '修复版 v10 的 seamAudit 必须 0 告警');
  const g = xrayGradeReport(fixed);
  assert.equal(g.total, 0, `修复版 v10 应为 0 条，实际 ${g.total}`);
  assert.equal(g.maxLevel, -1, '没有条目时 maxLevel 为 -1（徽标据此显示 ✓）');
  assert.deepEqual(g.counts, { 0: 0, 1: 0, 2: 0, 3: 0 });
  assert.equal(g.byPart.size, 0);

  // 另两个模型：只断言「有问题的零件确实被分到正确级别」，不写死条数——
  // P9 并行在改 mecha 的 armor_detach，把条数钉死会让测试变成缺陷快照。
  const cottage = validate(readJSON('examples/cottage.brick.json'), CAT, { seamAudit: true, motionAudit: true });
  const cg = xrayGradeReport(cottage);
  const incomplete = cg.entries.filter((e) => e.code === 'collision-incomplete');
  assert.ok(incomplete.length > 0, 'cottage 的 collision-incomplete 必须进入分级');
  for (const e of incomplete) assert.equal(e.level, 0, 'collision-incomplete 是保守包围盒近似，只能 L0（仅提示）');

  const vtsModel = validate({ meta: {}, parts: [
    { id: 'a1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'a2', part: '3001', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
    { id: 'b1', part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'b2', part: '3001', color: 4, at: [4, 3, 0], rot: 0, step: 2 },
    { id: 'c1', part: '3001', color: 4, at: [0, 6, 0], rot: 0, step: 3 },
    { id: 'c2', part: '3001', color: 4, at: [4, 6, 0], rot: 0, step: 3 },
  ] }, CAT, { seamAudit: true });
  const vtsG = xrayGradeReport(vtsModel);
  assert.ok(vtsG.entries.some((e) => e.code === 'vertical-through-seam' && e.level === 1), '竖直通缝应为 L1');

  const mecha = validate(readJSON('examples/mecha.brick.json'), CAT, { seamAudit: true, motionAudit: true });
  const mg = xrayGradeReport(mecha);
  for (const e of mg.entries) {
    if (e.code === 'seam-disconnected') assert.equal(e.level, 2);
    else if (e.code === 'vertical-through-seam' || e.code === 'cantilever-single-stud') assert.equal(e.level, 1);
    else if (e.code === 'collision-incomplete') assert.equal(e.level, 0);
    else assert.equal(e.level, 3, `${e.code} 只应是 Level 3 的硬错误`);
  }
  // 分级表本身：L3 的五个 code 一个都不能漏
  const { XRAY_CODE_LEVEL } = loadGradeModule();
  for (const code of ['overlap', 'floating', 'mech-collision', 'hinge-overconstrained', 'stud-intrusion']) {
    assert.equal(XRAY_CODE_LEVEL.get(code), 3, `${code} 必须是 Level 3`);
  }
  for (const code of ['seam-disconnected']) assert.equal(XRAY_CODE_LEVEL.get(code), 2, `${code} 必须是 Level 2`);
  for (const code of ['vertical-through-seam', 'cantilever-single-stud']) assert.equal(XRAY_CODE_LEVEL.get(code), 1, `${code} 必须是 Level 1`);
  // 与结构无关的 code 不得被涂成缺陷（门接口 / 步骤顺序 / 子组件…）
  const { xrayLevelOf } = loadGradeModule();
  for (const code of ['step-order', 'door-interface-undecided', 'sub-not-rigid', 'mech-evidence', 'color-unknown']) {
    assert.equal(xrayLevelOf(code), null, `${code} 不应进入 X-Ray 分级`);
  }
});

// ── ③ 真实浏览器：开关可逆、不留残留 ────────────────────────────────────────
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter((p) => p && fs.existsSync(p))[0];

test('P11 关闭 X-Ray 后材质/边线/警示框完全恢复（浏览器实测）', { skip: !CHROME && '缺少 Chrome/Edge' }, async () => {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.goto(pathToFileURL(path.join(ROOT, 'dist/viewer.html')).href);
    await page.waitForFunction(() => window.brickkit?.state?.model);
    // 审计是懒计算的（载入后由 requestIdleCallback 空闲补算，超时 2.5 s）：等它落地再断言徽标
    await page.waitForFunction(() => !!window.brickkit.state.auditReport, null, { timeout: 15000 });
    const auditMs = await page.evaluate(() => window.brickkit.state.xrayStat.ms);
    assert.ok(Number.isFinite(auditMs) && auditMs >= 0, '必须记录审计耗时（xrayStat.ms）');

    // 默认启动模型 60239 v3 必须零缺陷通过审计
    const initBadge = await page.evaluate(() => ({
      badge: document.querySelector('#xray-badge').textContent,
      level: document.querySelector('#xray-badge').dataset.level,
    }));
    assert.equal(initBadge.badge, '✓', '默认启动模型 60239 v3 审计必须零缺陷通过（✓）');
    assert.equal(initBadge.level, 'ok', '零缺陷时徽标级别为 ok');

    // 载入含结构/通缝缺陷的测试夹具验证 X-Ray 警示框与材质切换
    const fx = readJSON('examples/fixtures/cottage.pin-incomplete.brick.json');
    await page.evaluate((m) => window.brickkit.loadModel(m), fx);
    await page.waitForFunction(() => !!window.brickkit.state.auditReport && window.brickkit.state.auditModel === window.brickkit.state.model, null, { timeout: 15000 });

    const snapshot = () => page.evaluate(() => {
      const s = window.brickkit.state;
      return s.objs.map((o) => ({ id: o.p.id, mesh: o.mesh.material.uuid, edges: o.edges.material.uuid, vis: o.group.visible }));
    });

    const before = await snapshot();
    const info = await page.evaluate(() => ({ badge: document.querySelector('#xray-badge').textContent, hidden: document.querySelector('#xray-badge').hidden, level: document.querySelector('#xray-badge').dataset.level }));
    assert.equal(info.hidden, false, '徽标必须可见');
    // 夹具的 2 条 = collision-incomplete(L0) + vertical-through-seam(L1) → 最高 L1 → 橙 + 数字 2
    assert.equal(info.badge, '2', `徽标应显示条数 2，实际 ${info.badge}`);
    assert.equal(info.level, 'warn', `仅 L0/L1 时徽标应为 warn（橙），实际 ${info.level}`);

    // 打开：幽灵态 + 级别色边线 + 警示框可见
    const on = await page.evaluate(() => {
      document.querySelector('#opt-xray').click();
      const x = window.brickkit.getXray(), s = window.brickkit.state;
      return {
        on: s.xray, checked: document.querySelector('#opt-xray').checked, groupVisible: x.groupVisible, children: x.groupChildren,
        boxes: x.boxes.map((b) => ({ ids: b.ids, visible: b.visible, empty: !b.box })),
        ghosts: s.objs.filter((o) => o.mesh.material.opacity < 0.2).length,
        solids: s.objs.filter((o) => o.mesh.material.opacity >= 0.9).length,
        colored: s.objs.filter((o) => ['ff0055', 'ff2d20', 'ff9500', '7a8aa0'].includes(o.edges.material.color.getHexString())).length,
      };
    });
    assert.equal(info.hidden, false, '徽标必须可见');
    assert.equal(on.on, true);    assert.equal(on.checked, true);
    assert.equal(on.groupVisible, true, 'X-Ray 组必须可见');
    assert.ok(on.children > 0, '必须为接缝类问题生成警示框');
    for (const b of on.boxes) assert.ok(b.ids.length > 0 && b.visible && !b.empty, '警示框必须按零件姿态落到实框上');
    assert.ok(on.ghosts > 0, '无问题零件必须变成幽灵态');
    assert.ok(on.solids > 0, '有问题零件必须保持实心');
    assert.ok(on.colored > 0, '有问题零件的边线必须换成级别色');

    // 关闭：材质与边线对象必须逐一回到打开前的同一实例，警示框全部隐藏且不再进入渲染
    const off = await page.evaluate(() => {
      document.querySelector('#opt-xray').click();
      const x = window.brickkit.getXray(), s = window.brickkit.state;
      return {
        on: s.xray, groupVisible: x.groupVisible,
        ghosts: s.objs.filter((o) => o.mesh.material.opacity < 0.2).length,
        colored: s.objs.filter((o) => ['ff0055', 'ff2d20', 'ff9500', '7a8aa0'].includes(o.edges.material.color.getHexString())).length,
        boxesVisible: x.boxes.filter((b) => b.visible).length,
      };
    });
    const after = await snapshot();
    assert.equal(off.on, false);
    assert.equal(off.groupVisible, false, '关闭后 X-Ray 组必须整体不可见');
    assert.equal(off.ghosts, 0, '关闭后不得残留幽灵态材质');
    assert.equal(off.colored, 0, '关闭后不得残留级别色边线');
    assert.equal(off.boxesVisible, 0, '关闭后警示框必须全部隐藏');
    assert.deepEqual(after, before, '关闭后每个零件的材质/边线/可见性必须与打开前完全一致');

    // 更复杂的状态：X-Ray 开着时切到更早的步骤 + 拉爆炸滑杆再关掉。
    // 隐藏零件也必须落一次基础材质，否则幽灵态/级别色会残留在看不见的零件上。
    const complex = await page.evaluate(async () => {
      const s = window.brickkit.state;
      document.querySelector('#opt-xray').click();
      window.brickkit.goStep(2);
      document.querySelector('#explode').value = '60';
      document.querySelector('#explode').dispatchEvent(new Event('input'));
      await new Promise((r) => setTimeout(r, 500));
      const onBoxes = window.brickkit.getXray().boxes;
      document.querySelector('#opt-xray').click();
      await new Promise((r) => setTimeout(r, 300));
      const xrayColors = ['ff0055', 'ff2d20', 'ff9500', '7a8aa0'];
      return {
        step: s.stepIdx,
        boxesBuilt: onBoxes.length,
        hiddenGhost: s.objs.filter((o) => !o.group.visible && o.mesh.material.opacity < 0.2).length,
        hiddenColored: s.objs.filter((o) => !o.group.visible && xrayColors.includes(o.edges.material.color.getHexString())).length,
        visibleGhost: s.objs.filter((o) => o.group.visible && o.mesh.material.opacity < 0.2).length,
        groupChildren: window.brickkit.getXray().groupChildren,
      };
    });
    assert.equal(complex.step, 2, '应切到第 3 步');
    assert.ok(complex.boxesBuilt > 0, '第 3 步时警示框仍应建立（零件隐藏不代表审计结果消失）');
    assert.equal(complex.hiddenGhost, 0, '隐藏零件上不得残留幽灵态材质');
    assert.equal(complex.hiddenColored, 0, '隐藏零件上不得残留级别色边线');
    assert.equal(complex.visibleGhost, 0, '关闭后可见零件不得残留幽灵态材质');
    assert.equal(complex.groupChildren, 0, '关闭后警示框必须从场景里真正移除（不留空壳）');

    // URL 参数：?xray=1 与 #xray=1 都要自动勾选
    for (const suffix of ['?xray=1', '#xray=1']) {
      const p = await browser.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' });
      await p.goto(pathToFileURL(path.join(ROOT, 'dist/viewer.html')).href + suffix);
      await p.waitForFunction(() => window.brickkit?.state?.model);
      const r = await p.evaluate(() => ({ xray: window.brickkit.state.xray, checked: document.querySelector('#opt-xray').checked }));
      assert.equal(r.xray, true, `${suffix} 必须开启 X-Ray`);
      assert.equal(r.checked, true, `${suffix} 必须同步勾选复选框`);
      await p.close();
    }

    assert.deepEqual(errs, [], `页面不得抛错：${errs.join(' | ')}`);
  } finally { await browser.close(); }
});
