/**
 * Phase 35 independent localization acceptance tests.
 *
 * These tests deliberately construct 2D photo pixels, masks and owner maps by
 * analytic formulas in this file.  Nothing here calls projectVisibleOwners,
 * registerViews, extractPhotoMask or any other implementation under test to
 * manufacture the frame data.  A small deterministic warp (scale + translate,
 * roll = 0) is applied by hand so that projected bounds can be checked against
 * coordinates derived from the source rectangle layout.
 *
 * The real B/C implementations, the real CLI --help, and an end-to-end CLI run
 * on independently generated analytic PNGs are exercised. No private photo
 * paths, no drive paths, no fixtures and no conditional skips.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

import { locateVisibleParts } from '../src/core/photos/locate-visible.js';
import { fusePartLocations } from '../src/core/photos/fuse-locations.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');
const FORMAT = 'brickkit-part-locations/1';

// Well separated LDraw-like swatches; alpha=1, no transparency ambiguity.
const CATALOG = {
  colors: {
    1: { hex: '#1E5AA8' }, // blue
    2: { hex: '#00852B' }, // green
    4: { hex: '#B40000' }, // red
    14: { hex: '#FAC80A' }, // yellow
    15: { hex: '#F4F4F4' }, // white
  },
};

const sha = (tag) => crypto.createHash('sha256').update(tag).digest('hex');

const modelOf = (parts) => ({ format: 'brickbuild', version: '0.2', parts });

// Three-instance asymmetric layout: red, blue, yellow.  A planted mismatch
// paints unit-c with the catalog blue instead of its declared yellow.
const BASE_PARTS = [
  { id: 'unit-a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y' },
  { id: 'unit-b', part: '3001', color: 1, at: [2, 0, 0], rot: 0, up: '+y' },
  { id: 'unit-c', part: '3001', color: 14, at: [4, 0, 0], rot: 0, up: '+y' },
];

/**
 * Analytic forward warp for the restricted case roll = 0 used below.
 * Source pixel s (integer centre) maps to target pixels
 *   [scale*s + dx, scale*(s+1) + dx)  in x and likewise in y.
 * This mirrors the inverse mapping described by the Phase 35 A contract
 * ((x + 0.5 - dx) / scale) without importing any implementation code.
 */
function warpRect(rect, { scale, dx, dy }) {
  return {
    x: scale * rect.x + dx,
    y: scale * rect.y + dy,
    w: scale * rect.w,
    h: scale * rect.h,
  };
}

function blankFrame(w, h, { photoId, kind = 'exterior', az = 0, el = 0, roll = 0, tag = photoId } = {}) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 245;
    rgba[i * 4 + 1] = 245;
    rgba[i * 4 + 2] = 245;
    rgba[i * 4 + 3] = 255;
  }
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  const frame = {
    photoId,
    kind,
    sha256: sha(tag),
    az,
    el,
    roll,
    rollLocked: true,
    w,
    h,
    rgba,
    mask,
    maskSource: 'analytic-test',
    degraded: false,
  };
  const registration = {
    photoId,
    sha256: frame.sha256,
    kind,
    w,
    h,
    status: 'registered',
    reasons: [],
    pose: { az, el, roll },
    iou: 0.9,
    initialIoU: 0.8,
    transform: { scale: 1, dx: 0, dy: 0, roll },
    owners,
    ids: [],
  };
  return { frame, registration };
}

function paintRect(bundle, rect, { owner, partId, rgb, fg = true }) {
  const { frame, registration } = bundle;
  const { w, rgba, mask } = frame;
  const { owners, ids } = registration;
  if (ids[owner] === undefined) ids[owner] = partId;
  for (let y = rect.y; y < rect.y + rect.h; y += 1) {
    for (let x = rect.x; x < rect.x + rect.w; x += 1) {
      const idx = y * w + x;
      owners[idx] = owner;
      mask[idx] = fg ? 1 : 0;
      const p = idx * 4;
      rgba[p] = rgb[0];
      rgba[p + 1] = rgb[1];
      rgba[p + 2] = rgb[2];
      rgba[p + 3] = 255;
    }
  }
}

const rgb = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

