import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { carveVisualHull, fitHullToParts, resolveViewPose, analyzeVisualHullViews, cleanMaskForHull, VoxelGrid } from '../src/core/visual-hull.js';
import { diagnoseConversion, buildBaselineModel } from '../src/core/photo-convert.js';
import { validate, mergeCatalogParts } from '../src/core/core.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

/** 与 scaffold-absolute-scale 同一口径的合并目录（LDraw 优先，parts.json 兜底）。 */
let MERGED_CATALOG = null;
function getMergedCatalog() {
  if (!MERGED_CATALOG) {
    const ldraw = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
    MERGED_CATALOG = { parts: mergeCatalogParts(ldraw.parts, catalog.parts) };
  }
  return MERGED_CATALOG;
}

function encodeMaskAsPng(rgba, w, h, { padLeft = 0, padRight = 0, padTop = 0, padBottom = 0, bg = [255, 255, 255] } = {}) {
  const outW = w + padLeft + padRight;
  const outH = h + padTop + padBottom;
  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = `rgb(${bg[0]}, ${bg[1]}, ${bg[2]})`;
  ctx.fillRect(0, 0, outW, outH);

  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const a = rgba[i * 4 + 3];
    if (a > 0) {
      img.data[i * 4] = rgba[i * 4];
      img.data[i * 4 + 1] = rgba[i * 4 + 1];
      img.data[i * 4 + 2] = rgba[i * 4 + 2];
      img.data[i * 4 + 3] = 255;
    } else {
      img.data[i * 4] = bg[0];
      img.data[i * 4 + 1] = bg[1];
      img.data[i * 4 + 2] = bg[2];
      img.data[i * 4 + 3] = 255;
    }
  }
  ctx.putImageData(img, padLeft, padTop);
  return canvas.toBuffer('image/png');
}

function rotateRgbaBufferCw(rgba, w, h, deg) {
  const k = ((Math.round(deg / 90) % 4) + 4) % 4;
  if (k === 0) return { rgba, w, h };
  const [nw, nh] = k % 2 ? [h, w] : [w, h];
  const out = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      let sx, sy;
      if (k === 1) { sx = y; sy = h - 1 - x; }
      else if (k === 2) { sx = w - 1 - x; sy = h - 1 - y; }
      else { sx = w - 1 - y; sy = x; }
      const si = (sy * w + sx) * 4;
      const di = (y * nw + x) * 4;
      out[di] = rgba[si]; out[di + 1] = rgba[si + 1]; out[di + 2] = rgba[si + 2]; out[di + 3] = rgba[si + 3];
    }
  }
  return { rgba: out, w: nw, h: nh };
}

const lShapeModel = {
  meta: { name: 'gt-L-shape', front: '+z' },
  parts: [
    { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'p2', part: '3001', color: 4, at: [0, 0, 2], rot: 0, step: 1 },
    { id: 'p3', part: '3001', color: 4, at: [0, 0, 4], rot: 0, step: 1 },
    { id: 'p4', part: '3003', color: 1, at: [0, 3, 0], rot: 0, step: 2 },
  ],
};

