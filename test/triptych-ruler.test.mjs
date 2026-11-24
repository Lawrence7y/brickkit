import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PLATE, mergeCatalogParts } from '../src/core/core.js';
import { projectModelBoxesOrtho, computeModelOrthoProjection } from '../src/core/cpu-raster.js';
import {
  pairWith,
  writeTriptych,
  computeTriptychGridTicks,
  selectPeripheralPartLabels,
  computeBBoxIoU,
  mapRenderPointToDiff,
  evaluateStructuralGate,
} from '../src/core/diff/attribution.js';

function loadTestCatalog() {
  const partsBase = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
  const partsLdraw = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
  const colors = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;
  return { parts: mergeCatalogParts(partsLdraw, partsBase), colors };
}

function makeAsymmetricModel() {
  // 8×4×6 格级不对称拼搭体：X∈[0..8], Y∈[0..6] plates, Z∈[0..4]
  return {
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0 },   // 2×4 brick at X=[0..4], Y=[0..3], Z=[0..2]
      { id: 'p2', part: '3001', color: 1, at: [4, 0, 0], rot: 0 },   // 2×4 brick at X=[4..8], Y=[0..3], Z=[0..2]
      { id: 'p3', part: '3001', color: 14, at: [0, 3, 2], rot: 0 },  // 2×4 brick at X=[0..4], Y=[3..6], Z=[2..4]
      { id: 'p4', part: '3005', color: 15, at: [7, 3, 0], rot: 0 },  // 1×1 brick at X=[7..8], Y=[3..6], Z=[0..1]
    ],
  };
}

async function rawRgbaToPng(rgba, w, h) {
  return sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.length), {
    raw: { width: w, height: h, channels: 4 },
  }).png().toBuffer();
}

function buildSyntheticPhotoMaskFromProj(proj) {
  // 生成白底前景不透明图作为实拍 A（使 extractPhotoMask 干净提取出前景）
  const { w, h, rgba, mask } = proj;
  const out = new Uint8Array(w * h * 4);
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
  return { mask, rgba: out, w, h };
}

test('computeTriptychGridTicks：四向+顶底正交视角坐标轴方向与像素对齐精确', () => {
  const catalog = loadTestCatalog();
  const model = makeAsymmetricModel();
  const W = 512, H = 512;

  const cases = [
    { az: 0, el: 0, roll: 0, hAxis: 'x', hSign: 1, vAxis: 'y', vSign: 1, pxDir: 1, pyDir: -1 },
    { az: 90, el: 0, roll: 0, hAxis: 'z', hSign: -1, vAxis: 'y', vSign: 1, pxDir: -1, pyDir: -1 },
    { az: 180, el: 0, roll: 0, hAxis: 'x', hSign: -1, vAxis: 'y', vSign: 1, pxDir: -1, pyDir: -1 },
    { az: 270, el: 0, roll: 0, hAxis: 'z', hSign: 1, vAxis: 'y', vSign: 1, pxDir: 1, pyDir: -1 },
    { az: 0, el: 88, roll: 0, hAxis: 'x', hSign: 1, vAxis: 'z', vSign: -1, pxDir: 1, pyDir: 1 },
    { az: 0, el: -88, roll: 0, hAxis: 'x', hSign: 1, vAxis: 'z', vSign: 1, pxDir: 1, pyDir: -1 },
    { az: 0, el: 0, roll: 90, hAxis: 'y', hSign: 1, vAxis: 'x', vSign: -1, pxDir: 1, pyDir: 1 },
  ];

  for (const c of cases) {
    const res = computeTriptychGridTicks({
      model,
      catalog,
      az: c.az,
      el: c.el,
      roll: c.roll,
      w: W,
      h: H,
      step: 1,
      labelEvery: 4,
    });
    assert.ok(res, `az=${c.az} el=${c.el} 应返回刻度结构`);
    assert.equal(res.horizontal.axis, c.hAxis, `az=${c.az} el=${c.el} roll=${c.roll} horizontal axis`);
    assert.equal(res.horizontal.sign, c.hSign, `az=${c.az} el=${c.el} roll=${c.roll} horizontal sign`);
    assert.equal(res.vertical.axis, c.vAxis, `az=${c.az} el=${c.el} roll=${c.roll} vertical axis`);
    assert.equal(res.vertical.sign, c.vSign, `az=${c.az} el=${c.el} roll=${c.roll} vertical sign`);
    assert.ok(res.hTicks.length >= 2, `az=${c.az} el=${c.el} 应有多个水平刻度`);
    assert.ok(res.vTicks.length >= 2, `az=${c.az} el=${c.el} 应有多个垂直刻度`);

    const proj = computeModelOrthoProjection(model, catalog, { az: c.az, el: c.el, roll: c.roll, w: W, h: H });
    const [cx, cy, cz] = proj.center;

    // 校验水平刻度严格单调方向及与 projectPoint 数学一致
    for (let i = 0; i < res.hTicks.length; i++) {
      const t = res.hTicks[i];
      const wx = t.axis === 'x' ? t.coord : cx;
      const wy = t.axis === 'y' ? t.coord * PLATE : cy;
      const wz = t.axis === 'z' ? t.coord : cz;
      const [ex] = proj.project(wx, wy, wz);
      assert.ok(Math.abs(t.px - ex) < 0.05, `水平刻度 px=${t.px} 应匹配投影 ${ex}`);
      if (i > 0) {
        const delta = t.px - res.hTicks[i - 1].px;
        assert.ok(delta * c.pxDir > 0, `az=${c.az} roll=${c.roll} 水平刻度应按方向 ${c.pxDir} 单调，实得 Δpx=${delta}`);
      }
    }

    // 校验垂直刻度严格单调方向及与 projectPoint 数学一致
    for (let i = 0; i < res.vTicks.length; i++) {
      const t = res.vTicks[i];
      const wx = t.axis === 'x' ? t.coord : cx;
      const wy = t.axis === 'y' ? t.coord * PLATE : cy;
      const wz = t.axis === 'z' ? t.coord : cz;
      const [, ey] = proj.project(wx, wy, wz);
      assert.ok(Math.abs(t.py - ey) < 0.05, `垂直刻度 py=${t.py} 应匹配投影 ${ey}`);
      if (i > 0) {
        const delta = t.py - res.vTicks[i - 1].py;
        assert.ok(delta * c.pyDir > 0, `az=${c.az} el=${c.el} roll=${c.roll} 垂直刻度应按方向 ${c.pyDir} 单调，实得 Δpy=${delta}`);
      }
    }
  }
});

