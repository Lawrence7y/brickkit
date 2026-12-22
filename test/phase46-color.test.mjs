// Phase 46 C: `estimateStructureColors` tests.
//
// Fixtures use the production catalog, real builder, real official-LDraw fine
// triangulation and the production fixed-camera/warp registration path. The
// photo RGBA is *synthesized in tests* by painting the real warped fine
// projection with per-view fixture colours; it is NOT a real photograph. The
// estimator itself only consumes RGBA + registered provenance and never reads
// this fixture map. No hidden truth is used by the implementation.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts } from '../src/core/core.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import {
  createFineGeometryProvider,
} from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView } from '../src/core/photos/fine-part-raster.js';
import { estimateStructureColors } from '../src/core/photos/structure-color.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const clone = (v) => JSON.parse(JSON.stringify(v));
const sha64 = (tag) => createHash('sha256').update(String(tag)).digest('hex');

function makeModel(puts) {
  const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase46-color-fixture' } });
  for (const [part, color, opts] of puts) {
    const placed = b.add(part, color, opts);
    assert.ok(placed && placed.id === opts.id, `builder add ${opts.id} failed`);
  }
  return b.model();
}

function warpOwners(srcOwners, w, h, transform) {
  const out = new Int32Array(w * h).fill(-1);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) out[row + x] = srcOwners[sy * w + sx];
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

function fineRaster(model, frame) {
  const provider = createFineGeometryProvider(CATALOG);
  const items = model.parts
    .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
    .map((p) => {
      const wt = provider.worldTrianglesFor(p);
      assert.ok(wt.triangles, `part ${p.part} missing fine triangles: ${wt.reason}`);
      return { id: p.id, triangles: wt.triangles };
    });
  return rasterizeFineView(items, frame, { allowExpand: true });
}

function applyTexture(rgba, mask, w, h, amplitude) {
  if (!amplitude) return;
  for (let p = 0; p < w * h; p++) {
    if (!mask[p]) continue;
    for (let c = 0; c < 3; c++) {
      const delta = ((p * (37 + c * 11) + c * 97) % (2 * amplitude + 1)) - amplitude;
      rgba[p * 4 + c] = Math.max(0, Math.min(255, rgba[p * 4 + c] + delta));
    }
  }
}

/**
 * Real projection fixture: photo mask is the truth model's fine silhouette,
 * RGBA is painted per truth-part id from `photoColorById` (synthetic colour
 * image with real geometry; never a real photograph). Registration.owners is
 * the real baseline box projection, warped identically.
 */
function makeContext(baseModel, photoModel, photoColorById, {
  photoId, az = 0, el = 8, roll = 0, w = 96, h = 96,
  transform = { scale: 0.85, dx: 8, dy: 8, roll: 0 },
  shaTag = null, backdrop = [245, 245, 245], degraded = false, noise = 3,
} = {}) {
  const bf = createBaselineProjectionFrame(baseModel, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const boxBase = projectVisibleOwnersWithFrame(baseModel, CATALOG, bf, { allowExpand: false });
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  const truthRaster = fineRaster(photoModel, bf);
  const mask = new Uint8Array(w * h);
  const rgba = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    rgba[p * 4] = backdrop[0];
    rgba[p * 4 + 1] = backdrop[1];
    rgba[p * 4 + 2] = backdrop[2];
    rgba[p * 4 + 3] = 255;
  }
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - truthRaster.offX;
      const ly = sy - truthRaster.offY;
      const p = y * w + x;
      if (lx >= 0 && lx < truthRaster.rw && ly >= 0 && ly < truthRaster.rh) {
        const rp = ly * truthRaster.rw + lx;
        if (truthRaster.mask[rp]) {
          mask[p] = 1;
          const owner = truthRaster.owners[rp];
          const id = owner >= 0 ? truthRaster.ids[owner] : null;
          const color = id && photoColorById[id] ? photoColorById[id] : backdrop;
          rgba[p * 4] = color[0];
          rgba[p * 4 + 1] = color[1];
          rgba[p * 4 + 2] = color[2];
          rgba[p * 4 + 3] = 255;
        }
      }
      sxF += ux;
      syF += uy;
    }
  }
  const owners = warpOwners(boxBase.owners, w, h, transform);
  applyTexture(rgba, mask, w, h, noise);
  const sha = sha64(shaTag || photoId);
  const frame = {
    photoId, kind: 'exterior', sha256: sha, az, el, roll, rollLocked: true,
    w, h, rgba, mask, degraded,
  };
  const registration = {
    photoId, sha256: sha, kind: 'exterior', w, h,
    status: 'registered', reasons: [], pose: { az, el, roll: transform.roll },
    iou: 0.9, initialIoU: 0.9,
    transform: { ...transform }, owners, ids: boxBase.ids.slice(),
  };
  return { frame, registration };
}

