import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, partBoxes, partConnectors, recompute, snapPart, validate } from '../src/core/core.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { fitPartsAccurate, normalizeIdsAndSteps } from '../src/core/convert/parts/part-accurate-fitter.js';
import { solveSnotChannel } from '../src/core/convert/parts/snot-channel.js';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
const curated = read('catalog/parts.json').parts;
const ext = read('catalog/parts-ldraw.json').parts;
const catalog = { parts: mergeCatalogParts(ext, curated), curated, ext, colors: read('catalog/colors.json').colors };
const auditOpts = { seamAudit: true, motionAudit: true };
const structuralCodes = new Set([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);
const generatedAt = '2026-01-01T00:00:00.000Z';
const testDims = { xStuds: 4, zStuds: 3, yPlates: 8 };
const isSideways = (part) => part.up && part.up !== '+y';

function assertClean(report) {
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings.filter(({ code }) => structuralCodes.has(code)), []);
  assert.equal(report.stats.connectedComponents, 1);
}

function runNode(args) {
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT, env: { ...process.env, BRICKKIT_ROOT: ROOT }, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function generate(parts, dims = testDims) {
  return generateScaffoldCode({ visualHull: { parts } }, { dims, generatedAt });
}

function roundTrip(t, parts, dims) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-snot-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'build.mjs');
  const modelPath = path.join(dir, 'model.brick.json');
  fs.writeFileSync(script, generate(parts, dims));
  runNode(['--check', script]);
  runNode([script, '--out', modelPath]);
  assertClean(JSON.parse(runNode(['cli/brickkit.mjs', 'validate', modelPath, '--seam-audit', '--motion-audit'])));
  const model = read(modelPath);
  assert.equal(model.parts.length, parts.length);
  const byId = new Map(model.parts.map((p, index) => [p.id, { p, index }]));
  const referenced = parts.flatMap((p) => [p.mount, p.snap?.on]).filter(Boolean);
  for (const original of parts) {
    if (!isSideways(original) && !original.mount && !referenced.includes(original.id)) continue;
    const { p, index } = byId.get(original.id);
    assert.deepEqual(p.at, original.at);
    assert.equal(p.up ?? '+y', original.up ?? '+y');
    assert.equal(p.snot ?? 0, original.snot ?? 0);
    assert.equal(p.mount, original.mount);
    assert.deepEqual(p.snap, original.snap);
    if (original.rootAt || original.snap) assert.deepEqual(p.rootAt, original.rootAt);
    for (const parent of [p.mount, p.snap?.on].filter(Boolean)) assert.ok(byId.get(parent).index < index);
  }
  return model;
}

function gridFor(parts) {
  const grid = new VoxelGrid(testDims);
  for (const p of parts) {
    for (const b of partBoxes(p, catalog.parts[p.part])) {
      for (let y = Math.floor(b.y0 + 1e-6); y < Math.ceil(b.y1 - 1e-6); y++) {
        for (let z = Math.floor(b.z0 + 1e-6); z < Math.ceil(b.z1 - 1e-6); z++) {
          for (let x = Math.floor(b.x0 + 1e-6); x < Math.ceil(b.x1 - 1e-6); x++) grid.set(x, y, z, 1);
        }
      }
    }
  }
  return grid;
}

test('renumbering remaps both types of parent reference without changing the input', () => {
  const parts = [
    { id: 'p001', at: [0, 3, 0] },
    { id: 'p002', at: [0, 0, 0] },
    { id: 'child', at: [0, 1, 0], mount: 'p001', snap: { on: 'p002', stud: 3, receptor: 2 } },
  ];
  const normalized = normalizeIdsAndSteps(parts);
  assert.deepEqual(normalized.map((p) => p.id), ['p001', 'p002', 'p003']);
  assert.equal(normalized[1].mount, 'p003');
  assert.deepEqual(normalized[1].snap, { on: 'p001', stud: 3, receptor: 2 });
  assert.equal(parts[2].mount, 'p001');
  assert.equal(parts[2].snap.on, 'p002');
});

test('upright-only scaffold is byte-identical to the previous generator', () => {
  const script = generate([
    { id: 'base', part: '3005', color: 71, at: [0, 0, 0], rootAt: [0, 0, 0], step: 1, up: '+y' },
    { id: 'cap', part: '3024', color: 71, at: [0, 3, 0], step: 2 },
  ], { xStuds: 1, zStuds: 1, yPlates: 4 });
  assert.equal(createHash('sha256').update(script).digest('hex'), 'a4f488b682fc93609e4f27a2e82d0d8113db05f0098f578478d62f1361a6429a');
});

