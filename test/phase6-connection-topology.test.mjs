import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { solveSnotChannel } from '../src/core/convert/parts/snot-channel.js';
import {
  detectGridSymmetry,
  detectLayerSymmetry,
  mirrorOrbit,
  mirrorPlacement,
} from '../src/core/convert/parts/symmetry-tiler.js';
import { extractConnectionGraphs } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const curated = readJSON('catalog/parts.json').parts;
const catalog = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, curated),
  colors: readJSON('catalog/colors.json').colors,
};
const preferred = new Set(Object.keys(curated));

function solidGrid(x, y, z) {
  const grid = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) {
    for (let pz = 0; pz < z; pz++) {
      for (let px = 0; px < x; px++) grid.set(px, py, pz, 1);
    }
  }
  return grid;
}

function assertFourRedLines(model) {
  const report = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors.slice(0, 3)));
  for (const code of [
    'seam-disconnected',
    'vertical-through-seam',
    'cantilever-single-stud',
    'stud-intrusion',
    'hinge-overconstrained',
    'mech-collision',
  ]) {
    assert.equal(report.warnings.filter((warning) => warning.code === code).length, 0, code);
  }
  assert.equal(report.stats.connectedComponents, 1);
  assert.ok(model.parts.every((part) => part.status === 'inferred'));
  assert.ok(model.parts.every((part) => (part.at?.[1] ?? 0) >= 0));
}

test('Phase 6: exact bilateral and four-way scores are geometry-only', () => {
  const grid = solidGrid(6, 9, 6);
  const symmetry = detectGridSymmetry(grid);
  assert.equal(symmetry.xMirrorIoU, 1);
  assert.equal(symmetry.zMirrorIoU, 1);
  assert.equal(symmetry.fourWayScore, 1);
  assert.equal(symmetry.diagonalSymmetryScore, 1);

  const rows = Array.from({ length: 6 }, () => new Uint8Array([1, 1, 1, 1, 1, 1]));
  const layer = detectLayerSymmetry(rows, 6, 6);
  assert.equal(layer.xMirrorIoU, 1);
  assert.equal(layer.zMirrorIoU, 1);

  rows[0][0] = 0;
  assert.ok(detectLayerSymmetry(rows, 6, 6).xMirrorIoU < 1);
});

test('Phase 6: mirrorPlacement reflects footprint, orientation, and catalog chiral pairs', () => {
  const mirrorCatalog = {
    parts: {
      left: { size: [2, 1], chiralPair: 'right' },
      right: { size: [2, 1], chiralPair: 'left' },
    },
  };
  const placement = { part: 'left', x: 1, z: 2, w: 2, d: 1, rot: 0 };
  assert.deepEqual(mirrorPlacement(placement, 'x', 10, mirrorCatalog), {
    part: 'right', x: 7, z: 2, w: 2, d: 1, rot: 180,
  });
  const modelPlacement = { part: 'left', at: [1, 3, 2], rot: 90 };
  const reflected = mirrorPlacement(modelPlacement, 'z', 10, mirrorCatalog);
  assert.deepEqual(reflected.at, [1, 3, 6]);
  assert.equal(reflected.rot, 270);
  assert.equal(Object.hasOwn(reflected, 'x'), false);
  assert.equal(Object.hasOwn(reflected, 'z'), false);
});

test('Phase 6: symmetric SNOT intents are paired through builder snapping', () => {
  const grid = new VoxelGrid({ xStuds: 8, yPlates: 12, zStuds: 6 });
  for (let py = 0; py < 3; py++) {
    for (let pz = 0; pz < 4; pz++) {
      for (const px of [2, 3, 4, 5]) grid.set(px, py, pz, 1);
    }
  }
  for (const pz of [0, 1]) {
    grid.set(1, 3, pz, 1);
    grid.set(6, 3, pz, 1);
  }
  const parts = [
    { id: 'p001', part: '3001', color: 71, at: [2, 0, 0], rot: 90, step: 1, status: 'inferred' },
    { id: 'p002', part: '3001', color: 71, at: [4, 0, 0], rot: 90, step: 1, status: 'inferred' },
  ];
  const solved = solveSnotChannel(grid, { parts, catalog, maxIntents: 6, maxLayers: 1 });
  assert.equal(solved.stats.symmetricPairs, 1);
  assert.equal(solved.stats.placed, 2);
  assert.equal(solved.added.filter((part) => part.up && part.up !== '+y').length, 2);
  assert.ok(solved.parts.every((part) => part.status === 'inferred'));
  assert.ok(solved.parts.every((part) => (part.at?.[1] ?? 0) >= 0));
});

test('Phase 6: symmetric tiling keeps deterministic topology for plain and BOM fits', () => {
  const grid = solidGrid(6, 9, 6);
  const opts = {
    catalog,
    dims: { xStuds: 6, yPlates: 9, zStuds: 6 },
    preferredIds: preferred,
    symmetryTiling: true,
  };
  const plain = fitPartsAccurate(grid, opts);
  const plainAgain = fitPartsAccurate(grid, opts);
  assert.equal(JSON.stringify(plain.parts), JSON.stringify(plainAgain.parts));
  assertFourRedLines(plain.model);
  assert.ok(extractConnectionGraphs(plain.model, catalog).rigidEdges.size > 0);

  const bom = new Map();
  for (const part of plain.parts) bom.set(part.part, (bom.get(part.part) || 0) + 1);
  const withBom = fitPartsAccurate(grid, { ...opts, bom });
  const withBomAgain = fitPartsAccurate(grid, { ...opts, bom });
  assert.equal(JSON.stringify(withBom.parts), JSON.stringify(withBomAgain.parts));
  assertFourRedLines(withBom.model);
  const used = new Map();
  for (const part of withBom.parts) used.set(part.part, (used.get(part.part) || 0) + 1);
  for (const [part, qty] of used) assert.ok(qty <= (bom.get(part) || 0), `${part} overused`);
  assert.equal(Object.keys(withBom.stats.partAccurate.bomUsage?.deficits || {}).length, 0);
});

test('Phase 6: symmetry implementation contains no model-specific anchors', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/core/convert/parts/symmetry-tiler.js'), 'utf8');
  assert.doesNotMatch(source, /lantern|cottage|mecha|60239/);
  assert.doesNotMatch(source, /console\.log/);
});

test('Phase 6: mirrorOrbit deduplicates model placements by at[0]/at[2] without collapsing reflections', () => {
  const orbit = mirrorOrbit(
    { part: '3005', at: [1, 0, 1], rot: 0, w: 1, d: 1 },
    ['x', 'z'],
    { x: 5, z: 5 },
  );
  assert.equal(orbit.length, 4, `expected 4 distinct reflected placements, got ${orbit.length}`);
  const coords = new Set(orbit.map((p) => `${p.at[0]},${p.at[2]}`));
  assert.deepEqual([...coords].sort(), ['1,1', '1,3', '3,1', '3,3']);
});
