import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const PORT = 8136;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.bin': 'application/octet-stream',
  '.gz': 'application/gzip',
};

function startServer(port) {
  const server = http.createServer((req, res) => {
    let urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/' || urlPath === '/index.html') urlPath = '/dist/viewer.html';
    const filePath = path.resolve(ROOT, urlPath.replace(/^\/+/, ''));
    if (!filePath.startsWith(ROOT)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, {
        'content-type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'content-length': st.size,
        'cache-control': 'no-store',
      });
      fs.createReadStream(filePath).pipe(res);
    });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

test('E2E: Workbench disconnect toolbar, return to tray, ground drop fallback, and detail camera preservation', { skip: !chromeExe }, async () => {
  const server = await startServer(PORT);
  const browser = await chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'],
  });

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // 1. 加载 60239 页面
    await page.goto(`http://127.0.0.1:${PORT}/dist/viewer.html`);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && window.brickkit?.state?.objs?.length === 91,
    null, { timeout: 30000 });

    // 2. 验证状态条视口优先的操作指引文本
    const hintText = await page.$eval('#sb-hint', (el) => el.textContent || '');
    assert.ok(
      hintText.includes('左键拖拽旋转视角 · 滚轮缩放 · 单击零件打开「断开连接 / 移动 / 旋转 / 拆回待选区」操作条'),
      `状态条指引文本应更新为视口优先，实际为: ${hintText}`
    );

    // 3. 点击一个零件，验证浮动操作条 .wb-inplace 显示「断开连接」与「拆回待选区」
    await page.evaluate(() => {
      // 选中 cone1 (路障顶锥)
      window.brickkit.selectPart('cone1');
    });
    await page.waitForTimeout(300);

    const inplaceButtons = await page.evaluate(() => {
      const bar = document.querySelector('.wb-inplace');
      if (!bar) return null;
      const btns = Array.from(bar.querySelectorAll('.wb-inplace-btn')).map((b) => ({
        act: b.dataset.act,
        text: b.textContent.trim(),
        title: b.title,
      }));
      return btns;
    });

    assert.ok(inplaceButtons, '浮动操作条 .wb-inplace 应可见');
    const disconnectBtn = inplaceButtons.find((b) => b.act === 'disconnect');
    const returnTrayBtn = inplaceButtons.find((b) => b.act === 'return-to-tray');
    assert.ok(disconnectBtn, '浮动操作条中应存在「断开连接」按钮');
    assert.ok(disconnectBtn.text.includes('断开连接'), '按钮文本应包含「断开连接」');
    assert.ok(returnTrayBtn, '浮动操作条中应存在「拆回待选区」按钮');
    assert.ok(returnTrayBtn.text.includes('拆回待选区'), '按钮文本应包含「拆回待选区」');

    // 4. 验证点击「断开连接」进入独立移动模式，且按钮状态高亮
    const activeBefore = await page.evaluate(() => {
      const btn = document.querySelector('.wb-inplace-btn[data-act="disconnect"]');
      return btn?.classList.contains('active');
    });
    assert.equal(activeBefore, false, '初始状态下断开连接按钮不应为 active');

    // 点击断开连接
    await page.click('.wb-inplace-btn[data-act="disconnect"]');
    await page.waitForTimeout(200);

    const activeAfter = await page.evaluate(() => {
      const btn = document.querySelector('.wb-inplace-btn[data-act="disconnect"]');
      return btn?.classList.contains('active');
    });
    assert.equal(activeAfter, true, '点击后断开连接按钮应获得 active 样式类');

    // 4.1 验证在断开连接模式下上移单件：成功移动且无只移动这件的虚假提示
    const yBefore = await page.evaluate(() => {
      const part = window.brickkit.workbench.document.modelSnapshot().parts.find((p) => p.id === 'cone1');
      return part.at[1];
    });

    await page.click('.wb-inplace-btn[data-act="up"]');
    await page.waitForTimeout(300);

    const yAfter = await page.evaluate(() => {
      const part = window.brickkit.workbench.document.modelSnapshot().parts.find((p) => p.id === 'cone1');
      return part.at[1];
    });
    assert.ok(Math.abs(yAfter - (yBefore + 1)) < 1e-4, `断开连接后上移应成功 (before: ${yBefore}, after: ${yAfter})`);

    // 5. 验证点击「拆回待选区」：零件从模型中移除，待选区数量 +1
    const countBefore = await page.evaluate(() => window.brickkit.state.objs.length);
    assert.equal(countBefore, 91);

    await page.click('.wb-inplace-btn[data-act="return-to-tray"]');
    await page.waitForTimeout(300);

    const countAfter = await page.evaluate(() => window.brickkit.state.objs.length);
    assert.equal(countAfter, 90, '拆回待选区后模型零件数应减少 1');

    const trayCards = await page.evaluate(() => {
      const cards = document.querySelectorAll('.wb-tray-card');
      return Array.from(cards).map((c) => ({
        title: c.getAttribute('title') || '',
        count: c.querySelector('.wb-tray-badge')?.textContent || '',
      }));
    });
    assert.ok(trayCards.length >= 1, '拆回的零件应进入待选托盘');

    // 6. 测试无空位或无底孔零件拖拽到画布直接落于工作台地面（保底不被卡死）
    const groundPlaced = await page.evaluate(() => {
      // 在托盘中加入底面无受体的件（如 2654），并落到地面
      const p = window.brickkit.workbench.placement.placeOnGround({ partId: '2654', color: 15 });
      return { ok: p.ok, part: p.part };
    });
    assert.equal(groundPlaced.ok, true, '无受体件调用 placeOnGround 应成功');
    assert.equal(groundPlaced.part.at[1], 0, '地面零件 y 坐标必须为 0');

    // 6.1 测试确认放置无受体件时自动落地于工作台地面
    const enterGroundPlaced = await page.evaluate(() => {
      const pm = window.brickkit.workbench.placement;
      pm.takePart({ partId: '2780', color: 0 });
      const candCount = pm.snapshot().candidates.length;
      const res = pm.commit();
      return { ok: res.ok, part: res.part, candCount };
    });
    assert.equal(enterGroundPlaced.candCount, 0, '2780 无底孔受体，候选数应为 0');
    assert.equal(enterGroundPlaced.ok, true, '无受体件 commit 应自动安全落地');
    assert.equal(enterGroundPlaced.part.at[1], 0, '地面零件 y 坐标必须为 0');

    // 7. 测试详情面板同一个 partId 刷新时保留相机视角
    const detailCameraPreserved = await page.evaluate(async () => {
      const dm = window.__BK_DETAIL_MOUNT__;
      if (!dm) return { hasDm: false };
      const el = document.createElement('div');
      el.style.cssText = 'width:200px;height:200px;';
      document.body.appendChild(el);
      const adapter = dm(el, '14769', { color: 15, view: { az: 40, el: 20 } });
      if (!adapter) return { hasAdapter: false };

      // 调整相机角度
      adapter.orbitBy(20, 15);
      await new Promise((r) => setTimeout(r, 60));
      const summary1 = adapter.debugSummary();

      // 原地刷新同一个 partId
      adapter.setPart('14769', 15);
      const summary2 = adapter.debugSummary();

      // 换成不同 partId
      adapter.setPart('3001', 0);
      const summary3 = adapter.debugSummary();

      adapter.dispose();
      el.remove();

      return {
        hasDm: true,
        hasAdapter: true,
        preserved: summary1.az === summary2.az && summary1.el === summary2.el,
        resetOnDifferent: summary3.az !== summary1.az,
      };
    });

    if (detailCameraPreserved.hasDm && detailCameraPreserved.hasAdapter) {
      assert.equal(detailCameraPreserved.preserved, true, '同件刷新必须保持相机轨道');
      assert.equal(detailCameraPreserved.resetOnDifferent, true, '不同件应重置相机');
    }

    assert.equal(pageErrors.length, 0, `页面运行中不应抛出未捕获错误: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
    server.close();
  }
});