function makeViews(baseModel, photoModel, colors, azs = [0, 90, 180, 270], opts = {}) {
  return azs.map((az, i) => makeContext(baseModel, photoModel, colors, { ...opts, photoId: `v${i}`, az }));
}

function deckBase() {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
  ]);
}

function deckWithAdded({ part = '3005', color = 1, id = 'new', stud = 10 } = {}) {
  return makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    [part, color, { id, on: 'deck', stud, step: 3 }],
  ]);
}

function addHypothesis(partId = 'new') {
  return [{
    id: 'H1', kind: 'add', removeIds: [],
    addParts: [{
      id: partId, part: '3005', color: 4, at: [0, 0, 0],
      rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'deck', stud: 10, receptor: 0 },
    }],
  }];
}

function assertSafeReport(report) {
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report, 'report must be JSON round-trippable');
  const text = JSON.stringify(report);
  assert.ok(!text.includes(ROOT), 'report must not contain absolute paths');
  for (const key of ['rgba', 'mask', 'owners', 'frame', 'registration', 'photoMask', 'buffer']) {
    assert.ok(!text.includes(`"${key}"`), `report must not contain ${key}`);
  }
  const stack = [report];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    assert.ok(!ArrayBuffer.isView(cur), 'report must not contain typed arrays');
    for (const v of Object.values(cur)) if (v && typeof v === 'object') stack.push(v);
  }
  assert.equal(report.applied, 0);
  assert.equal(report.identityAccepted, false);
}

// ─────────────────────────── Tests ───────────────────────────

test('46C-01: cross-view RGBA corrects inherited candidate colour (4→1)', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const views = makeViews(base, photo, { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] }, [0, 90, 270]);
  const hypotheses = addHypothesis();
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.estimates.length, 1);
  const est = report.estimates[0];
  assert.equal(est.hypothesisId, 'H1');
  assert.equal(est.partId, 'new');
  assert.equal(est.originalColor, 4);
  assert.equal(est.status, 'estimated');
  assert.equal(est.estimatedColor, 1, JSON.stringify(est));
  assert.ok(est.independentViews >= 2, JSON.stringify(est));
  assert.ok(est.sampleCount >= 24);
  assert.equal(est.confidenceBasis.agreeingViews >= 2, true);
  assert.ok(est.views.some((v) => v.result && v.result.deltaE < 11));
  assert.equal(report.stats.engine, 'fine');
  assert.equal(report.stats.truncated, false);
  assertSafeReport(report);
});

test('46C-02: occluded / background pixels never credited; two-part scene stays attributable', () => {
  const base = deckBase();
  const photo = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3005', 2, { id: 'low', on: 'deck', stud: 10, step: 2 }],
    ['3005', 4, { id: 'high', on: 'low', stud: 0, step: 3 }],
  ]);
  const views = makeViews(base, photo, {
    deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0],
    low: [0, 133, 43], high: [180, 0, 0],
  }, [0, 90, 270]);
  const hypotheses = [{
    id: 'H2', kind: 'add', removeIds: [],
    addParts: [
      { id: 'low', part: '3005', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 2, snap: { on: 'deck', stud: 10, receptor: 0 } },
      { id: 'high', part: '3005', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'low', stud: 0, receptor: 0 } },
    ],
  }];
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.estimates.length, 2);
  const byId = new Map(report.estimates.map((e) => [e.partId, e]));
  const high = byId.get('high');
  assert.equal(high.originalColor, 1);
  // high is red in the fixture; must not inherit the candidate's blue or the
  // green lower brick's colour.
  assert.equal(high.status, 'estimated');
  assert.equal(high.estimatedColor, 4, JSON.stringify(high));
  const low = byId.get('low');
  assert.ok(low.status === 'estimated' || low.status === 'abstained');
  if (low.status === 'estimated') assert.equal(low.estimatedColor, 2, JSON.stringify(low));
  // Background white must never be sampled as part colour.
  for (const est of report.estimates) {
    for (const v of est.views) {
      if (!v.result) continue;
      assert.ok(Math.max(...v.result.medianRgb) < 250, 'background white leaked into sample');
    }
  }
  assertSafeReport(report);
});

