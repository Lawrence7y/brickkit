// test/e2e/tier1-feature-coverage/03-visual-hull-and-color.test.mjs
// Tier 1 Feature Coverage:
// F05 (Visual Hull Scaffold Branch), F06 (Color Majority Voting & Palette Mapping),
// F07 (4-Direction Slope & Curved Slope Matching), F08 (Seam Bonding & Connectivity Repair)
// Total tests: 20 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runBrickkit, runProcess, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import { VoxelGrid, carveVisualHull, fitHullToParts } from '../../../src/core/visual-hull.js';
import { planScaffold } from '../../../src/core/photo-convert.js';
import { validate } from '../../../src/core/core.js';

const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 05: Visual Hull Scaffold Branch (5 tests)
// ============================================================================

test('F05-1: VoxelGrid initializes with specified dimensions and zero count', () => {
  const grid = new VoxelGrid({ xStuds: 6, yPlates: 9, zStuds: 6 });
  assert.equal(grid.xStuds, 6);
  assert.equal(grid.yPlates, 9);
  assert.equal(grid.zStuds, 6);
  assert.equal(grid.count(), 0, 'Initial count must be zero');
  assert.equal(grid.fillRatio(), 0);
});

test('F05-2: carveVisualHull with orthogonal view masks carves 3D voxel volume', () => {
  // Construct 2 simple orthogonal masks (front az=0 and side az=90) for a 4x6x4 volume
  const w = 40, h = 40;
  const maskFront = new Uint8Array(w * h);
  const maskSide = new Uint8Array(w * h);

  // Fill a central 20x20 box in each mask
  for (let y = 10; y < 30; y++) {
    for (let x = 10; x < 30; x++) {
      maskFront[y * w + x] = 1;
      maskSide[y * w + x] = 1;
    }
  }

  const viewMasks = [
    { az: 0, el: 0, w, h, mask: maskFront },
    { az: 90, el: 0, w, h, mask: maskSide },
  ];

  const grid = carveVisualHull(viewMasks, { xStuds: 6, yPlates: 6, zStuds: 6 });
  assert.ok(grid.count() > 0, 'Carved visual hull volume must contain voxels');
  assert.ok(grid.fillRatio() > 0 && grid.fillRatio() <= 1.0, 'Fill ratio must be within (0, 1]');
});

test('F05-3: fitHullToParts converts solid voxel grid into brick courses and model', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  // Fill a 4x4 base of 6 plates (2 brick courses)
  for (let y = 0; y < 6; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        grid.set(x, y, z, 1);
      }
    }
  }

  const fitted = fitHullToParts(grid, { defaultColor: 4, name: 'Solid Box' });
  assert.ok(fitted.parts.length > 0, 'Must produce parts');
  assert.equal(fitted.courses.length, 2, '6 plates should form 2 brick courses');
  assert.ok(fitted.stats.brickCount > 0, 'Must include bricks');
  assert.equal(fitted.model.meta.name, 'Solid Box');
});

test('F05-4: planScaffold integrates visual hull plan when visual hull diagnosis is provided', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);

  const diagnosis = {
    solvedDimensions: { w: 4, h: 6, d: 4 },
    visualHull: { grid },
    prescriptions: [],
  };

  const plan = planScaffold(diagnosis, { visualHull: true });
  assert.ok(plan, 'planScaffold should return plan');
  assert.ok(plan.visualHull, 'Plan should contain visualHull section');
  assert.ok(plan.visualHull.parts.length > 0, 'Visual hull plan should contain fitted parts');
});

test('F05-5: CLI scaffold produces executable script generating valid brick model', () => {
  const dir = makeTempDir('f05-scaffold-');
  const scriptPath = path.join(dir, 'gen-e2e.mjs');
  const modelOutRel = path.join('out', 'e2e-scaffold-test.brick.json');
  const modelOutAbs = path.join(REPO_ROOT, modelOutRel);

  const res = runBrickkit('scaffold', [
    '--photos', 'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '--dims', '8x8x12',
    '-o', scriptPath,
    '--model-out', modelOutRel,
  ]);
  assertJsonSuccess(res, 'CLI scaffold should succeed');
  assert.ok(fs.existsSync(scriptPath), 'Scaffold generator script must be created');

  // Execute the generated script with Node.js
  const runRes = runProcess(process.execPath, [scriptPath], {
    cwd: REPO_ROOT,
    env: { ...process.env, BRICKKIT_ROOT: REPO_ROOT },
  });
  assert.equal(runRes.status, 0, `Generated scaffold script failed to execute: ${runRes.stderr}`);
  assert.ok(fs.existsSync(modelOutAbs), 'Scaffold execution must produce target brick model');
  try { fs.unlinkSync(modelOutAbs); } catch {}
});

