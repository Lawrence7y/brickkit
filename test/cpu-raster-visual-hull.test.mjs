import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { projectModelBoxesOrtho, scoreCpuProjection } from '../src/core/cpu-raster.js';
import { carveVisualHull, fitHullToParts, VoxelGrid } from '../src/core/visual-hull.js';
import { validate } from '../src/core/core.js';
import { planScaffold } from '../src/core/photo-convert.js';
import { previewCpuRevisionScore } from '../src/core/photo-revise.js';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));

test('CPU Orthographic Projection - orientation and coordinate convention', () => {
  // Test Model with asymmetric Red (+x, +z) and Blue (-x, -z) markers
  const model = {
    meta: { name: 'orient-test' },
    parts: [
      { id: 'p_right', part: '3005', color: 4, at: [4, 0, 0], rot: 0, step: 1 },  // +x (Red)
      { id: 'p_left',  part: '3005', color: 1, at: [-4, 0, 0], rot: 0, step: 1 }, // -x (Blue)
      { id: 'p_front', part: '3005', color: 14, at: [0, 0, 4], rot: 0, step: 1 }, // +z (Yellow)
      { id: 'p_back',  part: '3005', color: 2,  at: [0, 0, -4], rot: 0, step: 1 }, // -z (Green)
    ],
  };

  // 1. az=0 (Front view looking from +z toward origin)
  // Camera right is +x (Red), camera left is -x (Blue)
  const fv = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 160, h: 160 });
  assert.ok(fv.mask && fv.bbox, 'Front view projection should succeed');
  let redX0 = 0, redN0 = 0, blueX0 = 0, blueN0 = 0;
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 160; x++) {
      const idx = (y * 160 + x) * 3;
      const r = fv.rgb[idx], g = fv.rgb[idx + 1], b = fv.rgb[idx + 2];
      if (r > 80 && b < 50 && g < 50) { redX0 += x; redN0++; }
      if (b > 80 && r < 50) { blueX0 += x; blueN0++; }
    }
  }
  const redAz0 = redX0 / redN0;
  const blueAz0 = blueX0 / blueN0;
  assert.ok(redAz0 > 80, `In az=0 front view, +x (Red) should be on right side (got ${redAz0})`);
  assert.ok(blueAz0 < 80, `In az=0 front view, -x (Blue) should be on left side (got ${blueAz0})`);

  // 2. az=180 (Back view looking from -z toward origin)
  // Camera right is -x (Blue), camera left is +x (Red) - reverse!
  const bv = projectModelBoxesOrtho(model, catalog, { az: 180, el: 0, w: 160, h: 160 });
  let redX180 = 0, redN180 = 0, blueX180 = 0, blueN180 = 0;
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 160; x++) {
      const idx = (y * 160 + x) * 3;
      const r = bv.rgb[idx], g = bv.rgb[idx + 1], b = bv.rgb[idx + 2];
      if (r > 80 && b < 50 && g < 50) { redX180 += x; redN180++; }
      if (b > 80 && r < 50) { blueX180 += x; blueN180++; }
    }
  }
  const redAz180 = redX180 / redN180;
  const blueAz180 = blueX180 / blueN180;
  assert.ok(redAz180 < 80, `In az=180 back view, +x (Red) should be on left side (got ${redAz180})`);
  assert.ok(blueAz180 > 80, `In az=180 back view, -x (Blue) should be on right side (got ${blueAz180})`);

  // 3. az=90 (Right view looking from +x toward -x)
  // +z (Yellow front) is on screen left, -z (Green back) is on screen right
  const rv = projectModelBoxesOrtho(model, catalog, { az: 90, el: 0, w: 160, h: 160 });
  let yelX = 0, yelN = 0, grnX = 0, grnN = 0;
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 160; x++) {
      const idx = (y * 160 + x) * 3;
      const r = rv.rgb[idx], g = rv.rgb[idx + 1], b = rv.rgb[idx + 2];
      if (r > 60 && g > 60 && b < 40) { yelX += x; yelN++; }
      if (g > 50 && g > r && g > b) { grnX += x; grnN++; }
    }
  }
  const yelAz90 = yelX / yelN;
  const grnAz90 = grnX / grnN;
  assert.ok(yelAz90 < 80, `In az=90 right view, +z (Yellow front) should be on screen left (got ${yelAz90})`);
  assert.ok(grnAz90 > 80, `In az=90 right view, -z (Green back) should be on screen right (got ${grnAz90})`);

  // 4. el=88 (Top view looking down)
  // +z (Yellow front) is toward screen bottom (higher pixel Y), -z (Green back) is toward screen top (lower pixel Y)
  const tv = projectModelBoxesOrtho(model, catalog, { az: 0, el: 88, w: 160, h: 160 });
  let yelY = 0, yelNY = 0, grnY = 0, grnNY = 0;
  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 160; x++) {
      const idx = (y * 160 + x) * 3;
      const r = tv.rgb[idx], g = tv.rgb[idx + 1], b = tv.rgb[idx + 2];
      if (r > 60 && g > 60 && b < 40) { yelY += y; yelNY++; }
      if (g > 50 && g > r && g > b) { grnY += y; grnNY++; }
    }
  }
  const yelTopY = yelY / yelNY;
  const grnTopY = grnY / grnNY;
  assert.ok(yelTopY > 80, `In el=88 top view, +z (Yellow front) should face screen bottom (got Y=${yelTopY})`);
  assert.ok(grnTopY < 80, `In el=88 top view, -z (Green back) should face screen top (got Y=${grnTopY})`);
});