test('parents replay before lower children, with reserved IDs, rootAt and a second SNOT layer', (t) => {
  const b = createBuilder({ catalog });
  const root = b.add('3010', 71, { id: 'root', at: [0, 0, 0] });
  root.rootAt = [0, 0, 1];
  const core = b.add('87087', 71, { id: 'p001', at: [0, 3, 0], step: 2 });
  b.add('3024', 71, { id: 'trim', at: [3, 3, 0], step: 2 });
  b.attachSnotCladding(core.id, [{ id: 'inner', part: '3022', color: 71 }, { id: 'outer', part: '3024', color: 71 }], { dir: '+z', step: 3 });
  const parts = b.model().parts;
  const inner = parts.find((p) => p.id === 'inner');
  assert.ok(inner.at[1] < core.at[1]);
  // The inner part lands on integer coordinates, so declare its independent mount explicitly.
  inner.mount = core.id;
  const model = roundTrip(t, parts.reverse());
  assert.equal(model.parts.find((p) => p.id === 'outer').snot, 1);
  assert.deepEqual(model.parts.find((p) => p.part === root.part).rootAt, root.rootAt);
  assert.ok(model.parts.findIndex((p) => p.id === 'p001') < model.parts.findIndex((p) => p.id === 'inner'));
});

test('channel 2a replays cladding snapped to an exposed stud', (t) => {
  const b = createBuilder({ catalog });
  for (let y = 0; y < 3; y++) b.add('3020', 71, { at: [0, y, 0], step: y + 1 });
  b.add('30414', 71, { at: [0, 3, 0], id: 'core', step: 4 });
  b.add('3023', 71, { on: 'core', stud: 0, step: 5 });
  const { parts } = b.model();
  const grid = gridFor(parts);
  for (let y = 3; y < 5; y++) for (let x = 0; x < 2; x++) grid.set(x, y, 1, 1);
  const result = solveSnotChannel(grid, { parts, catalog, maxIntents: 0, maxSideCladdings: 1 });
  assert.equal(result.stats.sideCladdings, 1);
  assert.equal(result.added[0].snap.on, 'core');
  roundTrip(t, result.parts);
});

test('channel 2a excludes a stud already covered by a snapped tile', () => {
  const b = createBuilder({ catalog });
  b.add('3010', 71, { at: [0, 0, 0] });
  const core = b.add('87087', 71, { at: [0, 3, 0], step: 2 });
  b.attachSnotCladding(core.id, [{ part: '3070b', color: 71 }], { dir: '+z', step: 3 });
  const { parts } = b.model();
  const result = solveSnotChannel(gridFor(parts), { parts, catalog, maxIntents: 0, maxSideCladdings: 1 });
  assert.equal(result.stats.sideStubs, 0);
  assert.deepEqual(result.parts, parts);
});

test('channel 2b replays a replacement core and its side skin', (t) => {
  const b = createBuilder({ catalog });
  b.add('3001', 71, { at: [0, 0, 0] });
  b.add('3005', 71, { at: [0, 3, 0], step: 2 });
  for (let y = 3; y <= 5; y++) b.add('3024', 71, { at: [0, y, 1], step: y - 1 });
  const { parts } = b.model();
  const result = solveSnotChannel(gridFor(parts), {
    parts, catalog, maxIntents: 0, maxSkinSwaps: 1, bom: new Map([['4070', 1], ['3024', 1]]),
  });
  assert.equal(result.stats.skinSwaps, 1);
  const [core, skin] = result.added;
  assert.equal(skin.mount, core.id);
  assert.equal(skin.snap.on, core.id);
  roundTrip(t, result.parts);
});

test('channel 2c replays a reoriented part with its fitted position', (t) => {
  const b = createBuilder({ catalog });
  b.add('3020', 71, { at: [0, 0, 0] });
  b.add('3024', 71, { at: [0, 1, 0], step: 2 });
  b.add('3024', 71, { at: [0, 2, 0], step: 3 });
  const core = b.add('87087', 71, { at: [0, 3, 0], step: 4 });
  const stud = partConnectors(core, catalog.parts[core.part]).studs.findIndex((s) => s.dir === '+z');
  const pose = snapPart(core, catalog.parts[core.part], stud, { part: '3022', up: '+z' }, catalog.parts['3022']);
  const grid = gridFor(b.model().parts);
  grid.set(...pose.at, 1);
  grid.set(pose.at[0] + 1, pose.at[1], pose.at[2], 1);
  b.add(pose.part, 71, { id: 'skin', at: pose.at, step: 5 });
  const result = solveSnotChannel(grid, { parts: b.model().parts, catalog, maxIntents: 0, maxReorients: 1 });
  assert.equal(result.stats.reoriented, 1);
  assert.equal(result.parts.find((p) => p.id === 'skin').up, '+z');
  roundTrip(t, result.parts);
});

