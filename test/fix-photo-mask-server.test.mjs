import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { build as esbuild } from 'esbuild';
import { chromium } from 'playwright';

import { createSessionServer } from '../src/core/session-server.js';
import {
  encodeBinaryPngBuffer,
  rehydratePhotoMask,
  createMaskEditorController,
  resampleBinaryMaskNN,
} from '../src/viewer/photo-workbench.js';

const tmpDirs = [];
function makeTmpDir(prefix = 'bk-fix-photo-mask-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup failures */
    }
  }
});

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p)) || (() => {
  try {
    const bundled = chromium.executablePath();
    return bundled && fs.existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
})();

const quietLog = { log() {}, warn() {}, error() {} };

async function buildTestBundle(outDir) {
  const entry = path.join(outDir, 'harness-entry.js');
  const workbenchPath = path.resolve('src/viewer/photo-workbench.js');
  const uiPath = path.resolve('src/viewer/photo-ui.js');
  fs.writeFileSync(entry, `
    import * as workbench from ${JSON.stringify(workbenchPath)};
    import { createPhotoWorkbench } from ${JSON.stringify(uiPath)};
    window.__photoWorkbench = workbench;
    window.__createPhotoWorkbench = createPhotoWorkbench;
  `, 'utf8');

  const res = await esbuild({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    absWorkingDir: process.cwd(),
    nodePaths: [path.resolve('node_modules')],
    logLevel: 'silent',
  });
  return res.outputFiles[0].text;
}

function makeBinaryMask(w, h, pred) {
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (pred(x, y, w, h)) mask[y * w + x] = 1;
    }
  }
  return mask;
}

// ---------------------------------------------------------------------------
// 1. V01: 掩膜更新校验失败时不删除旧已审核掩膜与索引，原子替换仅在校验通过后发生
// ---------------------------------------------------------------------------
test('V01: session-server mask upload failure preserves prior reviewed mask and leaves no temp files', async () => {
  const root = makeTmpDir('bk-v01-');
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist', 'viewer.html'), '<!doctype html><title>test</title>');

  const app = createSessionServer({
    root,
    sessionId: 'v01-test',
    pollIntervalMs: 0,
    log: quietLog,
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  try {
    // 上传 8x8 测试照片
    const photoPng = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 200, g: 120, b: 60 } },
    }).png().toBuffer();

    const upRes = await fetch(`${baseUrl}/api/photos?name=front.png`, {
      method: 'POST',
      body: photoPng,
    });
    assert.ok(upRes.status === 200 || upRes.status === 201, `expected 200/201, got ${upRes.status}`);

    // 1) 上传第 1 份有效二值 PNG 掩膜
    const mask1 = makeBinaryMask(8, 8, (x, y) => x >= 2 && x < 6 && y >= 2 && y < 6);
    const mask1Png = Buffer.from(encodeBinaryPngBuffer(mask1, 8, 8));
    const r1 = await fetch(`${baseUrl}/api/photos/front.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pngBase64: mask1Png.toString('base64'), method: 'manual-brush' }),
    });
    assert.equal(r1.status, 201);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);

    const getBefore = await fetch(`${baseUrl}/masks/front.mask.png`);
    assert.equal(getBefore.status, 200);
    const beforeBytes = Buffer.from(await getBefore.arrayBuffer());
    assert.deepEqual(beforeBytes, mask1Png);

    // 2a) 上传非 PNG 字节：必须 400 拒绝，且不能破坏旧掩膜与 index.json
    const rBadPng = await fetch(`${baseUrl}/api/photos/front.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pngBase64: Buffer.from('not-a-valid-png').toString('base64') }),
    });
    assert.equal(rBadPng.status, 400);
    const jBadPng = await rBadPng.json();
    assert.equal(jBadPng.ok, false);
    assert.equal(jBadPng.code, 'mask-not-png');

    // 2b) 上传含灰度像素的伪装 PNG：同样 400 拒绝
    const greyRaw = Buffer.alloc(8 * 8 * 3, 128);
    greyRaw[0] = 255; greyRaw[1] = 255; greyRaw[2] = 255;
    const greyPng = await sharp(greyRaw, { raw: { width: 8, height: 8, channels: 3 } }).png().toBuffer();
    const rBadGrey = await fetch(`${baseUrl}/api/photos/front.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pngBase64: greyPng.toString('base64') }),
    });
    assert.equal(rBadGrey.status, 400);
    const jBadGrey = await rBadGrey.json();
    assert.equal(jBadGrey.ok, false);

    // 验证旧已审核掩膜字节、GET 路由、index.json 与无临时文件残留
    const getAfter = await fetch(`${baseUrl}/masks/front.mask.png`);
    assert.equal(getAfter.status, 200);
    const afterBytes = Buffer.from(await getAfter.arrayBuffer());
    assert.deepEqual(afterBytes, beforeBytes, '无效掩膜替换失败后，原有已审核掩膜必须毫发无损');

    const masksDir = path.join(app.store.paths.sessionDir, 'masks');
    const dirEntries = fs.readdirSync(masksDir);
    assert.equal(dirEntries.some((f) => f.includes('.tmp.')), false, `不应残留临时文件: ${dirEntries.join(',')}`);
    const indexJson = JSON.parse(fs.readFileSync(path.join(masksDir, 'index.json'), 'utf8'));
    assert.equal(indexJson.masks['front.png'].sha256, j1.sha256);
    assert.equal(indexJson.masks['front.png'].reviewed, true);

    // 3) 再次上传另一份有效掩膜应成功原子替换
    const mask2 = makeBinaryMask(8, 8, (x, y) => x >= 1 && x < 7 && y >= 3 && y < 5);
    const mask2Png = Buffer.from(encodeBinaryPngBuffer(mask2, 8, 8));
    const r2 = await fetch(`${baseUrl}/api/photos/front.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pngBase64: mask2Png.toString('base64'), method: 'manual-brush' }),
    });
    assert.equal(r2.status, 201);
    const j2 = await r2.json();
    assert.equal(j2.ok, true);
    assert.notEqual(j2.sha256, j1.sha256);

    const getFinal = await fetch(`${baseUrl}/masks/front.mask.png`);
    assert.equal(getFinal.status, 200);
    assert.deepEqual(Buffer.from(await getFinal.arrayBuffer()), mask2Png);
    assert.equal(fs.readdirSync(masksDir).some((f) => f.includes('.tmp.')), false);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------------------