test('46C-03: independent-view colour conflict abstains', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const palette = {
    new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0],
  };
  const views = makeViews(base, photo, palette, [0, 90, 270]);
  // Repaint one independent view's new part as green.
  const frame = views[2].frame;
  const truthRaster = fineRaster(photo, createBaselineProjectionFrame(base, CATALOG, {
    az: 270, el: 8, w: 96, h: 96, pad: REGISTER_PAD,
  }));
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(96, 96, views[2].registration.transform);
  for (let y = 0; y < 96; y++) {
    let sxF = sxBase + y * vx, syF = syBase + y * vy;
    for (let x = 0; x < 96; x++) {
      const sx = Math.floor(sxF), sy = Math.floor(syF);
      const lx = sx - truthRaster.offX, ly = sy - truthRaster.offY;
      const p = y * 96 + x;
      if (lx >= 0 && lx < truthRaster.rw && ly >= 0 && ly < truthRaster.rh && truthRaster.mask[ly * truthRaster.rw + lx]) {
        const owner = truthRaster.owners[ly * truthRaster.rw + lx];
        if (owner >= 0 && truthRaster.ids[owner] === 'new') {
          frame.rgba[p * 4] = 0; frame.rgba[p * 4 + 1] = 133; frame.rgba[p * 4 + 2] = 43;
          const d = (p * 37 % 7) - 3;
          frame.rgba[p * 4] = Math.max(0, Math.min(255, frame.rgba[p * 4] + d));
          frame.rgba[p * 4 + 1] = Math.max(0, Math.min(255, frame.rgba[p * 4 + 1] + d));
          frame.rgba[p * 4 + 2] = Math.max(0, Math.min(255, frame.rgba[p * 4 + 2] + d));
        }
      }
      sxF += ux; syF += uy;
    }
  }
  const report = estimateStructureColors(base, CATALOG, views, addHypothesis(), null);
  assert.equal(report.ok, true);
  assert.equal(report.estimates[0].status, 'abstained');
  assert.equal(report.estimates[0].estimatedColor, null);
  assert.ok(report.estimates[0].reasons.includes('view-conflict'), JSON.stringify(report.estimates[0]));
  assertSafeReport(report);
});

test('46C-04: duplicate photo SHA and near-spherical direction count as one view', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const palette = { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] };
  const views = makeViews(base, photo, palette, [0, 10]);
  const dup = {
    frame: {
      ...views[0].frame, photoId: 'dup',
      mask: new Uint8Array(views[0].frame.mask),
      rgba: new Uint8Array(views[0].frame.rgba),
    },
    registration: {
      ...views[0].registration, photoId: 'dup',
      owners: new Int32Array(views[0].registration.owners),
      ids: views[0].registration.ids.slice(),
    },
  };
  const report = estimateStructureColors(base, CATALOG, [...views, dup], addHypothesis(), null);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some((w) => w.code === 'duplicate-photo-sha' || w.code === 'duplicate-photo-id'));
  assert.equal(report.estimates[0].status, 'abstained');
  assert.ok(report.estimates[0].reasons.includes('insufficient-independent-views'), JSON.stringify(report.estimates[0]));
  assertSafeReport(report);
});

test('46C-05: single-colour / grey placeholder silhouette is not accepted as true colour', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 71, id: 'new', stud: 10 });
  const grey = [150, 150, 150];
  const views = makeViews(base, photo, { new: grey, deck: grey, a: grey, b: grey }, [0, 90, 270], { noise: 0 });
  const report = estimateStructureColors(base, CATALOG, views, addHypothesis(), null);
  assert.equal(report.ok, true);
  assert.equal(report.estimates[0].status, 'abstained');
  assert.equal(report.estimates[0].estimatedColor, null);
  assert.ok(report.estimates[0].reasons.includes('single-color-placeholder'), JSON.stringify(report.estimates[0]));
  assertSafeReport(report);
});

