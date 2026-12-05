import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import {
  VoxelGrid,
  carveVisualHull,
  fitHullToParts,
  mapRgbToLdrawColor,
} from '../src/core/visual-hull.js';
import { planScaffold, generateScaffoldCode } from '../src/core/photo-convert.js';
import { preFilterPosesCpu, projectModelBoxesOrtho, scoreCpuProjection } from '../src/core/cpu-raster.js';
import { JOINT_W, runDiff, calibratePhoto } from '../src/core/diff.js';
import {
  extractPhotoMask,
  encodeBinaryPngBuffer,
  decodeBinaryPngMask,
  rehydratePhotoMask,
  createMaskEditorController,
} from '../src/viewer/photo-workbench.js';

const partsJson = JSON.parse(fs.readFileSync(new URL('../catalog/parts.json', import.meta.url), 'utf8')).parts;
const ldrawPartsJson = JSON.parse(fs.readFileSync(new URL('../catalog/parts-ldraw.json', import.meta.url), 'utf8')).parts;
const colorsJson = JSON.parse(fs.readFileSync(new URL('../catalog/colors.json', import.meta.url), 'utf8')).colors;
const catalog = { parts: mergeCatalogParts(ldrawPartsJson, partsJson), colors: colorsJson };

test('M2.1: carveVisualHull per-voxel RGB voting & fitHullToParts preserves multi-color layers', () => {
  const w = 80, h = 80;
  const rgbaFront = new Uint8Array(w * h * 4);
  const maskFront = new Uint8Array(w * h);
  for (let y = 10; y < 70; y++) {
    const isTop = y < 40;
    for (let x = 20; x < 60; x++) {
      const idx = y * w + x;
      maskFront[idx] = 1;
      rgbaFront[idx * 4] = isTop ? 180 : 30;      // Top Red (4: #B40000), bottom Blue (1: #1E5AA8)
      rgbaFront[idx * 4 + 1] = isTop ? 0 : 90;
      rgbaFront[idx * 4 + 2] = isTop ? 0 : 168;
      rgbaFront[idx * 4 + 3] = 255;
    }
  }
  const maskSide = new Uint8Array(w * h);
  for (let y = 10; y < 70; y++) {
    for (let x = 20; x < 60; x++) maskSide[y * w + x] = 1;
  }

  const grid = carveVisualHull(
    [
      { az: 0, el: 0, mask: maskFront, colorImg: rgbaFront, w, h, bbox: { minX: 20, minY: 10, maxX: 59, maxY: 69 } },
      { az: 90, el: 0, mask: maskSide, w, h, bbox: { minX: 20, minY: 10, maxX: 59, maxY: 69 } },
    ],
    { xStuds: 4, yPlates: 6, zStuds: 4 },
    { align: 'bbox' },
  );

  const bottomColor = grid.getColor(1, 0, 1);
  const topColor = grid.getColor(1, 3, 1);
  assert.notEqual(bottomColor, topColor, 'Top and bottom courses must vote distinct LDraw colors');
  assert.equal(mapRgbToLdrawColor(180, 0, 0), 4, 'Red #B40000 maps to LDraw 4');
  assert.equal(mapRgbToLdrawColor(30, 90, 168), 1, 'Blue #1E5AA8 maps to LDraw 1');

  const fitted = fitHullToParts(grid, { catalog });
  const bottomParts = fitted.model.parts.filter((p) => p.at[1] === 0);
  const topParts = fitted.model.parts.filter((p) => p.at[1] === 3);
  assert.ok(bottomParts.length > 0 && topParts.length > 0);
  assert.equal(bottomParts[0].color, 1);
  assert.equal(topParts[0].color, 4);
  const v = validate(fitted.model, catalog, { seamAudit: true });
  assert.equal(v.ok, true);
  assert.equal(v.errors.length, 0);
});

test('M2.1: fitHullToParts emits 4-direction slopes / curved slopes & clean seam-audited model', () => {
  // Base 6x6 course (y=0..2), stepped top 2x2 center (y=3..5) leaving 2-stud ledges on all 4 sides
  const grid = new VoxelGrid({ xStuds: 6, yPlates: 6, zStuds: 6 });
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 6; z++) {
      for (let x = 0; x < 6; x++) grid.set(x, y, z, 1, 71);
    }
  }
  for (let y = 3; y < 6; y++) {
    for (let z = 2; z < 4; z++) {
      for (let x = 2; x < 4; x++) grid.set(x, y, z, 1, 14);
    }
  }
  const fitted = fitHullToParts(grid, { catalog, useSlopes: true });
  const val = validate(fitted.model, catalog, { seamAudit: true });
  assert.equal(val.ok, true);
  assert.equal(val.errors.length, 0);
  const auditCodes = new Set(val.warnings.map((w) => w.code));
  assert.equal(auditCodes.has('seam-disconnected'), false);
  assert.equal(auditCodes.has('vertical-through-seam'), false);

  // Curved slope bevel on top 1-plate edge (e.g. 4x4 brick base + curved bevel top)
  const curvedGrid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) curvedGrid.set(x, y, z, 1, 4);
  for (let y = 3; y < 6; y++) for (let z = 1; z < 3; z++) for (let x = 0; x < 4; x++) curvedGrid.set(x, y, z, 1, 4);
  // Make curved profile: y=3 full row, y=4..5 narrower
  for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) curvedGrid.set(x, 3, z, 1, 4);
  const curvedFit = fitHullToParts(curvedGrid, { catalog, useSlopes: true, useCurvedSlopes: true });
  const cVal = validate(curvedFit.model, catalog, { seamAudit: true });
  assert.equal(cVal.ok, true);
  assert.equal(cVal.errors.length, 0);
});

