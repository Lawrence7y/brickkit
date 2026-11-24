// booklet 逐步零遮挡视角优选（任务 B）的单元测试：
//   ① 可见率纯函数 visibilityRatio = 新增件可见像素 / 新增件完整投影像素
//   ② 视角切换提示 rotationHint：差 0° 无提示，差 90/180/270 有对应文案，跨 360° 回绕正确
//   ③ under 步（snap.under / up=-y）的候选视角一律 el = -30，并带「翻转」标识
//   ④ 候选方位角就是用户规格的 [35, 125, 215, 305]、俯角 28（不许被改动）
//   ⑤ 页面级：booklet 真的把每步视角写进 DOM（data-az/data-el），提示文案只出现在切视角的页
//      ——需要 Chrome/Edge，缺浏览器时跳过（与 v1-booklet-parity.test.mjs 同口径）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  visibilityRatio, rotationHint, isUnderStep, stepViewCandidates, stepViewHint,
  STEP_AZ, STEP_EL, UNDER_EL, HYSTERESIS,
} from '../src/viewer/booklet.js';

test('可见率：两个合成 mask 的比值 = 交集 / 新增件面积', () => {
  // 100 px 的新增件完整投影，其中 37 px 露在已装件之外
  assert.equal(visibilityRatio(37, 100), 0.37);
  // 完全可见 = 1、完全被挡 = 0
  assert.equal(visibilityRatio(100, 100), 1);
  assert.equal(visibilityRatio(0, 100), 0);
  // 分母为 0（本步没有新增件）时返回 0，而不是 NaN/Infinity
  assert.equal(visibilityRatio(0, 0), 0);
  assert.equal(visibilityRatio(5, 0), 0);
  // 掩膜取整误差不得让比值 > 1（说明书分数是百分比，>1 无意义）
  assert.equal(visibilityRatio(101, 100), 1);
});

test('视角切换提示：差 0° 无提示，90/180/270 分别给出 ↻ 90° / ↻ 180° / ↻ 270°', () => {
  assert.equal(rotationHint(35, 35), null);
  assert.equal(rotationHint(35, 125), '↻ 90°');
  assert.equal(rotationHint(35, 215), '↻ 180°');
  assert.equal(rotationHint(35, 305), '↻ 270°');
  // 跨 360° 回绕：305 → 35 是 +90（不是 -270）
  assert.equal(rotationHint(305, 35), '↻ 90°');
  assert.equal(rotationHint(215, 35), '↻ 180°');
  assert.equal(rotationHint(125, 35), '↻ 270°');
  // 非 90 倍数的差按四舍五入到最近的 90°
  assert.equal(rotationHint(30, 120), '↻ 90°');
  assert.equal(rotationHint(30, 50), null, '差 20° 应按最近 90° 取整成 0 → 不提示');
  // 无效输入不抛错
  assert.equal(rotationHint(undefined, 90), null);
});

test('stepViewHint：首步无参照不提示；同视角不提示；方位角变化才提示', () => {
  assert.equal(stepViewHint(null, { az: 35, el: 28 }), null, '首步没有上一页视角，不该凭空提示');
  assert.equal(stepViewHint({ az: 35, el: 28 }, { az: 35, el: 28 }), null);
  assert.equal(stepViewHint({ az: 35, el: 28 }, { az: 125, el: 28 }), '↻ 90°');
  assert.equal(stepViewHint({ az: 35, el: 28 }, { az: 35, el: -30 }), null, '只有俯仰变化（切仰视）时由「翻转提示」负责，不算旋转');
});

test('under 判定：snap.under === true 或全部 up === -y 才算反扣步', () => {
  assert.equal(isUnderStep([{ up: '+y', snap: { under: true } }]), true);
  assert.equal(isUnderStep([{ up: '-y' }, { up: '-y' }]), true);
  // 混了朝上的件就不算「全部朝下」
  assert.equal(isUnderStep([{ up: '-y' }, { up: '+y' }]), false);
  assert.equal(isUnderStep([{ up: '+y' }, { up: '+z' }]), false);
  assert.equal(isUnderStep([]), false, '空步骤不该判定为仰视');
  // 只要有一件反扣，整步就切仰视（这一件正是需要从下面看的那件）
  assert.equal(isUnderStep([{ up: '+y' }, { up: '+y', snap: { under: true } }]), true);
});