test('46C-06: no reliable interior samples abstains', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const palette = { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] };
  const views = makeViews(base, photo, palette, [0, 90, 270]);
  const hypotheses = [{
    id: 'H6', kind: 'add', removeIds: [],
    addParts: [{ id: 'out-of-frame', part: '3005', color: 4, at: [100, 0, 0], rot: 0, up: '+y', snot: 0, step: 3 }],
  }];
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, null);
  assert.equal(report.ok, true);
  const est = report.estimates[0];
  assert.equal(est.status, 'abstained');
  assert.equal(est.estimatedColor, null);
  assert.ok(est.reasons.includes('target-cropped') || est.reasons.includes('insufficient-independent-views'), JSON.stringify(est));
  assertSafeReport(report);
});

test('46C-07: hypotheses empty / null ranking yields safe empty report', () => {
  const base = deckBase();
  const report = estimateStructureColors(base, CATALOG, [], [], null);
  assert.equal(report.ok, true);
  assert.deepEqual(report.estimates, []);
  assert.equal(report.stats.ranking.available, false);
  assertSafeReport(report);
});

test('46C-08: inputs are byte-identical after estimation', () => {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const views = makeViews(base, photo, { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] });
  const hypotheses = addHypothesis();
  const ranking = { ranked: [{ id: 'H1' }], decision: 'ambiguous', bestId: null, reasons: [] };
  const before = JSON.stringify({ base, hypotheses, ranking, views: views.map((v) => ({
    mask: Array.from(v.frame.mask), rgba: Array.from(v.frame.rgba),
    owners: Array.from(v.registration.owners), ids: v.registration.ids,
  })) });
  estimateStructureColors(base, CATALOG, views, hypotheses, ranking);
  const after = JSON.stringify({ base, hypotheses, ranking, views: views.map((v) => ({
    mask: Array.from(v.frame.mask), rgba: Array.from(v.frame.rgba),
    owners: Array.from(v.registration.owners), ids: v.registration.ids,
  })) });
  assert.equal(before, after, 'inputs must not be mutated');
});

test('46C-10: truncated ranking is disclosed and report passes stage envelope', async () => {
  const { validateStageEnvelope } = await import('../src/core/repair/review-structure.js');
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  const views = makeViews(base, photo, { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] }, [0, 90, 270]);
  const ranking = { ranked: [{ id: 'H1' }], decision: 'ambiguous', truncated: true, reasons: ['trial-budget-exhausted'] };
  const report = estimateStructureColors(base, CATALOG, views, addHypothesis(), ranking);
  assert.equal(report.ok, true);
  assert.equal(report.stats.truncated, true);
  assert.equal(report.stats.ranking.truncated, true);
  assert.equal(report.estimates[0].confidence, 'low', 'truncated ranking must cap confidence');
  const errors = [], warnings = [];
  const check = validateStageEnvelope(report, 'color', { errors, warnings });
  assert.equal(check.ok, true, JSON.stringify({ errors, warnings }));
  assert.deepEqual(errors, []);
  assertSafeReport(report);
});

test('46C-09: bad contexts fail closed with protocol-safe report', () => {
  const base = deckBase();
  const report = estimateStructureColors(base, CATALOG, [{ broken: true }], addHypothesis(), null);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => typeof e.code === 'string' && typeof e.msg === 'string'));
  assertSafeReport(report);
});

// ── 46C correction regressions ──

const plainModel = (rows) => ({
  parts: rows.map(([id, part, color, at]) => ({ id, part, color, at, rot: 0, up: '+y', step: 1 })),
});

