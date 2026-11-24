// P0-1 视图器导入守卫：结构不合法的模型不得替换当前场景。
//
// 背景：`readFile` 旧实现只 catch JSON.parse，于是「JSON 语法合法、内容非法」的文件
// （未知零件 / at 缺一项 / 重复 id / NaN 坐标）会直接把当前模型替换成残缺模型，
// 用户没有回退路径。修复方案是「解析 → 全部实例结构检查 → 临时状态准备 → 一次性替换」。
//
// 分工：
//   ① 本文件前半段测纯函数 modelLoadProblem（Node 侧，直接 import viewer/geom.js）；
//   ② 后半段用 playwright 在真实 dist 页面上跑文件选择器，验证「当前模型原样保留」。
//
// 注意：未知零件不属于「不可加载」——它会跳过该件并在校验面板列出，这是既有兼容策略。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { modelLoadProblem } from '../src/viewer/geom.js';

const mk = (parts, extra = {}) => ({ format: 'brickbuild', version: '0.2', parts, ...extra });
const P = (id, over = {}) => ({ id, part: '3001', color: 4, at: [0, 0, 0], step: 1, ...over });

// ── ① 纯函数：可加载 ────────────────────────────────────────────────────────
test('P0-1 可加载：最小合法模型、未知零件、物理错误模型都允许载入', () => {
  assert.equal(modelLoadProblem(mk([P('a')])).ok, true);
  // 未知零件不在「不可加载」范畴：载入时跳过该件，由校验面板给出 part-unknown
  assert.equal(modelLoadProblem(mk([P('a', { part: 'NOT_A_PART' })])).ok, true);
  // 物理错误（重叠/悬空）同理：数据可加载，交给 validate 展示
  assert.equal(modelLoadProblem(mk([P('a'), P('b', { at: [0, 0, 0] })])).ok, true);
  assert.equal(modelLoadProblem(mk([P('a'), P('b', { at: [30, 3, 30] })])).ok, true);
});

// ── ① 纯函数：不可加载 ──────────────────────────────────────────────────────
test('P0-1 不可加载：结构缺陷被逐类拒绝，且给出定位与错误码', () => {
  const bad = [
    [null, 'model-shape'],
    [[], 'model-shape'],
    [{ parts: [P('a')] }, 'model-format'],
    [{ format: 'brickbuild' }, 'model-parts'],
    [mk([]), 'model-parts-empty'],
    [mk([{ ...P('a'), id: undefined }]), 'part-id'],
    [mk([P('a'), P('a')]), 'part-id-duplicate'],
    [mk([{ ...P('a'), part: undefined }]), 'part-missing'],
    [mk([{ ...P('a'), color: 1.5 }]), 'part-color'],
    [mk([{ ...P('a'), color: -1 }]), 'part-color'],
    [mk([{ ...P('a'), at: [0, 0] }]), 'part-at'],
    [mk([{ ...P('a'), at: [0, NaN, 0] }]), 'part-at'],
    [mk([{ ...P('a'), at: [0, Infinity, 0] }]), 'part-at'],
    [mk([{ ...P('a'), at: '0,0,0' }]), 'part-at'],
    [mk([{ ...P('a'), rot: 45 }]), 'part-rot'],
    [mk([{ ...P('a'), up: '+q' }]), 'part-up'],
    [mk([{ ...P('a'), step: 'x' }]), 'part-number'],
    [mk([{ ...P('a'), confidence: NaN }]), 'part-number'],
  ];
  for (const [model, code] of bad) {
    const r = modelLoadProblem(model);
    assert.equal(r.ok, false, `应拒绝：${code}`);
    assert.equal(r.code, code, `错误码应为 ${code}，实际 ${r.code}`);
    assert.ok(r.message && r.message.length > 0, '必须带可读原因');
  }
});

