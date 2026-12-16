// test/e2e/tier4-browser-workflows/01-workbench-and-mask-e2e.test.mjs
// Tier 4 Real Browser Workflows (Headless Chrome/Edge via Playwright):
//   - T4-1: dist/viewer.html file:// E2E -> demo load, malformed/non-model file guard,
//           -90deg negative elevation camera un-clamped check, step/explode + X-Ray round-trip
//   - T4-2: Live createSessionServer + dist/viewer.html HTTP E2E -> POST /api/photos/:id/mask upload
//           -> GET /masks/:file -> browser rehydratePhotoMask -> ortho camera + overlay modes + compareActivePhoto

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { chromium } from 'playwright';

import { REPO_ROOT } from '../helpers/cli.mjs';
import { cleanupAllTempDirs, makeTempDir } from '../helpers/fixtures.mjs';
import { createSessionServer } from '../../../src/core/session-server.js';
import { encodeBinaryPngBuffer } from '../../../src/viewer/photo-workbench.js';

const chromeExe = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

const DIST_VIEWER = path.join(REPO_ROOT, 'dist/viewer.html');
const quietLog = { log() {}, warn() {}, error() {} };

after(() => {
  cleanupAllTempDirs();
});

async function makeSilhouettePng(w = 160, h = 160, rect = [40, 30, 80, 100], rgb = [180, 45, 45]) {
  const [rx, ry, rw, rh] = rect;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const inside = x >= rx && x < rx + rw && y >= ry && y < ry + rh;
      raw[i] = inside ? rgb[0] : 246;
      raw[i + 1] = inside ? rgb[1] : 246;
      raw[i + 2] = inside ? rgb[2] : 246;
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

test('T4-1: dist/viewer.html file:// E2E verifies file-load guard, -90deg bottom camera, and X-Ray/step/explode round-trip', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const tmp = makeTempDir('t4-viewer-');
  const badJsonPath = path.join(tmp, 'corrupt.brick.json');
  fs.writeFileSync(badJsonPath, '{ invalid json !!!', 'utf8');

  const pngBytes = await makeSilhouettePng(64, 64, [16, 16, 32, 32]);
  const badPngPath = path.join(tmp, 'image-not-model.png');
  fs.writeFileSync(badPngPath, pngBytes);

  const browser = await chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--allow-file-access-from-files'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(pathToFileURL(DIST_VIEWER).href);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && (window.brickkit?.state?.objs?.length > 0)
      && window.brickkit.state.auditReport != null,
    null, { timeout: 30000 });

    const initialCount = await page.evaluate(() => window.brickkit.state.objs.length);
    // 1) File-load guard: corrupt JSON and PNG must be rejected without crashing or mutating current model
    await page.locator('#file').setInputFiles(badJsonPath);
    await page.waitForTimeout(200);
    await page.locator('#file').setInputFiles(badPngPath);
    await page.waitForTimeout(200);
    const intactCount = await page.evaluate(() => window.brickkit.state.objs.length);
    assert.equal(intactCount, initialCount, `Malformed file uploads must leave existing ${initialCount}-part scene untouched`);

    // 2) Negative-elevation camera regression guard (-90deg bottom view must look UP from below target)
    const camNeg90 = await page.evaluate(() => {
      window.brickkit.setView(225, -90, 1, false);
      return window.brickkit.cameraSnapshot();
    });
    assert.ok(camNeg90.position[1] < camNeg90.target[1] - 1,
      `Bottom view (-90deg) must place camera below target (pos.y=${camNeg90.position[1]}, target.y=${camNeg90.target[1]})`);

    // 3) Step/explode + X-Ray round-trip clean restoration
    const beforeUuids = await page.evaluate(() =>
      window.brickkit.state.objs.map((o) => ({ id: o.p.id, mat: o.mesh.material.uuid, edge: o.edges.material.uuid }))
    );

    const xrayStateOn = await page.evaluate(async () => {
      window.brickkit.goStep(3);
      const ex = document.querySelector('#explode');
      ex.value = '45';
      ex.dispatchEvent(new Event('input'));
      document.querySelector('#opt-xray').click();
      await new Promise((r) => setTimeout(r, 300));
      return window.brickkit.getXray();
    });
    assert.equal(xrayStateOn.on, true);
    assert.equal(xrayStateOn.groupVisible, true);

    await page.evaluate(async () => {
      document.querySelector('#opt-xray').click();
      const ex = document.querySelector('#explode');
      ex.value = '0';
      ex.dispatchEvent(new Event('input'));
      window.brickkit.goStep(window.brickkit.state.steps.length - 1);
      await new Promise((r) => setTimeout(r, 250));
    });

    const afterState = await page.evaluate(() => ({
      xray: window.brickkit.getXray(),
      uuids: window.brickkit.state.objs.map((o) => ({ id: o.p.id, mat: o.mesh.material.uuid, edge: o.edges.material.uuid })),
      ghosts: window.brickkit.state.objs.filter((o) => o.mesh.material.opacity < 0.2).length,
    }));
    assert.equal(afterState.xray.on, false);
    assert.equal(afterState.xray.groupVisible, false);
    assert.equal(afterState.ghosts, 0);
    assert.deepEqual(afterState.uuids, beforeUuids, 'Disabling X-Ray must restore exact original material instances');

    assert.deepEqual(pageErrors, [], `T4-1 encountered pageerrors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
  }
});

test('T4-2: Live session server + dist/viewer.html HTTP workflow verifies /api/photos/:id/mask upload, /masks/ serving, mask rehydration & photo score', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const root = makeTempDir('t4-session-mask-');
  const sessionId = 't4-mask-ui';
  const sessionDir = path.join(root, 'work', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.copyFileSync(DIST_VIEWER, path.join(root, 'dist/viewer.html'));

  const modelV1 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'examples/cottage.brick.json'), 'utf8'));
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), JSON.stringify(modelV1, null, 2));

  const photoBuf = await makeSilhouettePng(160, 160, [40, 30, 80, 100], [180, 40, 40]);
  const binMask = new Uint8Array(160 * 160);
  for (let y = 30; y < 130; y++) {
    for (let x = 40; x < 120; x++) {
      binMask[y * 160 + x] = 1;
    }
  }
  const maskBuf = encodeBinaryPngBuffer(binMask, 160, 160);

  const app = createSessionServer({ root, sessionId, executors: {}, pollIntervalMs: 0, log: quietLog });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  const browser = await chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    // 1) Save photo in session store, then upload binary mask via POST /api/photos/front.png/mask
    app.store.savePhoto({ name: 'front.png', bytes: photoBuf });
    const maskPost = await fetch(`${baseUrl}/api/photos/front.png/mask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        photoFile: 'front.png',
        pngDataUrl: `data:image/png;base64,${Buffer.from(maskBuf).toString('base64')}`,
        method: 'manual-brush',
      }),
    });
    const maskPostJson = await maskPost.json();
    assert.ok(maskPost.status === 200 || maskPost.status === 201, `POST mask failed: ${JSON.stringify(maskPostJson)}`);
    assert.equal(maskPostJson.ok, true);

    // 2) Confirm HTTP GET /masks/<file> serves real PNG bytes
    const maskGet = await fetch(`${baseUrl}/masks/front.mask.png`);
    assert.equal(maskGet.status, 200);
    const gotBytes = Buffer.from(await maskGet.arrayBuffer());
    assert.deepEqual([...gotBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 3) Launch dist/viewer.html against live session server
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    await page.goto(`${baseUrl}/?session=${encodeURIComponent(sessionId)}&mode=display`);
    await page.waitForFunction(() =>
      document.body.dataset.boot === 'ready'
      && (window.brickkit?.state?.objs?.length === 77 || window.brickkit?.state?.objs?.length === 75),
    null, { timeout: 30000 });

    // Upload photo + manifest with reviewed /masks/ reference through the #photo-files input
    const tmpPhotoPath = path.join(root, 'upload-front.png');
    const tmpManifestPath = path.join(root, 'upload.photos.json');
    fs.writeFileSync(tmpPhotoPath, photoBuf);
    fs.writeFileSync(tmpManifestPath, JSON.stringify({
      format: 'brickbuild-photos',
      version: '0.2',
      model: 'cottage',
      photos: [{
        id: 'front',
        file: 'upload-front.png',
        kind: 'exterior',
        azimuth: 0,
        elevation: 0,
        roll: 0,
        subject: [0.25, 0.1875, 0.5, 0.625],
        maskFile: '/masks/front.mask.png',
        maskReviewed: true,
        maskSha256: maskPostJson.sha256,
      }],
    }, null, 2));

    await page.locator('#photo-files').setInputFiles([tmpPhotoPath, tmpManifestPath]);
    await page.waitForFunction(() => window.brickkit?.photoState?.photos?.length === 1, null, { timeout: 15000 });

    const photoLoad = await page.evaluate(async () => {
      await window.brickkit.selectPhoto('front');
      const rehyd = await window.brickkit.rehydratePhotoMask();
      window.brickkit.setOrtho(true);
      window.brickkit.setOverlayMode('diff');
      const score = window.brickkit.compareActivePhoto();
      return {
        rehyd,
        photoCount: window.brickkit.photoState.photos.length,
        ortho: Boolean(document.querySelector('#opt-ortho')?.checked),
        overlayMode: window.brickkit.photoState.overlayMode,
        score: score ? { score: score.score, iou: score.iou, bandCount: score.bands?.length } : null,
      };
    });

    assert.equal(photoLoad.photoCount, 1);
    assert.equal(photoLoad.rehyd?.ok, true, `Browser mask rehydration failed: ${JSON.stringify(photoLoad.rehyd)}`);
    assert.equal(photoLoad.ortho, true);
    assert.equal(photoLoad.overlayMode, 'diff');
    assert.ok(photoLoad.score && photoLoad.score.score >= 0 && photoLoad.score.bandCount === 5,
      `Live browser compareActivePhoto invalid: ${JSON.stringify(photoLoad.score)}`);
    assert.deepEqual(pageErrors, [], `T4-2 encountered pageerrors: ${pageErrors.join('; ')}`);
  } finally {
    await browser.close();
    await new Promise((r) => app.server.close(r));
    app.tasks?.close?.();
  }
});