test('CPU Orthographic Projection - performance on 102-part lantern model', () => {
  const model = JSON.parse(fs.readFileSync('examples/lantern.reconstructed.brick.json', 'utf8'));

  const t0 = performance.now();
  const proj = projectModelBoxesOrtho(model, catalog, { az: 30, el: 15, w: 160, h: 160 });
  const ms = performance.now() - t0;

  assert.ok(proj.mask instanceof Uint8Array, 'Mask should be Uint8Array');
  assert.equal(proj.w, 160);
  assert.equal(proj.h, 160);
  assert.ok(proj.bbox !== null, 'Content bbox should be detected');
  assert.ok(proj.bbox.normX0 >= 0 && proj.bbox.normX1 <= 1, 'Normalized bbox X within [0, 1]');
  assert.ok(proj.bbox.normY0 >= 0 && proj.bbox.normY1 <= 1, 'Normalized bbox Y within [0, 1]');

  let fgCount = 0;
  for (let i = 0; i < proj.mask.length; i++) if (proj.mask[i]) fgCount++;
  assert.ok(fgCount > 2000, `Foreground pixels should be significant (got ${fgCount})`);
  assert.ok(ms < 150, `102-part projection should complete in <150ms (got ${ms.toFixed(2)}ms)`);
});

test('scoreCpuProjection - discriminative score against photo masks', () => {
  const model = JSON.parse(fs.readFileSync('examples/lantern.reconstructed.brick.json', 'utf8'));

  // Self projection at az=0
  const ref = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 160, h: 160 });

  // Score against exact matching angle
  const matchScore = scoreCpuProjection(ref, model, catalog, { az: 0, el: 0 });
  assert.equal(matchScore.silhouetteIoU, 1.0, 'Matching angle should have silhouetteIoU = 1.0');
  assert.equal(matchScore.aspectSim, 1.0, 'Matching angle should have aspectSim = 1.0');
  assert.ok(matchScore.fastScore >= 0.7, 'Matching fastScore >= 0.7');

  // Score against rotated angle (az=45)
  const misScore = scoreCpuProjection(ref, model, catalog, { az: 45, el: 0 });
  assert.ok(misScore.silhouetteIoU < 0.90, `Mismatched az=45 should have lower IoU (got ${misScore.silhouetteIoU})`);
  assert.ok(misScore.fastScore < matchScore.fastScore, 'Mismatched angle score should be strictly lower');
});

