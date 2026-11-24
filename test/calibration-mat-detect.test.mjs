import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createCanvas } from '@napi-rs/canvas';

import {
  generateCalibrationMatSvg,
  getCalibrationMatMetadata,
  STUD_PITCH_MM,
  A4_LANDSCAPE,
} from '../src/core/photos/calibration-mat.js';
import {
  detectCalibrationMat,
  extractMatForegroundMask,
} from '../src/core/photos/calibration-mat-detect.js';
import { extractChromaBaseplateMask } from '../src/core/photos/chroma-mask.js';
import { generateExternalMasks } from '../src/core/photos/mask-gen.js';
import { loadExternalPhotoMask } from '../src/core/external-photo-mask.js';

function maskIoU(a, b) {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ? 1 : 0;
    const vb = b[i] ? 1 : 0;
    if (va && vb) inter++;
    if (va || vb) union++;
  }
  return union ? inter / union : 0;
}

/**
 * 合成真实光栅化标定垫 + 杂乱木纹桌面外框 + 垫内红/白双色积木模型，返回照片 PNG 与真值尺寸。
 */
async function buildMatPhotoFixture({ rotateDeg = 0 } = {}) {
  const svg = generateCalibrationMatSvg({ theme: 'neutral-gray' });
  const meta = getCalibrationMatMetadata({ theme: 'neutral-gray' });
  const { data: matPng, info: matInfo } = await sharp(Buffer.from(svg), { density: 100 })
    .png()
    .toBuffer({ resolveWithObject: true });

  const mw = matInfo.width;
  const mh = matInfo.height;
  const padX = 110;
  const padY = 90;
  const sceneW = mw + padX * 2;
  const sceneH = mh + padY * 2;

  const canvas = createCanvas(sceneW, sceneH);
  const ctx = canvas.getContext('2d');
  // 杂乱桌面背景 + 桌外干扰白纸片
  ctx.fillStyle = '#4a3525';
  ctx.fillRect(0, 0, sceneW, sceneH);
  ctx.fillStyle = '#3a281b';
  for (let y = 0; y < sceneH; y += 24) {
    ctx.fillRect(0, y, sceneW, 8);
  }
  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(15, 20, 75, 55); // 桌外白杂物（必须被垫边界排除）

  // 叠加标定垫
  const { loadImage } = await import('@napi-rs/canvas');
  const matImg = await loadImage(matPng);
  ctx.drawImage(matImg, padX, padY, mw, mh);

  // 在中央 studGrid 内绘制真实大小约 6×4 格红+白积木块
  const pxPerMm = mw / A4_LANDSCAPE.widthMm;
  const g = meta.studGrid;
  const gx = padX + (g.originMm[0] + 6 * STUD_PITCH_MM) * pxPerMm;
  const gy = padY + (g.originMm[1] + 4 * STUD_PITCH_MM) * pxPerMm;
  const bw = Math.round(6 * STUD_PITCH_MM * pxPerMm);
  const bh = Math.round(4 * STUD_PITCH_MM * pxPerMm);
  const redH = Math.round(bh * 0.55);

  ctx.fillStyle = '#d92121';
  ctx.fillRect(gx, gy, bw, redH);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(gx, gy + redH, bw, bh - redH);

  // 同步绘制真值掩膜图（仅积木区为白，其余全黑）
  const gtCanvas = createCanvas(sceneW, sceneH);
  const gctx = gtCanvas.getContext('2d');
  gctx.fillStyle = '#000000';
  gctx.fillRect(0, 0, sceneW, sceneH);
  gctx.fillStyle = '#ffffff';
  gctx.fillRect(gx, gy, bw, bh);

  let photoBuf = canvas.toBuffer('image/png');
  let gtBuf = gtCanvas.toBuffer('image/png');
  if (rotateDeg) {
    photoBuf = await sharp(photoBuf).rotate(rotateDeg).png().toBuffer();
    gtBuf = await sharp(gtBuf).rotate(rotateDeg).png().toBuffer();
  }

  return {
    photoBuf,
    gtBuf,
    expectedPxPerStud: STUD_PITCH_MM * pxPerMm,
    sceneW,
    sceneH,
  };
}

/**
 * 合成高反光绿色乐高大底板 + 强镜面泛白反光斑 + 红/黄/纯白积木场景。
 */