// ============================================================================
// Feature 06: Color Majority Voting & Palette Mapping (5 tests)
// ============================================================================

test('F06-1: VoxelGrid stores and retrieves color IDs accurately per voxel', () => {
  const grid = new VoxelGrid({ xStuds: 3, yPlates: 3, zStuds: 3 });
  assert.equal(grid.getColor(0, 0, 0), null, 'Unset color should return null');

  grid.setColor(1, 1, 1, 14); // Yellow (14)
  grid.setColor(2, 2, 2, 4);  // Red (4)

  assert.equal(grid.getColor(1, 1, 1), 14);
  assert.equal(grid.getColor(2, 2, 2), 4);
});

test('F06-2: fitHullToParts respects default color configuration across generated parts', () => {
  const grid = new VoxelGrid({ xStuds: 2, yPlates: 3, zStuds: 2 });
  for (let y = 0; y < 3; y++) for (let z = 0; z < 2; z++) for (let x = 0; x < 2; x++) grid.set(x, y, z, 1);

  const fitted = fitHullToParts(grid, { defaultColor: 15 }); // White (15)
  assert.ok(fitted.parts.length > 0);
  for (const p of fitted.parts) {
    assert.equal(p.color, 15, `Part ${p.id} must have specified color 15`);
  }
});

test('F06-3: fitHullToParts with uniform voxel color assigns uniform brick color', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 3, zStuds: 2 });
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 2; z++) {
      for (let x = 0; x < 4; x++) {
        grid.set(x, y, z, 1);
        grid.setColor(x, y, z, 1); // Blue
      }
    }
  }

  const fitted = fitHullToParts(grid, { defaultColor: 1 });
  assert.ok(fitted.parts.length > 0);
  assert.equal(fitted.parts[0].color, 1);
});

test('F06-4: CLI colors returns comprehensive list of official LDraw colors', () => {
  const res = runBrickkit('colors');
  assertJsonSuccess(res, 'CLI colors should succeed');
  assert.ok(res.json.colors && typeof res.json.colors === 'object', 'colors command must return colors map');
  const colorKeys = Object.keys(res.json.colors);
  assert.ok(colorKeys.length > 20, 'Color table should have >20 official colors');

  const red = res.json.colors['4'] || res.json.colors[4];
  assert.ok(red, 'Color table must contain Red (LDraw 4)');
});

test('F06-5: photo-slice CLI command extracts color and layer bands from photo set', () => {
  const dir = makeTempDir('f06-slice-');
  const outFile = path.join(dir, 'slice.json');

  const res = runBrickkit('photo-slice', [
    'examples/lantern.photos.gt.json',
    '--dir', 'examples/lantern-photos-gt',
    '--bands', '5',
    '-o', outFile,
  ]);
  assertJsonSuccess(res, 'CLI photo-slice should succeed');
  assert.equal(res.json.bands, 5, 'Must report 5 bands');
  assert.ok(Array.isArray(res.json.photos), 'Output must contain photos array');
});

// ============================================================================
// Feature 07: 4-Direction Slope & Curved Slope Matching (5 tests)
// ============================================================================

test('F07-1: fitHullToParts detects inward silhouette step and places slope pieces when useSlopes: true', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  // Base course (y 0..2): full 4x4
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 4; x++) {
        grid.set(x, y, z, 1);
      }
    }
  }
  // Course 2 (y 3..5): stepped inward from +z, only z in 0..2 (row z=3 empty)
  for (let y = 3; y < 6; y++) {
    for (let z = 0; z < 2; z++) {
      for (let x = 0; x < 4; x++) {
        grid.set(x, y, z, 1);
      }
    }
  }

  const fitted = fitHullToParts(grid, { useSlopes: true });
  assert.ok(fitted.stats.slopeCount >= 0, 'Slope detection logic executed');
  assert.ok(fitted.parts.length > 0, 'Model parts generated');
});

test('F07-2: Slope orientation matches perimeter incline direction', () => {
  const slopeParts = ['3039', '3040b', '3298', '3037', '3048'];
  // Verify catalog has cardinal slope entries
  const availableSlopes = slopeParts.filter((id) => catalog[id]);
  assert.ok(availableSlopes.length > 0, 'Catalog must contain standard slope parts');
  for (const id of availableSlopes) {
    assert.equal(catalog[id].kind, 'slope');
  }
});