test('46C-11: per-part coverage index: >55% occluded view cannot vote', () => {
  // Manual model (no collision guard) gives a deterministic partially occluded
  // target that is NOT the first part. Photo RGBA is synthetic but the
  // projection/ownership is the real production fine raster.
  const base = plainModel([
    ['deck', '3031', 1, [0, 0, 0]],
    ['front', '3031', 1, [1, 3, 1]],
  ]);
  const photo = plainModel([
    ['deck', '3031', 1, [0, 0, 0]],
    ['front', '3031', 1, [1, 3, 1]],
    ['back', '3031', 4, [0, 2, 0]],
  ]);
  const colors = { deck: [27, 42, 52], front: [27, 42, 52], back: [180, 0, 0] };
  const transform = { scale: 1, dx: 0, dy: 0, roll: 0 };
  const views = [0, 90, 270].map((az, i) => makeContext(base, photo, colors, {
    photoId: `occ${i}`, az, w: 128, h: 128, transform,
  }));

  // Independent projection check from the same production fine raster.
  const bf = createBaselineProjectionFrame(photo, CATALOG, { az: 0, el: 8, w: 128, h: 128, pad: REGISTER_PAD });
  const raster = fineRaster(photo, bf);
  const targetIdx = raster.ids.indexOf('back');
  assert.ok(targetIdx > 0, 'target must not be the first part');
  const coverage = raster.coverage[targetIdx];
  const frontCount = raster.front[targetIdx];
  assert.ok(coverage > 0 && frontCount > 0);
  const expectedOcc = 1 - frontCount / coverage;
  assert.ok(expectedOcc > 0.55, `independent occlusion should exceed 55%: ${expectedOcc}`);

  const hypotheses = [{
    id: 'HOcc', kind: 'add', removeIds: [],
    addParts: [{ id: 'back', part: '3031', color: 1, at: [0, 2, 0], rot: 0, up: '+y', snot: 0, step: 1 }],
  }];
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  const est = report.estimates[0];
  const occView = est.views.find((v) => v.photoId === 'occ0');
  assert.ok(occView, 'occluded view missing');
  assert.ok(Math.abs(occView.occlusionRatio - expectedOcc) < 0.06,
    `occlusion ${occView.occlusionRatio} vs independent ${expectedOcc}`);
  assert.ok(occView.sampleCount > 12, 'target still has plenty of interior pixels');
  assert.ok(occView.reasons.includes('occlusion-dominant'), JSON.stringify(occView));
  assert.equal(occView.result, null, 'occluded view must not cast a colour vote');
  // The ordinary positive fixture still reports a grounded colour.
  const positive = estimateStructureColors(deckBase(), CATALOG,
    makeViews(deckBase(), deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 }),
      { new: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] }, [0, 90, 270]),
    addHypothesis(), null);
  assert.equal(positive.estimates[0].estimatedColor, 1, JSON.stringify(positive.estimates[0]));
  assertSafeReport(report);
});

test('46C-12: real ranking gate withholds colour for regression/clipping/unevaluated candidates', () => {
  const base = deckBase();
  const photo = makeModel([
    ['3031', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3004', 4, { id: 'a', on: 'deck', stud: 0, step: 2 }],
    ['3004', 4, { id: 'b', on: 'deck', stud: 5, step: 2 }],
    ['3005', 1, { id: 'new', on: 'deck', stud: 10, step: 3 }],
    ['3005', 1, { id: 'new2', on: 'deck', stud: 11, step: 3 }],
  ]);
  const palette = { new: [30, 90, 168], new2: [30, 90, 168], deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0] };
  const views = makeViews(base, photo, palette, [0, 90, 270]);
  const hypotheses = [
    {
      id: 'H1', kind: 'add', removeIds: [],
      addParts: [{ id: 'new', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'deck', stud: 10, receptor: 0 } }],
    },
    {
      id: 'H2', kind: 'add', removeIds: [],
      addParts: [{ id: 'new2', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'deck', stud: 11, receptor: 0 } }],
    },
  ];
  const cleanRow = (id) => ({
    id, kind: 'add', score: 100, support: 3, regress: 0, netPixels: 120, verdict: 'inconclusive',
    supportViews: 3, regressViews: 0, unusableViews: 0, clippedViews: 0, supportGroups: [1, 2, 3], regressGroups: [],
    reasons: [], views: [0, 1, 2].map((g) => ({ photoId: `v${g}`, independenceGroup: g + 1, verdict: 'support', clipped: false, reasons: [] })),
  });
  const ranking = {
    format: 'brickkit-structure-evidence/1', ok: true, decision: 'ambiguous', bestId: null, truncated: false,
    ranked: [
      { ...cleanRow('H2') },
      {
        ...cleanRow('H1'), score: -100, support: 0, regress: 2, netPixels: -50, verdict: 'regressed',
        supportViews: 0, regressViews: 2, clippedViews: 1, supportGroups: [], regressGroups: [1, 2],
        reasons: ['regression'],
        views: [{ photoId: 'v0', independenceGroup: 1, verdict: 'regression', clipped: true, reasons: ['lost-pixels'] }],
      },
    ],
    reasons: ['mixed-regression-and-inconclusive'],
    stats: { hypotheses: 2, hypothesesEvaluated: 2, regressed: 1, truncated: false, engine: 'fine' },
    applied: 0, identityAccepted: false,
  };
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, ranking);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.estimates.length, 2);
  const h1 = report.estimates.find((e) => e.hypothesisId === 'H1');
  const h2 = report.estimates.find((e) => e.hypothesisId === 'H2');
  assert.equal(h1.status, 'abstained');
  assert.equal(h1.estimatedColor, null);
  assert.ok(h1.reasons.includes('ranking-regression') && h1.reasons.includes('ranking-clipped-or-unusable'), JSON.stringify(h1));
  assert.equal(h2.status, 'estimated', JSON.stringify(h2));
  assert.equal(h2.estimatedColor, 1, JSON.stringify(h2));
  assert.equal(report.stats.rankingGatedCandidates, 1);

  // A real ranking that did not evaluate a candidate must not yield a colour.
  const emptyRanked = { ...ranking, ranked: [] };
  const report2 = estimateStructureColors(base, CATALOG, views, hypotheses, emptyRanked);
  for (const e of report2.estimates) {
    assert.equal(e.status, 'abstained');
    assert.ok(e.reasons.includes('candidate-not-ranked'), JSON.stringify(e));
  }
  assertSafeReport(report);
  assertSafeReport(report2);
});

