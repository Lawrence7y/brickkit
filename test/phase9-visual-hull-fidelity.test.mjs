import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes, validate } from '../src/core/core.js';
import { VoxelGrid, carveVisualHull } from '../src/core/visual-hull.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { classifySurfaceCells } from '../src/core/convert/parts/surface-classifier.js';
import { chooseSharperVisualHull } from '../src/core/convert/vh-scale-policy.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const STRUCTURAL = new Set([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion',
  'hinge-overconstrained', 'mech-collision',
]);

function occupiedCells(grid) {
  const cells = [];
  for (let y = 0; y < grid.yPlates; y++) {
    for (let z = 0; z < grid.zStuds; z++) {
      for (let x = 0; x < grid.xStuds; x++) {
        if (grid.get(x, y, z)) cells.push([x, y, z]);
      }
    }
  }
  return cells;
}

function voxelIoU(actual, expected) {
  const intersection = occupiedCells(actual).filter(([x, y, z]) => expected.get(x, y, z)).length;
  return intersection / (actual.count() + expected.count() - intersection);
}

function truthVoxels(model) {
  const boxes = model.parts.flatMap((p) => partBoxes(p, catalog.parts[p.part]));
  const axes = ['x', 'y', 'z'];
  const origin = axes.map((axis) => Math.floor(Math.min(...boxes.map((b) => b[`${axis}0`])) + 1e-6));
  const [xStuds, yPlates, zStuds] = axes.map((axis, i) =>
    Math.ceil(Math.max(...boxes.map((b) => b[`${axis}1`])) - 1e-6) - origin[i]);
  const grid = new VoxelGrid({ xStuds, yPlates, zStuds });
  for (const b of boxes) {
    const [x0, y0, z0] = axes.map((axis, i) => Math.floor(b[`${axis}0`] + 1e-6) - origin[i]);
    const [x1, y1, z1] = axes.map((axis, i) => Math.ceil(b[`${axis}1`] - 1e-6) - origin[i]);
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) grid.set(x, y, z, 1);
      }
    }
  }
  return grid;
}

// Pixel rectangles are generated independently from the carver's camera and audit rasterizer.
function orthogonalMasks(grid) {
  const { xStuds: X, yPlates: Y, zStuds: Z } = grid;
  const occupied = occupiedCells(grid);
  return [
    [0, 0, X, Y, 4, (x, y) => [x, Y - 1 - y]],
    [90, 0, Z, Y, 4, (x, y, z) => [Z - 1 - z, Y - 1 - y]],
    [0, 90, X, Z, 10, (x, y, z) => [x, z]],
    [0, -90, X, Z, 10, (x, y, z) => [x, Z - 1 - z]],
    [180, 90, X, Z, 10, (x, y, z) => [X - 1 - x, Z - 1 - z]],
  ].map(([az, el, cols, rows, sy, project], i) => {
    const border = 8;
    const w = cols * 10 + 2 * border;
    const h = rows * sy + 2 * border;
    const mask = new Uint8Array(w * h);
    for (const p of occupied) {
      const [col, row] = project(...p);
      const x = border + col * 10;
      const y = border + row * sy;
      for (let dy = 0; dy < sy; dy++) mask.fill(1, (y + dy) * w + x, (y + dy) * w + x + 10);
    }
    return { az, el, mask, w, h, photoId: `synthetic-${i}` };
  });
}

