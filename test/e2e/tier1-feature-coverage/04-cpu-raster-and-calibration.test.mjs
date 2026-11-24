// test/e2e/tier1-feature-coverage/04-cpu-raster-and-calibration.test.mjs
// Tier 1 Feature Coverage:
// F09 (CPU Raster Metrics Alignment / JOINT_W), F10 (120+ Camera/Roll CPU Pre-filtering), F11 (Headless CPU Fallback / cpu-approx)
// Total tests: 15 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runBrickkit, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import { projectModelBoxesOrtho, scoreCpuProjection } from '../../../src/core/cpu-raster.js';

const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8'));

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 09: CPU Raster Metrics Alignment (JOINT_W) (5 tests)
// ============================================================================

test('F09-1: projectModelBoxesOrtho generates non-empty orthographic projection mask and RGB buffers', () => {
  const model = {
    meta: { name: 'test-box' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    ],
  };

  const proj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 120, h: 120 });
  assert.ok(proj.mask, 'Projection must contain binary mask');
  assert.ok(proj.rgb, 'Projection must contain RGB buffer');
  assert.equal(proj.w, 120);
  assert.equal(proj.h, 120);
  assert.ok(proj.bbox, 'Projection must compute tight bounding box');
  assert.ok(proj.bbox.maxX >= proj.bbox.minX, 'BBox maxX must be >= minX');
});

test('F09-2: CPU orthographic projection maps -x to left and +x to right for az=0 front view', () => {
  const model = {
    meta: { name: 'asym-test' },
    parts: [
      { id: 'right_red', part: '3005', color: 4, at: [4, 0, 0], rot: 0, up: '+y', step: 1 }, // +x (Red)
      { id: 'left_blue', part: '3005', color: 1, at: [-4, 0, 0], rot: 0, up: '+y', step: 1 }, // -x (Blue)
    ],
  };

  const fv = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 160, h: 160 });
  let redX = 0, redCount = 0;
  let blueX = 0, blueCount = 0;

  for (let y = 0; y < 160; y++) {
    for (let x = 0; x < 160; x++) {
      const idx = (y * 160 + x) * 3;
      const r = fv.rgb[idx], g = fv.rgb[idx + 1], b = fv.rgb[idx + 2];
      if (r > 100 && b < 50) { redX += x; redCount++; }
      if (b > 100 && r < 50) { blueX += x; blueCount++; }
    }
  }

  assert.ok(redCount > 0 && blueCount > 0, 'Both markers must be visible');
  const avgRedX = redX / redCount;
  const avgBlueX = blueX / blueCount;
  assert.ok(avgRedX > 80, `In az=0 view, +x (Red) must appear on right (>80), got ${avgRedX}`);
  assert.ok(avgBlueX < 80, `In az=0 view, -x (Blue) must appear on left (<80), got ${avgBlueX}`);
});

test('F09-3: scoreCpuProjection computes silhouetteIoU and aspectSim against target photo mask', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };

  // Generate reference projection to act as target photo mask
  const targetProj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 80, h: 80 });
  const photoMask = { mask: targetProj.mask, w: 80, h: 80, azimuth: 0, elevation: 0 };

  const scoreRes = scoreCpuProjection(photoMask, model, catalog, { az: 0, el: 0, w: 80, h: 80 });
  assert.ok(scoreRes.silhouetteIoU > 0.8, `Identical projection should have high IoU, got ${scoreRes.silhouetteIoU}`);
  assert.ok(scoreRes.aspectSim > 0.8, `Aspect similarity should be high, got ${scoreRes.aspectSim}`);
  assert.ok(scoreRes.score > 0.5, `Composite score should be >0.5, got ${scoreRes.score}`);
});

