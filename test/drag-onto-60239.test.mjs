import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const PORT = 8134;
const ROOT = path.resolve('.');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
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

test('E2E: Drag part onto 60239 v3 model in live viewer without freeze and with responsive hover snapping', { skip: !chromeExe }, async () => {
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

    // 1. Load viewer with 60239
    await page.goto(`http://127.0.0.1:${PORT}/dist/viewer.html`);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && window.brickkit?.state?.objs?.length === 91,
    null, { timeout: 30000 });

    const initialParts = await page.evaluate(() => window.brickkit.state.objs.length);
    assert.equal(initialParts, 91, 'Initial 60239 model must have 91 parts');

    // 2. Add plate 3024 to tray
    await page.evaluate(() => {
      window.brickkit.workbench.tray.add({ partId: '3024', color: 15, count: 5 });
    });
    const trayCount = await page.evaluate(() => document.querySelectorAll('.wb-tray-card').length);
    assert.equal(trayCount, 1, 'Tray should have 1 card');

    // 3. Simulate dragging tray card over canvas and dropping
    const dragMetrics = await page.evaluate(async () => {
      const card = document.querySelector('.wb-tray-card');
      const cardRect = card.getBoundingClientRect();
      const stage = document.querySelector('#stage');
      const stageRect = stage.getBoundingClientRect();
      const targetX = stageRect.left + stageRect.width / 2;
      const targetY = stageRect.top + stageRect.height / 2;

      const dt = new DataTransfer();

      // Drag start
      card.dispatchEvent(new DragEvent('dragstart', {
        bubbles: true, cancelable: true, clientX: cardRect.left, clientY: cardRect.top, dataTransfer: dt,
      }));

      // Drag over stage
      //
      // 取 3 次最小值而不是单次计时：dragover 的同步射线/吸附计算首帧要吃 JIT 预热，
      // 且 headless Chromium 在机器有其它负载时单次可飙到 50ms 以上（实测空闲 2–4ms、
      // 并行跑测试时 50.5ms）。单次断言会把「宿主 CPU 争用」误判成「主线程被冻住」。
      // 真正的冻结是每次都不达标，最小值判定照样抓得住。
      let dragoverMs = Infinity;
      for (let i = 0; i < 3; i += 1) {
        const tOver0 = performance.now();
        stage.dispatchEvent(new DragEvent('dragover', {
          bubbles: true, cancelable: true, clientX: targetX, clientY: targetY, dataTransfer: dt,
        }));
        dragoverMs = Math.min(dragoverMs, performance.now() - tOver0);
      }

      // Drop on stage
      const tDrop0 = performance.now();
      stage.dispatchEvent(new DragEvent('drop', {
        bubbles: true, cancelable: true, clientX: targetX, clientY: targetY, dataTransfer: dt,
      }));
      const dropMs = performance.now() - tDrop0;

      return {
        dragoverMs,
        dropMs,
        stateAfterDrop: window.brickkit.workbench.placement.getState(),
      };
    });

    assert.ok(dragMetrics.dragoverMs < 50, `dragover must be fast, took ${dragMetrics.dragoverMs}ms`);
    assert.ok(dragMetrics.dropMs < 200, `drop must not freeze main thread, took ${dragMetrics.dropMs}ms`);
    assert.equal(dragMetrics.stateAfterDrop, 'placing-preview', 'Must be in placing-preview after drop');

    // 4. Wait for candidates to resolve
    await page.waitForFunction(() =>
      window.brickkit.workbench.placement.snapshot().candidates.length >= 8,
    null, { timeout: 5000 });

    const candsCount = await page.evaluate(() => window.brickkit.workbench.placement.snapshot().candidates.length);
    assert.ok(candsCount >= 8, `Expected at least 8 candidates, got ${candsCount}`);

    // 5. Test hover snapping: pointermove over candidate 0 vs candidate 4
    const hoverResult = await page.evaluate(async () => {
      const snap = window.brickkit.workbench.placement.snapshot();
      const cand0 = snap.candidates[0];
      const cand4 = snap.candidates[4];

      const p0 = window.brickkit.projectWorldToClient(cand0.at[0], cand0.at[1], cand0.at[2]);
      const p4 = window.brickkit.projectWorldToClient(cand4.at[0], cand4.at[1], cand4.at[2]);

      const canvas = document.querySelector('canvas#c');

      // Move over candidate 0
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: p0.x, clientY: p0.y }));
      const active0 = window.brickkit.workbench.placement.snapshot().activeIndex;

      // Measure frame responsiveness during rapid pointermove
      const tMove0 = performance.now();
      for (let i = 0; i < 10; i++) {
        canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: p0.x + i, clientY: p0.y + i }));
      }
      const move10Ms = performance.now() - tMove0;

      // Move over candidate 4
      canvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, clientX: p4.x, clientY: p4.y }));
      const active4 = window.brickkit.workbench.placement.snapshot().activeIndex;

      return {
        active0,
        active4,
        move10Ms,
        p4,
      };
    });

    assert.equal(hoverResult.active4, 4, 'Hovering over candidate 4 position must activate candidate 4');
    assert.ok(hoverResult.move10Ms < 100, `10 pointermoves took ${hoverResult.move10Ms}ms, expected responsive handling`);

    // 6. Click at candidate 4 to place it
    const clickResult = await page.evaluate(({ p4 }) => {
      const canvas = document.querySelector('canvas#c');
      const t0 = performance.now();
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: p4.x, clientY: p4.y }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: p4.x, clientY: p4.y }));
      const durationMs = performance.now() - t0;

      return {
        durationMs,
        finalState: window.brickkit.workbench.placement.getState(),
        totalParts: window.brickkit.workbench.document.modelSnapshot().parts.length,
        lastPart: window.brickkit.workbench.document.modelSnapshot().parts.at(-1),
      };
    }, { p4: hoverResult.p4 });

    assert.equal(clickResult.finalState, 'idle', 'State should return to idle after placement');
    assert.equal(clickResult.totalParts, 92, 'Model must now have 92 parts');
    assert.equal(clickResult.lastPart.part, '3024', 'Last placed part should be 3024');
    assert.deepEqual(clickResult.lastPart.at, [11, 3, 3], 'Placed at candidate 4 coordinates');

    // 7. Verify post-commit rendering and animation frame responsiveness
    const rAfTime = await page.evaluate(() => {
      return new Promise((resolve) => {
        const t0 = performance.now();
        requestAnimationFrame(() => resolve(performance.now() - t0));
      });
    });
    assert.ok(rAfTime < 50, `rAF after commit took ${rAfTime}ms, expected smooth frame`);

    // 8. Test drag cancellation (drag over stage, then cancel via dragend without drop)
    const cancelResult = await page.evaluate(async () => {
      const card = document.querySelector('.wb-tray-card');
      const cardRect = card.getBoundingClientRect();
      const stage = document.querySelector('#stage');
      const stageRect = stage.getBoundingClientRect();
      const targetX = stageRect.left + stageRect.width / 2;
      const targetY = stageRect.top + stageRect.height / 2;

      const dt = new DataTransfer();
      card.dispatchEvent(new DragEvent('dragstart', {
        bubbles: true, cancelable: true, clientX: cardRect.left, clientY: cardRect.top, dataTransfer: dt,
      }));
      stage.dispatchEvent(new DragEvent('dragover', {
        bubbles: true, cancelable: true, clientX: targetX, clientY: targetY, dataTransfer: dt,
      }));
      const stateDuringDrag = window.brickkit.workbench.placement.getState();

      // Cancel drag without dropping (dragend on card)
      card.dispatchEvent(new DragEvent('dragend', {
        bubbles: true, cancelable: true, clientX: cardRect.left, clientY: cardRect.top, dataTransfer: dt,
      }));
      const stateAfterCancel = window.brickkit.workbench.placement.getState();

      return { stateDuringDrag, stateAfterCancel };
    });

    assert.equal(cancelResult.stateDuringDrag, 'placing-preview', 'Dragover should activate placing-preview');
    assert.equal(cancelResult.stateAfterCancel, 'idle', 'Cancelling drag must return to idle state');

    assert.equal(pageErrors.length, 0, `Encountered page errors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