test('46C-13: budget failure discloses truncated and failure counts', () => {
  const base = deckBase();
  const addParts = [];
  for (let i = 0; i < 260; i++) {
    addParts.push({ id: `p${i}`, part: '3005', color: 1, at: [i % 8, 2, Math.floor(i / 8)], rot: 0, up: '+y', snot: 0, step: 1 });
  }
  const hypotheses = [{ id: 'HBudget', kind: 'add', removeIds: [], addParts }];
  const report = estimateStructureColors(base, CATALOG, [], hypotheses, null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.stats.truncated, true);
  assert.ok(report.stats.budgetFailures > 0);
  assert.ok((report.stats.budgetFailureCodes['parts-budget-exceeded'] || 0) > 0, JSON.stringify(report.stats.budgetFailureCodes));
  assert.ok(report.estimates.every((e) => e.status === 'abstained'));
  assertSafeReport(report);
});

test('46C-20: actual replay exception is counted and abstained', async () => {
  const { validateStageEnvelope } = await import('../src/core/repair/review-structure.js');
  const { base, views } = dimViews([30, 90, 168]);
  const hypotheses = [{
    id: 'HThrow', kind: 'add', removeIds: [], addParts: [
      { id: 'throw', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'missing-parent', stud: 0, receptor: 0 } },
    ],
  }];
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.estimates.length, 1);
  assert.equal(report.estimates[0].status, 'abstained');
  assert.ok(report.estimates[0].reasons.includes('replay-failed'), JSON.stringify(report.estimates[0]));
  assert.ok(report.warnings.some((w) => w.code === 'replay-failed'));
  assert.equal(report.stats.estimatesReported + report.stats.estimatesAbstained, report.estimates.length);
  assert.equal(report.stats.replayFailures, 1);
  assert.equal(report.stats.partsUnevaluated, 1);
  const errors = [], warnings = [];
  assert.equal(validateStageEnvelope(report, 'color', { errors, warnings }).ok, true, JSON.stringify({ errors, warnings }));
  assertSafeReport(report);
});

// ── 46C G-1 / G-2 / G-3 corrections ──

function dimViews(rgb) {
  const base = deckBase();
  const photo = deckWithAdded({ part: '3005', color: 1, id: 'new', stud: 10 });
  return { base, views: makeViews(base, photo, {
    new: rgb, deck: [27, 42, 52], a: [180, 0, 0], b: [180, 0, 0],
  }, [0, 90, 270]) };
}

