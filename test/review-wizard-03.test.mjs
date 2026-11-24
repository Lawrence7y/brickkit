import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { createSessionServer } from '../src/core/session-server.js';

const ROOT = process.cwd();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

function makePngBytes(colorCss = '#cc3322', w = 120, h = 90) {
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f3efe6';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = colorCss;
  ctx.fillRect(24, 18, w - 48, h - 36);
  return c.toBuffer('image/png');
}

function buildSample03Model() {
  return {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'review-wizard-demo', front: '+z' },
    parts: [
      {
        id: 'p1',
        part: '3001',
        color: 71,
        at: [0, 0, 0],
        rot: 0,
        step: 1,
        status: 'confirmed',
        evidence: ['ph_front'],
      },
      {
        id: 'p2',
        part: '3004',
        color: 4,
        at: [0, 3, 0],
        rot: 0,
        step: 2,
        status: 'uncertain',
        confidence: 0.62,
        evidence: [{ photo: 'ph_front', box: [0.2, 0.2, 0.5, 0.4], note: '正面红色 1x2' }],
        alternatives: [
          { part: '3005', color: 4, reason: '可能是 1x1 砖', confidence: 0.5 },
          { part: '3004', color: 14, reason: '可能是黄色 1x2 砖', confidence: 0.85 },
        ],
      },
      {
        id: 'p3',
        part: '3005',
        color: 1,
        at: [2, 3, 0],
        rot: 0,
        step: 3,
        status: 'inferred',
        confidence: 0.7,
        evidence: ['ph_side'],
        alternatives: [
          { part: '3005', color: 15, reason: '或为白色 1x1 砖', confidence: 0.6 },
        ],
      },
    ],
    steps: [
      { n: 1, title: '底座' },
      { n: 2, title: '左柱' },
      { n: 3, title: '右柱' },
    ],
  };
}

test('W3.1: brickbuild 0.3 alternatives/reviewed 校验与 0.2 向后兼容', () => {
  const m03 = buildSample03Model();
  const resOk = validate(m03, CAT, { upgradeHint: true });
  assert.equal(resOk.ok, true, `0.3 模型应校验通过: ${JSON.stringify(resOk.errors)}`);
  assert.equal(resOk.errors.length, 0);
  assert.ok(!resOk.info.some((i) => i.code === 'format-upgrade-available'));

  // 0.2 旧模型完全向后兼容；默认 info 不破坏，upgradeHint=true 时提示升级
  const m02 = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'legacy', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1, status: 'confirmed' },
    ],
    steps: [{ n: 1 }],
  };
  const r02Quiet = validate(m02, CAT);
  assert.equal(r02Quiet.ok, true);
  assert.ok(!r02Quiet.info.some((i) => i.code === 'format-upgrade-available'));
  const r02Hint = validate(m02, CAT, { upgradeHint: true });
  assert.equal(r02Hint.ok, true);
  assert.ok(r02Hint.info.some((i) => i.code === 'format-upgrade-available'));

  // 非法 alternatives（3D 穿模 + 悬空 + 未知颜色）与非法 reviewed 格式检出
  const mBad = buildSample03Model();
  mBad.parts[1].alternatives = [
    { at: [0, 0, 0], reason: '撞到底座 p1' },
    { at: [10, 12, 10], reason: '悬空候选' },
    { color: 'red', reason: '非整数颜色' },
    { color: 999999, reason: '未知色号' },
  ];
  mBad.parts[1].reviewed = { by: '', at: 'not-a-date', choice: 123, elapsedMs: -5 };
  const rBad = validate(mBad, CAT);
  assert.equal(rBad.ok, false);
  const codes = new Set(rBad.errors.map((e) => e.code));
  const warnCodes = new Set(rBad.warnings.map((w) => w.code));
  assert.ok(codes.has('alt-collision'), `应检出 alt-collision, got ${[...codes]}`);
  assert.ok(codes.has('alt-floating'), `应检出 alt-floating, got ${[...codes]}`);
  assert.ok(codes.has('alt-color'), `应检出 alt-color, got ${[...codes]}`);
  assert.ok(warnCodes.has('alt-color-unknown'), `应检出 alt-color-unknown 告警, got ${[...warnCodes]}`);
  assert.ok(codes.has('reviewed-format'), `应检出 reviewed-format, got ${[...codes]}`);
});