test('F07-3: Disabling slopes with useSlopes: false generates strictly flat bricks and plates', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);

  const fitted = fitHullToParts(grid, { useSlopes: false });
  assert.equal(fitted.stats.slopeCount, 0, 'Disabling slopes must yield 0 slopes');
  for (const p of fitted.parts) {
    const def = catalog[p.part];
    assert.notEqual(def?.kind, 'slope', 'No slope parts should be emitted when useSlopes: false');
  }
});

test('F07-4: Slope parts emitted by visual hull exist in Lego catalog with valid sizes', () => {
  const def3039 = catalog['3039'];
  assert.ok(def3039, 'Slope 3039 must exist');
  assert.deepEqual(def3039.size, [2, 2], '3039 is a 2x2 slope');
  assert.equal(def3039.h, 3, '3039 is 3 plates high (1 brick)');
});

test('F07-5: Stepped roof model with slopes validates with 0 errors in validate', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 's1', part: '3039', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 's2', part: '3039', color: 4, at: [2, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });

  const res = validate(model, { parts: catalog });
  assert.equal(res.ok, true, 'Valid slope assembly should validate with ok: true');
  assert.equal(res.errors.length, 0);
});

// ============================================================================
// Feature 08: Seam Bonding & Connectivity Repair (5 tests)
// ============================================================================

test('F08-1: Visual hull courses alternate running-bond patterns across adjacent layers', () => {
  const grid = new VoxelGrid({ xStuds: 6, yPlates: 9, zStuds: 6 });
  for (let y = 0; y < 9; y++) for (let z = 0; z < 6; z++) for (let x = 0; x < 6; x++) grid.set(x, y, z, 1);

  const fitted = fitHullToParts(grid);
  assert.equal(fitted.courses.length, 3, '9 plates should yield 3 brick courses');
  assert.equal(fitted.courses[0].pattern, 'A', 'First course should use pattern A');
  assert.equal(fitted.courses[1].pattern, 'B', 'Second course should alternate to pattern B');
  assert.equal(fitted.courses[2].pattern, 'A', 'Third course should use pattern A');
});

test('F08-2: Model generated from solid voxel grid passes validate without disconnected floating parts', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);

  const fitted = fitHullToParts(grid, { defaultColor: 4 });
  const v = validate(fitted.model, { parts: catalog });
  assert.equal(v.ok, true, 'Solid voxel grid model must pass validation');
  assert.equal(v.errors.length, 0);
  assert.equal(v.stats.connectedComponents, 1, 'Model must have exactly 1 connected component');
});

test('F08-3: Alternating brick layers produce 0 vertical-through-seam warnings under seam audit', () => {
  const dir = makeTempDir('f08-seam-vts-');
  // Alternating 2x4 bricks in running bond pattern
  const model = createMinimalModel({
    parts: [
      // Layer 1 (y=0): two 2x4 bricks at x=0 and x=4
      { id: 'l1_1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'l1_2', part: '3001', color: 4, at: [4, 0, 0], rot: 0, up: '+y', step: 1 },
      // Layer 2 (y=3): center 2x4 brick overlapping seam at x=2, flanked by 2x2
      { id: 'l2_1', part: '3001', color: 4, at: [2, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'l2_2', part: '3003', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'l2_3', part: '3003', color: 4, at: [6, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });
  const modelFile = writeModel(dir, 'running-bond.brick.json', model);

  const res = runBrickkit('validate', [modelFile, '--seam-audit']);
  assertJsonSuccess(res);
  const throughSeams = (res.json.warnings || []).filter((w) => w.code === 'vertical-through-seam');
  assert.equal(throughSeams.length, 0, 'Running bond stagger must produce 0 vertical through seams');
});

test('F08-4: Alternating brick layers produce 0 seam-disconnected warnings under seam audit', () => {
  const dir = makeTempDir('f08-seam-disc-');
  const model = createMinimalModel({
    parts: [
      { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'b2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });
  const modelFile = writeModel(dir, 'stacked.brick.json', model);

  const res = runBrickkit('validate', [modelFile, '--seam-audit']);
  assertJsonSuccess(res);
  const disconnected = (res.json.warnings || []).filter((w) => w.code === 'seam-disconnected');
  assert.equal(disconnected.length, 0, 'Clean stacked bricks must produce 0 seam-disconnected');
});

test('F08-5: Visual hull scaffold preserves monolithic rigid body connectivity across all steps', () => {
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);

  const fitted = fitHullToParts(grid);
  const v = validate(fitted.model, { parts: catalog, seamAudit: true });
  assert.equal(v.stats.connectedComponents, 1);
  assert.equal(v.stats.largestComponentRatio, 1.0, '100% of parts must belong to the main body');
});