test('sharp voxel sampling preserves enclosed sightlines even under relaxed voting and margin', () => {
  const truth = new VoxelGrid({ xStuds: 7, yPlates: 18, zStuds: 7 });
  for (let y = 0; y < 18; y++) {
    for (let z = 0; z < 7; z++) {
      for (let x = 0; x < 7; x++) {
        if (y < 3 || y >= 15 || (x % 2 === 0 && z % 2 === 0)) truth.set(x, y, z);
      }
    }
  }
  const masks = orthogonalMasks(truth);
  const tolerant = { minVoteRatio: 0.6, margin: 2 };
  const legacy = carveVisualHull(masks, truth.dims, tolerant);
  const sharp = carveVisualHull(masks, truth.dims, { ...tolerant, carveFidelity: 'sharp' });
  assert.equal(legacy.get(1, 8, 2), 1);
  assert.equal(sharp.get(1, 8, 2), 0);
  assert.equal(sharp.get(2, 8, 2), 1);
  assert.ok(voxelIoU(sharp, truth) >= 0.98);
  for (const view of sharp.carveAudit.silhouette.views.slice(0, 2)) {
    assert.ok(view.holePixels > 0);
    assert.ok(view.filledHolePixels / view.holePixels < 0.08);
  }
});

test('sharp voxel sampling preserves a stepped roof profile and its ridge', () => {
  const truth = new VoxelGrid({ xStuds: 8, yPlates: 18, zStuds: 8 });
  for (let y = 0; y < 18; y++) {
    const inset = Math.max(0, Math.floor((y - 6) / 3));
    for (let z = inset; z < 8 - inset; z++) {
      for (let x = 0; x < 8; x++) truth.set(x, y, z);
    }
  }
  const masks = orthogonalMasks(truth);
  const sharp = carveVisualHull(masks, truth.dims, { align: 'auto', carveFidelity: 'sharp' });
  assert.ok(voxelIoU(sharp, truth) >= 0.98);
  assert.deepEqual([8, 11, 14, 17].map((y) => sharp.layerCount(y)), [64, 48, 32, 16]);
  assert.ok(sharp.carveAudit.silhouette.meanSilhouetteIoU >= 0.97);
});

test('a sharper reprojection must retain silhouette coverage, valid scale and physical connectivity', () => {
  const sharp = {
    silhouette: { minSilhouetteCoverage: 0.92, meanSilhouetteIoU: 0.85 },
    spanGate: { ok: true }, occupiedSpanGate: { ok: true },
    validation: { errors: 0, structuralTotal: 0, connectedComponents: 1 },
  };
  const reference = { silhouette: { minSilhouetteCoverage: 0.97, meanSilhouetteIoU: 0.73 } };
  const strict = { minSilhouetteCoverage: 0.9 };
  assert.equal(chooseSharperVisualHull(reference, [sharp], strict), sharp);
  assert.equal(chooseSharperVisualHull(reference, [sharp], reference.silhouette), reference);
  assert.equal(chooseSharperVisualHull(reference, [{ ...sharp, spanGate: { ok: false } }], strict), reference);
  assert.equal(chooseSharperVisualHull(reference, [{
    ...sharp, validation: { ...sharp.validation, connectedComponents: 2 },
  }], strict), reference);
  const opening = { photoId: 'window', observedPixels: 400, holePixels: 100 };
  const openReference = {
    ...reference, silhouette: { ...reference.silhouette, views: [{ ...opening, filledHolePixels: 10 }] },
  };
  const closed = {
    ...sharp, silhouette: { ...sharp.silhouette, views: [{ ...opening, filledHolePixels: 80 }] },
  };
  assert.equal(chooseSharperVisualHull(openReference, [closed], strict), openReference);
});

// Floors from the six Phase 8 photo cells, plus minimum voxel IoU measured on the
// same declared grid against partBoxes. The higher plain floors pin the Phase 9 gains.
const CASES = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json', photoDir: 'examples/lantern-photos-gt',
    truth: 'examples/lantern.reconstructed.v10.brick.json',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    plain: { iou: 0.60, part: 0.375, color: 0.269, connection: 0.029 },
    bom: { iou: 0.1697, part: 1, color: 0.295, connection: 0.0939, conservation: 0.99 },
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json', photoDir: 'bench/fixtures/cottage-photos',
    truth: 'examples/cottage.brick.json',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    plain: { iou: 0.61, part: 0.52, color: 0.36, connection: 0.12 },
    bom: { iou: 0.6108, part: 0.966, color: 0.563, connection: 0.0669, conservation: 0.93 },
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json', photoDir: 'bench/fixtures/mecha-photos',
    truth: 'examples/mecha.brick.json',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
    plain: { iou: 0.725, part: 0.30, color: 0.07, connection: 0.014 },
    bom: { iou: 0.5858, part: 0.964, color: 0.261, connection: 0.0276, conservation: 0.92 },
  },
};