test('46C-14: uniform dark exposure alias downgrades confidence and discloses reason', () => {
  const { base, views } = dimViews([108, 0, 0]); // red #B40000 x0.6 (synthetic RGBA)
  const report = estimateStructureColors(base, CATALOG, views, addHypothesis(), null);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  const est = report.estimates[0];
  assert.equal(est.status, 'estimated');
  assert.ok(est.reasons.includes('exposure-alias-ambiguous'), JSON.stringify(est));
  assert.equal(est.confidence, 'low', 'shared exposure bias must not be high/medium');
  assert.equal(est.confidenceBasis.exposureAliasViews, 3);
  const v0 = est.views[0];
  assert.ok(v0.result && v0.result.exposureAlias, JSON.stringify(v0.result));
  assert.ok(v0.result.exposureAlias.color !== v0.result.color, 'alias must be a competing swatch');
  assert.ok(v0.result.exposureAlias.scale < 0.9, 'alias explained by a plausible darkening');
  assertSafeReport(report);
});

test('46C-15: dim green alias downgraded; green near nominal keeps correct colour', () => {
  const dim = dimViews([66, 128, 49]); // green x0.75
  const repDim = estimateStructureColors(dim.base, CATALOG, dim.views, addHypothesis(), null);
  const estDim = repDim.estimates[0];
  assert.equal(estDim.status, 'estimated');
  assert.ok(estDim.reasons.includes('exposure-alias-ambiguous'), JSON.stringify(estDim));
  assert.equal(estDim.confidence, 'low');

  const nominal = dimViews([79, 154, 59]); // green x0.9, closer to swatch 10
  const repNom = estimateStructureColors(nominal.base, CATALOG, nominal.views, addHypothesis(), null);
  const estNom = repNom.estimates[0];
  assert.equal(estNom.estimatedColor, 10, JSON.stringify(estNom));
  assert.notEqual(estNom.confidence, 'high');
  assertSafeReport(repDim);
  assertSafeReport(repNom);
});

test('46C-16: normal-exposure blue control remains grounded and not flagged as alias', () => {
  const { base, views } = dimViews([30, 90, 168]);
  const report = estimateStructureColors(base, CATALOG, views, addHypothesis(), null);
  const est = report.estimates[0];
  assert.equal(est.estimatedColor, 1, JSON.stringify(est));
  assert.equal(est.status, 'estimated');
  assert.ok(!est.reasons.includes('exposure-alias-ambiguous'), JSON.stringify(est));
  assert.equal(est.confidence, 'high', JSON.stringify(est));
  assertSafeReport(report);
});

test('46C-17: sanitized ranking summary is not silently high-confidence', async () => {
  const { validateStageEnvelope } = await import('../src/core/repair/review-structure.js');
  const { base, views } = dimViews([30, 90, 168]);
  const cleanRow = {
    id: 'H1', kind: 'add', verdict: 'support', support: 3, regress: 0, netPixels: 100,
    supportViews: 3, regressViews: 0, unusableViews: 0, clippedViews: 0,
    views: [0, 1, 2].map((g) => ({ photoId: `v${g}`, independenceGroup: g + 1, verdict: 'support', clipped: false })),
  };
  // A cleaned report.ranking lost stats.engine/truncated but kept ranked rows.
  const cleaned = { ranked: [cleanRow], decision: 'ambiguous', bestId: null, reasons: [] };
  const rep = estimateStructureColors(base, CATALOG, views, addHypothesis(), cleaned);
  const est = rep.estimates[0];
  assert.equal(est.estimatedColor, 1);
  assert.equal(est.confidence, 'low', JSON.stringify(est));
  assert.ok(est.reasons.includes('ranking-metadata-incomplete'), JSON.stringify(est));
  assert.ok(rep.warnings.some((w) => w.code === 'ranking-engine-unknown'));
  assert.ok(rep.warnings.some((w) => w.code === 'ranking-truncation-unknown'));
  assert.equal(rep.stats.ranking.truncatedKnown, false);
  assert.equal(rep.stats.ranking.engine, null);

  // A summary without ranked[] is unusable, not a green light.
  const summary = { decision: 'keep', bestId: null, reasons: ['all-hypotheses-regressed'], stats: { engine: 'fine' } };
  const rep2 = estimateStructureColors(base, CATALOG, views, addHypothesis(), summary);
  const est2 = rep2.estimates[0];
  assert.equal(est2.status, 'abstained');
  assert.equal(est2.estimatedColor, null);
  assert.ok(est2.reasons.includes('ranking-unavailable'), JSON.stringify(est2));
  assert.equal(rep2.stats.ranking.usable, false);
  assert.ok(rep2.warnings.some((w) => w.code === 'ranking-unavailable'));

  // Duplicate ranked rows are malformed and gate all candidates.
  const dupRanking = { ranked: [cleanRow, { ...cleanRow }], decision: 'ambiguous', stats: { engine: 'fine', truncated: false } };
  const rep3 = estimateStructureColors(base, CATALOG, views, addHypothesis(), dupRanking);
  assert.equal(rep3.estimates[0].status, 'abstained');
  assert.ok(rep3.estimates[0].reasons.includes('ranking-unavailable'));
  assert.equal(rep3.stats.ranking.malformed, true);

  for (const r of [rep, rep2, rep3]) {
    const errors = [], warnings = [];
    assert.equal(validateStageEnvelope(r, 'color', { errors, warnings }).ok, true, JSON.stringify({ errors, warnings }));
    assertSafeReport(r);
  }
});