// 2. V03 + V04 纯控制层/逻辑层测试
// ---------------------------------------------------------------------------
test('V03: confirmAndSync distinguishes HTTP errors from success without false reviewed=true', async () => {
  const photo = {
    id: 'p1',
    file: 'p1.png',
    width: 4,
    height: 4,
    maskData: makeBinaryMask(4, 4, (x, y) => x < 2 && y < 2),
  };

  let savedCalls = 0;
  let failedCalls = 0;
  const ctrl = createMaskEditorController({
    getPhoto: () => photo,
    onMaskSaved: () => { savedCalls++; },
    onMaskSyncFailed: () => { failedCalls++; },
  });

  // HTTP 500 失败
  const r500 = await ctrl.confirmAndSync(photo, {
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({ ok: false, error: 'disk-error' }),
    }),
  });
  assert.equal(r500.ok, false);
  assert.equal(r500.pendingSync, true);
  assert.equal(photo.maskReviewed, false);
  assert.equal(photo.degraded, true);
  assert.equal(photo._maskPendingSync, true);
  assert.equal(photo.foregroundMask.reviewed, false);
  assert.equal(savedCalls, 0);
  assert.equal(failedCalls, 1);

  // HTTP 200 但 payload ok:false 也必须拒绝
  const rBadJson = await ctrl.confirmAndSync(photo, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: false, error: 'rejected' }),
    }),
  });
  assert.equal(rBadJson.ok, false);
  assert.equal(photo.maskReviewed, false);
  assert.equal(savedCalls, 0);
  assert.equal(failedCalls, 2);

  // 网络异常
  const rNet = await ctrl.confirmAndSync(photo, {
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(rNet.ok, false);
  assert.equal(rNet.pendingSync, true);
  assert.equal(photo.maskReviewed, false);
  assert.equal(savedCalls, 0);
  assert.equal(failedCalls, 3);

  // 真正 HTTP 201 + ok:true 才允许标记 reviewed=true 与同步完成
  const rOk = await ctrl.confirmAndSync(photo, {
    fetchImpl: async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        ok: true,
        maskFile: 'masks/p1.mask.png',
        sha256: 'a'.repeat(64),
        photoSha256: 'b'.repeat(64),
        reviewed: true,
        method: 'manual-brush',
      }),
    }),
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.synced, true);
  assert.equal(photo.maskReviewed, true);
  assert.equal(photo.degraded, false);
  assert.equal(photo._maskPendingSync, false);
  assert.equal(photo.foregroundMask.reviewed, true);
  assert.equal(savedCalls, 1);
});