test('Multi-View Visual Hull - recovers L-shaped stepped geometry with 100% valid parts', () => {
  // Ground truth L-shaped model (base 4x6, corner tower 2x2)
  const gtModel = {
    meta: { name: 'gt-L-shape', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 0, 2], rot: 0, step: 1 },
      { id: 'p3', part: '3001', color: 4, at: [0, 0, 4], rot: 0, step: 1 },
      { id: 'p4', part: '3003', color: 1, at: [0, 3, 0], rot: 0, step: 2 },
    ],
  };

  const vFront = projectModelBoxesOrtho(gtModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
  const vRight = projectModelBoxesOrtho(gtModel, catalog, { az: 90, el: 0, w: 160, h: 160 });

  const views = [
    { az: 0, el: 0, mask: vFront.mask, w: 160, h: 160, bbox: vFront.bbox },
    { az: 90, el: 0, mask: vRight.mask, w: 160, h: 160, bbox: vRight.bbox },
  ];

  const dims = { xStuds: 4, yPlates: 6, zStuds: 6 };
  const totalBBoxVoxels = dims.xStuds * dims.yPlates * dims.zStuds; // 144
  const grid = carveVisualHull(views, dims, { align: 'bbox' });

  assert.ok(grid instanceof VoxelGrid);
  assert.ok(grid.count() < totalBBoxVoxels, 'Carved voxels must be strictly less than full bbox volume');
  assert.equal(grid.count(), 84, 'Expected exactly 84 occupied voxels (4x6x3 for base + 2x2x3 for tower)');

  const fitted = fitHullToParts(grid, { catalog });
  assert.ok(fitted.parts.length >= 4, 'Should fit at least 4 parts');

  // Verify zero interpenetration and valid assembly
  const val = validate(fitted.model, catalog, { seamAudit: true });
  assert.equal(val.ok, true, 'Visual hull fitted model must pass validate()');
  assert.equal(val.errors.length, 0, 'Must have zero errors');

  // Compare silhouetteIoU vs a naive full rectangular bounding box model
  const naiveBoxModel = {
    meta: { name: 'naive-box' },
    parts: [
      { id: 'n1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'n2', part: '3001', color: 71, at: [0, 0, 2], rot: 0, step: 1 },
      { id: 'n3', part: '3001', color: 71, at: [0, 0, 4], rot: 0, step: 1 },
      { id: 'n4', part: '3001', color: 71, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'n5', part: '3001', color: 71, at: [0, 3, 2], rot: 0, step: 2 },
      { id: 'n6', part: '3001', color: 71, at: [0, 3, 4], rot: 0, step: 2 },
    ],
  };

  const fittedScore = scoreCpuProjection(vRight, fitted.model, catalog, { az: 90, el: 0 });
  const naiveScore = scoreCpuProjection(vRight, naiveBoxModel, catalog, { az: 90, el: 0 });

  assert.ok(
    fittedScore.silhouetteIoU > naiveScore.silhouetteIoU + 0.15,
    `Visual hull model IoU (${fittedScore.silhouetteIoU}) must be significantly higher than naive box (${naiveScore.silhouetteIoU})`
  );
});