test('M2.1: planScaffold + generateScaffoldCode emits runnable VISUAL_HULL_PARTS branch when visualHull exists', async () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1, y < 3 ? 1 : 4);
  const diagnosis = {
    solvedDimensions: { xStuds: 4, yPlates: 6, zStuds: 4 },
    visualHull: { grid, count: grid.count(), fillRatio: grid.fillRatio() },
  };
  const plan = planScaffold(diagnosis, { catalog });
  const code = generateScaffoldCode(plan, diagnosis, { modelName: 'hull-scaffold-test' });
  assert.match(code, /VISUAL_HULL_PARTS/);

  // 断言口径（2026-11-29 更新）：原先是匹配 `if (VISUAL_HULL_PARTS.length > 0) {` 这一行文本，
  // 那是**旧实现**的局部防御——它把该判断塞在 else 分支里，导致 Visual Hull 永远被构型模板顶掉。
  // 现在的实现把 Visual Hull 提到最外层判断（`useVisualHullBranch`），生成的代码直接
  // `for (const p of VISUAL_HULL_PARTS)` 逐件搭建。这里改为断言真正的行为：
  //   ① 生成代码存在消费 VISUAL_HULL_PARTS 的循环；
  //   ② 该分支确实以「实拍优先」的措辞出现，且不是被包在一个永不成立的 else 里。
  assert.match(code, /for \(const p of VISUAL_HULL_PARTS\)/, '必须生成消费 VISUAL_HULL_PARTS 的循环');
  assert.match(code, /Visual Hull 体素骨架/, '必须标注这是 Visual Hull 骨架分支');
  // 反向保护：Visual Hull 分支不得再被 fuselage 模板的 else 包裹（旧 bug 的形态）
  assert.ok(
    !/else\s*\{\s*if \(VISUAL_HULL_PARTS/.test(code),
    'VISUAL_HULL_PARTS 不得再嵌在 else 分支里（那会让构型模板永远顶掉实拍拟合结果）',
  );
});