test('V04: rehydratePhotoMask deduplicates in-flight fetches and ignores stale responses after local edits', async () => {
  const savedMask = makeBinaryMask(4, 4, (x) => x < 2);
  const savedPng = encodeBinaryPngBuffer(savedMask, 4, 4);

  // 场景 A：并发去重
  const photoA = { id: 'a', file: 'a.png', width: 4, height: 4, maskFile: 'masks/a.mask.png' };
  let fetchCount = 0;
  let releaseFetch;
  const barrier = new Promise((r) => { releaseFetch = r; });
  const mockFetch = async () => {
    fetchCount++;
    await barrier;
    return { ok: true, arrayBuffer: async () => savedPng.buffer.slice(savedPng.byteOffset, savedPng.byteOffset + savedPng.byteLength) };
  };
  const p1 = rehydratePhotoMask(photoA, { fetchImpl: mockFetch });
  const p2 = rehydratePhotoMask(photoA, { fetchImpl: mockFetch });
  releaseFetch();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(fetchCount, 1, '同一照片的并发回水请求应去重为 1 次 fetch');
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);

  // 场景 B：请求在途时用户初始化/编辑掩膜，慢响应回包不得覆盖当前编辑
  const photoB = { id: 'b', file: 'b.png', width: 4, height: 4, maskFile: 'masks/b.mask.png', subject: [0.5, 0.5, 0.5, 0.5] };
  let releaseSlow;
  const slowGate = new Promise((r) => { releaseSlow = r; });
  const inflight = rehydratePhotoMask(photoB, {
    url: '/masks/b.mask.png',
    fetchImpl: async () => {
      await slowGate;
      return { ok: true, arrayBuffer: async () => savedPng.buffer.slice(savedPng.byteOffset, savedPng.byteOffset + savedPng.byteLength) };
    },
  });

  // 模拟用户在回水过程中手动编辑掩膜
  const edited = makeBinaryMask(4, 4, (x, y) => x >= 2 && y >= 2);
  const ctrl = createMaskEditorController({ getPhoto: () => photoB });
  ctrl.initFromSubject(photoB);
  photoB.maskData = new Uint8Array(edited);
  const editedCopy = new Uint8Array(photoB.maskData);

  releaseSlow();
  const staleRes = await inflight;
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.stale, true);
  assert.equal(photoB.maskReviewed, false);
  assert.deepEqual([...photoB.maskData], [...editedCopy], '用户本地编辑的掩膜不得被陈旧异步回水覆盖');
});