test('46C-18: real rankStructure result is accepted and counts stay consistent', async () => {
  const { rankStructure } = await import('../src/core/photos/structure-evidence.js');
  const { validateStageEnvelope } = await import('../src/core/repair/review-structure.js');
  const { base, views } = dimViews([30, 90, 168]);
  const hypotheses = addHypothesis();
  const realRanking = rankStructure(base, CATALOG, views, hypotheses, { truncated: false });
  assert.equal(realRanking.ok, true, JSON.stringify(realRanking.errors));
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, realRanking);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.stats.ranking.available, true);
  assert.equal(report.stats.ranking.engine, realRanking.stats.engine);
  assert.ok(['estimated', 'abstained'].includes(report.estimates[0].status));
  assert.equal(report.stats.estimatesReported + report.stats.estimatesAbstained, report.estimates.length);
  assert.equal(report.stats.rankingGatedCandidates,
    report.estimates.filter((e) => e.reasons.includes('candidate-not-ranked') || e.reasons.includes('ranking-regression') || e.reasons.includes('ranking-box-fallback')).length > 0
      ? 1 : 0);
  const errors = [], warnings = [];
  assert.equal(validateStageEnvelope(report, 'color', { errors, warnings }).ok, true, JSON.stringify({ errors, warnings }));
  assertSafeReport(report);
});

test('46C-19: gated multi-part and replay failure estimates are counted once', async () => {
  const { validateStageEnvelope } = await import('../src/core/repair/review-structure.js');
  const { base, views } = dimViews([30, 90, 168]);
  const hypotheses = [
    {
      id: 'HGated', kind: 'add', removeIds: [], addParts: [
        { id: 'g1', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'deck', stud: 10, receptor: 0 } },
        { id: 'g2', part: '3005', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 3, snap: { on: 'deck', stud: 11, receptor: 0 } },
      ],
    },
    {
      id: 'HReplay', kind: 'add', removeIds: [], addParts: [
        { id: 'bad', part: 'nonexistent-part-xyz', color: 4, at: [0, 0, 1], rot: 0, up: '+y', snot: 0, step: 3 },
      ],
    },
  ];
  const ranking = {
    ranked: [
      { id: 'HGated', kind: 'add', verdict: 'regressed', support: 0, regress: 2, regressGroups: [1, 2], views: [] },
      { id: 'HReplay', kind: 'add', verdict: 'support', support: 3, regress: 0, views: [] },
    ],
    decision: 'ambiguous', bestId: null, truncated: false, stats: { engine: 'fine', truncated: false },
  };
  const report = estimateStructureColors(base, CATALOG, views, hypotheses, ranking);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.estimates.length, 3);
  assert.equal(report.stats.estimatesReported + report.stats.estimatesAbstained, report.estimates.length,
    JSON.stringify(report.stats));
  assert.equal(report.stats.estimatesReported, 0);
  assert.equal(report.stats.estimatesAbstained, 3);
  assert.equal(report.stats.rankingGatedParts, 2);
  assert.ok(report.stats.partsUnevaluated >= 2, JSON.stringify(report.stats));
  for (const e of report.estimates) {
    assert.equal(e.status, 'abstained');
    assert.ok(e.reasons.length > 0);
  }
  const errors = [], warnings = [];
  assert.equal(validateStageEnvelope(report, 'color', { errors, warnings }).ok, true, JSON.stringify({ errors, warnings }));
  assertSafeReport(report);
});