test('P0-1 混合输入：合法件与损坏件同时存在时整体拒绝（不得部分替换）', () => {
  const mixed = [
    [P('ok1'), P('bad', { at: [2, 0] })],
    [P('ok1'), P('bad', { at: [2, NaN, 0] })],
    [P('ok1'), P('ok2'), P('bad', { part: undefined })],
    [P('ok1'), P('ok2'), P('ok2')],
  ];
  for (const parts of mixed) {
    const r = modelLoadProblem(mk(parts));
    assert.equal(r.ok, false, `混合输入必须整体拒绝：${JSON.stringify(parts)}`);
    assert.ok(Array.isArray(r.partIds) && r.partIds.length > 0, '必须点名出问题的实例');
  }
});

// ── ② 浏览器端到端：拒绝后当前模型与场景原样保留 ────────────────────────────
const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

test('P0-1 浏览器：非法文件不替换当前模型，合法文件正常替换', { skip: !CHROME && '本机没有可用的 Chromium/Chrome' }, async () => {
  const { chromium } = await import('playwright');
  const dist = path.resolve('dist/viewer.html');
  assert.ok(fs.existsSync(dist), 'dist/viewer.html 不存在：先运行 node build.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-guard-'));
  const write = (name, content) => { const p = path.join(tmp, name); fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content)); return p; };
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    await page.goto(pathToFileURL(dist).href, { waitUntil: 'load' });
    await page.waitForFunction(() => document.body.dataset.boot === 'ready' && window.brickkit?.state?.model, null, { timeout: 60000 });

    const snapshot = () => page.evaluate(() => ({
      parts: window.brickkit.state.model.parts.length,
      name: window.brickkit.state.model.meta?.name,
      objs: window.brickkit.state.objs.length,
      steps: window.brickkit.state.steps.length,
    }));
    const before = await snapshot();
    assert.ok(before.parts > 0 && before.objs > 0, '起始模型应已加载');

    const toastText = async () => page.evaluate(() => ({ text: document.querySelector('#toast')?.textContent || '', bad: document.querySelector('#toast')?.className || '' }));

    // ① 语法错误
    await page.setInputFiles('#file', write('syntax.json', '{ "format": "brickbuild", "parts": ['));
    await page.waitForTimeout(800);
    assert.deepEqual(await snapshot(), before, '语法错误后当前模型必须原样保留');
    assert.match((await toastText()).text, /无法导入|JSON格式错误/);

    // ② 结构非法（未知零件 + 损坏件混合）
    await page.setInputFiles('#file', write('mixed.brick.json', mk([P('ok', { part: '3001' }), P('bad', { at: [2, 0] })])));
    await page.waitForTimeout(800);
    assert.deepEqual(await snapshot(), before, '混合输入必须整体拒绝，不得部分替换');
    const t2 = await toastText();
    assert.match(t2.text, /无法导入|未打开/, '必须明确告知未打开');
    assert.match(t2.bad, /bad/, '提示应为错误样式');

    // ③ 空 parts
    await page.setInputFiles('#file', write('empty.brick.json', mk([])));
    await page.waitForTimeout(800);
    assert.deepEqual(await snapshot(), before, '空模型不得替换当前模型');

    // ④ 重复 id
    await page.setInputFiles('#file', write('dup.brick.json', mk([P('x'), P('x', { at: [2, 0, 0] })])));
    await page.waitForTimeout(800);
    assert.deepEqual(await snapshot(), before, '重复 id 不得替换当前模型');

    // ⑤ 合法模型：正常替换
    await page.setInputFiles('#file', write('ok.brick.json', mk([P('only', { part: '3001', color: 4 })])));
    await page.waitForTimeout(1200);
    const after = await snapshot();
    assert.equal(after.parts, 1, '合法模型应正常替换');
    assert.match((await toastText()).text, /已打开/);
    assert.equal(after.objs, 1, '场景对象数应与模型一致');

    assert.deepEqual(errs, [], '整个过程不应有未捕获异常');
    await page.close();
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
