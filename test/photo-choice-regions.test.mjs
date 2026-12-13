import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { detectChoiceRegions } from '../src/core/convert/choices/regions.js';
import { buildChoiceSet } from '../src/core/convert/choices/questions.js';
import { projectSurface } from '../src/core/convert/choices/projection.js';
import { classifySurfaceCells } from '../src/core/convert/parts/surface-classifier.js';
import { normalizePhotoDir, readPhotoMask } from '../src/core/convert/photo-io.js';
import { compileObservationPriors } from '../src/core/convert/vlm/observation-priors.js';
import { OBSERVATION_SURFACE_KINDS, validateObservationSet } from '../src/core/convert/vlm/observation-schema.js';
import { rotatePrepared } from '../src/core/diff.js';
import { carveVisualHull } from '../src/core/visual-hull.js';

function fixture(manifest, photoDir, width, depth, height) {
  const photoSet = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return { photoSet, photoDir, dims: { xStuds: width, zStuds: depth, yPlates: height } };
}
const cottage = fixture('bench/fixtures/cottage.bench.photos.json', 'bench/fixtures/cottage-photos', 8, 8, 29);
const lantern = fixture('examples/lantern.photos.gt.json', 'examples/lantern-photos-gt', 10, 10, 36);
const range = (v) => Array.isArray(v) ? v : [v, v];

function checkRegions(result, { dims, photoSet }) {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.regions.length > 0 && result.regions.length <= 6);
  assert.ok(result.regions.some((r) => r.views.length >= 2));
  const surfaces = [];
  const boxes = [];
  for (const { region, views, suggestedKinds } of result.regions) {
    assert.ok(views.length >= 1 && views.length <= 3);
    assert.equal(views.length, new Set(views.map((v) => v.photoId)).size);
    for (const { photoId, rectNorm, targetRectNorm } of views) {
      assert.ok(photoSet.photos.some((p) => p.id === photoId));
      const [x, y, w, h] = rectNorm;
      const [tx, ty, tw, th] = targetRectNorm;
      assert.ok(tw > 0 && th > 0 && tw < w && th < h);
      assert.ok(tx >= x && ty >= y && tx + tw <= x + w + 1e-9 && ty + th <= y + h + 1e-9);
      assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1);
      assert.ok(w * h < 0.3);
    }
    assert.ok(suggestedKinds.length > 1);
    assert.equal(suggestedKinds.length, new Set(suggestedKinds).size);
    for (const kind of suggestedKinds) {
      assert.ok(OBSERVATION_SURFACE_KINDS.includes(kind));
      surfaces.push({ region, kind });
    }
    const spans = ['x', 'y', 'z'].map((k) => range(region[k]));
    const size = [dims.xStuds, dims.yPlates, dims.zStuds];
    assert.ok(spans.every(([lo, hi], i) => lo >= 0 && lo <= hi && hi < size[i]));
    const volume = spans.reduce((v, [lo, hi]) => v * (hi - lo + 1), 1);
    assert.ok(volume <= 0.15 * dims.xStuds * dims.yPlates * dims.zStuds);
    for (const prev of boxes) {
      const overlap = spans.reduce((v, [lo, hi], i) => v * Math.max(0,
        Math.min(hi, prev.spans[i][1]) - Math.max(lo, prev.spans[i][0]) + 1), 1);
      assert.ok(overlap < 0.5 * Math.min(volume, prev.volume), 'two tasks address the same patch');
    }
    boxes.push({ spans, volume });
  }
  const validated = validateObservationSet({ format: 'brickbuild-observations', version: '2.0', surfaces });
  assert.deepEqual(validated.errors, []);
}

// Reproduce the cheap geometric portion of vh-diagnose. The fitter can choose
// a different grid after structural validation, so check both main candidates.
async function checkFirstHint({ photoSet, photoDir, dims }, { region, suggestedKinds }, sharpOptions) {
  const dir = normalizePhotoDir(photoDir);
  const masks = [];
  for (const photo of photoSet.photos) {
    const { info } = await readPhotoMask(dir, photo, { dir: photoDir, elevation: photo.elevation, autoRescue: true });
    const { mask, w, h } = rotatePrepared(info, photo.roll);
    masks.push({ az: photo.azimuth, el: photo.elevation, mask, w, h });
  }
  const kind = suggestedKinds[0];
  const { surfaceHints } = compileObservationPriors({
    format: 'brickbuild-observations', version: 2, surfaces: [{ kind, region }],
  }, { dims });
  for (const opts of [{}, { carveFidelity: 'sharp', ...sharpOptions }]) {
    const grid = carveVisualHull(masks, dims, { align: 'auto', ...opts });
    const { hintHits } = classifySurfaceCells(grid, { hints: surfaceHints });
    assert.ok(hintHits[kind] > 0, JSON.stringify({ opts, region, hintHits }));
  }
}