async function buildGlossyGreenPlateFixture() {
  const w = 640;
  const h = 480;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');

  // 绿色底板基色
  ctx.fillStyle = '#1f7a3d';
  ctx.fillRect(0, 0, w, h);

  // 凸点微弱明暗阵列
  for (let y = 16; y < h; y += 32) {
    for (let x = 16; x < w; x += 32) {
      ctx.fillStyle = '#196632';
      ctx.beginPath();
      ctx.arc(x + 2, y + 2, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#26914a';
      ctx.beginPath();
      ctx.arc(x, y, 8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 右下角与左上角大块镜面高光反光（带残余绿相的低饱和亮区，模拟室内吸顶灯反光）
  const grad = ctx.createRadialGradient(510, 380, 10, 510, 380, 130);
  grad.addColorStop(0, '#c8e6d0');
  grad.addColorStop(0.6, '#7dc492');
  grad.addColorStop(1, 'rgba(31, 122, 61, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(360, 240, 280, 240);

  // 中央放置红 + 黄 + 纯白（#FFFFFF）积木模型
  const gtCanvas = createCanvas(w, h);
  const gctx = gtCanvas.getContext('2d');
  gctx.fillStyle = '#000000';
  gctx.fillRect(0, 0, w, h);
  gctx.fillStyle = '#ffffff';

  const parts = [
    { x: 200, y: 150, w: 120, h: 90, color: '#d92121' },
    { x: 320, y: 150, w: 110, h: 90, color: '#f5cd2f' },
    { x: 240, y: 240, w: 160, h: 80, color: '#ffffff' },
  ];
  for (const p of parts) {
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x, p.y, p.w, p.h);
    gctx.fillRect(p.x, p.y, p.w, p.h);
  }

  return {
    photoBuf: canvas.toBuffer('image/png'),
    gtBuf: gtCanvas.toBuffer('image/png'),
  };
}

test('[P2-MAT-1] detectCalibrationMat 在 0° 与 90° 旋转下精准识别 4 标靶、解算 px/stud 与 8 色卡白平衡', async () => {
  for (const rot of [0, 90]) {
    const fx = await buildMatPhotoFixture({ rotateDeg: rot });
    const res = await detectCalibrationMat(fx.photoBuf, { theme: 'neutral-gray' });

    assert.equal(res.ok, true);
    assert.equal(res.detected, true, `rot=${rot}° 必须检测到标定垫：${res.reason || ''}`);
    assert.equal(res.fiducialsFound, 4, `rot=${rot}° 应检出全部 4 个角标靶`);
    assert.deepEqual(res.fiducials.map((f) => f.id), [0, 1, 2, 3]);
    assert.ok(res.reprojectionError.max < 2.5, `重投影最大误差应 < 2.5px，实测 ${res.reprojectionError.max}`);

    const scaleRelErr = Math.abs(res.scale.pxPerStud - fx.expectedPxPerStud) / fx.expectedPxPerStud;
    assert.ok(scaleRelErr < 0.025, `rot=${rot}° pxPerStud 误差应 < 2.5%，实测 ${(scaleRelErr * 100).toFixed(2)}%`);
    assert.equal(res.matOrientation, rot, `rot=${rot}° 应识别出主朝向 ${rot}°`);

    assert.equal(res.whiteBalance.patches.length, 8, '必须采样到 8 格参考色块');
    const wp = res.whiteBalance.whitePatchRgb;
    assert.ok(wp && wp[0] > 235 && wp[1] > 235 && wp[2] > 235, `白色色块应接近 [255,255,255]，实测 ${JSON.stringify(wp)}`);
  }
});

test('[P2-MAT-2] extractMatForegroundMask 剔除桌外杂物、四角标靶、标尺与色块，完整保留红+白积木模型', async () => {
  const fx = await buildMatPhotoFixture({ rotateDeg: 0 });
  const ext = await extractMatForegroundMask(fx.photoBuf, { theme: 'neutral-gray' });
  assert.equal(ext.ok, true);
  assert.equal(ext.maskPath, 'calibration-mat');

  const { data: gtRaw } = await sharp(fx.gtBuf)
    .resize(ext.w, ext.h, { fit: 'fill', kernel: 'nearest' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const gtMask = new Uint8Array(ext.w * ext.h);
  for (let i = 0; i < gtMask.length; i++) gtMask[i] = gtRaw[i] > 127 ? 1 : 0;

  const iou = maskIoU(ext.mask, gtMask);
  assert.ok(iou > 0.88, `标定垫掩膜前景 IoU 应 > 0.88，实测 ${iou.toFixed(4)}`);
});

test('[P2-MAT-3] detectCalibrationMat 对非标定垫纯色图返回 detected: false', async () => {
  const plainBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 210, g: 210, b: 210 } },
  }).png().toBuffer();
  const res = await detectCalibrationMat(plainBuf);
  assert.equal(res.ok, true);
  assert.equal(res.detected, false);
});

test('[P2-CHROMA-1] extractChromaBaseplateMask 剥离高反光绿色大底板与镜面泛白光斑，同时保住纯白积木', async () => {
  const fx = await buildGlossyGreenPlateFixture();

  for (const mode of ['green', 'auto']) {
    const ext = await extractChromaBaseplateMask(fx.photoBuf, { chromaColor: mode });
    assert.equal(ext.ok, true);
    assert.equal(ext.maskPath, 'chroma-baseplate:green');

    const { data: gtRaw } = await sharp(fx.gtBuf)
      .resize(ext.w, ext.h, { fit: 'fill', kernel: 'nearest' })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const gtMask = new Uint8Array(ext.w * ext.h);
    for (let i = 0; i < gtMask.length; i++) gtMask[i] = gtRaw[i] > 127 ? 1 : 0;

    const iou = maskIoU(ext.mask, gtMask);
    assert.ok(iou > 0.85, `mode=${mode} 高反光绿底板前景 IoU 应 > 0.85，实测 ${iou.toFixed(4)}`);
  }
});

test('[P2-MASKGEN-1] generateExternalMasks strategy=mat 与 strategy=chroma-baseplate 往返自检通过且保持 reviewed: false', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p2-mask-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const photosDir = path.join(tmpDir, 'photos');
  const outMatDir = path.join(tmpDir, 'masks-mat');
  const outChromaDir = path.join(tmpDir, 'masks-chroma');
  fs.mkdirSync(photosDir, { recursive: true });

  const matFx = await buildMatPhotoFixture({ rotateDeg: 0 });
  const greenFx = await buildGlossyGreenPlateFixture();
  fs.writeFileSync(path.join(photosDir, 'mat_top.png'), matFx.photoBuf);
  fs.writeFileSync(path.join(photosDir, 'green_top.png'), greenFx.photoBuf);

  const matRes = await generateExternalMasks(
    { photos: [{ id: 'mat_top', file: 'mat_top.png', kind: 'exterior' }] },
    { dir: photosDir, outDir: outMatDir, strategy: 'mat' },
  );
  assert.equal(matRes.failed.length, 0);
  assert.equal(matRes.generated.length, 1);
  assert.equal(matRes.generated[0].patch.reviewed, false);
  assert.equal(matRes.generated[0].maskPath, 'calibration-mat');

  const matReadBack = await loadExternalPhotoMask(matFx.photoBuf, matRes.generated[0].patch, outMatDir);
  assert.equal(matReadBack.maskPath, 'external-mask-png');

  const chromaRes = await generateExternalMasks(
    { photos: [{ id: 'green_top', file: 'green_top.png', kind: 'exterior' }] },
    { dir: photosDir, outDir: outChromaDir, strategy: 'chroma-baseplate', chromaColor: 'green' },
  );
  assert.equal(chromaRes.failed.length, 0);
  assert.equal(chromaRes.generated.length, 1);
  assert.equal(chromaRes.generated[0].patch.reviewed, false);
  assert.equal(chromaRes.generated[0].maskPath, 'chroma-baseplate:green');

  // 非标定垫图强制 strategy='mat' 必须诚实失败
  const failRes = await generateExternalMasks(
    { photos: [{ id: 'green_top', file: 'green_top.png', kind: 'exterior' }] },
    { dir: photosDir, outDir: path.join(tmpDir, 'masks-fail'), strategy: 'mat' },
  );
  assert.equal(failRes.generated.length, 0);
  assert.equal(failRes.failed.length, 1);
  assert.equal(failRes.failed[0].error, 'mat-not-detected');
});
