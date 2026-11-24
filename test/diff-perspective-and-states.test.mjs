import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { runDiff } from '../src/core/diff.js';
import {
  resolveShotSubModel,
  projectModelBoxesPerspective,
} from '../src/core/diff/render-session.js';
import {
  parseJpegFocalLength,
  focalLengthToFovDeg,
  resolvePhotoFovDeg,
} from '../src/core/diff/exif.js';

function loadCatalog() {
  const partsBase = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
  const partsLdraw = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
  const colors = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;
  return { parts: mergeCatalogParts(partsLdraw, partsBase), colors };
}

/** 构造合法 TIFF EXIF APP1 段并插入 JPEG SOI 之后，供 sharp 解码与 EXIF 读取共同验证 */
function buildExifApp1Segment({ focalNum = 50, focalDen = 1, focal35mm = 50, bigEndian = false } = {}) {
  // TIFF header (8B) + IFD0 (2 + 12 + 4 = 18B) + ExifIFD (2 + 24 + 4 = 30B) + RATIONAL (8B) = 64B
  const tiff = Buffer.alloc(64);
  const w16 = (off, v) => (bigEndian ? tiff.writeUInt16BE(v, off) : tiff.writeUInt16LE(v, off));
  const w32 = (off, v) => (bigEndian ? tiff.writeUInt32BE(v >>> 0, off) : tiff.writeUInt32LE(v >>> 0, off));

  tiff.write(bigEndian ? 'MM' : 'II', 0, 'ascii');
  w16(2, 42);
  w32(4, 8); // IFD0 offset

  // IFD0 at 8: 1 entry (ExifIFD pointer 0x8769 -> offset 26)
  w16(8, 1);
  w16(10, 0x8769);
  w16(12, 4); // LONG
  w32(14, 1);
  w32(18, 26);
  w32(22, 0);

  // ExifIFD at 26: 2 entries
  w16(26, 2);
  // Entry 0: 0x920A FocalLength (RATIONAL -> offset 56)
  w16(28, 0x920a);
  w16(30, 5);
  w32(32, 1);
  w32(36, 56);
  // Entry 1: 0xA405 FocalLengthIn35mmFilm (SHORT = focal35mm)
  w16(40, 0xa405);
  w16(42, 3);
  w32(44, 1);
  w16(48, focal35mm);
  w32(52, 0);

  // Rational value at 56
  w32(56, focalNum);
  w32(60, focalDen);

  const exifHeader = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // "Exif\0\0"
  const payload = Buffer.concat([exifHeader, tiff]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);
  return app1;
}

function injectExifIntoJpeg(jpegBuf, app1) {
  assert.equal(jpegBuf[0], 0xff);
  assert.equal(jpegBuf[1], 0xd8);
  return Buffer.concat([jpegBuf.subarray(0, 2), app1, jpegBuf.subarray(2)]);
}

async function projToPhotoPng(proj) {
  const { w, h, rgba, mask } = proj;
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mask[i]) {
      out[o] = rgba[o];
      out[o + 1] = rgba[o + 1];
      out[o + 2] = rgba[o + 2];
      out[o + 3] = 255;
    } else {
      out[o] = 240;
      out[o + 1] = 240;
      out[o + 2] = 240;
      out[o + 3] = 255;
    }
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

async function projToPhotoJpeg(proj) {
  const png = await projToPhotoPng(proj);
  return sharp(png).jpeg({ quality: 95 }).toBuffer();
}

function makeMechAndModuleModel() {
  return {
    modules: [
      { id: 'base', label: '底座' },
      { id: 'roof', label: '屋顶' },
    ],
    mechanisms: [
      {
        id: 'door',
        label: '侧门',
        type: 'hinge',
        parts: ['p_door'],
        pivot: [4, 3, 2],
        axis: [0, 1, 0],
        range: [0, 90],
        default: 0,
      },
      {
        id: 'roof_lift',
        label: '可拆顶盖',
        type: 'removable',
        parts: ['p_roof'],
        offset: [0, 12, 0],
        default: 0,
      },
    ],
    parts: [
      { id: 'p_base_l', part: '3001', color: 71, at: [0, 0, 0], rot: 0, module: 'base' },
      { id: 'p_base_r', part: '3001', color: 71, at: [4, 0, 0], rot: 0, module: 'base' },
      { id: 'p_door', part: '3004', color: 4, at: [4, 3, 0], rot: 0, module: 'base' },
      { id: 'p_roof', part: '3001', color: 1, at: [2, 6, 0], rot: 0, module: 'roof' },
    ],
  };
}