test('W3.2 Playwright E2E: 0.3 审核向导全流程（证据联动/相机对齐/不污染撤销的即时预览/确认与导出）', { skip: !CHROME }, async (t) => {
  const { chromium } = await import('playwright');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-review-wizard-'));
  const sessionId = 'rw-e2e';
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'dist/viewer.html'), path.join(root, 'dist/viewer.html'));

  const model = buildSample03Model();
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), JSON.stringify(model, null, 2));
  fs.writeFileSync(path.join(photosDir, 'front.png'), makePngBytes('#cc3322'));
  fs.writeFileSync(path.join(photosDir, 'side.png'), makePngBytes('#1f4e99'));
  fs.writeFileSync(path.join(sessionDir, 'photos.json'), JSON.stringify({
    format: 'brickbuild-photos',
    version: '0.1',
    photos: [
      { id: 'ph_front', file: 'front.png', kind: 'exterior', azimuth: 15, elevation: 25, roll: 12 },
      { id: 'ph_side', file: 'side.png', kind: 'exterior', azimuth: 90, elevation: 10, roll: -8 },
    ],
  }, null, 2));

  const app = createSessionServer({ root, sessionId, allowTaskRun: false, pollIntervalMs: 250, log: () => {} });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(`${baseUrl}/?session=${sessionId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => Boolean(window.brickkit?.reviewWizard && window.brickkit?.state?.objs?.length === 3), null, { timeout: 60000 });
  // 等待会话照片同步到前端 state
  await page.waitForFunction(() => document.querySelectorAll('#rw-queue .rw-item').length === 2, null, { timeout: 30000 });
  await page.waitForTimeout(300);

  // 1) 初始进度与待审核队列
  const initState = await page.evaluate(() => ({
    progress: document.querySelector('#rw-progress-confirmed')?.textContent,
    uncertainPct: document.querySelector('#rw-uncertain-pct')?.textContent,
    activeTitle: document.querySelector('#rw-part-title')?.textContent,
    canUndo: window.brickkit.workbench.document.getSnapshot().canUndo,
    evImgSrc: document.querySelector('#rw-evidence img.rw-ev-img')?.getAttribute('src') || '',
    evImgOk: Boolean(document.querySelector('#rw-evidence img.rw-ev-img')?.complete && document.querySelector('#rw-evidence img.rw-ev-img')?.naturalWidth > 0),
  }));
  assert.match(initState.progress, /已确认 0 \/ 共 2/);
  assert.match(initState.uncertainPct, /66\.7%/);
  assert.match(initState.activeTitle, /p2/);
  assert.match(initState.evImgSrc, /\/photos\/front\.png/);
  assert.equal(initState.evImgOk, true, '会话 /photos/ 证据照片应成功加载显示');
  const initialUndo = initState.canUndo;

  // 2) 点击候选方案 #2（idx=1, 黄色 14）：3D 场景即时变化，但绝不污染撤销历史与正式模型
  await page.click('#rw-candidates [data-alt-idx="1"]');
  const previewCheck = await page.evaluate(() => ({
    bannerVisible: !document.querySelector('#rw-preview-banner')?.hidden,
    sceneColor: window.brickkit.state.byId.get('p2')?.p?.color,
    docColor: window.brickkit.workbench.document.modelSnapshot().parts.find((x) => x.id === 'p2')?.color,
    canUndoAfterPreview: window.brickkit.workbench.document.getSnapshot().canUndo,
    applyEnabled: !document.querySelector('#rw-apply-alt')?.disabled,
  }));
  assert.equal(previewCheck.bannerVisible, true);
  assert.equal(previewCheck.sceneColor, 14, '3D 场景应预览候选颜色 14');
  assert.equal(previewCheck.docColor, 4, '正式 documentStore 模型颜色不得被预览改动');
  assert.equal(previewCheck.canUndoAfterPreview, initialUndo, '预览不得写入撤销历史');
  assert.equal(previewCheck.applyEnabled, true);

  // 3) 切到该证据视角（az=15, el=25, roll=12）
  await page.click('#rw-evidence .rw-snap-view');
  await page.waitForTimeout(100);
  const camCheck = await page.evaluate(() => window.brickkit.cameraSnapshot());
  const camAz = ((Math.atan2(camCheck.dir[0], camCheck.dir[2]) * 180) / Math.PI + 360) % 360;
  const camEl = (Math.asin(Math.max(-1, Math.min(1, camCheck.dir[1]))) * 180) / Math.PI;
  assert.ok(Math.abs(camAz - 15) <= 2, `相机方位角应对齐 15°, 实际 ${camAz}`);
  assert.ok(Math.abs(camEl - 25) <= 2, `相机俯仰角应对齐 25°, 实际 ${camEl}`);

  // 4) 选用候选（p2 -> color 14, status confirmed, reviewed.choice = 'alt:1'）
  await page.waitForTimeout(50);
  await page.click('#rw-apply-alt');
  const afterApply = await page.evaluate(() => {
    const m = window.brickkit.workbench.document.modelSnapshot();
    const p2 = m.parts.find((x) => x.id === 'p2');
    return {
      p2,
      progress: document.querySelector('#rw-progress-confirmed')?.textContent,
      canUndo: window.brickkit.workbench.document.getSnapshot().canUndo,
    };
  });
  assert.equal(afterApply.p2.color, 14);
  assert.equal(afterApply.p2.status, 'confirmed');
  assert.equal(afterApply.p2.reviewed?.choice, 'alt:1');
  assert.ok(afterApply.p2.reviewed?.elapsedMs > 0);
  assert.match(afterApply.progress, /已确认 1 \/ 共 2/);
  assert.equal(afterApply.canUndo, true);

  // 5) 下一件 -> p3，先标记错误/需补拍，再接受当前
  await page.click('#rw-next');
  const onP3 = await page.textContent('#rw-part-title');
  assert.match(onP3, /p3/);

  await page.click('#rw-flag-error');
  const afterFlag = await page.evaluate(() => {
    const p3 = window.brickkit.workbench.document.modelSnapshot().parts.find((x) => x.id === 'p3');
    return { status: p3.status, choice: p3.reviewed?.choice, progress: document.querySelector('#rw-progress-confirmed')?.textContent };
  });
  assert.equal(afterFlag.status, 'uncertain');
  assert.equal(afterFlag.choice, 'needs-photo');
  assert.match(afterFlag.progress, /已确认 1 \/ 共 2/);

  await page.click('#rw-accept');
  const exported = await page.evaluate(() => window.brickkit.reviewWizard.exportModel({ triggerDownload: false }));
  assert.equal(exported.model.version, '0.3');
  assert.equal(exported.stats.confirmedCount, 2);
  assert.equal(exported.stats.uncertainPct, 0);
  assert.ok(exported.stats.elapsedMs > 0);

  const exportCheck = validate(exported.model, CAT, { upgradeHint: true });
  assert.equal(exportCheck.ok, true, `导出的 0.3 模型应校验通过: ${JSON.stringify(exportCheck.errors)}`);
  assert.equal(pageErrors.length, 0, `不应有页面异常: ${pageErrors.join('; ')}`);
});