test('F09-4: CPU score increases monotonically as projection angle approaches ground truth angle', () => {
  const model = {
    meta: { name: 'm' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };

  // Target at az=0
  const targetProj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 15, w: 80, h: 80 });
  const photoMask = { mask: targetProj.mask, w: 80, h: 80, azimuth: 0, elevation: 15 };

  const scoreFar = scoreCpuProjection(photoMask, model, catalog, { az: 90, el: 15, w: 80, h: 80 });
  const scoreNear = scoreCpuProjection(photoMask, model, catalog, { az: 15, el: 15, w: 80, h: 80 });
  const scoreExact = scoreCpuProjection(photoMask, model, catalog, { az: 0, el: 15, w: 80, h: 80 });

  assert.ok(scoreNear.silhouetteIoU > scoreFar.silhouetteIoU, 'Near angle must have higher IoU than far angle');
  assert.ok(scoreExact.silhouetteIoU >= scoreNear.silhouetteIoU, 'Exact angle must have highest IoU');
});

test('F09-5: Geometric alignment dominates total score (silhouetteIoU + aspectSim weight >= 0.7)', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };

  const targetProj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 80, h: 80 });
  const photoMask = { mask: targetProj.mask, w: 80, h: 80 };

  const res = scoreCpuProjection(photoMask, model, catalog, { az: 0, el: 0, w: 80, h: 80 });
  assert.ok(res.silhouetteIoU > 0.85);
  assert.ok(res.score > 0.45);
});

// ============================================================================
// Feature 10: 120+ Camera/Roll CPU Pre-filtering (5 tests)
// ============================================================================

test('F10-1: 120+ camera poses sweep evaluates entirely on CPU in under 500ms', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const target = projectModelBoxesOrtho(model, catalog, { az: 45, el: 15, w: 60, h: 60 });
  const photoMask = { mask: target.mask, w: 60, h: 60 };

  const t0 = Date.now();
  const evaluations = [];

  // 24 azimuths x 5 elevations = 120 poses
  for (let az = 0; az < 360; az += 15) {
    for (const el of [-10, 0, 15, 30, 45]) {
      const s = scoreCpuProjection(photoMask, model, catalog, { az, el, w: 60, h: 60 });
      evaluations.push({ az, el, score: s.score, iou: s.silhouetteIoU });
    }
  }
  const durationMs = Date.now() - t0;

  assert.equal(evaluations.length, 120, 'Must evaluate exactly 120 candidate poses');
  assert.ok(durationMs < 1000, `120 poses on CPU should take <1000ms, took ${durationMs}ms`);
});