// ---------------------------------------------------------------------------
// 3. 浏览器集成回归测试 (Playwright): V02, V03/F7, V08, V12, P2 #4 Overlay & A11y
// ---------------------------------------------------------------------------
test('Browser regression: V02 XSS blocked, V03 error UI + file:// no fetch, V08 Ctrl+Z scoping, V12 manual mask compare, P2#4 overlay teardown & aria-label',
  { skip: !chromeExe && '缺少可用的 Chrome/Edge' },
  async () => {
    const outDir = makeTmpDir('bk-browser-fix-');
    const bundleCode = await buildTestBundle(outDir);

    const buildTestHtml = ({ withBundleTag = true } = {}) => `<!doctype html>
<html>
<head><meta charset="utf-8"><title>BrickKit Photo Mask Fix Harness</title><script>window.brickkit = {};</script></head>
<body data-mode="build" data-view="workbench" data-ui="v3">
  <div id="stage" style="position:relative;width:400px;height:300px;">
    <canvas id="c" width="400" height="300"></canvas>
    <div id="photo-overlay" hidden style="position:absolute;inset:0;">
      <canvas id="photo-canvas" width="400" height="300"></canvas>
      <div id="subject-box" hidden style="position:absolute;"></div>
      <div id="wipe-line" hidden></div>
    </div>
  </div>
  <div id="view3d">
    <aside id="panel">
      <section id="photo-sec">
        <span id="photo-count">0 张</span>
        <input type="file" id="photo-files" multiple hidden>
        <input type="checkbox" id="opt-ortho">
        <div id="photo-workbench-body" hidden>
          <ul id="photo-list"></ul>
          <div id="active-photo-panel" hidden>
            <input type="range" id="photo-azimuth" min="0" max="359" value="0">
            <span id="val-azimuth">0°</span>
            <input type="range" id="photo-elevation" min="-90" max="90" value="0">
            <span id="val-elevation">0°</span>
            <button id="btn-auto-subject" type="button">自动提议</button>
            <p id="subject-info"></p>
            <button data-pmode="blend" aria-pressed="true"></button>
            <button data-pmode="wipe" aria-pressed="false"></button>
            <button data-pmode="diff" aria-pressed="false"></button>
            <div id="ctrl-blend"><input type="range" id="photo-opacity" min="0" max="100" value="50"><span id="val-opacity">50%</span></div>
            <div id="ctrl-wipe" hidden><input type="range" id="photo-wipe" min="0" max="100" value="50"><span id="val-wipe">50%</span></div>
            <div id="ctrl-diff" hidden></div>
            <button id="btn-photo-score" type="button">重新计算</button>
            <div id="photo-metrics"></div>
            <div id="photo-hints"></div>
          </div>
        </div>
      </section>
    </aside>
  </div>
  <input id="outside-text-input" type="text" value="abc">
  ${withBundleTag ? `<script src="./harness-bundle.js"></script>` : ''}
</body>
</html>`;

    const fileHtmlPath = path.join(outDir, 'offline-file-test.html');
    fs.writeFileSync(path.join(outDir, 'harness-bundle.js'), bundleCode, 'utf8');
    fs.writeFileSync(fileHtmlPath, buildTestHtml({ withBundleTag: true }), 'utf8');

    // 造一张左右可清晰区分的测试图：左侧纯红矩形前景，白色背景
    const testPhotoBuf = await sharp(
      Buffer.from(`
        <svg width="160" height="120" xmlns="http://www.w3.org/2000/svg">
          <rect width="160" height="120" fill="#ffffff"/>
          <rect x="8" y="20" width="48" height="80" fill="#e03030"/>
        </svg>
      `)
    ).png().toBuffer();
    const testPhotoDataUrl = `data:image/png;base64,${testPhotoBuf.toString('base64')}`;

    const browser = await chromium.launch({
      executablePath: chromeExe,
      headless: true,
    });

    try {
      // ── Part A: file:// 离线模式验证 (F7) ──────────────────────────────────
      const filePage = await browser.newPage();
      const fileConsoleErrors = [];
      filePage.on('console', (msg) => {
        if (msg.type() === 'error') fileConsoleErrors.push(msg.text());
      });
      await filePage.goto(pathToFileURL(fileHtmlPath).href, { waitUntil: 'load' });
      const f7Result = await filePage.evaluate(async (imgDataUrl) => {
        let fetchCalled = 0;
        window.fetch = async () => { fetchCalled++; return { ok: false, status: 500 }; };
        window.__f7Photo = {
          id: 'offline_1',
          file: 'offline_1.png',
          width: 160,
          height: 120,
          dataUrl: imgDataUrl,
          subject: [0.1, 0.1, 0.5, 0.5],
          maskData: new Uint8Array(160 * 120).map((_, i) => (i % 160 < 80 ? 1 : 0)),
        };
        Object.assign(window.brickkit, {
          getActivePhoto: () => window.__f7Photo,
          photoState: { photoDisplayRect: { x: 0, y: 0, w: 160, h: 120 } },
        });
        const ctrl = window.brickkit.maskEditor || window.__photoWorkbench.initMaskEditor();
        const res = await ctrl.confirmAndSync();
        const badge = document.querySelector('#mask-status-badge');
        const msg = document.querySelector('#mask-editor-msg');
        return {
          fetchCalled,
          resOk: res.ok,
          localOnly: res.localOnly,
          reviewed: window.__f7Photo.maskReviewed,
          badgeText: badge?.textContent,
          msgText: msg?.textContent,
        };
      }, testPhotoDataUrl);

      assert.equal(f7Result.fetchCalled, 0, 'file:// 场景不得触发任何 /api fetch 请求');
      assert.deepEqual(fileConsoleErrors, [], `file:// 场景不应产生 console CORS 错误: ${fileConsoleErrors.join('; ')}`);
      assert.equal(f7Result.resOk, true);
      assert.equal(f7Result.localOnly, true);
      assert.equal(f7Result.reviewed, true);

      // ── Part B: HTTP 页面集成测试 (V02, V03, V08, V12, P2 #4 Overlay, A11y) ──
      const page = await browser.newPage();
      await page.setContent(buildTestHtml({ withBundleTag: false }));
      await page.addScriptTag({ content: bundleCode });

      const result = await page.evaluate(async (imgDataUrl) => {
        const modelCanvas = document.querySelector('#c');
        const mCtx = modelCanvas.getContext('2d');
        // 仅在右侧绘制非透明 3D 模型轮廓，刻意与图片左侧红色块错开，以验证 V12 手动掩膜生效
        mCtx.clearRect(0, 0, 400, 300);
        mCtx.fillStyle = '#0071e3';
        mCtx.fillRect(240, 50, 120, 200);

        const stubCtx = {
          $: (s) => document.querySelector(s),
          els: { stage: document.querySelector('#stage') },
          modelScene: { S: { model: { meta: { name: 'fix-test' } } }, contextFit: () => ({ box: {} }) },
          _corner: { set: () => ({ applyMatrix4: () => {} }) },
          canvas: modelCanvas,
          controls: { object: null },
          perspCam: { aspect: 1, updateProjectionMatrix: () => {} },
          camera: {},
          SHOT: false,
          renderer: { render: () => {} },
          scene: {},
          requestRender: () => {},
          esc: (v) => String(v ?? ''),
          paintRange: () => {},
          setView: () => {},
          gotoDisplay3d: () => {
            document.body.dataset.view = 'display';
            document.body.dataset.mode = 'display';
          },
          notify: () => {},
          download: () => {},
        };

        const wb = window.__createPhotoWorkbench(stubCtx);
        Object.assign(window.brickkit, {
          photoState: wb.PW,
          getActivePhoto: wb.getActivePhoto,
          compareActivePhoto: wb.compareActivePhoto,
          rehydratePhotoMask: window.__photoWorkbench.rehydratePhotoMask,
        });
        wb.wirePhotoWorkbench();
        const ctrl = window.brickkit.maskEditor || window.__photoWorkbench.initMaskEditor();

        // 1) V02 XSS 注入清单测试（含 azimuth/elevation/id/file/dataUrl 恶意载荷）
        await wb.loadPhotos({
          format: 'brickbuild-photos',
          photos: [
            {
              id: 'xss"<img src=x onerror="window.__auditXss=11">',
              file: 'bad" onerror="window.__auditXss=22.png',
              azimuth: '<img src=x onerror="window.__auditXss=42">',
              elevation: '999<svg onload="window.__auditXss=55">',
              dataUrl: 'javascript:window.__auditXss=77',
            },
            {
              id: 'real_photo',
              file: 'real.png',
              azimuth: -90,
              elevation: 150,
              subject: [0.05, 0.15, 0.35, 0.65],
              dataUrl: imgDataUrl,
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 40));

        // 即使直接篡改列表文本字段再重绘，也不得触发 XSS
        wb.PW.photos[0].name = '<img src=x onerror="window.__auditXss=88">';
        wb.renderPhotoList();
        await new Promise((r) => setTimeout(r, 40));

        const xssCheck = {
          executed: window.__auditXss ?? null,
          sanitizedAz0: wb.PW.photos[0].azimuth,
          sanitizedEl0: wb.PW.photos[0].elevation,
          sanitizedDataUrl0: wb.PW.photos[0].dataUrl,
          clampedAz1: wb.PW.photos[1].azimuth,
          clampedEl1: wb.PW.photos[1].elevation,
          listHtml: document.querySelector('#photo-list').innerHTML,
        };

        // 2) V12 compareActivePhoto 必须优先使用手动 p.maskData（且支持从原图尺度重采样）
        wb.selectPhoto('real_photo');
        const autoCmp = wb.compareActivePhoto();

        // 设置手动掩膜为“右侧矩形”（正好匹配 modelCanvas 上的蓝块）
        const pw = 160, ph = 120;
        const manualRightMask = new Uint8Array(pw * ph);
        for (let y = 20; y < 100; y++) {
          for (let x = 96; x < 144; x++) {
            manualRightMask[y * pw + x] = 1;
          }
        }
        wb.getActivePhoto().maskData = manualRightMask;
        wb.getActivePhoto()._maskVersion = 1;
        const manualCmp = wb.compareActivePhoto();

        // 3) V03 浏览器端 HTTP 500 掩膜确认失败 UI 验证
        window.fetch = async () => ({
          ok: false,
          status: 500,
          statusText: 'Server Error',
          json: async () => ({ ok: false, error: 'server-500' }),
        });
        // about: 页面带 mock fetch 走 HTTP 模式
        const confirmBtn = document.querySelector('#btn-mask-confirm');
        confirmBtn.click();
        await new Promise((r) => setTimeout(r, 50));
        const v03Browser = {
          reviewed: wb.getActivePhoto().maskReviewed,
          pendingSync: wb.getActivePhoto()._maskPendingSync,
          badgeText: document.querySelector('#mask-status-badge')?.textContent,
          badgeClass: document.querySelector('#mask-status-badge')?.className,
          msgText: document.querySelector('#mask-editor-msg')?.textContent,
        };

        // 4) New P2 #4 离开照片/展示模式回到搭建模式时隐藏并清理掩膜/主体框叠层，返回后再恢复
        ctrl.setMode('brush');
        window.brickkit.renderMaskCanvas();
        const hasGreenAlpha = () => {
          const mc = document.querySelector('#photo-mask-canvas');
          const d = mc.getContext('2d').getImageData(0, 0, mc.width, mc.height).data;
          for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true;
          return false;
        };
        const duringPhoto = {
          overlayHidden: document.querySelector('#photo-overlay').hidden,
          subjectHidden: document.querySelector('#subject-box').hidden,
          mode: ctrl.mode,
          greenVisible: hasGreenAlpha(),
        };

        // 切回搭建模式
        document.body.dataset.view = 'workbench';
        document.body.dataset.mode = 'build';
        await new Promise((r) => setTimeout(r, 30));
        const duringBuild = {
          overlayHidden: document.querySelector('#photo-overlay').hidden,
          subjectHidden: document.querySelector('#subject-box').hidden,
          mode: ctrl.mode,
          greenVisible: hasGreenAlpha(),
        };

        // 切到展示->图纸页 (#view3d.hidden = true) 也必须保持隐藏
        document.body.dataset.view = 'display';
        document.querySelector('#view3d').hidden = true;
        await new Promise((r) => setTimeout(r, 30));
        const duringBook = {
          overlayHidden: document.querySelector('#photo-overlay').hidden,
          greenVisible: hasGreenAlpha(),
        };

        // 回到展示 3D，恢复叠层与掩膜显示
        document.querySelector('#view3d').hidden = false;
        await new Promise((r) => setTimeout(r, 30));
        const restoredDisplay = {
          overlayHidden: document.querySelector('#photo-overlay').hidden,
          subjectHidden: document.querySelector('#subject-box').hidden,
          greenVisible: hasGreenAlpha(),
        };

        // 5) V08 Ctrl+Z 快捷键冲突隔离测试
        // 先启用画笔并制造 1 步可撤销的掩膜编辑
        ctrl.setMode('brush');
        ctrl.beginStroke(wb.getActivePhoto());
        ctrl.paintStroke(wb.getActivePhoto(), 200, 150);
        ctrl.endStroke();
        const beforeUndoDepth = ctrl.historyDepth(wb.getActivePhoto()).undo;

        // 5a) 切回 Build 模式时 Ctrl+Z 不得触发掩膜撤销
        document.body.dataset.view = 'workbench';
        await new Promise((r) => setTimeout(r, 20));
        const evBuild = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
        document.dispatchEvent(evBuild);
        const afterBuildCtrlZ = {
          defaultPrevented: evBuild.defaultPrevented,
          undoDepth: ctrl.historyDepth(wb.getActivePhoto()).undo,
        };

        // 5b) 回到 Display 模式，但如果 defaultPrevented 已为 true 或焦点在 input 内，不得触发掩膜撤销
        document.body.dataset.view = 'display';
        document.querySelector('#view3d').hidden = false;
        await new Promise((r) => setTimeout(r, 20));
        const inputEl = document.querySelector('#outside-text-input');
        inputEl.focus();
        const evInput = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
        inputEl.dispatchEvent(evInput);
        const afterInputCtrlZ = {
          defaultPrevented: evInput.defaultPrevented,
          undoDepth: ctrl.historyDepth(wb.getActivePhoto()).undo,
        };
        inputEl.blur();

        const evPrePrevented = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
        evPrePrevented.preventDefault();
        document.dispatchEvent(evPrePrevented);
        const afterPrePreventedCtrlZ = {
          undoDepth: ctrl.historyDepth(wb.getActivePhoto()).undo,
        };

        // 5c) 在 Display 照片工作区正常按 Ctrl+Z 应撤销掩膜并调用 stopPropagation()
        let docSawCtrlZ = false;
        let windowSawCtrlZ = false;
        document.addEventListener('keydown', () => { docSawCtrlZ = true; });
        window.addEventListener('keydown', () => { windowSawCtrlZ = true; });
        const evPhoto = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
        let stopPropCalls = 0;
        const origStopProp = evPhoto.stopPropagation.bind(evPhoto);
        evPhoto.stopPropagation = () => { stopPropCalls++; origStopProp(); };
        document.dispatchEvent(evPhoto);
        const afterPhotoCtrlZ = {
          defaultPrevented: evPhoto.defaultPrevented,
          stopPropCalls,
          docSawCtrlZ,
          windowSawCtrlZ,
          undoDepth: ctrl.historyDepth(wb.getActivePhoto()).undo,
        };

        // 6) A11y aria-label 完整性检查（6 个滑块 + 2 个画布）
        const a11yIds = [
          'photo-azimuth',
          'photo-elevation',
          'photo-opacity',
          'photo-wipe',
          'mask-brush-size',
          'mask-wand-tolerance',
          'photo-canvas',
          'photo-mask-canvas',
        ];
        const ariaLabels = Object.fromEntries(
          a11yIds.map((id) => [id, document.getElementById(id)?.getAttribute('aria-label') || ''])
        );

        return {
          xssCheck,
          autoIou: autoCmp?.iou ?? null,
          manualIou: manualCmp?.iou ?? null,
          v03Browser,
          duringPhoto,
          duringBuild,
          duringBook,
          restoredDisplay,
          beforeUndoDepth,
          afterBuildCtrlZ,
          afterInputCtrlZ,
          afterPrePreventedCtrlZ,
          afterPhotoCtrlZ,
          ariaLabels,
        };
      }, testPhotoDataUrl);

      // V02 断言
      assert.equal(result.xssCheck.executed, null, 'XSS payload 不得执行');
      assert.equal(result.xssCheck.sanitizedAz0, 0);
      assert.equal(result.xssCheck.sanitizedEl0, 0);
      assert.equal(result.xssCheck.sanitizedDataUrl0, null, 'javascript: dataUrl 必须被拒绝');
      assert.equal(result.xssCheck.clampedAz1, 270);
      assert.equal(result.xssCheck.clampedEl1, 90);
      assert.equal(result.xssCheck.listHtml.includes('javascript:'), false);

      // V12 断言：未设手动掩膜时红块在左、模型在右 IoU 应很低；设手动掩膜在右时 IoU 显著升高
      assert.ok(result.autoIou < 0.25, `自动前景提取应匹配左侧红块（低 IoU），实得 ${result.autoIou}`);
      assert.ok(result.manualIou > 0.85, `手动掩膜应被 compareActivePhoto 采用并匹配右侧模型（高 IoU），实得 ${result.manualIou}`);

      // V03 断言
      assert.equal(result.v03Browser.reviewed, false);
      assert.equal(result.v03Browser.pendingSync, true);
      assert.equal(result.v03Browser.badgeClass.includes('ok'), false, '同步失败不应显示绿色已审核徽章');
      assert.ok(result.v03Browser.badgeText.includes('待同步'), `徽章应提示待同步: ${result.v03Browser.badgeText}`);
      assert.ok(result.v03Browser.msgText.includes('失败') || result.v03Browser.msgText.includes('重试'),
        `消息区应提示失败或重试: ${result.v03Browser.msgText}`);

      // P2 #4 断言
      assert.equal(result.duringPhoto.overlayHidden, false);
      assert.equal(result.duringPhoto.subjectHidden, false);
      assert.equal(result.duringPhoto.greenVisible, true);
      assert.equal(result.duringBuild.overlayHidden, true, '切回搭建模式后必须隐藏 #photo-overlay');
      assert.equal(result.duringBuild.subjectHidden, true, '切回搭建模式后必须隐藏 #subject-box');
      assert.equal(result.duringBuild.mode, 'off', '切回搭建模式后应关闭掩膜画笔模式');
      assert.equal(result.duringBuild.greenVisible, false, '切回搭建模式后绿色掩膜画布必须清空');
      assert.equal(result.duringBook.overlayHidden, true, '切换到图纸页后必须隐藏 #photo-overlay');
      assert.equal(result.duringBook.greenVisible, false);
      assert.equal(result.restoredDisplay.overlayHidden, false, '重新进入 3D 展示/照片模式后应恢复叠层');
      assert.equal(result.restoredDisplay.subjectHidden, false, '重新进入 3D 展示/照片模式后应恢复主体框');
      assert.equal(result.restoredDisplay.greenVisible, true, '重新进入 3D 展示/照片模式后应恢复绿色掩膜显示');

      // V08 断言
      assert.equal(result.beforeUndoDepth, 1);
      assert.equal(result.afterBuildCtrlZ.defaultPrevented, false, '搭建模式下掩膜快捷键不应拦截 Ctrl+Z');
      assert.equal(result.afterBuildCtrlZ.undoDepth, 1);
      assert.equal(result.afterInputCtrlZ.defaultPrevented, false, '输入框聚焦时掩膜快捷键不应拦截 Ctrl+Z');
      assert.equal(result.afterInputCtrlZ.undoDepth, 1);
      assert.equal(result.afterPrePreventedCtrlZ.undoDepth, 1, '已 defaultPrevented 的事件不得重复触发掩膜撤销');
      assert.equal(result.afterPhotoCtrlZ.defaultPrevented, true);
      assert.equal(result.afterPhotoCtrlZ.stopPropCalls, 1, '掩膜撤销消费快捷键时必须调用 stopPropagation()');
      assert.equal(result.afterPhotoCtrlZ.docSawCtrlZ, false, 'window capture stopPropagation 后 document 冒泡监听（如拼装编辑器）不应收到事件');
      assert.equal(result.afterPhotoCtrlZ.windowSawCtrlZ, false, 'document 上的事件在 stopPropagation 后不应冒泡到 window');
      assert.equal(result.afterPhotoCtrlZ.undoDepth, 0);

      // A11y aria-label 断言
      for (const [id, label] of Object.entries(result.ariaLabels)) {
        assert.ok(label.trim().length > 0, `${id} 必须设置非空 aria-label`);
      }
    } finally {
      await browser.close();
    }
  });
