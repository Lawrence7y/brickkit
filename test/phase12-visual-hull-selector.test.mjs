import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { chooseSharperVisualHull } from '../src/core/convert/vh-scale-policy.js';
import { detectRoundColumns } from '../src/core/convert/parts/surface-classifier.js';
import { evaluateAgainstGroundTruth, loadDefaultCatalog } from '../tools/eval-gt.mjs';

const read = (file) => JSON.parse(fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));

test('opposed diagonal photographs retain supported slender runs alongside resolved openings', async () => {
  const catalog = loadDefaultCatalog();
  const dims = { xStuds: 10, zStuds: 10, yPlates: 36 };
  const { diag } = await diagnosePhotoOnly({
    catalog,
    photoSet: read('examples/lantern.photos.gt.json'),
    photoDir: fileURLToPath(new URL('../examples/lantern-photos-gt', import.meta.url)),
    dims, baseWidth: 8, baseDepth: 8,
    diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true },
  });
  const hull = diag.visualHull;
  const selected = hull.carveAttempts[hull.selectedAttempt];
  const original = hull.carveAttempts.find((a) => a.audit?.perspective && !a.audit.symmetricEnds);
  assert.equal(original.builtSilhouettes.violations.length, 2);
  assert.equal(hull.fitStats.partAccurate.snot.sideCladdings, 1);
  const { violations, views } = selected.builtSilhouettes;
  for (const id of violations) {
    const { observed, built } = views.find((view) => view.photoId === id).anchored;
    assert.ok(observed.x - built.x <= 0.08 && observed.y - built.y <= 0.08);
  }
  assert.equal(selected.validation.errors, 0);
  assert.equal(selected.validation.structuralTotal, 0);
  assert.equal(selected.validation.connectedComponents, 1);

  const runs = selected.audit.restoredColumns;
  assert.equal(runs.length, 4);
  const isolated = detectRoundColumns(hull.grid, { roundColumnMinRun: 6 }).runs;
  for (const { x, z, y0, y1 } of runs) {
    assert.ok(hull.grid.get(x, y0 - 1, z) && hull.grid.get(x, y1, z));
    assert.ok(isolated.some((run) => run.x === x && run.z === z && run.y0 <= y0 && run.y1 >= y1));
  }
  const openings = selected.silhouette.views.filter((v) => v.holePixels >= Math.max(16, 0.015 * v.observedPixels));
  assert.equal(openings.length, 2);
  assert.ok(openings.every((v) => v.filledHolePixels <= v.holePixels * 2 / 3));

  const truth = read('examples/lantern.reconstructed.v10.brick.json');
  const metrics = evaluateAgainstGroundTruth(hull.model, truth, catalog);
  assert.ok(metrics.connectionGraph.overall.f1 >= 0.08);
  assert.ok(metrics.poseAlignment.positionAccuracy >= 0.12);
});

test('a column retry keeps claddings and needs symmetry and silhouette support about the bounds', () => {
  const fitResult = (sideCladdings) => ({ stats: { partAccurate: { snot: { sideCladdings } } } });
  const baseView = { photoId: 'oblique', silhouetteIoU: 0.62 };
  const baseline = {
    fitResult: fitResult(1), builtSilhouettes: { views: [baseView] },
    silhouette: { minSilhouetteCoverage: 0.8, meanSilhouetteIoU: 0.60 },
  };
  const view = {
    ...baseView, silhouetteIoU: 0.70,
    anchored: { observed: { x: 0.9, y: 0.9 }, built: { x: 0.89, y: 0.86 } },
  };
  const sharp = {
    fitResult: fitResult(1), spanGate: { ok: true }, occupiedSpanGate: { ok: true },
    validation: { errors: 0, structuralTotal: 0, connectedComponents: 1 },
    silhouette: { minSilhouetteCoverage: 0.83, meanSilhouetteIoU: 0.70 },
    audit: { restoredColumns: [{ x: 3, z: 2, y0: 4, y1: 10 }] },
    builtSilhouettes: { violations: ['oblique'], views: [view] },
  };
  const choose = (candidate) => chooseSharperVisualHull(baseline, [candidate], baseline.silhouette);
  assert.equal(choose(sharp), sharp);
  assert.equal(choose({ ...sharp, fitResult: fitResult(0) }), baseline);
  assert.equal(choose({ ...sharp, builtSilhouettes: { ...sharp.builtSilhouettes, views: [{
    ...view, anchored: { ...view.anchored, built: { x: 0.68, y: 0.98 } },
  }] } }), baseline);
  assert.equal(choose({ ...sharp, builtSilhouettes: { ...sharp.builtSilhouettes, views: [{
    ...view, silhouetteIoU: 0.59,
  }] } }), baseline);
  assert.equal(choose({ ...sharp, silhouette: { ...sharp.silhouette, views: [{
    photoId: 'oblique', observedPixels: 1000, holePixels: 100, filledHolePixels: 80,
  }] } }), baseline);
});