test('T4-keys: 原生空格激活菜单，方向键切换模式；390px 触控按钮足够高', { skip: !chromeExe && 'Chrome/Edge required' }, async () => {
  const browser = await chromium.launch({
    executablePath: chromeExe,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
    await page.goto(pathToFileURL(DIST_VIEWER).href + '?sample=cottage');
    await page.waitForFunction(() => document.body.dataset.boot === 'ready' && Boolean(window.brickkit?.state?.objs?.length), null, { timeout: 30000 });
    const more = page.locator('#btn-more');
    const build = page.locator('#btn-tab-build');
    const inspect = page.locator('#btn-tab-inspect');
    await more.focus();
    await page.keyboard.press('Space');
    assert.equal(await more.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    await build.focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await inspect.getAttribute('aria-selected'), 'true');
    assert.equal(await inspect.evaluate((element) => element === document.activeElement), true);
    assert.equal(await build.getAttribute('tabindex'), '-1');
    for (const tab of ['#btn-tab-build', '#btn-tab-inspect', '#btn-tab-book']) {
      const box = await page.locator(tab).boundingBox();
      assert.ok(box && box.height >= 44, `${tab} 触控高度：${box?.height}`);
      // 确认中心没有被其他固定顶栏遮挡。
      assert.equal(await page.locator(tab).evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), true);
    }
  } finally {
    await browser.close();
  }
});
