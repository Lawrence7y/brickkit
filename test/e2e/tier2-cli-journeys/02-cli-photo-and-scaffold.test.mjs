// test/e2e/tier2-cli-journeys/02-cli-photo-and-scaffold.test.mjs
// Tier 2 E2E CLI Journey: check-photos presets & BOM filtering, photo-init -> scaffold -> execute -> validate,
// --no-browser diff & calibrate CPU paths, and check-observations anti-anchor validation.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

import { REPO_ROOT, runBrickkit, runProcess } from '../helpers/cli.mjs';
import {
  cleanupAllTempDirs,
  createMinimalBom,
  createMinimalModel,
  createMinimalPhotos,
  makeTempDir,
  writeModel,
} from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonError, assertJsonSuccess } from '../helpers/assertions.mjs';

after(() => {
  cleanupAllTempDirs();
});

async function makeSyntheticSilhouettePng(filePath, { width = 240, height = 240, rect = [60, 40, 120, 160], rgb = [200, 40, 40] } = {}) {
  const [rx, ry, rw, rh] = rect;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const inside = x >= rx && x < rx + rw && y >= ry && y < ry + rh;
      raw[idx] = inside ? rgb[0] : 246;
      raw[idx + 1] = inside ? rgb[1] : 246;
      raw[idx + 2] = inside ? rgb[2] : 246;
    }
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(filePath);
}

test('T2-5: CLI check-photos --preset ortho-minimal and --bom catalog filtering', async () => {
  const dir = makeTempDir('t2-check-photos-');
  const photoDir = path.join(dir, 'photos');
  for (const name of ['front.png', 'right.png', 'back.png', 'left.png', 'top.png']) {
    await makeSyntheticSilhouettePng(path.join(photoDir, name));
  }

  const partialManifest = path.join(dir, 'partial.photos.json');
  fs.writeFileSync(partialManifest, JSON.stringify({
    meta: { model: 'partial' },
    photos: [
      { id: 'front', file: 'front.png', azimuth: 0, elevation: 0, kind: 'exterior' },
    ],
  }, null, 2));
  const failRes = runBrickkit('check-photos', [partialManifest, '--dir', photoDir, '--preset', 'ortho-minimal']);
  assertExitCode(failRes, 1);
  assert.equal(failRes.json.complete, false);
  assert.ok(Array.isArray(failRes.json.missing) && failRes.json.missing.length > 0);

  const bomFile = path.join(dir, 'set.bom.json');
  fs.writeFileSync(bomFile, JSON.stringify(createMinimalBom({
    parts: [
      { part: '3001', color: 4, qty: 2 },
      { part: '3004', color: 14, qty: 4 },
    ],
  }), null, 2));

  const fullManifest = path.join(dir, 'full.photos.json');
  fs.writeFileSync(fullManifest, JSON.stringify(createMinimalPhotos({
    photos: [
      { id: 'front', file: 'front.png', azimuth: 0, elevation: 0, kind: 'exterior' },
      { id: 'right', file: 'right.png', azimuth: 90, elevation: 0, kind: 'exterior' },
      { id: 'back', file: 'back.png', azimuth: 180, elevation: 0, kind: 'exterior' },
      { id: 'left', file: 'left.png', azimuth: 270, elevation: 0, kind: 'exterior' },
      { id: 'top', file: 'top.png', azimuth: 0, elevation: 90, kind: 'top' },
    ],
  }), null, 2));

  const okRes = runBrickkit('check-photos', [fullManifest, '--dir', photoDir, '--preset', 'ortho-minimal', '--bom', bomFile]);
  assertExitCode(okRes, 0);
  assert.equal(okRes.json.complete, true);
  assert.equal(okRes.json.bomCatalog.partCount, 2);
  assert.deepEqual(okRes.json.bomCatalog.partIds.sort(), ['3001', '3004']);
});