test('an inventoried photo fit can promote a sharp hull with no deficits', async () => {
  const catalog = loadDefaultCatalog();
  const dims = { xStuds: 8, zStuds: 8, yPlates: 29 };
  const bom = new Map();
  for (const { part } of read('examples/cottage.brick.json').parts) bom.set(part, (bom.get(part) ?? 0) + 1);
  const { diag } = await diagnosePhotoOnly({
    catalog, dims, baseWidth: 8, baseDepth: 8,
    photoSet: read('bench/fixtures/cottage.bench.photos.json'),
    photoDir: fileURLToPath(new URL('../bench/fixtures/cottage-photos', import.meta.url)),
    diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true, bom },
  });
  const hull = diag.visualHull;
  const selected = hull.carveAttempts[hull.selectedAttempt];
  assert.equal(selected.audit.carveFidelity, 'sharp');
  assert.equal(selected.validation.errors, 0);
  assert.equal(selected.validation.structuralTotal, 0);
  assert.equal(selected.validation.connectedComponents, 1);
  assert.deepEqual(selected.builtSilhouettes.axisViolations, []);
  assert.ok(hull.fitStats.partAccurate.bom.conservationRate > 0.9351);
  assert.equal(hull.fitStats.partAccurate.bom.outsideBom, 0);
  assert.deepEqual(hull.fitStats.bomUsage.deficits, {});
});

test('BOM sharp promotion requires attested axes, per-view fidelity and inventory conservation', () => {
  const view = { photoId: 'level', el: 0, roll: 0, height: 320, silhouetteIoU: 0.85 };
  const inventory = (conservationRate, deficits = {}, outsideBom = 0) => ({
    stats: { partAccurate: { bom: { conservationRate, outsideBom } }, bomUsage: { deficits } },
  });
  const legacy = {
    builtSilhouettes: { views: [view] },
    silhouette: { meanSilhouetteIoU: 0.8, minSilhouetteCoverage: 0.9 },
    fitResult: inventory(0.9),
  };
  const sharp = {
    builtSilhouettes: { views: [{ ...view, silhouetteIoU: 0.80 }], violations: ['level'], axisViolations: [] },
    silhouette: { meanSilhouetteIoU: 0.84, minSilhouetteCoverage: 0.9 },
    spanGate: { ok: true }, occupiedSpanGate: { ok: true },
    validation: { errors: 0, structuralTotal: 0, connectedComponents: 1 },
    fitResult: inventory(0.92),
  };
  const choose = (candidate, bomReprojectionHeight = 30) => chooseSharperVisualHull(
    legacy, [candidate], legacy.silhouette, { bomReprojectionHeight },
  );
  assert.equal(choose(sharp), sharp);
  assert.equal(choose(sharp, null), legacy);
  assert.equal(choose({ ...sharp, fitResult: inventory(0.89) }), legacy);
  assert.equal(choose({ ...sharp, fitResult: inventory(0.92, { part: 1 }) }), legacy);
  assert.equal(choose({ ...sharp, fitResult: inventory(0.92, {}, 1) }), legacy);
  assert.equal(choose({ ...sharp, validation: { ...sharp.validation, structuralTotal: 1 } }), legacy);
  assert.equal(choose({ ...sharp, builtSilhouettes: { ...sharp.builtSilhouettes, axisViolations: ['level'] } }), legacy);
  assert.equal(choose({ ...sharp, builtSilhouettes: { ...sharp.builtSilhouettes, views: [] } }), legacy);
  assert.equal(choose({ ...sharp, builtSilhouettes: {
    ...sharp.builtSilhouettes, views: [{ ...view, silhouetteIoU: 0.75 }],
  } }), legacy);
  assert.equal(choose({ ...sharp, builtSilhouettes: {
    ...sharp.builtSilhouettes, views: [{ ...view, el: 90, silhouetteIoU: 0.80 }],
  } }), legacy);
});