test('selectPeripheralPartLabels：优先保留多余/外围零件且标注框互不重叠', () => {
  const catalog = loadTestCatalog();
  const model = {
    parts: [
      { id: 'inner', part: '3005', color: 15, at: [3, 0, 1], rot: 0 },
      { id: 'outer_l', part: '3001', color: 4, at: [0, 0, 0], rot: 0 },
      { id: 'outer_r', part: '3001', color: 1, at: [6, 0, 0], rot: 0 },
      { id: 'outer_top', part: '3005', color: 14, at: [3, 6, 1], rot: 0 },
      { id: 'crowded_1', part: '3024', color: 4, at: [6, 3, 0], rot: 0 },
      { id: 'crowded_2', part: '3024', color: 4, at: [6, 4, 0], rot: 0 },
    ],
  };
  const proj = computeModelOrthoProjection(model, catalog, { az: 0, el: 0, w: 512, h: 512 });
  const labels = selectPeripheralPartLabels(proj, {
    maxLabels: 10,
    attribution: { excessParts: [{ part: 'inner', count: 500 }] },
  });
  assert.ok(labels.length >= 2, '应选出外围或多余零件标签');
  assert.equal(labels[0].id, 'inner', '被归因为 excessParts 的零件应获得最高优先级');

  // 所有选中的包围盒两两无碰撞重叠
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const a = labels[i].box;
      const b = labels[j].box;
      const overlap = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      assert.equal(overlap, false, `标签 ${labels[i].text} 与 ${labels[j].text} 不应重叠`);
    }
  }
});