test('S11/FR-07: fitHullToParts stamps status="inferred" on all generated parts', () => {
  const vFront = projectModelBoxesOrtho(lShapeModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
  const vRight = projectModelBoxesOrtho(lShapeModel, catalog, { az: 90, el: 0, w: 160, h: 160 });
  const grid = carveVisualHull([
    { az: 0, el: 0, mask: vFront.mask, w: 160, h: 160 },
    { az: 90, el: 0, mask: vRight.mask, w: 160, h: 160 },
  ], { xStuds: 4, yPlates: 6, zStuds: 6 });
  const fitted = fitHullToParts(grid, { catalog });
  assert.ok(fitted.parts.length >= 4);
  assert.ok(fitted.parts.every((p) => p.status === 'inferred'), 'all VH parts must default to status="inferred"');
  assert.equal(validate(fitted.model, catalog, { seamAudit: true }).ok, true);
});

test('S11/FR-07: diagnoseConversion uses tight maskBBox on padded/cropped inputs (no full-image shrinkage)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vh-pad-'));
  try {
    const fProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
    const rProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 90, el: 0, w: 160, h: 160 });

    // Whitespace padding on front (no subject) & shifted off-center crop with [x,y,w,h] subject box on side
    fs.writeFileSync(path.join(tmpDir, 'front.png'), encodeMaskAsPng(fProj.rgba, 160, 160, { padLeft: 40, padRight: 40, padTop: 40, padBottom: 40 }));
    fs.writeFileSync(path.join(tmpDir, 'right.png'), encodeMaskAsPng(rProj.rgba, 160, 160, { padLeft: 20, padRight: 140, padTop: 30, padBottom: 90 }));

    const photoSet = {
      photos: [
        { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' },
        { id: 'right', file: 'right.png', kind: 'exterior', azimuth: 90, elevation: 0, roll: 0, state: 'closed', subject: [20 / 320, 30 / 280, 160 / 320, 160 / 280] },
      ],
    };

    const diag = await diagnoseConversion(lShapeModel, catalog, photoSet, tmpDir, { noRender: true, visualHull: true });
    assert.equal(diag.visualHull.strategyUsed, 'visual-hull');
    assert.equal(diag.visualHull.degraded, false);
    assert.equal(diag.visualHull.reason, 'ok');
    assert.equal(diag.visualHull.usableViews.length, 2);
    assert.ok(diag.visualHull.fitStats && diag.visualHull.fitStats.totalParts >= 4);
    for (const uv of diag.visualHull.usableViews) {
      assert.ok(uv.bbox.minX > 5 && uv.bbox.maxX < 310, `expected tight maskBBox, got ${JSON.stringify(uv.bbox)}`);
    }
    // Without tight maskBBox, heavy padding shrinks carved volume drastically (< 30 vs 84)
    assert.ok(diag.visualHull.voxelCount >= 72 && diag.visualHull.voxelCount <= 96, `expected ~84 voxels, got ${diag.visualHull.voxelCount}`);

    // 拟合出的零件必须**整份**挂在 diagnosis.visualHull 上，而不是只留 stats。
    // 回归背景：`vh-diagnose.js` 早先把 fitHullToParts 的返回值拆开、只取 stats，
    // parts/model/courses 全丢在局部作用域里；下游 planScaffold 判 `visualHull.parts?.length`
    // 永远是 0，于是 Visual Hull 脚手架分支在任何输入下都不会触发——
    // 用户看到的是「纯照片模式只能出矩形/模板骨架」，而根因与雕刻质量无关。
    assert.ok(Array.isArray(diag.visualHull.parts), 'diagnosis.visualHull.parts 必须是数组（不能只留 fitStats）');
    assert.ok(diag.visualHull.parts.length >= 4, `visualHull.parts 至少应有 4 件，实际 ${diag.visualHull.parts.length}`);
    assert.equal(
      diag.visualHull.parts.length,
      diag.visualHull.fitStats.totalParts,
      'parts 数量必须与 fitStats.totalParts 一致（两处口径分裂说明有一条路径没跟上）',
    );
    for (const p of diag.visualHull.parts.slice(0, 6)) {
      assert.ok(typeof p.part === 'string' && p.part, 'visualHull.parts 每项必须有 part');
      assert.ok(Array.isArray(p.at) && p.at.length === 3, 'visualHull.parts 每项必须有 at:[x,y,z]');
      assert.ok(Number.isFinite(p.color), 'visualHull.parts 每项必须有 color');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S11/FR-07: deduplicates near-duplicate views & marks 180° collinear-only as band-fallback degraded', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vh-cov-'));
  try {
    const fProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
    const bProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 180, el: 0, w: 160, h: 160 });
    fs.writeFileSync(path.join(tmpDir, 'f0.png'), encodeMaskAsPng(fProj.rgba, 160, 160, { padLeft: 20, padRight: 20, padTop: 20, padBottom: 20 }));
    fs.writeFileSync(path.join(tmpDir, 'f5.png'), encodeMaskAsPng(fProj.rgba, 160, 160, { padLeft: 20, padRight: 20, padTop: 20, padBottom: 20 }));
    fs.writeFileSync(path.join(tmpDir, 'b180.png'), encodeMaskAsPng(bProj.rgba, 160, 160, { padLeft: 20, padRight: 20, padTop: 20, padBottom: 20 }));

    // Case A: duplicate + 180° antipodal only -> collinear-views-only, degraded fallback
    const collinearOnly = await diagnoseConversion(lShapeModel, catalog, {
      photos: [
        { id: 'f0', file: 'f0.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' },
        { id: 'f5', file: 'f5.png', kind: 'exterior', azimuth: 5, elevation: 0, roll: 0, state: 'closed' },
        { id: 'b180', file: 'b180.png', kind: 'exterior', azimuth: 180, elevation: 0, roll: 0, state: 'closed' },
      ],
    }, tmpDir, { noRender: true, visualHull: true });

    assert.equal(collinearOnly.visualHull.strategyUsed, 'band-fallback');
    assert.equal(collinearOnly.visualHull.degraded, true);
    assert.equal(collinearOnly.visualHull.reason, 'collinear-views-only');
    assert.equal(collinearOnly.visualHull.viewCoverage.independentDirections, 1);
    assert.ok(collinearOnly.visualHull.droppedViews.some((d) => d.photoId === 'f5' && d.reason === 'duplicate-or-near-view'));

    // Case B: add 90° side view -> independentDirections=2, 180° back view complements without corruption
    const rProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 90, el: 0, w: 160, h: 160 });
    fs.writeFileSync(path.join(tmpDir, 'r90.png'), encodeMaskAsPng(rProj.rgba, 160, 160, { padLeft: 20, padRight: 20, padTop: 20, padBottom: 20 }));
    const withSide = await diagnoseConversion(lShapeModel, catalog, {
      photos: [
        { id: 'f0', file: 'f0.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' },
        { id: 'b180', file: 'b180.png', kind: 'exterior', azimuth: 180, elevation: 0, roll: 0, state: 'closed' },
        { id: 'r90', file: 'r90.png', kind: 'exterior', azimuth: 90, elevation: 0, roll: 0, state: 'closed' },
      ],
    }, tmpDir, { noRender: true, visualHull: true });

    assert.equal(withSide.visualHull.strategyUsed, 'visual-hull');
    assert.equal(withSide.visualHull.degraded, false);
    assert.equal(withSide.visualHull.viewCoverage.independentDirections, 2);
    assert.ok(withSide.visualHull.voxelCount >= 72 && withSide.visualHull.voxelCount <= 96);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S11/FR-07: consumes poseCalibration, handles top/bottom, roll=90/270, and noisy masks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-vh-roll-'));
  try {
    // 1. Hollow frame with top & bottom views
    const hollowModel = {
      meta: { name: 'hollow-frame', front: '+z' },
      parts: [
        { id: 'p1', part: '3010', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
        { id: 'p2', part: '3004', color: 4, at: [4, 0, 0], rot: 0, step: 1 },
        { id: 'p3', part: '3010', color: 4, at: [0, 0, 5], rot: 0, step: 1 },
        { id: 'p4', part: '3004', color: 4, at: [4, 0, 5], rot: 0, step: 1 },
        { id: 'p5', part: '3001', color: 4, at: [0, 0, 1], rot: 90, step: 1 },
        { id: 'p6', part: '3001', color: 4, at: [4, 0, 1], rot: 90, step: 1 },
      ],
    };
    const tProj = projectModelBoxesOrtho(hollowModel, catalog, { az: 0, el: 88, w: 160, h: 160 });
    const botProj = projectModelBoxesOrtho(hollowModel, catalog, { az: 0, el: -88, w: 160, h: 160 });
    const fProj = projectModelBoxesOrtho(hollowModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
    const rProj = projectModelBoxesOrtho(hollowModel, catalog, { az: 90, el: 0, w: 160, h: 160 });
    const gridTB = carveVisualHull([
      { az: 0, el: 88, mask: tProj.mask, w: 160, h: 160 },
      { az: 0, el: -88, mask: botProj.mask, w: 160, h: 160 },
      { az: 0, el: 0, mask: fProj.mask, w: 160, h: 160 },
      { az: 90, el: 0, mask: rProj.mask, w: 160, h: 160 },
    ], { xStuds: 6, yPlates: 3, zStuds: 6 }, { minVoteRatio: 1.0 });
    assert.equal(gridTB.get(2, 0, 2), 0, 'hollow center carved with top+bottom');
    assert.equal(gridTB.get(0, 0, 0), 1, 'outer corner kept');

    // 2. Noisy mask: isolated background speckles must be stripped before maskBBox
    const lFront = projectModelBoxesOrtho(lShapeModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
    const lRight = projectModelBoxesOrtho(lShapeModel, catalog, { az: 90, el: 0, w: 160, h: 160 });
    const noisyMask = new Uint8Array(lFront.mask);
    noisyMask[2 * 160 + 2] = 1;
    noisyMask[157 * 160 + 157] = 1;
    const cleaned = cleanMaskForHull(noisyMask, 160, 160);
    assert.equal(cleaned.componentsDropped, 2);
    const gridNoisy = carveVisualHull([
      { az: 0, el: 0, mask: noisyMask, w: 160, h: 160 },
      { az: 90, el: 0, mask: lRight.mask, w: 160, h: 160 },
    ], { xStuds: 4, yPlates: 6, zStuds: 6 });
    assert.equal(gridNoisy.count(), 84, 'noisy mask with speckles still recovers exact 84-voxel L-shape');

    // 3. Roll + poseCalibration integration in diagnoseConversion (no double-roll bug!)
    // Simulate front photo captured rotated 270° CW (so photo needs roll=90° CW to become upright)
    const rotatedFront = rotateRgbaBufferCw(lFront.rgba, 160, 160, 270);
    fs.writeFileSync(path.join(tmpDir, 'front_rot.png'), encodeMaskAsPng(rotatedFront.rgba, rotatedFront.w, rotatedFront.h, { padLeft: 24, padRight: 24, padTop: 24, padBottom: 24 }));
    fs.writeFileSync(path.join(tmpDir, 'right.png'), encodeMaskAsPng(lRight.rgba, 160, 160, { padLeft: 24, padRight: 24, padTop: 24, padBottom: 24 }));

    const poseCalibration = [
      { photoId: 'front', declared: { azimuth: 20, elevation: 0 }, calibrated: { azimuth: 0, elevation: 0 }, declaredScore: 0.62, bestScore: 0.94, scoreGain: 0.32, needsCorrection: true, suggestion: 'calibrated to az=0' },
    ];
    const diag = await diagnoseConversion(lShapeModel, catalog, {
      photos: [
        { id: 'front', file: 'front_rot.png', kind: 'exterior', azimuth: 20, elevation: 0, roll: 90, state: 'closed' },
        { id: 'right', file: 'right.png', kind: 'exterior', azimuth: 90, elevation: 0, roll: 0, state: 'closed' },
      ],
    }, tmpDir, { noRender: true, visualHull: true, poseCalibration });

    assert.equal(diag.visualHull.strategyUsed, 'visual-hull');
    const frontAudit = diag.visualHull.usableViews.find((v) => v.photoId === 'front');
    assert.ok(frontAudit);
    assert.equal(frontAudit.poseSource, 'calibrated');
    assert.equal(frontAudit.declaredPose.az, 20);
    assert.equal(frontAudit.adoptedPose.az, 0);
    assert.equal(frontAudit.adoptedPose.roll, 90);
    // Tower at x=0..1, y=3..5, z=0..1 must remain on -x/+z corner, NOT rotated to wrong quadrant
    assert.equal(diag.visualHull.grid.get(0, 4, 0), 1, 'tower voxel at (0,4,0) preserved under roll=90 + calibrated az=0');
    assert.equal(diag.visualHull.grid.get(3, 4, 3), 0, 'empty corner (3,4,3) must remain empty');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S11/FR-07: resolveViewPose rejects inconsistent low-score calibration', () => {
  const res = resolveViewPose({ id: 'p1', azimuth: 0, elevation: 5, roll: 0 }, [
    { photoId: 'p1', declared: { azimuth: 0, elevation: 5 }, calibrated: { azimuth: 45, elevation: 5 }, declaredScore: 0.75, bestScore: 0.30, scoreGain: -0.45, needsCorrection: false },
  ]);
  assert.equal(res.poseSource, 'declared');
  assert.equal(res.adoptedPose.az, 0);
  assert.equal(res.poseReason, 'calibration-rejected-inconsistent');
});

test('S11/FR-07: 接缝修补只接受净收益改动，不得把好布局改坏（单调护栏）', async () => {
  // 回归背景：`repairModelSeamsAndConnectivity` 原先每轮只要还有 seam 就继续合并/拆件，
  // 从不比较改动前后的好坏。实测灯笼 L 形轮廓：原始拟合 2 个 seam-disconnected，
  // 修补后反而变成 11 个 + 1 个 vertical-through-seam —— 修补把本来没问题的布局改坏了。
  //
  // 这里用一个确定会触发"合并尝试"的布局验证不变量：
  //   repair 后的 seam/浮空/断连指标必须不差于 repair 前。
  const { VoxelGrid } = await import('../src/core/visual-hull.js');
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 5 });
  // 造一个带 1 格宽凸出的 L 形：主体 3x4 + x=3 的一根 1 格宽柱子
  for (let y = 0; y < 6; y++) {
    for (let z = 0; z < 4; z++) for (let x = 0; x < 3; x++) grid.set(x, y, z, 1, 4);
    for (let z = 1; z < 3; z++) grid.set(3, y, z, 1, 4);
  }

  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
  const partsLdraw = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const cat = { parts: mergeCatalogParts(partsLdraw.parts, catalog.parts) };

  const scoreOf = (parts) => {
    const model = { meta: { name: 'guard', front: '+z' }, parts: parts.map((p, i) => ({ ...p, id: 'p' + String(i + 1).padStart(3, '0') })) };
    const v = validate(model, cat, { seamAudit: true });
    const seam = (v.warnings || []).filter((w) => ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud'].includes(w.code)).length;
    const float = (v.errors || []).filter((e) => ['floating', 'unconnected', 'support'].includes(e.code)).length;
    return { seam, float, comps: v.stats?.connectedComponents ?? 1 };
  };

  const noRepair = fitHullToParts(grid, { catalog: cat, repair: false });
  const withRepair = fitHullToParts(grid, { catalog: cat, repair: true });
  const a = scoreOf(noRepair.parts);
  const b = scoreOf(withRepair.parts);

  assert.ok(
    b.float <= a.float,
    `修补不得增加浮空件：${a.float} -> ${b.float}`,
  );
  assert.ok(
    b.seam <= a.seam,
    `修补不得增加接缝缺陷：${a.seam} -> ${b.seam}（这正是单调护栏要防的"改坏"）`,
  );
  assert.ok(
    b.comps <= a.comps,
    `修补不得增加连通分量：${a.comps} -> ${b.comps}`,
  );
});

test('S11/FR-07: tileRegion 兜底不得用大件按 1×1 记账（否则后续件穿模）', async () => {
  // 回归背景：原实现兜底是 `const unit = candidates[candidates.length - 1];
  // markPlaced(unit[0], 1, 1, 0, x, z)`——直接假定候选集末尾是 1×1。
  // 默认候选表里末尾确实是 3005(1×1)，但只要调用方过滤过候选（例如重铺时剔掉
  // 1 格宽件以逼出跨缝件），末尾就变成 3021(3×2)/3002(3×2)，却仍按 1 格记账：
  // 覆盖表只标 1 格、实际件占 6 格，后续件落进它的实体范围，组装时抛 3D 穿模。
  const { tileRegion } = await import('../src/core/visual-hull.js');

  // ① 掩膜只有 1 格、候选里没有 1×1 → 必须留空，不能放个大件假装占 1 格
  const oneCell = [Uint8Array.from([1, 0, 0, 0])];
  const bigOnly = [['3021', 3, 2, 0]];
  const noUnit = tileRegion(oneCell, 4, 1, bigOnly, 'A', null);
  assert.equal(noUnit.length, 0, '候选里没有 1×1 时必须留空，不得用大件按 1 格兜底');

  // ② 有 1×1 时正常兜底，且记录的 w/d 必须是 1×1
  const withUnit = [['3021', 3, 2, 0], ['3005', 1, 1, 0]];
  const used = tileRegion(oneCell, 4, 1, withUnit, 'A', null);
  assert.equal(used.length, 1, '有 1×1 时应正常兜底');
  assert.equal(used[0].part, '3005', '兜底必须选真正的 1×1');
  assert.equal(used[0].w, 1, '兜底件记录的 w 必须是 1');
  assert.equal(used[0].d, 1, '兜底件记录的 d 必须是 1');

  // ③ 任何返回件的占位都不得越界（越界是"按 1 格记账"的直接后果）
  const mask = [Uint8Array.from([1, 1, 0]), Uint8Array.from([1, 1, 0])];
  const out = tileRegion(mask, 3, 2, withUnit, 'A', null);
  for (const t of out) {
    assert.ok(t.x >= 0 && t.x + t.w <= 3, `${t.part}@${t.x} 横向越界（w=${t.w}，W=3）`);
    assert.ok(t.z >= 0 && t.z + t.d <= 2, `${t.part}@${t.z} 纵向越界（d=${t.d}，D=2）`);
  }
});

test('S11/FR-07: isCurvedBevel 只在外轮廓边界放 11477，不在实心平台内部挖斜坡坑', async () => {
  const { VoxelGrid } = await import('../src/core/visual-hull.js');
  const catalogFull = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
  const partsLdraw = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const cat = { parts: mergeCatalogParts(partsLdraw.parts, catalogFull.parts) };

  // 4x3x4 实体砖层，仅顶片 (x=1, y=2, z=1) 缺 1 格内部小孔；其外侧 (1,z=2) 仍被占据，不是外部斜坡边界
  const innerHole = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 4 });
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        if (y === 2 && x === 1 && z === 1) continue;
        innerHole.set(x, y, z, 1, 31);
      }
    }
  }
  const innerFit = fitHullToParts(innerHole, { catalog: cat, useSlopes: true });
  assert.equal(innerFit.stats.slopeCount, 0, '内部单格缺孔不应误判为 11477 弧面斜坡');

  // 对照：真正的外部边界收边（z=3 一排仅 y=0..1 有料、z=4 全空）仍应识别为外斜坡
  const outerBevel = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 4 });
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 3; z++) {
      for (let x = 0; x < 4; x++) outerBevel.set(x, y, z, 1, 31);
    }
  }
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 4; x++) outerBevel.set(x, y, 3, 1, 31);
  }
  const bevelFit = fitHullToParts(outerBevel, { catalog: cat, useSlopes: true });
  assert.ok(bevelFit.stats.slopeCount > 0, '外边界 2 片收边应正常生成弧面斜坡');
});