for (const [name, cfg] of Object.entries(CASES)) {
  for (const mode of ['plain', 'bom']) {
    test(`photo-only scaffold diagnosis preserves ${name} geometry and fitting floors (${mode})`, async (t) => {
      const truth = readJSON(cfg.truth);
      const bom = mode === 'bom' ? new Map() : null;
      if (bom) for (const { part } of truth.parts) bom.set(part, (bom.get(part) ?? 0) + 1);
      const { diag } = await diagnosePhotoOnly({
        catalog, photoSet: readJSON(cfg.photos), photoDir: path.join(ROOT, cfg.photoDir), dims: cfg.dims,
        baseWidth: 8, baseDepth: 8,
        diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true, ...(bom ? { bom } : {}) },
      });
      const vh = diag.visualHull;
      assert.ok(vh.grid && vh.model, vh.fitFailed ?? vh.reason);
      assert.equal(vh.axisSpanGate.ok, true, JSON.stringify(vh.axisSpanGate));
      const validation = validate(vh.model, catalog, { seamAudit: true, motionAudit: true });
      assert.deepEqual(validation.errors, []);
      assert.deepEqual(validation.warnings.filter((w) => STRUCTURAL.has(w.code)), []);
      assert.equal(validation.stats.connectedComponents, 1);

      const result = evaluateAgainstGroundTruth(vh.model, truth, catalog, {});
      const metrics = {
        iou: voxelIoU(vh.grid, truthVoxels(truth)),
        part: result.partIdentity.partOnly.f1,
        color: result.partIdentity.strict.f1,
        connection: result.connectionGraph.overall.f1,
      };
      t.diagnostic(JSON.stringify(metrics));
      for (const [key, value] of Object.entries(metrics)) assert.ok(value >= cfg[mode][key], `${key}: ${value} < ${cfg[mode][key]}`);
      if (bom) {
        const used = vh.fitStats.partAccurate.bom;
        assert.equal(used.outsideBom, 0);
        assert.ok(used.conservationRate >= cfg[mode].conservation);
        assert.deepEqual(vh.fitStats.bomUsage.deficits, {});
      }
      if (mode === 'plain') {
        assert.equal(vh.grid.carveAudit.carveFidelity, 'sharp');
        const surface = classifySurfaceCells(vh.grid, { roundColumns: true });
        if (name === 'lantern') {
          const geometricAttempt = vh.carveAttempts.find((a) => a.audit?.perspective && !a.audit.symmetricEnds);
          assert.ok(geometricAttempt);
          const perspective = carveVisualHull(vh.grid.colorViews, cfg.dims, geometricAttempt.audit);
          assert.ok(classifySurfaceCells(perspective, { roundColumns: true }).roundColumns.length >= 4);
          assert.ok(vh.grid.layerCount(15) <= 16);
          assert.ok(vh.silhouette.views.some((v) => v.holePixels > 100 && v.filledHolePixels < v.holePixels * 0.7));
        }
        if (name === 'cottage') assert.ok(surface.slopeRuns.length >= 35);
      }
    });
  }
}

test('Visual Hull production code has no set-key branches or fixture paths', () => {
  for (const file of ['src/core/visual-hull.js', 'src/core/convert/vh-diagnose.js', 'src/core/convert/vh-scale-policy.js']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    assert.doesNotMatch(code, /['"`][^'"`\n]*(?:\b(?:lantern|cottage|mecha|60239)\b|bench\/fixtures\/)[^'"`\n]*['"`]/i, file);
  }
});
