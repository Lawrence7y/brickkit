import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { partBoxes, partConnectors, snapPart, validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { findLateralPlateLayers } from '../src/core/convert/parts/course-phase.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { solveSnotChannel } from '../src/core/convert/parts/snot-channel.js';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { VoxelGrid, fitHullToParts } from '../src/core/visual-hull.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import { bomOfTruth, loadSuiteCatalog, SUITE_MODELS, SUITE_STRUCTURAL_CODES } from '../tools/refresh-part-f1-suite.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const readJSON = (file) => JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
const catalog = loadSuiteCatalog();
const preferredIds = new Set(Object.keys(readJSON('catalog/parts.json').parts));
const auditOptions = { seamAudit: true, motionAudit: true };

function assertBuildable(parts, bom) {
  const model = { format: 'brickbuild', version: '0.3', meta: { name: 'Phase 15', front: '+z' }, parts };
  const report = validate(model, catalog, auditOptions);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings.filter(({ code }) => SUITE_STRUCTURAL_CODES.includes(code)), []);
  assert.equal(report.stats.connectedComponents, 1);
  if (bom) {
    const remaining = new Map(bom.parts.map(({ part, qty }) => [part, qty]));
    for (const { part } of parts) {
      assert.ok(remaining.get(part) > 0, `insufficient stock for ${part}`);
      remaining.set(part, remaining.get(part) - 1);
    }
  }
}

function flaredGrid({ axis = 'x', oneSided = false, platform = false, bandHeight = 4 } = {}) {
  const grid = new VoxelGrid(axis === 'x'
    ? { xStuds: 10, yPlates: 12, zStuds: 6 }
    : { xStuds: 6, yPlates: 12, zStuds: 10 });
  for (let y = 0; y < 12; y++) for (let across = 0; across < 6; across++) for (let along = 0; along < 10; along++) {
    const core = along >= 3 && along < 7 && across >= 1 && across < 5;
    const wings = y >= 3 && y < 3 + bandHeight && (platform || across === 1 || across === 4)
      && (!oneSided || along >= 3);
    if (core || wings) grid.set(...(axis === 'x' ? [along, y, across] : [across, y, along]), 1);
  }
  return grid;
}

function rasterize(grid, parts, color = 0) {
  for (const part of parts) for (const box of partBoxes(part, catalog.parts[part.part])) {
    for (let y = Math.floor(box.y0 + 1e-6); y < Math.ceil(box.y1 - 1e-6); y++) {
      for (let z = Math.floor(box.z0 + 1e-6); z < Math.ceil(box.z1 - 1e-6); z++) {
        for (let x = Math.floor(box.x0 + 1e-6); x < Math.ceil(box.x1 - 1e-6); x++) {
          grid.set(x, y, z, 1);
          grid.setColor(x, y, z, color);
        }
      }
    }
  }
}

function sideFixture(dir, color) {
  const b = createBuilder({ catalog });
  for (let y = 0; y < 3; y++) b.add('3031', 0, { at: [0, y, 0], step: y + 1 });
  const core = b.add('30414', 0, { at: [0, 3, 1], rot: dir === '-z' ? 180 : 0, id: 'core', step: 4 });
  b.add('3023', 0, { at: [0, 6, 1], id: 'attested-color', step: 5 });
  const id = '3023';
  const def = catalog.parts[core.part];
  const stud = partConnectors(core, def).studs.findIndex((connector) => connector.dir === dir);
  assert.ok(stud >= 0);
  const pose = snapPart(core, def, stud, { id: 'target', part: id, up: dir }, catalog.parts[id], dir === '-z' ? 1 : 0);
  const dims = { xStuds: 4, zStuds: 4, yPlates: 9 };
  const grid = new VoxelGrid(dims);
  const parts = b.model().parts;
  rasterize(grid, parts);
  rasterize(grid, [pose], color);
  return { grid, parts, dims };
}

async function photoInput(id, usesBom) {
  const spec = SUITE_MODELS.find((model) => model.id === id);
  const truth = readJSON(spec.truth);
  const bom = usesBom ? bomOfTruth(truth) : null;
  const { diag } = await diagnosePhotoOnly({
    catalog, photoSet: readJSON(spec.photos), photoDir: path.resolve(ROOT, spec.dir),
    baseWidth: 8, baseDepth: 8, baseHeight: 15, dims: spec.dims,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: spec.dims, ...(bom ? { bom } : {}) },
  });
  return { grid: diag.visualHull.grid, truth, bom };
}

function metrics(fit, truth) {
  const r = evaluateAgainstGroundTruth({ parts: fit.parts }, truth, catalog);
  return [r.partIdentity.partOnly.f1, r.partIdentity.strict.f1, r.connectionGraph.overall.f1, r.poseAlignment.positionAccuracy];
}

function colorMatches(parts, truth, id, color) {
  const count = (model) => model.filter((p) => p.part === id && p.color === color).length;
  return Math.min(count(parts), count(truth.parts));
}

test('paired narrow lateral flares infer the same plate band on either horizontal axis', () => {
  for (const axis of ['x', 'z']) {
    const grid = flaredGrid({ axis });
    assert.deepEqual(findLateralPlateLayers(grid), [3, 4, 5, 6]);
    assert.deepEqual(findLateralPlateLayers(grid), [3, 4, 5, 6]);
  }
});

test('one-sided overhangs, full platforms and thick flares retain regular courses', () => {
  for (const options of [{ oneSided: true }, { platform: true }, { bandHeight: 7 }, { bandHeight: 9 }]) {
    assert.deepEqual(findLateralPlateLayers(flaredGrid(options)), []);
  }
});