test('S11/FR-07: reseatDetachedLayers 跨缝重铺消除孤立窄柱，且缺 1×1 BOM 不崩溃', async () => {
  const { VoxelGrid } = await import('../src/core/visual-hull.js');
  const catalogFull = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
  const partsLdraw = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
  const { mergeCatalogParts } = await import('../src/core/core.js');
  const cat = { parts: mergeCatalogParts(partsLdraw.parts, catalogFull.parts) };

  // 1) 真实灯笼照片集（lantern-photos-gt）Visual Hull 诊断产物必须达到单刚体 + 0 接缝缺陷
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/lantern.photos.gt.json'), 'utf8'));
  const { buildBaselineModel } = await import('../src/core/convert/scaffold-plan.js');
  const base = buildBaselineModel(cat, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(base, cat, photoSet, path.join(ROOT, 'examples/lantern-photos-gt'), {
    dimsBase: 'auto',
    noRender: true,
  });
  assert.ok(diag.visualHull?.model?.parts?.length > 0, 'lantern GT 应产出 Visual Hull 模型');
  const val = validate(diag.visualHull.model, cat, { seamAudit: true, motionAudit: true });
  assert.equal(val.ok, true, 'Visual Hull 模型必须通过 validate');
  assert.equal(val.errors.length, 0, `不得有任何 validate error: ${JSON.stringify(val.errors)}`);
  const badSeamCodes = new Set(['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'scattered-parts']);
  const seamWarns = (val.warnings || []).filter((w) => badSeamCodes.has(w.code));
  assert.equal(seamWarns.length, 0, `不得残留接缝/散件告警，实际: ${JSON.stringify(seamWarns)}`);
  assert.equal(val.stats.connectedComponents, 1, '必须收口为单一连通刚体');

  // 2) 缺 1×1 兜底件的受限 BOM 下，reseatDetachedLayers 不得因 tiles===null 抛 TypeError
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 5 });
  for (let y = 0; y < 6; y++) {
    for (let z = 0; z < 5; z++) {
      for (let x = 0; x < 4; x++) {
        if ((z === 0 || z === 4) && (x === 0 || x === 3)) continue;
        if (z === 3 && x === 3) continue;
        grid.set(x, y, z, 1, 31);
      }
    }
  }
  const bomFitted = fitHullToParts(grid, { catalog: cat, useSlopes: false, bom: { '3001': 2 } });
  assert.ok(Array.isArray(bomFitted.parts), '缺 1×1 BOM 时 reseatDetachedLayers 不得崩溃');
});

test('Task3/FR-scale: mecha 5 视角自适应票选不得把 X=12 削成 4', async () => {
  const cat = getMergedCatalog();
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/mecha.bench.photos.json'), 'utf8'));
  const baseline = buildBaselineModel(cat, { w: 12, d: 6, plates: 29 });
  const diag = await diagnoseConversion(
    baseline,
    cat,
    photoSet,
    path.join(ROOT, 'bench/fixtures/mecha-photos'),
    { noRender: true, dims: { xStuds: 12, zStuds: 6, yPlates: 29 }, visualHull: true },
  );
  assert.equal(diag.visualHull.enabled, true);
  assert.ok(Array.isArray(diag.visualHull.carveAttempts), 'visualHull.carveAttempts 必须是数组');
  assert.ok(diag.visualHull.carveAttempts.length >= 1, '至少要有一档票选候选');
  assert.ok(Number.isInteger(diag.visualHull.selectedAttempt), 'selectedAttempt 必须记录被选中的候选序号');
  const span = computeModelSpan({ parts: diag.visualHull.parts }, cat);
  const gate = evaluateScaleGate({ reconstructed: span, expected: { xStuds: 12, zStuds: 6, yPlates: 29 } });
  assert.equal(gate.ok, true, `mecha VH span ${span.xStuds}×${span.zStuds}×${span.yPlates}: ${gate.reasons.join('；')}`);
});

test('Task5/FR-scale: 灯笼实拍（四周有背景留白）在 align:"auto" 下不得被整幅 ndc 削掉 Y/Z', async () => {
  // 回归背景：灯笼 GT4 的 4 张实拍主体只占画面 40%~70%，四周全是背景留白。
  // 旧实现遇到「bbox 长宽比 vs 网格投影长宽比」偏差 > 10%（实测 0.167~0.6135）就整幅退回
  // `ndc`——而 `ndc` 把 `[-cam.hw, cam.hw]` 铺满整张照片、**完全不看主体 bbox**，
  // 于是网格边缘体素被投影到背景上削掉：声明 10×10×36 实测塌成 9×10×27 / 6×4×24。
  // 现在 >10% 走 `bbox-uniform`（锚定主体 bbox + 两方向共用同一缩放，不各向异性拉伸）。
  const cat = getMergedCatalog();
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/lantern.photos.gt.json'), 'utf8'));
  const photoDir = path.join(ROOT, 'examples/lantern-photos-gt');
  const baseline = buildBaselineModel(cat, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(baseline, cat, photoSet, photoDir, {
    dimsBase: 'auto',
    noRender: true,
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
  });

  assert.equal(diag.visualHull.enabled, true, `灯笼必须走 Visual Hull：${diag.visualHull.reason}`);
  assert.equal(diag.visualHull.dimsSource, 'command-line');
  assert.ok(Array.isArray(diag.visualHull.carveAttempts) && diag.visualHull.carveAttempts.length >= 1);

  // 每一档都不得退回整幅 ndc：实拍留白正是被它削掉的。
  for (const attempt of diag.visualHull.carveAttempts) {
    for (const v of attempt.audit?.views || []) {
      assert.notEqual(v.alignMode, 'ndc', `实拍留白视角 ${v.photoId} 不得退回整幅 ndc（aspectMismatch=${v.aspectMismatch}）`);
    }
  }

  const span = computeModelSpan({ parts: diag.visualHull.parts }, cat);
  const gate = evaluateScaleGate({ reconstructed: span, expected: { xStuds: 10, zStuds: 10, yPlates: 36 } });
  assert.equal(gate.ok, true, `灯笼 VH span ${span.xStuds}×${span.zStuds}×${span.yPlates}: ${gate.reasons.join('；')}`);

  // Y / Z 不得塌陷：整幅 ndc 的典型症状就是这两条轴被整段削掉。
  assert.ok(span.yPlates >= 36 * 0.85, `Y 不得塌陷：实测 ${span.yPlates} 片（声明 36）`);
  assert.ok(span.zStuds >= 10 * 0.85, `Z 不得塌陷：实测 ${span.zStuds} 格（声明 10）`);

  const val = validate(diag.visualHull.model, cat, { seamAudit: true });
  assert.equal(val.errors.length, 0, `不得有 validate error: ${JSON.stringify(val.errors)}`);
  const structural = (val.warnings || []).filter((w) => [
    'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion',
  ].includes(w.code));
  assert.equal(structural.length, 0, `不得残留结构告警：${JSON.stringify(structural)}`);
});

test('Task5/FR-scale: align:"ndc" / "bbox" 显式取值保持向后兼容（不因 auto 改动而变）', () => {
  // 合成渲染图：主体恰好铺满画面，bbox 长宽比与网格投影一致。
  const fProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
  const rProj = projectModelBoxesOrtho(lShapeModel, catalog, { az: 90, el: 0, w: 160, h: 160 });
  const dims = { xStuds: 4, yPlates: 6, zStuds: 6 };
  const build = (bbox) => [
    { az: 0, el: 0, mask: fProj.mask, w: 160, h: 160, ...(bbox ? { bbox } : {}) },
    { az: 90, el: 0, mask: rProj.mask, w: 160, h: 160, ...(bbox ? { bbox } : {}) },
  ];
  // 刻意给一个长宽比与网格投影不符的 bbox（10:12 vs 网格投影 2:3 之类），用来区分三种模式。
  const skewed = { minX: 20, maxX: 100, minY: 20, maxY: 140 };

  // ① 显式 'ndc'：整幅铺满、**完全忽略** bbox —— 与历史逐字一致。
  const ndcPlain = carveVisualHull(build(null), dims, { align: 'ndc' });
  const ndcSkewed = carveVisualHull(build(skewed), dims, { align: 'ndc' });
  assert.equal(ndcPlain.count(), 28, "align:'ndc' 必须保持历史体素数（整幅铺满 + pad）");
  assert.equal(ndcSkewed.count(), ndcPlain.count(), "align:'ndc' 不得读 bbox（历史行为：整幅映射）");
  assert.ok(ndcPlain.carveAudit.views.every((v) => v.alignMode === 'ndc'));

  // ② 显式 'bbox'：各向异性贴 bbox —— 与历史逐字一致（84 体素是本文件既有的基准值）。
  const bboxPlain = carveVisualHull(build(null), dims, { align: 'bbox' });
  const bboxSkewed = carveVisualHull(build(skewed), dims, { align: 'bbox' });
  assert.equal(bboxPlain.count(), 84, "align:'bbox' 必须保持历史体素数");
  assert.notEqual(bboxSkewed.count(), bboxPlain.count(), "align:'bbox' 必须继续使用传入的 bbox");
  assert.ok(bboxPlain.carveAudit.views.every((v) => v.alignMode === 'bbox'));

  // ③ auto：长宽比一致仍走 bbox（阈值未改）；长宽比不符改走 bbox-uniform，而不是整幅 ndc。
  const autoPlain = carveVisualHull(build(null), dims, { align: 'auto' });
  assert.equal(autoPlain.count(), 84);
  assert.ok(autoPlain.carveAudit.views.every((v) => v.alignMode === 'bbox'), '长宽比一致时 auto 仍应为 bbox');
  const autoSkewed = carveVisualHull(build(skewed), dims, { align: 'auto' });
  assert.ok(
    autoSkewed.carveAudit.views.every((v) => v.alignMode === 'bbox-uniform'),
    `长宽比不符时 auto 必须走 bbox-uniform，实际 ${autoSkewed.carveAudit.views.map((v) => v.alignMode).join(',')}`,
  );
});

test('Task4/FR-scale: fitHullToParts 暴露产物 span 与雕刻目标的不变式', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);
  const fitted = fitHullToParts(grid, { catalog, name: 'span-invariant' });
  assert.ok(fitted.stats.spanInvariant, 'stats.spanInvariant 必须存在');
  assert.deepEqual(fitted.stats.spanInvariant.built, { xStuds: 4, zStuds: 4, yPlates: 6 });
  assert.deepEqual(fitted.stats.spanInvariant.target, { xStuds: 4, zStuds: 4, yPlates: 6 });
  assert.equal(fitted.stats.spanInvariant.ok, true);
  assert.deepEqual(fitted.stats.spanInvariant.reasons, []);
});