test('Multi-View Visual Hull - Stepped pyramid with running bond parity', () => {
  // Stepped pyramid: course 0 (y=0..3): 6x6, course 1 (y=3..6): 4x4, course 2 (y=6..9): 2x2
  const pyramidModel = {
    meta: { name: 'pyramid' },
    parts: [
      // Base 6x6
      { id: 'p1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 71, at: [0, 0, 2], rot: 0, step: 1 },
      { id: 'p3', part: '3001', color: 71, at: [0, 0, 4], rot: 0, step: 1 },
      { id: 'p4', part: '3004', color: 71, at: [4, 0, 0], rot: 0, step: 1 },
      { id: 'p5', part: '3004', color: 71, at: [4, 0, 2], rot: 0, step: 1 },
      { id: 'p6', part: '3004', color: 71, at: [4, 0, 4], rot: 0, step: 1 },
      // Tier 2: 4x4
      { id: 'p7', part: '3001', color: 71, at: [1, 3, 1], rot: 0, step: 2 },
      { id: 'p8', part: '3001', color: 71, at: [1, 3, 3], rot: 0, step: 2 },
      // Tier 3: 2x2
      { id: 'p9', part: '3003', color: 71, at: [2, 6, 2], rot: 0, step: 3 },
    ],
  };

  const vFront = projectModelBoxesOrtho(pyramidModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
  const vRight = projectModelBoxesOrtho(pyramidModel, catalog, { az: 90, el: 0, w: 160, h: 160 });

  const views = [
    { az: 0, el: 0, mask: vFront.mask, w: 160, h: 160, bbox: vFront.bbox },
    { az: 90, el: 0, mask: vRight.mask, w: 160, h: 160, bbox: vRight.bbox },
  ];

  const dims = { xStuds: 6, yPlates: 9, zStuds: 6 };
  const grid = carveVisualHull(views, dims, { align: 'bbox' });

  // Verify layer counts step inward: course 0 > course 1 > course 2
  assert.ok(grid.layerCount(0) > grid.layerCount(3), 'Base layer must be wider than tier 2');
  assert.ok(grid.layerCount(3) > grid.layerCount(6), 'Tier 2 must be wider than tier 3');

  const fitted = fitHullToParts(grid, { catalog, useSlopes: true });
  const val = validate(fitted.model, catalog, { seamAudit: true });
  assert.equal(val.ok, true, 'Stepped pyramid model must pass validate()');
  assert.equal(val.errors.length, 0, 'Zero errors on stepped pyramid');
  assert.ok(fitted.courses.length >= 3, 'Must have 3 courses');
});

test('Multi-View Visual Hull - Hollow-window opening carving', () => {
  // Hollow frame: 6x6 outer perimeter with 2x2 hollow center (x in 2..3, z in 2..3)
  const hollowModel = {
    meta: { name: 'hollow-frame' },
    parts: [
      { id: 'p1', part: '3010', color: 4, at: [0, 0, 0], rot: 0, step: 1 },  // 4x1 front
      { id: 'p2', part: '3004', color: 4, at: [4, 0, 0], rot: 0, step: 1 },  // 2x1 front
      { id: 'p3', part: '3010', color: 4, at: [0, 0, 5], rot: 0, step: 1 },  // 4x1 back
      { id: 'p4', part: '3004', color: 4, at: [4, 0, 5], rot: 0, step: 1 },  // 2x1 back
      { id: 'p5', part: '3001', color: 4, at: [0, 0, 1], rot: 90, step: 1 }, // 2x4 left side
      { id: 'p6', part: '3001', color: 4, at: [4, 0, 1], rot: 90, step: 1 }, // 2x4 right side
    ],
  };

  const vTop = projectModelBoxesOrtho(hollowModel, catalog, { az: 0, el: 88, w: 160, h: 160 });
  const vFront = projectModelBoxesOrtho(hollowModel, catalog, { az: 0, el: 0, w: 160, h: 160 });
  const vRight = projectModelBoxesOrtho(hollowModel, catalog, { az: 90, el: 0, w: 160, h: 160 });

  const views = [
    { az: 0, el: 88, mask: vTop.mask, w: 160, h: 160, bbox: vTop.bbox },
    { az: 0, el: 0, mask: vFront.mask, w: 160, h: 160, bbox: vFront.bbox },
    { az: 90, el: 0, mask: vRight.mask, w: 160, h: 160, bbox: vRight.bbox },
  ];

  const dims = { xStuds: 6, yPlates: 3, zStuds: 6 };
  const grid = carveVisualHull(views, dims, { align: 'bbox', minVoteRatio: 1.0 });

  // Center (x=2, z=2) and (x=3, z=3) should be hollow (0)
  assert.equal(grid.get(2, 0, 2), 0, 'Center voxel (2, 0, 2) must be carved hollow');
  assert.equal(grid.get(3, 0, 3), 0, 'Center voxel (3, 0, 3) must be carved hollow');

  // Outer border voxels should be occupied (1)
  assert.equal(grid.get(0, 0, 0), 1, 'Border voxel (0, 0, 0) must be occupied');
  assert.equal(grid.get(5, 0, 5), 1, 'Border voxel (5, 0, 5) must be occupied');

  const fitted = fitHullToParts(grid, { catalog });
  const val = validate(fitted.model, catalog, { seamAudit: true });
  assert.equal(val.ok, true, 'Hollow frame model must pass validate()');
  assert.equal(val.errors.length, 0);
});

test('Integration - planScaffold visualHull & photo-revise previewCpuRevisionScore', () => {
  const dims = { xStuds: 4, yPlates: 6, zStuds: 4 };
  const grid = new VoxelGrid(dims);
  for (let y = 0; y < 6; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        grid.set(x, y, z, 1);
      }
    }
  }

  const diagnosis = {
    solvedDimensions: dims,
    visualHull: { grid, count: grid.count(), fillRatio: grid.fillRatio() },
  };

  const plan = planScaffold(diagnosis, { catalog });
  assert.ok(plan.visualHull, 'planScaffold should include visualHull plan');
  assert.ok(Array.isArray(plan.visualHull.parts), 'plan.visualHull.parts must be an array');
  assert.ok(plan.courses.length >= 2, 'Must still provide courses');

  // Test previewCpuRevisionScore export from photo-revise
  const dummyMask = { mask: new Uint8Array(160 * 160).fill(1), w: 160, h: 160 };
  const prevScore = previewCpuRevisionScore(plan.visualHull.model, catalog, dummyMask, { az: 0, el: 0 });
  assert.ok(Number.isFinite(prevScore.silhouetteIoU), 'previewCpuRevisionScore returns finite IoU');
});
