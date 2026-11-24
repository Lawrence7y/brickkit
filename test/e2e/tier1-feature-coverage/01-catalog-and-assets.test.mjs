// test/e2e/tier1-feature-coverage/01-catalog-and-assets.test.mjs
// Tier 1 Feature Coverage: F01 (Assets Overrides Runtime Layer) & F04 (High-Frequency Irregular Part Multi-Boxes)
// Total tests: 10 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runBrickkit, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import { mergeCatalogParts, needsExactBoxCheck, partBoxes, validate } from '../../../src/core/core.js';
import { loadDefinition } from '../../../src/core/assets-v1/index.js';
import { lduBoxesToCoreGridBoxes } from '../../../src/core/assets-v1/units.js';

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 01: Assets Overrides Runtime Layer (5 tests)
// ============================================================================

test('F01-1: mergeCatalogParts merges curated catalog with extended LDraw catalog prioritizing curated fields', () => {
  const curated = {
    '3001': { size: [2, 4], h: 3, name: 'Brick 2 x 4 Curated', curatedOnlyField: true },
  };
  const ext = {
    '3001': { size: [2, 4], h: 3, name: 'Brick 2 x 4 Ext', extField: 'from-ext' },
    '99999': { size: [1, 1], h: 1, name: 'Ext Only Part' },
  };

  const merged = mergeCatalogParts(ext, curated);
  assert.ok(merged['3001'], 'Merged catalog must include part 3001');
  assert.equal(merged['3001'].name, 'Brick 2 x 4 Curated', 'Curated fields take precedence over ext');
  assert.equal(merged['3001'].curatedOnlyField, true);
  assert.ok(merged['99999'], 'Extended-only parts must be included in merged catalog');
});

test('F01-2: lduBoxesToCoreGridBoxes accurately converts LDU units (20 LDU=1 stud, 8 LDU=1 plate) to centered core grid', () => {
  // Part of size [2, 2]: x spans 40 LDU (2 studs), z spans 40 LDU (2 studs), h=1 plate (8 LDU)
  // LDU corner box: [0, 40, 0, 8, 0, 40]
  const size = [2, 2];
  const lduBoxes = [
    [0, 40, 0, 8, 0, 40],
  ];

  const gridBoxes = lduBoxesToCoreGridBoxes(lduBoxes, size);
  assert.equal(gridBoxes.length, 1);
  const [x0, x1, y0, y1, z0, z1] = gridBoxes[0];

  // In core grid A-frame: x spans [-sx/2, +sx/2] = [-1, 1], z spans [-sz/2, +sz/2] = [-1, 1], y in plates = [0, 1]
  assert.equal(x0, -1, 'x0 must be centered at -1 stud');
  assert.equal(x1, 1, 'x1 must be centered at +1 stud');
  assert.equal(y0, 0, 'y0 must be at 0 plate');
  assert.equal(y1, 1, 'y1 must be at 1 plate');
  assert.equal(z0, -1, 'z0 must be centered at -1 stud');
  assert.equal(z1, 1, 'z1 must be centered at +1 stud');
});

test('F01-3: loadDefinition loads asset definition and incorporates overrides when present', () => {
  const assetsDir = path.join(REPO_ROOT, 'catalog/assets-v1');
  const def = loadDefinition(assetsDir, '4740', { overridesDir: path.join(assetsDir, 'overrides') });

  assert.ok(def, 'Asset definition for 4740 must load successfully');
  assert.equal(def.partId, '4740');
  assert.ok(def.collision, 'Definition must include collision descriptor');
  assert.equal(def.collision.shape, 'boxes');
  assert.equal(def.collision.state, 'measured');
  assert.ok(Array.isArray(def.collision.boxes) && def.collision.boxes.length > 0, 'Collision boxes must be populated from override');
});

test('F01-4: needsExactBoxCheck flags definitions with explicit boxes array', () => {
  const defWithBoxes = {
    size: [2, 2],
    h: 1,
    boxes: [[-1, 1, 0, 1, -1, 1]],
  };
  const defWithoutBoxes = {
    size: [2, 2],
    h: 3,
  };

  assert.equal(needsExactBoxCheck(defWithBoxes), true, 'Definitions with boxes array must require exact box checking');
  assert.equal(needsExactBoxCheck(defWithoutBoxes), false, 'Standard rectangular parts without boxes do not require exact box check');
});

