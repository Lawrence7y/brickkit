import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { createBuilder } from '../src/core/builder.js';
import { validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { detectIsolatedColumns } from '../src/core/convert/parts/part-accurate-fitter.js';
import { partVoxelCells, solveSnotChannel } from '../src/core/convert/parts/snot-channel.js';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { evaluateAgainstGroundTruth, loadDefaultCatalog } from '../tools/eval-gt.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const catalog = loadDefaultCatalog();
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const structuralCodes = new Set([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion',
  'hinge-overconstrained', 'mech-collision',
]);

function assertClean(parts) {
  const report = validate({ parts }, catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings.filter(({ code }) => structuralCodes.has(code)), []);
  assert.equal(report.stats.connectedComponents, 1);
}

function partVoxels(parts) {
  return new Set(parts.flatMap((p) => [...partVoxelCells(p, catalog)]));
}

function replay(t, parts, dims) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-topology-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'build.mjs');
  const output = path.join(dir, 'model.json');
  fs.writeFileSync(script, generateScaffoldCode({ visualHull: { parts } }, { dims }));
  execFileSync(process.execPath, [script, '--out', output], { cwd: root, env: { ...process.env, BRICKKIT_ROOT: root } });
  const rebuilt = JSON.parse(fs.readFileSync(output, 'utf8')).parts;
  assertClean(rebuilt);
  assert.deepEqual(partVoxels(rebuilt), partVoxels(parts));
  return rebuilt;
}

test('sharp hull recovers adjacent narrow stacks through one expanded slice', () => {
  const grid = new VoxelGrid({ xStuds: 6, yPlates: 9, zStuds: 6 });
  for (let y = 0; y < 9; y++) {
    grid.set(1, y, 2, 1);
    grid.set(3, y, 2, 1);
  }
  // In this slice the two stacks touch. A longer merger would be ambiguous.
  grid.set(2, 4, 2, 1);
  assert.equal(detectIsolatedColumns(grid).runs.length, 0);
  const runs = detectIsolatedColumns(grid, { recoverJitter: true }).runs;
  assert.deepEqual(runs, [
    { x: 1, z: 2, y0: 0, y1: 9, h: 9, area: 1 },
    { x: 3, z: 2, y0: 0, y1: 9, h: 9, area: 1 },
  ]);
  grid.set(2, 5, 2, 1);
  assert.ok(detectIsolatedColumns(grid, { recoverJitter: true }).runs.every(({ h }) => h < 9));
});

test('long bricks improve Part-only F1 on the multi-view benchmark and replay cleanly', async (t) => {
  const dims = { xStuds: 12, yPlates: 29, zStuds: 6 };
  const { diag } = await diagnosePhotoOnly({
    catalog, dims, baseWidth: 8, baseDepth: 8,
    photoSet: read('bench/fixtures/mecha.bench.photos.json'),
    photoDir: path.join(root, 'bench/fixtures/mecha-photos'),
    diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true },
  });
  const { model, fitStats } = diag.visualHull;
  assert.equal(fitStats.partAccurate.longBrickRetile, true);
  assertClean(model.parts);
  const result = evaluateAgainstGroundTruth(model, read('examples/mecha.brick.json'), catalog);
  assert.ok(result.partIdentity.partOnly.f1 >= 0.313);
  assert.ok(result.partIdentity.strict.f1 >= 0.073);
  assert.ok(result.connectionGraph.overall.f1 >= 0.0141);
  replay(t, model.parts, dims);
});

function sideFixture(faceColor) {
  const dims = { xStuds: 8, yPlates: 8, zStuds: 3 };
  const b = createBuilder({ catalog });
  for (let y = 0; y < 3; y++) b.add('3034', 71, { at: [0, y, 0], step: y + 1 });
  const left = b.add('30414', 71, { at: [0, 3, 0], step: 4 });
  b.add('30414', 71, { at: [4, 3, 0], step: 4 });
  b.add('3023', 71, { on: left.id, stud: 0, step: 5 });
  const { parts } = b.model();
  const grid = new VoxelGrid(dims);
  for (const key of partVoxels(parts)) grid.set(...key.split(',').map(Number), 1);
  for (let y = 3; y < 5; y++) for (const x of [0, 1, 4, 5]) {
    grid.set(x, y, 1, 1);
    grid.setColor(x, y, 1, faceColor);
  }
  return { dims, grid, parts };
}

test('evidence-backed side claddings can fill two gaps using unspent BOM stock', (t) => {
  const { dims, grid, parts } = sideFixture(71);
  const stock = new Map([['3023', 2]]);
  const fitted = solveSnotChannel(grid, {
    parts, catalog, bom: stock, maxIntents: 0, maxSideCladdings: 3, sideCladdingEvidenceAfter: 0,
  });
  assert.equal(fitted.stats.sideCladdings, 2);
  assert.equal(fitted.added.length, 2);
  assert.ok(fitted.added.every(({ part, color }) => part === '3023' && color === 71));
  assert.equal(stock.get('3023'), 2);
  assertClean(fitted.parts);
  const rebuilt = replay(t, fitted.parts, dims);
  for (const p of fitted.added) {
    assert.deepEqual(rebuilt.find(({ id }) => id === p.id)?.snap, p.snap);
  }
});

test('default budget growth rejects gap candidates when the face disagrees with the attested color', () => {
  const { grid, parts } = sideFixture(4);
  const ctx = { parts, catalog, bom: new Map([['3023', 2]]), maxIntents: 0, maxSideCladdings: 3 };
  assert.equal(solveSnotChannel(grid, ctx).stats.sideCladdings, 2);
  const guarded = solveSnotChannel(grid, { ...ctx, sideCladdingEvidenceAfter: 0 });
  assert.equal(guarded.stats.sideCladdings, 0);
  assert.deepEqual(guarded.parts, parts);
});