test('M2.2: scoreCpuProjection matches JOINT_W formula & preFilterPosesCpu evaluates 480 poses', () => {
  const model = {
    meta: { name: 'cpu-proj-test', front: '+z' },
    parts: [
      { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'b2', part: '3001', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const target = projectModelBoxesOrtho(model, catalog, { az: 30, el: 15, w: 64, h: 64 });
  const photoMask = { mask: target.mask, w: 64, h: 64 };
  const res = scoreCpuProjection(photoMask, model, catalog, { az: 30, el: 15, w: 64, h: 64 });
  const expectedJoint =
    JOINT_W.iou * res.silhouetteIoU +
    JOINT_W.rawIou * res.silhouetteIoURaw +
    JOINT_W.structure * res.structureSim +
    JOINT_W.aspect * res.bboxAspectSim +
    JOINT_W.color * res.colorSim;
  assert.ok(Math.abs(res.jointScore - expectedJoint) < 1e-3);
  assert.equal(res.score, res.jointScore);

  const pre = preFilterPosesCpu(photoMask, model, catalog);
  assert.equal(pre.candidates.length, 480);
  assert.ok(pre.top.length > 0);
  assert.ok(pre.top[0].score > 0.7);
});

test('M2.2: runDiff and calibratePhoto work with noBrowser: true CPU raster fallback', async () => {
  const model = {
    meta: { name: 'nobrowser-test', front: '+z' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const dir = fs.mkdtempSync('bk-m2-nobrowser-');
  try {
    // Synthesize a clean photo using CPU projection colors so alignment is realistic
    const svg = `<svg width="200" height="200" xmlns="http://www.w3.org/2000/svg">
      <rect width="200" height="200" fill="#f5f5f7"/>
      <rect x="40" y="70" width="120" height="60" fill="#b40000"/>
    </svg>`;
    await sharp(Buffer.from(svg)).png().toFile(`${dir}/front.png`);
    const photoset = {
      format: 'brickbuild-photos',
      version: '0.2',
      photos: [{ id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, width: 200, height: 200, subject: [0.15, 0.3, 0.7, 0.4] }],
    };

    const diffReport = await runDiff(model, catalog, photoset, dir, { noBrowser: true, mode: 'joint' });
    assert.equal(diffReport.render?.method, 'cpu-approx');
    assert.equal(diffReport.provenance?.render?.values?.method, 'cpu-approx');
    assert.equal(diffReport.photos.length, 1);

    const cal = await calibratePhoto(model, catalog, `${dir}/front.png`, {
      dir,
      subject: photoset.photos[0].subject,
      noBrowser: true,
    });
    assert.equal(cal.render?.method, 'cpu-approx');
    assert.equal(cal.render?.candidatesEvaluated, 480);
    assert.ok(Number.isFinite(cal.best?.az));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M2.3: decodeBinaryPngMask & rehydratePhotoMask roundtrip PNG buffers and resizes cleanly', async () => {
  const srcMask = new Uint8Array(20 * 20);
  for (let y = 4; y < 16; y++) for (let x = 5; x < 15; x++) srcMask[y * 20 + x] = 1;
  const pngBuf = encodeBinaryPngBuffer(srcMask, 20, 20);
  const dec = await decodeBinaryPngMask(pngBuf);
  assert.equal(dec.width, 20);
  assert.equal(dec.height, 20);
  assert.deepEqual(dec.mask, srcMask);

  // Also test sharp compressed PNG + target resize (20x20 -> 40x40)
  const compressedPng = await sharp(Buffer.from(pngBuf)).png().toBuffer();
  const resized = await decodeBinaryPngMask(compressedPng, 40, 40);
  assert.equal(resized.width, 40);
  assert.equal(resized.height, 40);
  assert.equal(resized.mask[20 * 40 + 20], 1);
  assert.equal(resized.mask[0], 0);

  const photo = { id: 'p_rehydrate', width: 20, height: 20, maskData: null, maskReviewed: false, degraded: true, maskFile: '/masks/p_rehydrate.png' };
  const reh = await rehydratePhotoMask(photo, {
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => compressedPng.buffer.slice(compressedPng.byteOffset, compressedPng.byteOffset + compressedPng.byteLength) }),
  });
  assert.equal(reh.ok, true);
  assert.equal(photo.maskReviewed, true);
  assert.equal(photo.degraded, false);
  assert.deepEqual(photo.maskData, srcMask);
});

test('M2.3: mask editor undo/redo, polygon lasso, magic wand, and multi-bg extraction', () => {
  const photo = {
    width: 40,
    height: 40,
    maskData: new Uint8Array(40 * 40),
    rgba: new Uint8Array(40 * 40 * 4),
  };
  // Paint two-tone wall+table background + bright blue center patch
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 40; x++) {
      const i = (y * 40 + x) * 4;
      const inObj = x >= 12 && x < 28 && y >= 12 && y < 28;
      if (inObj) {
        photo.rgba[i] = 0; photo.rgba[i + 1] = 85; photo.rgba[i + 2] = 191; photo.rgba[i + 3] = 255;
      } else if (y < 20) {
        photo.rgba[i] = 245; photo.rgba[i + 1] = 245; photo.rgba[i + 2] = 245; photo.rgba[i + 3] = 255;
      } else {
        photo.rgba[i] = 139; photo.rgba[i + 1] = 90; photo.rgba[i + 2] = 43; photo.rgba[i + 3] = 255;
      }
    }
  }

  // Multi-bg cluster extraction removes both white top half and brown bottom half
  const multi = extractPhotoMask(photo.rgba, 40, 40, null);
  assert.equal(multi.mask[20 * 40 + 20], 1, 'Center blue object is foreground');
  assert.equal(multi.mask[2 * 40 + 2], 0, 'White wall top is background');
  assert.equal(multi.mask[37 * 40 + 2], 0, 'Brown table bottom is background');

  const ctrl = createMaskEditorController({ getPhoto: () => photo });
  // Polygon lasso fills a triangle/square [5,5]..[15,15]
  const lassoRes = ctrl.applyPolygonLasso(photo, [{ x: 4, y: 4 }, { x: 16, y: 4 }, { x: 16, y: 16 }, { x: 4, y: 16 }], 'brush');
  assert.equal(lassoRes.ok, true);
  assert.equal(photo.maskData[10 * 40 + 10], 1);
  assert.equal(ctrl.canUndo(), true);

  // Magic wand on blue center patch fills [12..27, 12..27]
  const wandRes = ctrl.applyMagicWand(photo, 20, 20, { fillMode: 'brush', tolerance: 18 });
  assert.equal(wandRes.ok, true);
  assert.equal(photo.maskData[25 * 40 + 25], 1);

  // Undo wand, keep lasso
  assert.equal(ctrl.undo(), true);
  assert.equal(photo.maskData[25 * 40 + 25], 0);
  assert.equal(photo.maskData[10 * 40 + 10], 1);
  assert.equal(ctrl.canRedo(), true);

  // Redo wand
  assert.equal(ctrl.redo(), true);
  assert.equal(photo.maskData[25 * 40 + 25], 1);
});
