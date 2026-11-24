import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import {
  rgbaToLab,
  labColorClass,
  colorClassImage,
  otsu,
  aspectSim,
  shiftedIoU,
  scaledShiftedIoU,
  rgbHistogram,
  cosineSim,
  gridStructureSim,
} from '../src/viewer/photo-workbench.js';

const CHROME = [
  process.env.CHROMIUM_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean).find((p) => fs.existsSync(p));

// ── ① 纯算法与度量函数单元测试 ──────────────────────────────────────────────
test('photo-workbench 基础算法：Lab 转换与粗色类映射', () => {
  // 纯白 (255, 255, 255)
  const whiteLab = rgbaToLab(new Uint8Array([255, 255, 255, 255]), 1);
  assert.ok(whiteLab[0] >= 99, '纯白明度接近 100');
  assert.equal(labColorClass(whiteLab[0], whiteLab[1], whiteLab[2]), 2, '纯白分类为白(2)');

  // 纯黑 (0, 0, 0)
  const blackLab = rgbaToLab(new Uint8Array([0, 0, 0, 255]), 1);
  assert.ok(blackLab[0] <= 1, '纯黑明度接近 0');
  assert.equal(labColorClass(blackLab[0], blackLab[1], blackLab[2]), 0, '纯黑分类为黑(0)');

  // 红色 (255, 0, 0)
  const redLab = rgbaToLab(new Uint8Array([255, 0, 0, 255]), 1);
  assert.equal(labColorClass(redLab[0], redLab[1], redLab[2]), 3, '红分类为红(3)');

  // 蓝色 (0, 0, 255)
  const blueLab = rgbaToLab(new Uint8Array([0, 0, 255, 255]), 1);
  assert.equal(labColorClass(blueLab[0], blueLab[1], blueLab[2]), 6, '蓝分类为蓝(6)');

  // Otsu 阈值
  const hist = new Int32Array(256);
  for (let i = 0; i < 50; i++) hist[20]++;
  for (let i = 0; i < 50; i++) hist[180]++;
  const thr = otsu(hist, 100);
  assert.ok(thr >= 20 && thr <= 180, 'Otsu 阈值应有效分割两个波峰');
});

test('photo-workbench 掩膜几何度量：IoU 与长宽比相似度', () => {
  assert.equal(aspectSim(1, 1), 1);
  assert.equal(aspectSim(2, 1), 0.5);

  const m1 = new Uint8Array([1, 1, 0, 0]);
  const m2 = new Uint8Array([1, 1, 0, 0]);
  assert.equal(shiftedIoU(m1, m2, 2, 2, 0, 0), 1.0);

  const ca = { x: 0.5, y: 0.5 };
  const cb = { x: 0.5, y: 0.5 };
  assert.equal(scaledShiftedIoU(m1, m2, 2, 2, ca, cb, 1), 1.0);
});