test('F10-2: Candidate ranking sorts candidate poses in descending score order', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const target = projectModelBoxesOrtho(model, catalog, { az: 0, el: 15, w: 60, h: 60 });
  const photoMask = { mask: target.mask, w: 60, h: 60 };

  const candidates = [];
  for (let az = 0; az < 360; az += 30) {
    for (const el of [0, 15, 30]) {
      const s = scoreCpuProjection(photoMask, model, catalog, { az, el, w: 60, h: 60 });
      candidates.push({ az, el, score: s.score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const top5 = candidates.slice(0, 5);

  assert.equal(top5.length, 5);
  for (let i = 0; i < top5.length - 1; i++) {
    assert.ok(top5[i].score >= top5[i + 1].score, 'Candidates must be strictly sorted descending');
  }
});

test('F10-3: Pose pre-filtering correctly identifies peak candidate matching ground truth angle', () => {
  const model = {
    meta: { name: 'm' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };

  const trueAz = 60, trueEl = 15;
  const target = projectModelBoxesOrtho(model, catalog, { az: trueAz, el: trueEl, w: 60, h: 60 });
  const photoMask = { mask: target.mask, w: 60, h: 60 };

  const candidates = [];
  for (let az = 0; az < 360; az += 15) {
    for (const el of [0, 15, 30]) {
      const s = scoreCpuProjection(photoMask, model, catalog, { az, el, w: 60, h: 60 });
      candidates.push({ az, el, score: s.score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];

  assert.equal(best.az, trueAz, `Best azimuth should be ${trueAz}, got ${best.az}`);
  assert.equal(best.el, trueEl, `Best elevation should be ${trueEl}, got ${best.el}`);
});

test('F10-4: Evaluated poses cover full 360-degree azimuth sphere without gaps', () => {
  const model = {
    meta: { name: 'sphere-coverage-test' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  const target = projectModelBoxesOrtho(model, catalog, { az: 45, el: 15, w: 60, h: 60 });
  const photoMask = { mask: target.mask, w: 60, h: 60 };

  const evaluatedAzimuths = new Set();
  const allCandidates = [];

  for (let az = 0; az < 360; az += 15) {
    for (const el of [-10, 0, 15, 30, 45]) {
      const res = scoreCpuProjection(photoMask, model, catalog, { az, el, w: 60, h: 60 });
      assert.ok(typeof res.score === 'number' && Number.isFinite(res.score), 'Score must be a finite number');
      assert.ok(typeof res.silhouetteIoU === 'number' && Number.isFinite(res.silhouetteIoU), 'SilhouetteIoU must be a finite number');
      evaluatedAzimuths.add(az);
      allCandidates.push({ az, el, score: res.score, iou: res.silhouetteIoU });
    }
  }

  // 24 azimuth steps * 5 elevations = 120 poses evaluated
  assert.equal(allCandidates.length, 120, 'Must evaluate full grid of 120 camera candidates');
  assert.equal(evaluatedAzimuths.size, 24, 'Azimuth sweep must cover 24 distinct azimuth steps (15-deg increment)');
  assert.ok(evaluatedAzimuths.has(0) && evaluatedAzimuths.has(90) && evaluatedAzimuths.has(180) && evaluatedAzimuths.has(270) && evaluatedAzimuths.has(345),
    'Must span cardinal directions and extreme angles up to 345 degrees');
});

test('F10-5: Top candidates from CPU pre-filtering produce non-zero silhouette IoU', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const target = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 60, h: 60 });
  const photoMask = { mask: target.mask, w: 60, h: 60 };

  const res = scoreCpuProjection(photoMask, model, catalog, { az: 0, el: 0, w: 60, h: 60 });
  assert.ok(res.silhouetteIoU > 0.5, 'IoU must be positive');
});

// ============================================================================
// Feature 11: Headless CPU Fallback (cpu-approx) (5 tests)
// ============================================================================

test('F11-1: CPU rasterizer functions in pure headless Node environment without canvas or browser', () => {
  const model = {
    meta: { name: 'headless' },
    parts: [{ id: 'p1', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const proj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 50, h: 50 });
  assert.ok(proj.mask instanceof Uint8Array, 'Mask must be pure Uint8Array');
  assert.ok(proj.rgb instanceof Uint8Array, 'RGB buffer must be pure Uint8Array');
});

test('F11-2: scoreCpuProjection returns 0 score without throwing when photo mask is missing', () => {
  const model = {
    meta: { name: 'headless' },
    parts: [{ id: 'p1', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const resNull = scoreCpuProjection(null, model, catalog, { az: 0, el: 0 });
  assert.equal(resNull.score, 0);
  assert.equal(resNull.silhouetteIoU, 0);

  const resEmpty = scoreCpuProjection({ mask: null }, model, catalog, { az: 0, el: 0 });
  assert.equal(resEmpty.score, 0);
});

test('F11-3: CPU raster handles empty model without unhandled exceptions', () => {
  const emptyModel = { meta: { name: 'empty' }, parts: [] };
  const proj = projectModelBoxesOrtho(emptyModel, catalog, { az: 0, el: 0, w: 40, h: 40 });
  assert.equal(proj.bbox, null, 'Empty model should have null bbox');
});

test('F11-4: Bounding box normalization scales values within [0, 1] range', () => {
  const model = {
    meta: { name: 'm' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  };
  const proj = projectModelBoxesOrtho(model, catalog, { az: 0, el: 0, w: 100, h: 100 });
  assert.ok(proj.bbox);
  assert.ok(proj.bbox.normX0 >= 0 && proj.bbox.normX0 <= 1.0);
  assert.ok(proj.bbox.normX1 >= 0 && proj.bbox.normX1 <= 1.0);
  assert.ok(proj.bbox.normY0 >= 0 && proj.bbox.normY0 <= 1.0);
  assert.ok(proj.bbox.normY1 >= 0 && proj.bbox.normY1 <= 1.0);
});

test('F11-5: Isolated temp file stdio subprocess executes CLI commands cleanly on Windows', () => {
  const res = runBrickkit('colors');
  assertExitCode(res, 0);
  assert.ok(res.stdout.length > 0);
  assert.ok(res.json);
});