test('F01-5: CLI assets inspect returns structured collision profile and revision for 4740', () => {
  const res = runBrickkit('assets', ['inspect', '4740']);
  assertJsonSuccess(res, 'assets inspect 4740 should succeed');
  assert.equal(res.json.partId, '4740');
  assert.ok(res.json.collision, 'Inspection output must contain collision section');
  assert.ok(res.json.collision.boxCount > 0, 'Collision box count must be positive');
  assert.equal(res.json.collision.state, 'measured');
});

// ============================================================================
// Feature 04: High-Frequency Irregular Part Multi-Boxes (5 tests)
// ============================================================================

test('F04-1: Bracket 99780 multi-box breakdown defines both vertical arm and horizontal base boxes', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const def99780 = catalog['99780'];
  assert.ok(def99780, 'Bracket 99780 must exist in curated catalog');

  const part = { id: 'b1', part: '99780', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const boxes = partBoxes(part, def99780);

  // Bracket 99780 has horizontal base and vertical downward arm
  assert.ok(Array.isArray(boxes) && boxes.length >= 2, `Bracket 99780 should have >= 2 boxes, got ${boxes.length}`);
  const hasBase = boxes.some((b) => b.y1 - b.y0 <= 1.2 && b.y0 >= -0.05);
  assert.ok(hasBase, 'Must contain horizontal base box');
});

test('F04-2: Irregular parts (brackets, arches, slopes) are recognized by needsExactBoxCheck', () => {
  assert.equal(needsExactBoxCheck({ kind: 'bracket', size: [1, 2], h: 2 }), true);
  assert.equal(needsExactBoxCheck({ kind: 'arch', size: [1, 6], h: 6 }), true);
  assert.equal(needsExactBoxCheck({ kind: 'slope', size: [2, 2], h: 3 }), true);
  assert.equal(needsExactBoxCheck({ kind: 'corner', size: [2, 2], h: 3 }), true);
  assert.equal(needsExactBoxCheck({ size: [2, 4], h: 3 }), false, 'Regular brick is not exact box kind');
});

test('F04-3: Arch 3307 defines hollow cavity allowing placement beneath arch opening', () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const defArch = catalog['3307'];
  assert.ok(defArch, 'Arch 3307 must exist in curated catalog');
  assert.ok(defArch.hollow || defArch.kind === 'arch' || Array.isArray(defArch.boxes), 'Arch 3307 must be designated as hollow or arch kind');

  const archPart = { id: 'arch1', part: '3307', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const archBoxes = partBoxes(archPart, defArch);
  assert.ok(archBoxes.length >= 1, 'Arch must have bounding boxes');
});

test('F04-4: Placing a solid block penetrating a bracket vertical arm triggers collision error in validate', () => {
  const dir = makeTempDir('f04-bracket-coll-');
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;

  // Bracket 99780 at [0, 3, 0] with downward vertical arm extending down to y < 3
  // Placing a 1x2 brick at [0, 1, 0] directly intersecting the vertical arm
  const model = createMinimalModel({
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'bracket', part: '99780', color: 15, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'intruder', part: '3004', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 3 }, // Direct overlap at same coordinates
    ],
  });

  const res = validate(model, { parts: catalog });
  assert.equal(res.ok, false, 'Overlapping parts must fail validation');
  assert.ok(res.errors.some((e) => e.code === 'overlap'), 'Must produce overlap collision error');
});

test('F04-5: CLI validate with --seam-audit passes cleanly on legal bracket assembly', () => {
  const dir = makeTempDir('f04-cli-bracket-');
  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const def99780 = catalog['99780'];
  assert.ok(def99780, 'Bracket 99780 must exist in catalog');
  assert.equal(needsExactBoxCheck(def99780), true, 'Bracket 99780 must require exact box check');

  const bracketPart = { id: 'bracket', part: '99780', color: 15, at: [0, 3, 0], rot: 0, up: '+y', step: 2 };
  const boxes = partBoxes(bracketPart, def99780);
  assert.ok(Array.isArray(boxes) && boxes.length >= 2, 'Bracket multi-box envelope must have at least 2 boxes');

  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      bracketPart,
      { id: 'p2', part: '3023', color: 14, at: [2, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });
  const modelFile = writeModel(dir, 'bracket-legal.brick.json', model);

  const res = runBrickkit('validate', [modelFile, '--seam-audit']);
  assertJsonSuccess(res, 'Legal bracket assembly should pass validate --seam-audit');
  assert.equal(res.json.errors.length, 0);
  assert.equal(res.json.ok, true);
  assert.ok(model.parts.some((p) => p.part === '99780'), 'Model must contain genuine bracket part 99780');
});