// ── ② 浏览器端端到端测试 ──────────────────────────────────────────────────
test('照片对账与转换工作台端到端交互与实时数值对账', { skip: !CHROME && '缺少可用的 Chromium/Chrome' }, async () => {
  const { chromium } = await import('playwright');
  const dist = path.resolve('dist/viewer.html');
  assert.ok(fs.existsSync(dist), 'dist/viewer.html 必须存在：先运行 node build.mjs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-photo-wb-'));
  const imgPath = path.join(tmp, 'test_front.png');
  const jsonPath = path.join(tmp, 'test.photos.json');

  // 生成测试图片：浅灰底上有居中的彩色方块
  const svg = `
    <svg width="400" height="400" xmlns="http://www.w3.org/2000/svg">
      <rect width="400" height="400" fill="#f2f2f4"/>
      <rect x="100" y="80" width="200" height="240" rx="8" fill="#d5803b"/>
      <circle cx="200" cy="160" r="50" fill="#0071e3"/>
      <rect x="130" y="240" width="140" height="60" fill="#e0483a"/>
    </svg>
  `;
  await sharp(Buffer.from(svg)).png().toFile(imgPath);

  const photoset = {
    format: 'brickbuild-photos',
    version: '0.2',
    model: 'cottage-test',
    photos: [
      {
        id: 'photo_front',
        file: 'test_front.png',
        kind: 'exterior',
        azimuth: 0,
        elevation: 0,
        width: 400,
        height: 400,
      },
    ],
  };
  fs.writeFileSync(jsonPath, JSON.stringify(photoset, null, 2));

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', (err) => errors.push(String(err)));

    await page.goto(pathToFileURL(dist).href, { waitUntil: 'load' });
    await page.waitForFunction(() => window.brickkit?.state?.model, null, { timeout: 60000 });

    // 检查初始 window.brickkit 原有字段完整
    const origKeys = await page.evaluate(() => [
      typeof window.brickkit.loadModel,
      typeof window.brickkit.goStep,
      typeof window.brickkit.setView,
      typeof window.brickkit.setMode,
      typeof window.brickkit.projectWorldPoint,
      typeof window.brickkit.cameraSnapshot,
      typeof window.brickkit.state,
    ]);
    assert.deepEqual(origKeys, ['function', 'function', 'function', 'function', 'function', 'function', 'object']);

    // 1. 上传测试图片与 .photos.json
    await page.setInputFiles('#photo-files', [imgPath, jsonPath]);
    await page.waitForSelector('#photo-list .photo-item', { timeout: 10000 });

    const photoCount = await page.evaluate(() => window.brickkit.photoState.photos.length);
    assert.equal(photoCount, 1, '应成功载入 1 张测试照片');

    const activePhoto = await page.evaluate(() => window.brickkit.getActivePhoto());
    assert.equal(activePhoto.id, 'photo_front');

    // 2. 自动计算主体框 proposeSubjectBox
    const autoSubject = await page.evaluate(() => window.brickkit.proposeSubjectBox());
    assert.ok(Array.isArray(autoSubject) && autoSubject.length === 4, '主体框应为 [x,y,w,h]');
    assert.ok(autoSubject[0] >= 0 && autoSubject[0] < 1, 'x 坐标在合法范围');
    assert.ok(autoSubject[1] >= 0 && autoSubject[1] < 1, 'y 坐标在合法范围');
    assert.ok(autoSubject[2] > 0 && autoSubject[2] <= 1, 'w 宽度合法');
    assert.ok(autoSubject[3] > 0 && autoSubject[3] <= 1, 'h 高度合法');

    const subjectBoxVisible = await page.evaluate(() => !document.querySelector('#subject-box').hidden);
    assert.ok(subjectBoxVisible, '计算主体框后 #subject-box 虚线框应可见');

    // 3. 切换正交相机开关
    await page.evaluate(() => window.brickkit.setOrtho(true));
    const camOrtho = await page.evaluate(() => window.brickkit.cameraSnapshot());
    assert.equal(camOrtho.type, 'OrthographicCamera', '勾选 opt-ortho 后相机应切换为 OrthographicCamera');
    assert.ok(camOrtho.orthoHalfHeight > 0, '正交相机必须带正交半高');

    await page.evaluate(() => window.brickkit.setOrtho(false));
    const camPersp = await page.evaluate(() => window.brickkit.cameraSnapshot());
    assert.equal(camPersp.type, 'PerspectiveCamera', '取消 opt-ortho 后应恢复 PerspectiveCamera');

    await page.evaluate(() => window.brickkit.setOrtho(true));

    // 4. 切换叠图模式 blend / wipe / diff
    for (const mode of ['blend', 'wipe', 'diff']) {
      await page.evaluate((m) => window.brickkit.setOverlayMode(m), mode);
      const stateMode = await page.evaluate(() => window.brickkit.photoState.overlayMode);
      assert.equal(stateMode, mode, `当前叠图模式应为 ${mode}`);
    }

    // 验证滑块控制透明度与卷帘
    await page.evaluate(() => {
      window.brickkit.setOpacity(70);
      window.brickkit.setWipe(35);
    });
    const { opacity, wipe } = await page.evaluate(() => ({
      opacity: window.brickkit.photoState.opacity,
      wipe: window.brickkit.photoState.wipe,
    }));
    assert.equal(opacity, 70);
    assert.equal(wipe, 35);

    // 5. 运行浏览器端实时对账 compareActivePhoto()
    const metrics = await page.evaluate(() => window.brickkit.compareActivePhoto());
    assert.ok(metrics, 'compareActivePhoto 应返回度量结构');
    assert.ok(typeof metrics.score === 'number' && metrics.score >= 0 && metrics.score <= 1, '综合匹配分有效');
    assert.ok(typeof metrics.iou === 'number' && metrics.iou >= 0 && metrics.iou <= 1, 'IoU 有效');
    assert.ok(typeof metrics.aspectSim === 'number' && metrics.aspectSim >= 0 && metrics.aspectSim <= 1, '长宽比相似度有效');
    assert.ok(typeof metrics.structureSim === 'number' && metrics.structureSim >= 0 && metrics.structureSim <= 1, '色块结构有效');
    assert.ok(Array.isArray(metrics.bands) && metrics.bands.length === 5, '必须返回 5 段高度带诊断');

    for (const b of metrics.bands) {
      assert.ok(b.band, '高度带必须包含区间标识');
      assert.ok(b.name, '高度带必须包含中文名称');
      assert.ok(typeof b.widthRatio === 'number', '高度带必须包含宽度比');
      assert.ok(b.text && b.text.length > 0, '高度带必须包含可读诊断建议');
    }

    // 验证 DOM 渲染指标卡片
    const metricsHtml = await page.textContent('#photo-metrics');
    assert.match(metricsHtml, /综合匹配分/);
    assert.match(metricsHtml, /归一轮廓 IoU/);

    const hintsCount = await page.locator('#photo-hints .hint-band').count();
    assert.equal(hintsCount, 5, '界面中应渲染 5 个高度带诊断提示框');

    // 6. 验证快捷机位切换
    await page.locator('.preset-btn[data-preset="90,0"]').click();
    await page.waitForTimeout(300);
    const az90 = await page.evaluate(() => window.brickkit.getActivePhoto().azimuth);
    assert.equal(az90, 90, '点击右90°后方位角应更新为 90');

    // 7. 导出 .photos.json 并验证结构合法
    const exported = await page.evaluate(() => window.brickkit.exportPhotosJson());
    assert.equal(exported.format, 'brickbuild-photos');
    assert.equal(exported.version, '0.2');
    assert.ok(Array.isArray(exported.photos) && exported.photos.length === 1);
    const expPhoto = exported.photos[0];
    assert.equal(expPhoto.id, 'photo_front');
    assert.equal(expPhoto.azimuth, 90);
    assert.equal(expPhoto.elevation, 0);
    assert.ok(Array.isArray(expPhoto.subject) && expPhoto.subject.length === 4);

    // 8. 确保全程无 uncaught pageerror
    assert.deepEqual(errors, [], '测试全程不应有未捕获异常');
    await page.close();
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