test('cottage — localized slope choices, stable order and maxTasks prefix', async () => {
  const result = await detectChoiceRegions(cottage);
  checkRegions(result, cottage);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.regions.some((r) => r.suggestedKinds.includes('slope') && range(r.region.y)[0] > 18));
  const reordered = { photos: [...cottage.photoSet.photos].reverse() };
  assert.deepEqual(await detectChoiceRegions({ ...cottage, photoSet: reordered }), result);
  const short = await detectChoiceRegions({ ...cottage, maxTasks: 2 });
  assert.deepEqual(short.regions, result.regions.slice(0, 2));
  const inputs = { photos: cottage.photoSet.photos, dims: cottage.dims, catalog: JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')) };
  const plain = structuredClone(result.regions);
  for (const { views } of plain) for (const view of views) delete view.targetRectNorm;
  assert.deepEqual(buildChoiceSet({ ...inputs, regions: result.regions }), buildChoiceSet({ ...inputs, regions: plain }));
  await checkFirstHint(cottage, result.regions[0], { topExact: true, sampleY: 0.65 });
});

test('lantern — diagonal and rotated end views contribute local surface evidence', async () => {
  const result = await detectChoiceRegions(lantern);
  checkRegions(result, lantern);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.regions.some((r) => r.suggestedKinds.includes('round') && Array.isArray(r.region.y)));
  const ids = new Set(result.regions.flatMap((r) => r.views.map((v) => v.photoId)));
  for (const p of lantern.photoSet.photos) assert.ok(ids.has(p.id), p.id);
  for (const { region, views } of result.regions) {
    for (const { photoId, rectNorm: [x, y, w, h] } of views) {
      const p = lantern.photoSet.photos.find((p) => p.id === photoId);
      const [sx, sy, sw, sh] = p.subject;
      assert.ok(x + w / 2 >= sx && x + w / 2 <= sx + sw && y + h / 2 >= sy && y + h / 2 <= sy + sh);
      // In the unrotated side photos height increases towards image right.
      if (p.elevation === 0 && range(region.y)[1] < 10) assert.ok(x + w / 2 < 0.4);
      if (p.elevation === 0 && range(region.y)[0] > 25) assert.ok(x + w / 2 > 0.6);
    }
  }
  assert.deepEqual(await detectChoiceRegions(lantern), result);
  await checkFirstHint(lantern, result.regions[0], { perspective: 1.2, perspectiveScale: 0.8, sampleVotes: 6 });
});

function temporaryDirectory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-choices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A coloured patch wraps the +X/+Z corner. Both sides are independently
// rendered into offset, rectangular frames. Back/left cannot see the patch.
async function cornerPhotos(photoDir, roll, markerY = 12) {
  const photos = [];
  const dims = { xStuds: 8, yPlates: 20, zStuds: 8 };
  for (const [id, azimuth] of [['front', 0], ['right', 90], ['back', 180], ['left', 270]]) {
    const width = 480, height = 320;
    const raw = Buffer.alloc(width * height * 3, 255);
    for (let y = 0; y < 240; y++) {
      for (let x = 0; x < 240; x++) {
        const i = ((y + 40) * width + x + 90) * 3;
        const row = 19 - Math.floor(y / 12);
        const patch = ((azimuth === 0 && x >= 210) || (azimuth === 90 && x < 30))
          && row >= markerY && row <= markerY + 4;
        raw[i] = patch ? 230 : 30;
        raw[i + 1] = patch ? 15 : 60 + azimuth / 3;
        raw[i + 2] = patch ? 25 : 190;
      }
    }
    const file = `${id}-${roll}-${markerY}.png`;
    await sharp(raw, { raw: { width, height, channels: 3 } }).rotate(-roll).png().toFile(path.join(photoDir, file));
    photos.push({ id, file, kind: 'exterior', azimuth, elevation: 0, roll });
  }
  return { photoSet: { photos }, photoDir, dims };
}