test('default 2a lantern fit preserves snap positions after connector replacement', async (t) => {
  const dims = { xStuds: 10, zStuds: 10, yPlates: 36 };
  const { diag } = await diagnosePhotoOnly({
    catalog, photoSet: read('examples/lantern.photos.gt.json'),
    photoDir: path.join(ROOT, 'examples/lantern-photos-gt'), dims,
    diagnose: { dims, visualHull: true, partAccurate: true },
  });
  const { parts, fitStats } = diag.visualHull;
  assert.equal(fitStats.partAccurate.snot.sideCladdings, 1);
  const replayed = roundTrip(t, parts, dims);
  const boxes = () => replayed.parts.map((p) => partBoxes(p, catalog.parts[p.part]));
  const before = boxes();
  recompute(replayed, catalog);
  assert.deepEqual(boxes(), before);
});

const truth = read('examples/mecha.brick.json');
const mechaDims = { xStuds: 12, zStuds: 6, yPlates: 29 };
const inventory = new Map();
for (const p of truth.parts) inventory.set(p.part, (inventory.get(p.part) || 0) + 1);

const mechaPhotoCases = [{
  label: 'rendered photo fixture',
  manifest: 'bench/fixtures/mecha.bench.photos.json',
  photoDir: path.join(ROOT, 'bench/fixtures/mecha-photos'),
  plain: [0.3066, 0.0730, 0.0141],
  bom: [0.9643, 0.2619, 0.0276],
  exerciseOptIn: true,
}];
if (process.env.BRICKKIT_MECHA_PHOTO_DIR) {
  mechaPhotoCases.push({
    label: 'original camera photos',
    manifest: 'examples/mecha.photos.json',
    photoDir: path.resolve(process.env.BRICKKIT_MECHA_PHOTO_DIR),
    plain: [0.1283, 0.0214, 0],
    bom: [0.9942, 0.1850, 0],
  });
}

for (const photoCase of mechaPhotoCases) {
  for (const mode of ['plain', 'bom']) {
    test(`mecha ${mode} ${photoCase.label} replays without F1 regression`, async (t) => {
      const bom = mode === 'bom' ? inventory : null;
      const { photoDir } = photoCase;
      const photoSet = read(photoCase.manifest);
      photoSet.photos = photoSet.photos.filter((p) => fs.existsSync(path.join(photoDir, p.file)));
      assert.ok(new Set(photoSet.photos.map((p) => p.file)).size >= 5);
      const { diag } = await diagnosePhotoOnly({
        catalog, photoSet, photoDir, dims: mechaDims,
        diagnose: { dims: mechaDims, visualHull: true, partAccurate: true, bom },
      });
      const { model, fitStats, grid } = diag.visualHull;
      const replayed = roundTrip(t, model.parts, mechaDims);
      const f1 = evaluateAgainstGroundTruth(replayed, truth, catalog);
      const floors = photoCase[mode];
      const metrics = [f1.partIdentity.partOnly.f1, f1.partIdentity.strict.f1, f1.connectionGraph.overall.f1];
      assert.ok(metrics.every((score, i) => score >= floors[i]), JSON.stringify({ metrics, floors }));
      if (bom) {
        assert.deepEqual(fitStats.bomUsage.deficits, {});
        assert.equal(fitStats.partAccurate.bom.outsideBom, 0);
        if (photoCase.exerciseOptIn) {
          const enabled = fitPartsAccurate(grid, { catalog, preferredIds: Object.keys(curated), bom, snotMaxSideCladdings: 1 });
          assert.equal(enabled.stats.partAccurate.snot.sideCladdings, 1);
          assert.deepEqual(enabled.stats.bomUsage.deficits, {});
          assert.equal(enabled.stats.partAccurate.bom.outsideBom, 0);
          roundTrip(t, enabled.parts, mechaDims);
        }
      } else {
        assert.ok(replayed.parts.some(isSideways));
      }
      assertClean(validate(model, catalog, auditOpts));
    });
  }
}