test('exif：parseJpegFocalLength 与 focalLengthToFovDeg 支持小端/大端 EXIF 及非 JPEG 回退', async () => {
  const rawJpeg = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 220, g: 220, b: 220 } },
  }).jpeg().toBuffer();

  // 无 EXIF 的纯 JPEG 与 PNG 回退
  assert.equal(parseJpegFocalLength(rawJpeg), null);
  const pngBuf = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 100, g: 100, b: 100 } },
  }).png().toBuffer();
  assert.equal(parseJpegFocalLength(pngBuf), null);
  assert.deepEqual(resolvePhotoFovDeg(pngBuf, { fov: 'exif' }), { fov: 38, source: 'default', exif: null });

  // 小端 50mm 等效焦距
  const leJpeg = injectExifIntoJpeg(rawJpeg, buildExifApp1Segment({ focalNum: 50, focalDen: 1, focal35mm: 50, bigEndian: false }));
  const parsedLe = parseJpegFocalLength(leJpeg);
  assert.ok(parsedLe);
  assert.equal(parsedLe.focalLengthMm, 50);
  assert.equal(parsedLe.focalLength35mm, 50);
  const fov50 = focalLengthToFovDeg(50, 24);
  assert.ok(Math.abs(fov50 - 26.9915) < 0.05, `50mm 垂直视场角应≈26.99°，实际 ${fov50}`);

  // 大端 35mm 等效焦距
  const beJpeg = injectExifIntoJpeg(rawJpeg, buildExifApp1Segment({ focalNum: 70, focalDen: 2, focal35mm: 35, bigEndian: true }));
  const parsedBe = parseJpegFocalLength(beJpeg);
  assert.ok(parsedBe);
  assert.equal(parsedBe.focalLengthMm, 35);
  assert.equal(parsedBe.focalLength35mm, 35);
  const resolved = resolvePhotoFovDeg(beJpeg, { fov: 'exif' });
  assert.equal(resolved.source, 'exif');
  assert.ok(Math.abs(resolved.fov - 37.849) < 0.05, `35mm 垂直视场角应≈37.85°，实际 ${resolved.fov}`);

  // 显式数字优先级高于 EXIF
  assert.equal(resolvePhotoFovDeg(beJpeg, { fov: 45 }).fov, 45);
  assert.equal(focalLengthToFovDeg(0), null);
});