test('measured patch follows its image and maps back to original xywh for all quarter turns', async (t) => {
  const dir = temporaryDirectory(t);
  for (const [roll, markerY] of [[0, 12], [90, 12], [180, 12], [270, 12], [0, 3]]) {
    const input = await cornerPhotos(dir, roll, markerY);
    const result = await detectChoiceRegions(input);
    assert.ok(result.ok, JSON.stringify(result));
    const patch = result.regions.find((r) => r.region.x === 7 && r.region.z === 7 && range(r.region.y)[0] === markerY);
    assert.ok(patch, JSON.stringify(result));
    assert.deepEqual(patch.region.y, [markerY, markerY + 4]);
    assert.deepEqual(patch.views.map((v) => v.photoId).sort(), ['front', 'right']);
    for (const { photoId, rectNorm: [x, y, w, h], targetRectNorm: [tx, ty, tw, th] } of patch.views) {
      const u = (photoId === 'front' ? 315 : 105) / 480;
      const v = (280 - (markerY + 2.5) * 12) / 320;
      const [cx, cy] = [[u, v], [v, 1 - u], [1 - u, 1 - v], [1 - v, u]][roll / 90];
      assert.ok(Math.abs(x + w / 2 - cx) < 0.01 && Math.abs(y + h / 2 - cy) < 0.01);
      assert.ok(roll % 180 === 0 ? h > w : w > h);
      const [expectedW, expectedH] = roll % 180 === 0 ? [30 / 480, 60 / 320] : [60 / 320, 30 / 480];
      assert.ok(Math.abs(tx + tw / 2 - cx) < 0.01 && Math.abs(ty + th / 2 - cy) < 0.01);
      assert.ok(Math.abs(tw - expectedW) < 0.01 && Math.abs(th - expectedH) < 0.01);
    }
  }
});

test('depth wins over enumeration order, including diagonal lines of sight with residual camera roll', () => {
  const w = 160, h = 140;
  const mask = new Uint8Array(w * h).fill(1);
  const rgba = new Uint8Array(w * h * 4).fill(255);
  const grid = carveVisualHull([45, 225].map((az) => ({ mask, w, h, az, el: 0, camRoll: -12 })),
    { xStuds: 6, yPlates: 10, zStuds: 6 });
  grid.data.fill(0);
  const cells = [1, 4].map((x) => ({ x, y: 5, z: x }));
  for (const { x, y, z } of cells) grid.set(x, y, z);
  for (const view of grid.colorViews) {
    for (const order of [cells, [...cells].reverse()]) {
      const { visible } = projectSurface(grid, order, view, rgba, 0);
      const nearest = view.az === 45 ? 4 : 1;
      assert.deepEqual([...visible.keys()], [grid.idx(nearest, 5, nearest)]);
    }
  }
});

test('one angle, opposed views, duplicate views, incomplete poses and unusable masks cannot establish depth', async (t) => {
  const [front, side, back] = cottage.photoSet.photos;
  const attempt = (photos) => detectChoiceRegions({ ...cottage, photoSet: { photos } });
  assert.equal((await attempt([front])).code, 'insufficient-independent-views');
  assert.equal((await attempt([front, back])).code, 'collinear-views-only');
  assert.equal((await attempt([front, { ...side, azimuth: 4 }])).ok, false);
  assert.equal((await attempt([front, { ...side, file: front.file }])).ok, false);
  for (const change of [{ azimuth: null }, { elevation: undefined }, { roll: '90' }, { degraded: true },
    { kind: 'detail' }, { kind: 'module' }, { kind: 'interior' }, { state: 'half' }, { state: 'open' }]) {
    assert.equal((await attempt([front, { ...side, ...change }])).ok, false);
  }
  const photoDir = temporaryDirectory(t);
  await sharp({ create: { width: 320, height: 320, channels: 3, background: '#ffffff' } })
    .png().toFile(path.join(photoDir, front.file));
  const blank = await detectChoiceRegions({ ...cottage, photoDir, photoSet: { photos: [front] } });
  assert.equal(blank.code, 'no-usable-views');
  assert.ok(blank.warnings.some((w) => w.code === 'degraded-mask' && w.msg));
});

test('safe photo and mask paths, explicit dimensions, bounded work and named empty result', async () => {
  const [front, side] = cottage.photoSet.photos;
  const unsafe = { ...side, file: '../cottage.bench.photos.json' };
  const result = await detectChoiceRegions({ ...cottage, photoSet: { photos: [front, unsafe] } });
  assert.equal(result.ok, false);
  assert.ok(result.warnings.some((w) => w.code === 'photo-path-out-of-bounds'));
  const foregroundMask = { file: ' ../mask.png' };
  assert.equal((await detectChoiceRegions({ ...cottage, photoSet: { photos: [front, { ...side, foregroundMask }] } })).code,
    'photo-path-out-of-bounds');
  assert.equal((await detectChoiceRegions({ ...cottage, dims: null })).code, 'choice-dims-invalid');
  assert.equal((await detectChoiceRegions({ ...cottage, maxTasks: 13 })).code, 'choice-max-tasks-invalid');
  const large = { ...cottage.dims, yPlates: 1e8 };
  assert.equal((await detectChoiceRegions({ ...cottage, dims: large })).code, 'choice-budget-exceeded');
  const tiny = { xStuds: 2, yPlates: 2, zStuds: 2 };
  assert.equal((await detectChoiceRegions({ ...cottage, dims: tiny })).code, 'choice-no-regions');
});
