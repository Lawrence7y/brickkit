import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { carveVisualHull, fitHullToParts, resolveViewPose, analyzeVisualHullViews, cleanMaskForHull } from '../src/core/visual-hull.js';
import { diagnoseConversion } from '../src/core/photo-convert.js';
import { validate } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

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