test('runDiff 默认不变性（ortho + 仅闭合态）：open/half 与 module 仍跳过或忽略，且无异常时不产出 prescriptions', async () => {
  const cat = loadCatalog();
  const model = makeMechAndModuleModel();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-diff-inv-'));
  try {
    const frontProj = projectModelBoxesOrtho(model, cat, { az: 0, el: 5, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'front_0.png'), await projToPhotoPng(frontProj));
    fs.writeFileSync(path.join(tmpDir, 'door_half.png'), await projToPhotoPng(frontProj));
    fs.writeFileSync(path.join(tmpDir, 'roof_mod.png'), await projToPhotoPng(frontProj));

    const photosSet = {
      photos: [
        { id: 'front_0', file: 'front_0.png', kind: 'exterior', azimuth: 0, elevation: 5, state: 'closed' },
        { id: 'door_half', file: 'door_half.png', kind: 'exterior', mechanism: 'door', state: 'half', azimuth: 0, elevation: 5 },
        { id: 'roof_mod', file: 'roof_mod.png', kind: 'module', module: 'roof', azimuth: 0, elevation: 5 },
      ],
    };

    const outDir = path.join(tmpDir, 'out');
    const report = await runDiff(model, cat, photosSet, tmpDir, {
      outDir,
      width: 320,
      height: 320,
      mode: 'fixed',
      noBrowser: true,
    });

    assert.equal(report.photos.length, 1, '默认路径只应评估闭合 exterior 照片');
    assert.equal(report.photos[0].id, 'front_0');
    assert.equal(report.photos[0].projection, undefined, '默认 ortho 模式不写 projection 字段');
    assert.equal(report.photos[0].prescriptions, undefined, '一致模型不得幻觉产出 prescriptions');
    assert.ok(report.skipped.some((s) => s.id === 'door_half'), '默认必须继续跳过 half 机关照片');
    assert.ok(fs.existsSync(path.join(outDir, 'front_0.png')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff M11 透视模式 + M13 机关非闭合态与模块局部拆解对账 + M9 prescriptions 挂载', async () => {
  const cat = loadCatalog();
  const model = makeMechAndModuleModel();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-diff-m11-m13-'));
  try {
    // 1. 透视照片（带 50mm EXIF）
    const perspProj = projectModelBoxesPerspective(model, cat, { az: 0, el: 5, w: 320, h: 320, fov: 26.9915 });
    const rawJpeg = await projToPhotoJpeg(perspProj);
    const exifJpeg = injectExifIntoJpeg(rawJpeg, buildExifApp1Segment({ focalNum: 50, focalDen: 1, focal35mm: 50 }));
    fs.writeFileSync(path.join(tmpDir, 'persp_exif.jpg'), exifJpeg);
    fs.writeFileSync(path.join(tmpDir, 'persp_fallback.png'), await projToPhotoPng(perspProj));

    const perspReport = await runDiff(model, cat, {
      photos: [
        { id: 'persp_exif', file: 'persp_exif.jpg', kind: 'exterior', azimuth: 0, elevation: 5 },
        { id: 'persp_fallback', file: 'persp_fallback.png', kind: 'exterior', azimuth: 0, elevation: 5 },
      ],
    }, tmpDir, {
      outDir: path.join(tmpDir, 'out-persp'),
      width: 320,
      height: 320,
      mode: 'fixed',
      noBrowser: true,
      projection: 'perspective',
      fov: 'exif',
    });

    assert.equal(perspReport.photos.length, 2);
    const rExif = perspReport.photos.find((r) => r.id === 'persp_exif');
    const rFallback = perspReport.photos.find((r) => r.id === 'persp_fallback');
    assert.equal(rExif.projection, 'perspective');
    assert.equal(rExif.fovSource, 'exif');
    assert.ok(Math.abs(rExif.fovUsed - 26.99) < 0.05);
    assert.ok(rExif.silhouetteIoU > 0.90, `透视匹配 IoU=${rExif.silhouetteIoU} 应 > 0.90`);
    assert.equal(rFallback.projection, 'perspective');
    assert.equal(rFallback.fovSource, 'default');
    assert.equal(rFallback.fovUsed, 38);

    // 2. M13：includeMechanismStates + includeModules
    const doorOpenModel = resolveShotSubModel(model, cat, { mech: { door: 90 } });
    const doorHalfModel = resolveShotSubModel(model, cat, { mech: { door: 45 } });
    const roofModModel = resolveShotSubModel(model, cat, { partsFilter: { module: 'roof' } });
    const interiorBaseModel = resolveShotSubModel(model, cat, {
      mech: { roof_lift: 1 },
      omitRemoved: true,
      partsFilter: { module: 'base' },
    });

    fs.writeFileSync(path.join(tmpDir, 'door_open.png'), await projToPhotoPng(projectModelBoxesOrtho(doorOpenModel, cat, { az: 0, el: 5, w: 320, h: 320 })));
    fs.writeFileSync(path.join(tmpDir, 'door_half.png'), await projToPhotoPng(projectModelBoxesOrtho(doorHalfModel, cat, { az: 0, el: 5, w: 320, h: 320 })));
    fs.writeFileSync(path.join(tmpDir, 'roof_mod.png'), await projToPhotoPng(projectModelBoxesOrtho(roofModModel, cat, { az: 0, el: 5, w: 320, h: 320 })));
    fs.writeFileSync(path.join(tmpDir, 'interior_base.png'), await projToPhotoPng(projectModelBoxesOrtho(interiorBaseModel, cat, { az: 0, el: 88, w: 320, h: 320 })));

    const m13Report = await runDiff(model, cat, {
      photos: [
        { id: 'door_open', file: 'door_open.png', kind: 'mechanism', mechanism: 'door', state: 'open', azimuth: 0, elevation: 5 },
        { id: 'door_half', file: 'door_half.png', kind: 'exterior', mechanism: 'door', state: 'half', azimuth: 0, elevation: 5 },
        { id: 'roof_mod', file: 'roof_mod.png', kind: 'module', module: 'roof', azimuth: 0, elevation: 5 },
        { id: 'interior_base', file: 'interior_base.png', kind: 'interior', mechanism: 'roof_lift', state: 'open', module: 'base', azimuth: 0, elevation: 88 },
      ],
    }, tmpDir, {
      outDir: path.join(tmpDir, 'out-m13'),
      width: 320,
      height: 320,
      mode: 'fixed',
      noBrowser: true,
      includeMechanismStates: true,
      includeModules: true,
    });

    assert.equal(m13Report.skipped.length, 0, '启用 includeMechanismStates 后 open/half 不应被跳过');
    assert.equal(m13Report.photos.length, 4);

    const rowDoorOpen = m13Report.photos.find((r) => r.id === 'door_open');
    const rowDoorHalf = m13Report.photos.find((r) => r.id === 'door_half');
    const rowRoof = m13Report.photos.find((r) => r.id === 'roof_mod');
    const rowInterior = m13Report.photos.find((r) => r.id === 'interior_base');

    assert.equal(rowDoorOpen.mechanism, 'door');
    assert.equal(rowDoorOpen.state, 'open');
    assert.equal(rowDoorOpen.mechValue, 90);
    assert.ok(rowDoorOpen.silhouetteIoU > 0.90, `door_open IoU=${rowDoorOpen.silhouetteIoU}`);

    assert.equal(rowDoorHalf.mechanism, 'door');
    assert.equal(rowDoorHalf.state, 'half');
    assert.equal(rowDoorHalf.mechValue, 45);
    assert.ok(rowDoorHalf.silhouetteIoU > 0.90, `door_half IoU=${rowDoorHalf.silhouetteIoU}`);

    assert.equal(rowRoof.source, 'module');
    assert.equal(rowRoof.module, 'roof');
    assert.ok(rowRoof.silhouetteIoU > 0.95, `roof_mod IoU=${rowRoof.silhouetteIoU}`);

    assert.equal(rowInterior.source, 'interior');
    assert.equal(rowInterior.module, 'base');
    assert.ok(rowInterior.silhouetteIoU > 0.90, `interior_base IoU=${rowInterior.silhouetteIoU}`);

    // 3. M9 处方接线验证：实拍对称双翼（中央高塔锚定质心）vs 模型缺右翼 → 挂载 missing-hand 处方
    const symPhotoModel = {
      parts: [
        { id: 'c0', part: '3003', color: 71, at: [-1, 0, 0], rot: 0 },
        { id: 'c1', part: '3003', color: 71, at: [-1, 3, 0], rot: 0 },
        { id: 'c2', part: '3003', color: 71, at: [-1, 6, 0], rot: 0 },
        { id: 'c3', part: '3003', color: 71, at: [-1, 9, 0], rot: 0 },
        { id: 'wl', part: '3001', color: 71, at: [-5, 0, 0], rot: 0 },
        { id: 'wr', part: '3001', color: 71, at: [1, 0, 0], rot: 0 },
      ],
    };
    const missingRightModel = {
      parts: symPhotoModel.parts.filter((p) => p.id !== 'wr'),
    };
    const symProj = projectModelBoxesOrtho(symPhotoModel, cat, { az: 0, el: 0, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'sym_front.png'), await projToPhotoPng(symProj));

    const rxReport = await runDiff(missingRightModel, cat, {
      photos: [{ id: 'sym_front', file: 'sym_front.png', kind: 'exterior', azimuth: 0, elevation: 0 }],
    }, tmpDir, {
      outDir: path.join(tmpDir, 'out-rx'),
      width: 320,
      height: 320,
      mode: 'fixed',
      noBrowser: true,
    });

    const rxRow = rxReport.photos[0];
    assert.ok(Array.isArray(rxRow.prescriptions) && rxRow.prescriptions.length >= 1, '单侧缺臂应产出 prescriptions');
    assert.ok(rxRow.prescriptions.some((p) => p.code === 'missing-hand'), '应命中 missing-hand 处方');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