test('T2-6: CLI photo-init -> scaffold -> node execute -> validate --seam-audit roundtrip', async () => {
  const dir = makeTempDir('t2-scaffold-');
  const photoDir = path.join(dir, 'imgs');
  await makeSyntheticSilhouettePng(path.join(photoDir, 'az0.png'), { rect: [75, 45, 90, 150], rgb: [180, 35, 35] });
  await makeSyntheticSilhouettePng(path.join(photoDir, 'az90.png'), { rect: [75, 45, 90, 150], rgb: [180, 35, 35] });
  await makeSyntheticSilhouettePng(path.join(photoDir, 'az180.png'), { rect: [75, 45, 90, 150], rgb: [180, 35, 35] });
  await makeSyntheticSilhouettePng(path.join(photoDir, 'az270.png'), { rect: [75, 45, 90, 150], rgb: [180, 35, 35] });

  const photosPath = path.join(dir, 'auto.photos.json');
  const initRes = runBrickkit('photo-init', [photoDir, '-o', photosPath]);
  assertJsonSuccess(initRes);
  assert.equal(initRes.json.count, 4);

  // Assign deterministic 4-view azimuths so Visual Hull / multi-view scaffold gets crisp ortho views
  const ps = JSON.parse(fs.readFileSync(photosPath, 'utf8'));
  const azList = [0, 90, 180, 270];
  ps.photos.forEach((p, idx) => { p.azimuth = azList[idx]; p.elevation = 0; p.kind = 'exterior'; });
  fs.writeFileSync(photosPath, JSON.stringify(ps, null, 2));

  const genScript = path.join(dir, 'gen-scaffold.mjs');
  const genModel = path.join(dir, 'scaffold.brick.json');
  const scRes = runBrickkit('scaffold', [
    '--photos', photosPath, '--dir', photoDir, '-o', genScript, '--model-out', genModel, '--dims', '6x6x12',
  ]);
  assertExitCode(scRes, 0);
  assert.ok(fs.existsSync(genScript), 'scaffold script must be written');

  const execRes = runProcess(process.execPath, [genScript], {
    cwd: dir,
    env: { BRICKKIT_ROOT: REPO_ROOT },
  });
  assertExitCode(execRes, 0, 'Generated scaffold script must execute cleanly via BRICKKIT_ROOT');
  assert.ok(fs.existsSync(genModel), 'Generated scaffold script must output .brick.json model');

  const valRes = runBrickkit('validate', [genModel, '--seam-audit', '--motion-audit']);
  assertJsonSuccess(valRes, 'Generated scaffold model must pass validate --seam-audit --motion-audit');
  assert.deepEqual(valRes.json.errors, []);
  assert.deepEqual(valRes.json.warnings, []);
});

test('T2-7: CLI diff --no-browser & calibrate --no-browser execute CPU pipeline cleanly', async () => {
  const dir = makeTempDir('t2-cpu-diff-');
  const photoDir = path.join(dir, 'photos');
  await makeSyntheticSilhouettePng(path.join(photoDir, 'front.png'), { rect: [50, 70, 140, 100], rgb: [190, 35, 35] });

  const photosPath = path.join(dir, 'p.photos.json');
  fs.writeFileSync(photosPath, JSON.stringify({
    meta: { model: 'single-brick' },
    photos: [{ id: 'front', file: 'front.png', azimuth: 0, elevation: 0, kind: 'exterior', subject: [0.15, 0.2, 0.7, 0.6] }],
  }, null, 2));

  const modelPath = writeModel(dir, 'single.brick.json', createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  }));

  const calRes = runBrickkit('calibrate', [modelPath, '--photos', photosPath, '--photo', 'front', '--dir', photoDir, '--no-browser']);
  assertJsonSuccess(calRes);
  assert.equal(calRes.json.render?.method, 'cpu-approx');
  assert.ok(calRes.json.best && typeof calRes.json.best.az === 'number');
  assert.ok(Array.isArray(calRes.json.top5) && calRes.json.top5.length === 5);

  const outDiff = path.join(dir, 'diff-out');
  const diffRes = runBrickkit('diff', [modelPath, '--photos', photosPath, '--dir', photoDir, '--out-dir', outDiff, '--no-browser', '--w', '160']);
  assert.ok(diffRes.status === 0 || diffRes.status === 1);
  assert.ok(diffRes.json?.render?.method === 'cpu-approx');
  assert.ok(fs.existsSync(path.join(outDiff, 'report.json')));
});

test('T2-8: CLI check-observations rejects poisoned diff evidence and accepts clean observation matches', () => {
  const dir = makeTempDir('t2-obs-');
  const modelPath = writeModel(dir, 'obs-model.brick.json', createMinimalModel());
  const obsPath = path.join(dir, 'obs.json');
  fs.writeFileSync(obsPath, JSON.stringify({
    format: 'brickbuild-observations',
    photos: [{ id: 'front' }],
    inventory: [
      { feature: 'Red 2x4 base bricks', part: ['3001'], color: [4], count: [2, 2], status: 'proven', evidence: ['front'] },
    ],
  }, null, 2));

  const passRes = runBrickkit('check-observations', [obsPath, '--model', modelPath]);
  assertJsonSuccess(passRes);

  const poisonedReport = path.join(dir, 'bad-diff-report.json');
  fs.writeFileSync(poisonedReport, JSON.stringify({
    photos: [
      { id: 'front', kind: 'exterior', score: 0.30, silhouetteIoU: 0.31, peripheralIoU: 0.25, structureSim: 0.15, colorSim: 0.12, degraded: false },
    ],
  }, null, 2));

  const failRes = runBrickkit('check-observations', [obsPath, '--model', modelPath, '--diff-report', poisonedReport]);
  assertJsonError(failRes, 1);
  assert.ok(failRes.json.errors.some((e) => e.code === 'obs-poisoned-evidence'));
});