test('2a sees the adjacent voxel on each signed side and preserves the exact snap in scaffold replay', (t) => {
  for (const dir of ['+z', '-z']) {
    const { grid, parts, dims } = sideFixture(dir, 0);
    const options = { parts, catalog, maxIntents: 0, maxSideCladdings: 1, sideCladdingEvidenceAfter: 0 };
    const result = solveSnotChannel(grid, options);
    assert.deepEqual(solveSnotChannel(grid, options), result);
    assert.equal(result.stats.sideCladdings, 1, dir);
    const [cladding] = result.added;
    assert.equal(cladding.color, 0);
    assert.equal(cladding.up, dir);
    assert.equal(cladding.snap.on, 'core');
    assertBuildable(result.parts);

    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase15-replay-'));
    t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
    const script = path.join(folder, 'build.mjs');
    const output = path.join(folder, 'replayed.brick.json');
    fs.writeFileSync(script, generateScaffoldCode({ visualHull: { parts: result.parts } }, {
      dims, generatedAt: '2026-01-01T00:00:00.000Z',
    }));
    const replay = spawnSync(process.execPath, [script, '--out', output], {
      cwd: ROOT, env: { ...process.env, BRICKKIT_ROOT: ROOT }, encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(replay.error);
    assert.equal(replay.status, 0, replay.stderr || replay.stdout);
    const model = readJSON(output);
    const restored = model.parts.find(({ id }) => id === cladding.id);
    assert.deepEqual(restored.snap, cladding.snap);
    assert.deepEqual(restored.at, cladding.at);
    assert.deepEqual(partBoxes(restored, catalog.parts[restored.part]), partBoxes(cladding, catalog.parts[cladding.part]));
    assertBuildable(model.parts);
  }
});

test('2a rejects a mirrored gap when the observed face contradicts the attested color', () => {
  const { grid, parts } = sideFixture('-z', 4);
  const result = solveSnotChannel(grid, { parts, catalog, maxIntents: 0, maxSideCladdings: 1, sideCladdingEvidenceAfter: 0 });
  assert.equal(result.stats.sideCladdings, 0);
  assert.deepEqual(result.parts, parts);
});

test('2b replaces at most one coplanar skin per swap and retains the next wall at the same lateral index', () => {
  const b = createBuilder({ catalog });
  b.add('3009', 71, { at: [0, 0, 0], rot: 90 });
  for (const z of [0, 3]) {
    b.add('3005', 71, { id: `column-${z}`, at: [0, 3, z], step: 2 });
    for (let y = 3; y < 6; y++) b.add('3024', 71, { id: `skin-${z}-${y}`, at: [0, y, z + 1], step: y - 1 });
  }
  const { parts } = b.model();
  const grid = new VoxelGrid({ xStuds: 1, yPlates: 6, zStuds: 6 });
  rasterize(grid, parts, 71);
  const result = solveSnotChannel(grid, {
    parts, catalog, maxIntents: 0, maxSkinSwaps: 1, bom: new Map([['4070', 1], ['3024', 1]]),
  });
  assert.equal(result.stats.skinSwaps, 1);
  assert.equal(result.parts.length, parts.length - 2);
  assert.equal(result.parts.filter(({ id }) => id.startsWith('column-')).length, 1);
  assert.equal(result.parts.filter(({ id }) => id.startsWith('skin-')).length, 3);
  assertBuildable(result.parts);
});

test('explicit thin courses improve a fixed sharp hull while the normal photo path keeps its baseline', async () => {
  const { grid, truth } = await photoInput('mecha', false);
  const defaultFit = fitHullToParts(grid, { catalog, partAccurate: true });
  assert.equal(defaultFit.stats.partAccurate.inferredPlateLayers, undefined);
  assert.deepEqual(metrics(defaultFit, truth), [0.3066, 0.0876, 0.0141, 0.0345]);
  const enabled = fitPartsAccurate(grid, { catalog, preferredIds, dims: grid.dims, inferLateralPlateLayers: true });
  assert.deepEqual(enabled.stats.partAccurate.inferredPlateLayers, [13, 14, 15, 16, 17]);
  const [id, color, connections, position] = metrics(enabled, truth);
  assert.ok(id >= 0.3401 && color >= 0.1224 && connections >= 0.0202 && position >= 0.0345);
  assertBuildable(enabled.parts);
});

test('roof BOM color evidence improves the explicit anchor while the measured tradeoff keeps it opt-in', async () => {
  const { grid, truth, bom } = await photoInput('cottage', true);
  const options = { catalog, preferredIds, bom, dims: grid.dims };
  const baseline = fitPartsAccurate(grid, options);
  const legacy = fitPartsAccurate(grid, { ...options, preserveRoofSlopes: true, roofColorCoherence: false });
  const anchored = fitPartsAccurate(grid, { ...options, preserveRoofSlopes: true });
  assert.equal(baseline.stats.partAccurate.roofCourseStarts, undefined);
  assert.deepEqual(anchored.stats.partAccurate.roofCourseStarts, [19, 22, 25]);
  assert.deepEqual(metrics(baseline, truth), [0.9801, 0.6093, 0.0743, 0.0649]);
  assert.deepEqual(metrics(legacy, truth), [0.9801, 0.5563, 0.1429, 0.1948]);
  assert.deepEqual(metrics(anchored, truth), [0.9801, 0.5695, 0.1661, 0.2208]);
  assert.equal(colorMatches(baseline.parts, truth, '3005', 19), 10);
  assert.equal(colorMatches(legacy.parts, truth, '3005', 19), 6);
  assert.equal(colorMatches(baseline.parts, truth, '3010', 19), 10);
  assert.equal(colorMatches(legacy.parts, truth, '3010', 19), 8);
  for (const result of [baseline, legacy, anchored]) assertBuildable(result.parts, bom);
});