function assertNoTyped(value, label = 'root') {
  assert.ok(!ArrayBuffer.isView(value), `${label} must not expose a typed array`);
  if (Array.isArray(value)) value.forEach((v, i) => assertNoTyped(v, `${label}[${i}]`));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoTyped(v, `${label}.${k}`);
  }
}

function near(actual, expected, eps, label) {
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: expected ${expected}, got ${actual}`);
}

function observation(view, partId, opts = {}) {
  const {
    pose = view.pose,
    rectNorm = [0.2, 0.2, 0.2, 0.2],
    sampleRectNorm = [0.22, 0.22, 0.1, 0.1],
    ownerPixels = 40,
    samplePixels = 16,
    coverage = 0.8,
    colorVerdict = 'unknown',
    observedHex = null,
    deltaE = null,
    reasons = ['analytic-observation'],
    sha256 = view.sha256,
  } = opts;
  return {
    partId,
    photoId: view.photoId,
    sha256,
    pose: { ...pose },
    rectNorm,
    sampleRectNorm,
    ownerPixels,
    samplePixels,
    coverage,
    colorVerdict,
    observedHex,
    deltaE,
    reasons,
    identityAccepted: false,
  };
}

function viewRow(photoId, { az = 0, el = 0, roll = 0, tag = photoId, kind = 'exterior', observations: obs = [] } = {}) {
  return {
    photoId,
    sha256: sha(tag),
    kind,
    w: 64,
    h: 64,
    status: 'registered',
    reasons: [],
    pose: { az, el, roll },
    iou: 0.8,
    initialIoU: 0.7,
    transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    observations: obs,
  };
}

test('B: analytic shift/scale rectangles keep original-frame bounds, full coverage, interior samples and no identity claim', () => {
  const w = 80;
  const h = 60;
  const bundle = blankFrame(w, h, { photoId: 'analytic-front', az: 0, el: 0 });
  const warp = { scale: 2, dx: 6, dy: 4 };
  const source = [
    { rect: { x: 4, y: 5, w: 8, h: 7 }, owner: 0, partId: 'unit-a', rgb: rgb('#B40000') },
    { rect: { x: 20, y: 5, w: 8, h: 7 }, owner: 1, partId: 'unit-b', rgb: rgb('#1E5AA8') },
    { rect: { x: 4, y: 18, w: 8, h: 7 }, owner: 2, partId: 'unit-c', rgb: rgb('#1E5AA8') }, // planted mismatch
  ];
  const expected = source.map((s) => ({ ...s, box: warpRect(s.rect, warp) }));
  for (const s of source) paintRect(bundle, warpRect(s.rect, warp), s);

  const result = locateVisibleParts(modelOf(BASE_PARTS), CATALOG, bundle.frame, bundle.registration);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errors.length, 0);
  assert.equal(result.observations.length, 3);
  assert.deepEqual(result.observations.map((o) => o.partId), ['unit-a', 'unit-b', 'unit-c']);

  for (const o of result.observations) {
    const exp = expected.find((e) => e.partId === o.partId);
    near(o.rectNorm[0] * w, exp.box.x, 1e-4, `${o.partId} rect x in frame pixels`);
    near(o.rectNorm[1] * h, exp.box.y, 1e-4, `${o.partId} rect y in frame pixels`);
    near(o.rectNorm[2] * w, exp.box.w, 1e-4, `${o.partId} rect width in frame pixels`);
    near(o.rectNorm[3] * h, exp.box.h, 1e-4, `${o.partId} rect height in frame pixels`);
    assert.equal(o.ownerPixels, exp.box.w * exp.box.h, `${o.partId} owner pixels`);
    assert.equal(o.coverage, 1, `${o.partId} full unique-owner coverage`);
    assert.ok(o.sampleRectNorm, `${o.partId} has an interior sample`);
    const [sx, sy, sw, sh] = o.sampleRectNorm;
    assert.ok(sx >= o.rectNorm[0] - 1e-6 && sy >= o.rectNorm[1] - 1e-6
      && sx + sw <= o.rectNorm[0] + o.rectNorm[2] + 1e-6
      && sy + sh <= o.rectNorm[1] + o.rectNorm[3] + 1e-6, `${o.partId} sample inside projected bounds`);
    assert.ok(o.samplePixels >= 9, `${o.partId} realistic interior sample size`);
    assert.equal(o.identityAccepted, false);
  }
  assert.equal(result.observations[0].colorVerdict, 'consistent');
  assert.equal(result.observations[1].colorVerdict, 'consistent');
  assert.equal(result.observations[2].colorVerdict, 'mismatch');
  assert.ok(result.observations[2].observedHex);
  assert.ok(result.observations[2].deltaE > 0);
  assert.deepEqual(result.stats.colorVerdicts, { consistent: 2, mismatch: 1, unknown: 0 });
  assertNoTyped(result);
});

test('B: owned pixels outside the mask lower coverage and shrink bounds to visible pixels only', () => {
  const w = 64;
  const h = 64;
  const bundle = blankFrame(w, h, { photoId: 'analytic-occluded', az: 90, el: 5 });
  const full = { x: 10, y: 12, w: 20, h: 16 };
  paintRect(bundle, full, { owner: 0, partId: 'unit-a', rgb: rgb('#B40000'), fg: true });
  // Analytically occlude the rightmost 6 columns: owners stay, mask drops.
  for (let y = full.y; y < full.y + full.h; y += 1) {
    for (let x = full.x + full.w - 6; x < full.x + full.w; x += 1) {
      bundle.frame.mask[y * w + x] = 0;
    }
  }
  const result = locateVisibleParts(modelOf([BASE_PARTS[0]]), CATALOG, bundle.frame, bundle.registration);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.observations.length, 1);
  const o = result.observations[0];
  near(o.rectNorm[0] * w, full.x, 1e-4, 'visible x');
  near(o.rectNorm[2] * w, full.w - 6, 1e-4, 'visible width excludes occluded columns');
  assert.equal(o.ownerPixels, (full.w - 6) * full.h);
  near(o.coverage, (full.w - 6) / full.w, 1e-4, 'coverage mirrors visible/projected pixels');
  assert.ok(o.coverage > 0 && o.coverage < 1, 'coverage is realistic, not binary');
  assert.equal(o.colorVerdict, 'consistent');
});

test('B: degraded or uncertain frames abstain from every location and color claim', () => {
  const w = 48;
  const h = 48;
  const model = modelOf(BASE_PARTS);
  const degraded = blankFrame(w, h, { photoId: 'analytic-degraded' });
  paintRect(degraded, { x: 10, y: 10, w: 12, h: 12 }, { owner: 0, partId: 'unit-a', rgb: rgb('#B40000') });
  degraded.frame.degraded = true;
  const d = locateVisibleParts(model, CATALOG, degraded.frame, degraded.registration);
  assert.equal(d.ok, true);
  assert.deepEqual(d.observations, []);
  assert.equal(d.stats.skippedReason, 'degraded-frame');

  const uncertain = blankFrame(w, h, { photoId: 'analytic-uncertain' });
  paintRect(uncertain, { x: 10, y: 10, w: 12, h: 12 }, { owner: 0, partId: 'unit-a', rgb: rgb('#B40000') });
  uncertain.registration.status = 'uncertain';
  uncertain.registration.transform = null;
  const u = locateVisibleParts(model, CATALOG, uncertain.frame, uncertain.registration);
  assert.equal(u.ok, true);
  assert.deepEqual(u.observations, []);
  assert.equal(u.stats.skippedReason, 'uncertain-registration');
});

test('C: repeated image SHA collapses to one view; front/back reversal is independent but conflicting color never confirms', () => {
  const model = modelOf([BASE_PARTS[0]]);
  const repeated = viewRow('front-repeat', { tag: 'same-bytes', az: 0 });
  const repeatedAgain = viewRow('front-copy', { tag: 'same-bytes', az: 0 });
  const obs = observation(repeated, 'unit-a', {
    colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2,
    sampleRectNorm: [0.22, 0.22, 0.1, 0.1],
  });
  repeated.observations = [obs];
  repeatedAgain.observations = [observation(repeatedAgain, 'unit-a', {
    colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2,
    sampleRectNorm: [0.22, 0.22, 0.1, 0.1],
  })];
  const dup = fusePartLocations(model, [repeated, repeatedAgain]);
  assert.equal(dup.ok, true, JSON.stringify(dup.errors));
  assert.equal(dup.parts[0].status, 'single-view', 'duplicate SHA is not independent evidence');
  assert.equal(dup.parts[0].independentViews, 1);
  assert.equal(dup.stats.duplicateShaViews, 2, 'both rows with the duplicated SHA are counted');
  assert.equal(dup.parts[0].identityAccepted, false);

  const front = viewRow('front', { az: 0 });
  const back = viewRow('back', { az: 180 });
  front.observations = [observation(front, 'unit-a', {
    colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2,
    sampleRectNorm: [0.22, 0.22, 0.1, 0.1],
  })];
  back.observations = [observation(back, 'unit-a', {
    colorVerdict: 'mismatch', observedHex: '#1E5AA8', deltaE: 30,
    sampleRectNorm: [0.22, 0.22, 0.1, 0.1],
  })];
  const reversed = fusePartLocations(model, [front, back]);
  assert.equal(reversed.ok, true, JSON.stringify(reversed.errors));
  assert.equal(reversed.parts[0].independentViews, 2, 'front and back are separate directions');
  assert.equal(reversed.parts[0].colorVerdict, 'conflict');
  assert.equal(reversed.parts[0].identityAccepted, false);
  assert.ok(reversed.actions.some((a) => a.code.includes('conflict') || a.code.includes('mismatch')));
  assertNoTyped(reversed);
});

test('C: hidden target and blocked observations abstain; ambiguous duplicate ID never claims a location', () => {
  // (a) unambiguous model: a zero-coverage observation is blocked and a hidden part is unobserved.
  const simple = modelOf([BASE_PARTS[0], BASE_PARTS[1]]);
  const view = viewRow('analytic-sole', { az: 45 });
  view.observations = [
    observation(view, 'unit-a', { colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2 }),
    observation(view, 'unit-b', { ownerPixels: 0, coverage: 0, colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2 }),
  ];
  const result = fusePartLocations(simple, [view]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const byId = new Map(result.parts.map((p) => [p.partId, p]));
  assert.equal(byId.get('unit-a').status, 'single-view');
  assert.equal(byId.get('unit-b').status, 'unobserved', 'zero-coverage observation cannot locate the part');
  assert.equal(byId.get('unit-b').evidence.blockedObservations, 1);
  assert.ok(result.actions.some((a) => a.code === 'unobserved-retake'));

  // (b) duplicate model IDs: all observations for the ambiguous target are ignored.
  const ambiguousModel = modelOf([BASE_PARTS[0], BASE_PARTS[1], { ...BASE_PARTS[1] }]);
  const ambView = viewRow('analytic-ambiguous', { az: 45 });
  ambView.observations = [observation(ambView, 'unit-b', { colorVerdict: 'consistent', observedHex: '#B40000', deltaE: 2 })];
  const amb = fusePartLocations(ambiguousModel, [ambView]);
  assert.equal(amb.ok, false, 'duplicate model IDs are reported as an input error');
  assert.ok(amb.errors.some((e) => e.code === 'part-id-duplicate'));
  const ambiguous = amb.parts.filter((p) => p.partId === 'unit-b');
  assert.equal(ambiguous.length, 1, 'duplicate IDs fuse into one ambiguous row');
  assert.equal(ambiguous[0].status, 'unobserved', 'ambiguous duplicate never claims a location');
  assert.equal(ambiguous[0].observations.length, 0);
  assert.equal(ambiguous[0].identityAccepted, false);
  assertNoTyped(amb);
});

test('C: decisive color without a valid interior sample is downgraded to unknown', () => {
  const model = modelOf([BASE_PARTS[0]]);
  const view = viewRow('analytic-no-sample', { az: 10 });
  view.observations = [observation(view, 'unit-a', {
    colorVerdict: 'mismatch',
    observedHex: '#1E5AA8',
    deltaE: 30,
    sampleRectNorm: null,
    samplePixels: 0,
  })];
  const result = fusePartLocations(model, [view]);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.parts[0].colorVerdict, 'unknown');
  assert.ok(result.warnings.some((w) => w.code === 'observation-color-sample-unsupported'));
  assert.equal(result.parts[0].identityAccepted, false);
});

test('real CLI script executes and advertises the localize-parts contract without private data', () => {
  const run = spawnSync(process.execPath, [CLI, 'localize-parts', '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 0, `CLI help failed: ${run.stderr}`);
  const help = JSON.parse(run.stdout);
  assert.equal(help.ok, true);
  assert.equal(help.command, 'localize-parts');
  assert.equal(help.output.format, FORMAT);
  assert.ok(!run.stdout.includes('D:'));
  assert.ok(run.stdout.includes('--dir'));
});

/**
 * Portable end-to-end CLI test on analytic PNGs.
 *
 * The photo pixels and masks are generated from a hand-derived orthographic
 * projection of a simple model; no projectVisibleOwners / implementation
 * rasterizer is used to manufacture pixels.  The declared camera is az=0/180,
 * el=0, roll=0.  A landscape silhouette contains two front bricks side by
 * side, a back row visible through the gap, and a middle brick fully occluded
 * from both directions.  One front brick is painted with the wrong color in
 * the front photo only.
 */
test('CLI: analytic front/back photos preserve instance sides, hide occluded part, evidence wrong color, no identity claim', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'phase35-e-cli-'));
  try {
    const photosDir = path.join(tmp, 'photos');
    const masksDir = path.join(tmp, 'masks');
    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(masksDir, { recursive: true });
    const digest = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    const rgbOf = (hex) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));

    // Catalog 3005 is a real 1x1x3 brick: size [1,1], h=3 plates.
    const model = {
      format: 'brickbuild',
      version: '0.2',
      parts: [
        { id: 'front-left', part: '3005', color: 4, at: [0, 0, 2], rot: 0, up: '+y' },
        { id: 'front-right', part: '3005', color: 1, at: [2, 0, 2], rot: 0, up: '+y' },
        { id: 'middle-hidden', part: '3005', color: 14, at: [0, 0, 1], rot: 0, up: '+y' },
        { id: 'back-left', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y' },
        { id: 'back-row', part: '3005', color: 2, at: [1, 0, 0], rot: 0, up: '+y' },
      ],
    };

    // Independent analytic camera for el=0 (documented Phase 35 convention):
    // az=0 sees +x on screen right; az=180 mirrors x. y is metric plates*0.4.
    const W = 224;
    const H = 96;
    const PLATE = 0.4;
    const boxes = model.parts.map((p) => [
      p.at[0], p.at[0] + 1,
      p.at[1] * PLATE, (p.at[1] + 3) * PLATE,
      p.at[2], p.at[2] + 1,
    ]);
    const minX = Math.min(...boxes.map((b) => b[0]));
    const maxX = Math.max(...boxes.map((b) => b[1]));
    const minY = Math.min(...boxes.map((b) => b[2]));
    const maxY = Math.max(...boxes.map((b) => b[3]));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    let hw = (maxX - minX) / 2;
    let hh = (maxY - minY) / 2;
    const ar = W / H;
    if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
    hw *= 1.08;
    hh *= 1.08;
    const worldXAt = (px, az) => cx + (az === 0 ? 1 : -1) * ((px / W) * 2 - 1) * hw;
    const projectX = (x, az) => ((((az === 0 ? 1 : -1) * (x - cx)) / hw) + 1) * 0.5 * W;
    const projectY = (y) => (1 - (y - cy) / hh) * 0.5 * H;
    const xL = Math.floor(Math.min(projectX(minX, 0), projectX(minX, 180)));
    const xR = Math.ceil(Math.max(projectX(maxX, 0), projectX(maxX, 180)));
    const yTop = Math.floor(projectY(maxY));
    const yBot = Math.ceil(projectY(minY));

    const png = async (pixel) => {
      const raw = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          const p = (y * W + x) * 4;
          const c = pixel(x, y);
          raw[p] = c[0]; raw[p + 1] = c[1]; raw[p + 2] = c[2]; raw[p + 3] = 255;
        }
      }
      return sharp(raw, { raw: { width: W, height: H, channels: 4 } }).png().toBuffer();
    };

    // Painted bands: front-left correct red; front-right wrong red (declared blue);
    // back-row green visible through the gap; back view mirrors and restores blue.
    const bands = {
      front: [[0, 1, '#B40000'], [1, 2, '#00852B'], [2, 3, '#B40000']],
      back: [[0, 1, '#B40000'], [1, 2, '#00852B'], [2, 3, '#1E5AA8']],
    };
    const files = {};
    for (const [name, az] of [['front', 0], ['back', 180]]) {
      const photo = await png((px, py) => {
        if (px < xL || px >= xR || py < yTop || py >= yBot) return [245, 245, 245];
        const wx = worldXAt(px + 0.5, az);
        for (const [lo, hi, hex] of bands[name]) if (wx >= lo && wx < hi) return rgbOf(hex);
        return [245, 245, 245];
      });
      const mask = await png((px, py) => ((px >= xL && px < xR && py >= yTop && py < yBot) ? [255, 255, 255] : [0, 0, 0]));
      fs.writeFileSync(path.join(photosDir, `${name}.png`), photo);
      fs.writeFileSync(path.join(masksDir, `${name}.png`), mask);
      files[name] = { photo, mask };
    }

    const manifest = [];
    for (const [name, az] of [['front', 0], ['back', 180]]) {
      manifest.push({
        id: `view_${name}`,
        file: `${name}.png`,
        kind: 'exterior',
        azimuth: az,
        elevation: 0,
        roll: 0,
        width: W,
        height: H,
        sha256: digest(files[name].photo),
        foregroundMask: {
          file: path.join(masksDir, `${name}.png`),
          photoSha256: digest(files[name].photo),
          sha256: digest(files[name].mask),
          method: 'analytic landscape rectangle',
          reviewed: true,
        },
      });
    }
    const modelFile = path.join(tmp, 'model.brick.json');
    const photosFile = path.join(tmp, 'photos.json');
    fs.writeFileSync(modelFile, JSON.stringify(model));
    fs.writeFileSync(photosFile, JSON.stringify({ format: 'brickbuild-photos', version: '0.2', photos: manifest }));

    const run = spawnSync(process.execPath, [
      CLI, 'localize-parts', modelFile,
      '--photos', photosFile, '--dir', photosDir,
      '--mask-dir', masksDir, '--pretty',
    ], { cwd: ROOT, encoding: 'utf8', timeout: 90000 });
    assert.equal(run.status, 0, `CLI failed: ${run.stderr}\n${run.stdout.slice(0, 2000)}`);
    const result = JSON.parse(run.stdout);
    assert.equal(result.ok, true, JSON.stringify(result.errors));
    assert.deepEqual(result.errors, []);
    assert.equal(result.stats.framesPrepared, 2);
    assert.equal(result.stats.registered, 2);
    assert.equal(result.stats.uncertain, 0);
    assert.ok(result.views.every((v) => v.status === 'registered' && v.observationCount > 0));

    const part = (id) => {
      const row = result.parts.find((p) => p.partId === id);
      assert.ok(row, `missing part ${id}`);
      return row;
    };
    const obs = (id, photoId) => {
      const row = part(id).observations.find((o) => o.photoId === photoId);
      assert.ok(row, `missing observation of ${id} in ${photoId}`);
      return row;
    };

    // Correct left/right instance assignment and mirrored back.
    const flFront = obs('front-left', 'view_front');
    const frFront = obs('front-right', 'view_front');
    const frBack = obs('front-right', 'view_back');
    const blBack = obs('back-left', 'view_back');
    assert.ok(flFront.rectNorm[0] < frFront.rectNorm[0], 'front view: left instance is left of right instance');
    assert.ok(frBack.rectNorm[0] < blBack.rectNorm[0], 'back view: world-right instance appears left of world-left instance');
    assert.ok(frFront.rectNorm[0] > frBack.rectNorm[0], 'front-right instance mirrors between front and back');
    for (const o of [flFront, frFront, frBack, blBack]) {
      near(o.coverage, 1, 1e-4, 'frontmost brick full coverage');
      assert.equal(o.identityAccepted, false);
    }

    // Fully occluded middle brick stays unobserved in both directions.
    assert.equal(part('middle-hidden').status, 'unobserved');
    assert.equal(part('middle-hidden').observations.length, 0);

    // Planted wrong color is evidenced at observation level but never confirms identity.
    assert.equal(frFront.colorVerdict, 'mismatch');
    assert.ok(frFront.observedHex && frFront.deltaE > 0);
    assert.equal(frBack.colorVerdict, 'consistent');
    assert.equal(part('front-right').colorVerdict, 'conflict');
    assert.ok(result.parts.every((p) => p.identityAccepted === false));
    assertNoTyped(result);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