test('候选视角：方位角 [35,125,215,305] / 俯角 28 是用户规格；under 步改 el = -30', () => {
  assert.deepEqual(STEP_AZ, [35, 125, 215, 305]);
  assert.equal(STEP_EL, 28);
  assert.equal(UNDER_EL, -30);
  assert.ok(HYSTERESIS > 0 && HYSTERESIS < 0.1, '滞回阈值应在 (0, 0.1)');
  const normal = stepViewCandidates(false);
  assert.equal(normal.length, 4);
  assert.deepEqual(normal.map((v) => v.az), STEP_AZ);
  assert.ok(normal.every((v) => v.el === 28));
  const under = stepViewCandidates(true);
  assert.deepEqual(under.map((v) => v.az), STEP_AZ);
  assert.ok(under.every((v) => v.el === -30), 'under 步的每个候选视角都必须是仰视 -30');
});

// ------------------------------------------------------------------ 页面级（需浏览器）
const chrome = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find((f) => fs.existsSync(f));

test('浏览器：每步视角写进 DOM，切视角的页有 ↻ 提示、反扣步 el=-30 且带翻转标识', { skip: !chrome && '缺少 Chrome/Edge' }, async () => {
  const { chromium } = await import('playwright');
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const viewer = fs.readFileSync(path.join(ROOT, 'dist/viewer.html'), 'utf8');
  // 自造一个含底面反扣步的小模型：booklet 的 under 分支才有真实页面可看
  const model = {
    format: 'brickbuild', version: '0.2',
    meta: { name: 'booklet 相机测试', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      // 底面反扣：at[1] = -1、snap.under = true（builder.addUnder 的产物）
      { id: 'p3', part: '3020', color: 15, at: [0, -1, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'p1', stud: 0, receptor: 0, under: true } },
      { id: 'p4', part: '3003', color: 15, at: [4, 0, 0], rot: 0, up: '+y', snot: 0, step: 4 },
    ],
    steps: [
      { n: 1, title: '底板' }, { n: 2, title: '第二层' },
      { n: 3, title: '底面反扣板' }, { n: 4, title: '侧面散件' },
    ],
  };
  const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-booklet-cam-')), 'v.html');
  fs.writeFileSync(tmp, viewer.replace('<!--MODEL-->', () => `<script>window.__BRICK_MODEL__=${JSON.stringify(model).replace(/</g, '\\u003c')}</script><script>window.__GEOM_PARAM__=true</script>`));
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(pathToFileURL(tmp).href + '#view=book');
    await page.waitForFunction(() => window.__bookReady === true, null, { timeout: 180000 });
    const rows = await page.evaluate(() => [...document.querySelectorAll('#pages .page.step')].map((el) => ({
      az: Number(el.dataset.az), el: Number(el.dataset.el),
      under: el.classList.contains('is-under'),
      turn: el.querySelector('.p-view-turn')?.textContent || null,
      flip: el.querySelector('.p-view-flip')?.textContent || null,
      img: el.querySelector('.p-img img')?.naturalWidth || 0,
      thumbs: el.querySelectorAll('.callout img').length,
    })));
    assert.equal(rows.length, 4, '四步应有四张步骤页');
    for (const r of rows) {
      assert.ok(STEP_AZ.includes(r.az), `每页方位角必须是候选值之一：${r.az}`);
      assert.ok([STEP_EL, UNDER_EL].includes(r.el), `每页俯角必须是 28 或 -30：${r.el}`);
      assert.ok(r.img > 0, '步骤主图不能是空图');
      assert.ok(r.thumbs > 0, '每步必须有零件 callout');
    }
    // 反扣步：仰视 + 翻转标识
    const underRow = rows[2];
    assert.equal(underRow.el, UNDER_EL, '底面反扣步必须切仰视 el=-30');
    assert.equal(underRow.under, true);
    assert.match(underRow.flip || '', /仰视/);
    // 首步无参照不提示；切视角的页有 ↻ 提示，且文案与 az 差一致
    assert.equal(rows[0].turn, null, '第 1 步没有上一页视角，不该有旋转提示');
    let switches = 0;
    for (let i = 1; i < rows.length; i++) {
      const expect = rotationHint(rows[i - 1].az, rows[i].az);
      assert.equal(rows[i].turn, expect, `第 ${i + 1} 页旋转提示应与 az 差一致`);
      if (expect) switches++;
    }
    assert.ok(switches >= 1, '这份样件应当至少发生一次视角切换（否则测不到提示）');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