test('writeTriptych：向后兼容（无 gridMeta）与带坐标尺叠加导出 PNG 且不改变 diff 数值', async () => {
  const catalog = loadTestCatalog();
  const model = makeAsymmetricModel();
  const W = 256, H = 256;
  const projB = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: W, h: H });
  const modelPhoto = {
    parts: [
      ...model.parts,
      { id: 'extra_photo', part: '3001', color: 4, at: [0, 6, 0], rot: 0 },
    ],
  };
  const projA = projectModelBoxesOrtho(modelPhoto, catalog, { az: 0, el: 0, w: W, h: H });
  const A = buildSyntheticPhotoMaskFromProj(projA);
  const renderPng = await rawRgbaToPng(projB.rgba, W, H);
  const pair = await pairWith(A, renderPng, { height: H });

  const snapshot = {
    score: pair.score,
    jointScore: pair.jointScore,
    silhouetteIoU: pair.silhouetteIoU,
    structureSim: pair.structureSim,
    gate: evaluateStructuralGate([
      {
        id: 'front_0',
        kind: 'exterior',
        score: pair.jointScore,
        silhouetteIoU: pair.silhouetteIoU,
        colorSim: pair.colorSim,
        structureSim: pair.structureSim,
        positionSim: pair.positionSim,
        peripheralIoU: pair.peripheralIoU,
        photoSymmetry: pair.photoSymmetry,
        renderSymmetry: pair.renderSymmetry,
        chiralMismatch: pair.chiralMismatch,
        degraded: false,
      },
    ]),
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-ruler-'));
  try {
    const plainFile = path.join(tmpDir, 'plain.png');
    const rulerFile = path.join(tmpDir, 'ruler.png');

    // 1. 不传第三参数：完全向后兼容
    const plainRes = await writeTriptych(plainFile, pair);
    assert.equal(plainRes.drawn, false);
    assert.ok(fs.existsSync(plainFile));

    // 2. 传投影元数据：绘制坐标尺与零件 ID
    const rulerRes = await writeTriptych(rulerFile, pair, {
      model,
      catalog,
      az: 0,
      el: 0,
      roll: 0,
      step: 1,
      labelEvery: 4,
      drawParts: true,
    });
    assert.equal(rulerRes.drawn, true, `期望绘制坐标尺成功，实际 ${JSON.stringify(rulerRes)}`);
    assert.ok(rulerRes.bboxIoU >= 0.98, `bboxIoU=${rulerRes.bboxIoU} 应 ≥ 0.98`);
    assert.ok(rulerRes.hTicks >= 4 && rulerRes.vTicks >= 4);
    assert.ok(rulerRes.partLabels >= 1);

    // 验证分数对象未被任何修改
    assert.equal(pair.score, snapshot.score);
    assert.equal(pair.jointScore, snapshot.jointScore);
    assert.equal(pair.silhouetteIoU, snapshot.silhouetteIoU);
    assert.equal(pair.structureSim, snapshot.structureSim);

    const gap = 4;
    const expectedW = A.w + projB.w + pair.W + gap * 2;
    const plainImg = await sharp(plainFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const rulerImg = await sharp(rulerFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    assert.equal(plainImg.info.width, expectedW);
    assert.equal(plainImg.info.height, pair.H);
    assert.equal(rulerImg.info.width, expectedW);
    assert.equal(rulerImg.info.height, pair.H);

    // 统计各栏与无标尺基线相比发生视觉变化的像素（验证：左栏实拍不变，中栏渲染与右栏差异均有可见标尺像素）
    const countDiffPixels = (x0, x1) => {
      let changed = 0;
      for (let y = 0; y < pair.H; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * expectedW + x) * 4;
          const dr = Math.abs(rulerImg.data[i] - plainImg.data[i]);
          const dg = Math.abs(rulerImg.data[i + 1] - plainImg.data[i + 1]);
          const db = Math.abs(rulerImg.data[i + 2] - plainImg.data[i + 2]);
          if (dr + dg + db > 8) changed++;
        }
      }
      return changed;
    };

    const photoChanged = countDiffPixels(0, A.w);
    const renderChanged = countDiffPixels(A.w + gap, A.w + gap + projB.w);
    const diffChanged = countDiffPixels(A.w + projB.w + gap * 2, expectedW);

    assert.equal(photoChanged, 0, '实拍栏（左栏）绝不能叠加坐标尺');
    assert.ok(renderChanged > 100, `渲染栏（中栏）应有可见坐标尺与标注像素，实际 ${renderChanged}`);
    assert.ok(diffChanged > 100, `差异栏（右栏）应有可见坐标尺与标注像素，实际 ${diffChanged}`);

    // 3. 对齐自检闸门：渲染 bbox 与投影 bbox 严重错位时必须拒画坐标尺
    const mismatchFile = path.join(tmpDir, 'mismatch.png');
    const tallModel = {
      parts: [
        ...model.parts,
        { id: 'tall_tower', part: '3001', color: 4, at: [0, 18, 0], rot: 0 },
      ],
    };
    const mismatchRes = await writeTriptych(mismatchFile, pair, {
      model: tallModel,
      catalog,
      az: 0,
      el: 0,
    });
    assert.equal(mismatchRes.drawn, false);
    assert.equal(mismatchRes.rulerSkipped, 'transform-mismatch');
    assert.ok(mismatchRes.bboxIoU < 0.85, `错位模型 bboxIoU=${mismatchRes.bboxIoU} 应 < 0.85`);
    assert.ok(mismatchRes.cpuBBox && mismatchRes.renderBBox);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mapRenderPointToDiff 与 computeBBoxIoU：配准平移/缩放及重合度纯函数验证', () => {
  assert.equal(computeBBoxIoU({ minX: 10, minY: 10, maxX: 20, maxY: 20 }, { minX: 10, minY: 10, maxX: 20, maxY: 20 }), 1);
  assert.equal(computeBBoxIoU({ minX: 0, minY: 0, maxX: 5, maxY: 5 }, { minX: 10, minY: 10, maxX: 15, maxY: 15 }), 0);

  const [dx, dy] = mapRenderPointToDiff(110, 90, {
    ca: { x: 150, y: 120 },
    cb: { x: 100, y: 100 },
    scale: 2,
  });
  assert.equal(dx, 170);
  assert.equal(dy, 100);
});