test('Visibility-aware color projection: 被遮挡的底视图（views[0] 沙绿 378）不得穿透染污上层侧面体素（薰衣草 31）', () => {
  const W = 64, H = 64;
  const fullMask = new Uint8Array(W * H).fill(1);
  const solidImg = (r, g, b) => {
    const buf = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      buf[i * 4] = r; buf[i * 4 + 1] = g; buf[i * 4 + 2] = b; buf[i * 4 + 3] = 255;
    }
    return buf;
  };
  const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
  const hexToRgb = (hex) => {
    const n = parseInt(String(hex).replace('#', ''), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  // views[0] 刻意放 el=-90 底视（沙绿 378），其余侧视/顶视放薰衣草 31。
  // 旧实现无深度遮挡且 RGB 桶平票取 views[0]，会把整座实体所有层全部染成 378。
  const sandGreen = solidImg(...hexToRgb(colors['378'].hex));
  const lavender = solidImg(...hexToRgb(colors['31'].hex));
  const views = [
    { az: 0, el: -90, mask: fullMask, colorImg: sandGreen, w: W, h: H },
    { az: 0, el: 0, mask: fullMask, colorImg: lavender, w: W, h: H },
    { az: 90, el: 0, mask: fullMask, colorImg: lavender, w: W, h: H },
    { az: 180, el: 0, mask: fullMask, colorImg: lavender, w: W, h: H },
    { az: 270, el: 0, mask: fullMask, colorImg: lavender, w: W, h: H },
    { az: 0, el: 90, mask: fullMask, colorImg: lavender, w: W, h: H },
  ];
  const grid = carveVisualHull(views, { xStuds: 4, yPlates: 9, zStuds: 4 }, { align: 'ndc', colors });
  // y=0 中心底面仅底视可见，应准确取沙绿 378
  assert.equal(grid.getColor(1, 0, 1), 378, '底面中心应保持底视颜色 378');
  // 上层侧面与内腔体素（y=1..8）不得被底视 378 穿透串色，应为薰衣草 31
  for (let y = 1; y < 9; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        if (!grid.get(x, y, z)) continue;
        assert.equal(grid.getColor(x, y, z), 31, `(${x},${y},${z}) 不得被底视 378 串色`);
      }
    }
  }
});
