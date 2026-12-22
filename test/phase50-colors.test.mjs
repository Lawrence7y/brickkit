/**
 * Phase 50B tests: `trackPartColors` (draft-instance colour tracking).
 *
 * Fixtures are fully synthetic and in-memory. Photo pixels are painted from a
 * separate per-instance true-colour map; the draft model deliberately carries
 * wrong colours so a baseline echo can never satisfy the assertions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { trackPartColors, TRACK_PART_COLORS_LIMITS } from '../src/core/photos/track-part-colors.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import {
  REGISTER_PAD,
  buildWarpTransformStep,
} from '../src/core/photos/register-views.js';

const CATALOG = {
  colors: {
    '1': { hex: '#0055BF' },   // blue
    '2': { hex: '#237841' },   // green
    '4': { hex: '#C91A09' },   // red
    '14': { hex: '#F2CD37' },  // yellow
    '71': { hex: '#A0A5A9' },  // grey
  },
  parts: {
    b2x2: { size: [2, 2], h: 3, kind: 'brick' },
    b2x4: { size: [2, 4], h: 3, kind: 'brick' },
    b4x2: { size: [4, 2], h: 3, kind: 'brick' },
    b1x1: { size: [1, 1], h: 3, kind: 'brick' },
  },
};

const RGB = {
  1: [0, 85, 191],
  2: [35, 120, 65],
  4: [201, 26, 9],
  14: [242, 205, 55],
  71: [160, 165, 169],
};

function sha64(tag) {
  return createHash('sha256').update(String(tag)).digest('hex');
}

function makeModel() {
  // Two instances of the same part number with different true colours, plus a
  // differently sized part. Draft colours are intentionally wrong/mixed.
  return {
    parts: [
      { id: 'a', part: 'b2x4', at: [0, 0, 0], color: 1 },
      { id: 'b', part: 'b2x4', at: [4, 0, 0], color: 1 },
      { id: 'c', part: 'b2x2', at: [0, 5, 0], color: 4 },
    ],
  };
}

function warpOwnersMask(srcOwners, srcMask, rw, rh, transform, w, h) {
  const owners = new Int32Array(w * h).fill(-1);
  const mask = new Uint8Array(w * h);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        const p = row + x;
        const rp = sy * w + sx;
        owners[p] = srcOwners[rp];
        mask[p] = srcMask[rp];
      }
      sxF += ux;
      syF += uy;
    }
  }
  return { owners, mask };
}

/**
 * Build one fresh context. `trueColors` maps partId -> catalogue colour used to
 * paint interior pixels; the draft model is only used for geometry/ownership.
 */
function makeContext({
  model,
  photoId,
  trueColors,
  az = 0,
  el = 0,
  w = 128,
  h = 128,
  transform = { scale: 0.85, dx: 9.6, dy: 9.6, roll: 0 },
  sha256 = sha64(photoId),
  kind = 'exterior',
  missingRgba = false,
  degraded = false,
  status = 'registered',
  occludeIds = [],
  colorOverride = null,
}) {
  const baselineFrame = createBaselineProjectionFrame(model, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const baseRaster = projectVisibleOwnersWithFrame(model, CATALOG, baselineFrame, { allowExpand: false });
  const warped = warpOwnersMask(baseRaster.owners, baseRaster.mask, w, h, transform, w, h);
  const rgba = missingRgba ? new Uint8Array(0) : new Uint8Array(w * h * 4);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  const occludedSet = new Set(occludeIds);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      let owner = -1;
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) owner = baseRaster.owners[sy * w + sx];
      if (owner >= 0) {
        const pid = baseRaster.ids[owner];
        let color = colorOverride ?? trueColors[pid];
        if (occludedSet.has(pid)) color = 71; // painted by a different brick
        const swatch = RGB[color] || [128, 128, 128];
        // Deterministic tiny jitter prevents a fake zero-variance placeholder.
        const j = ((p * 37) % 7) - 3;
        rgba[p * 4] = Math.max(0, Math.min(255, swatch[0] + j));
        rgba[p * 4 + 1] = Math.max(0, Math.min(255, swatch[1] + j));
        rgba[p * 4 + 2] = Math.max(0, Math.min(255, swatch[2] - j));
        rgba[p * 4 + 3] = 255;
      }
      sxF += ux;
      syF += uy;
    }
  }
  const frame = {
    photoId, kind, sha256, az, el, roll: 0, rollLocked: true,
    w, h, rgba, mask: warped.mask.slice(), degraded,
  };
  const registration = status === 'registered'
    ? {
        photoId, sha256, kind, w, h, status: 'registered', reasons: [],
        pose: { az, el, roll: 0 }, iou: 0.95, initialIoU: 0.95,
        transform: { ...transform }, owners: warped.owners, ids: baseRaster.ids.slice(),
      }
    : {
        photoId, sha256, kind, w, h, status: 'uncertain', reasons: ['poor-fit'],
        pose: { az, el, roll: 0 }, iou: 0.2, initialIoU: 0.2, transform: null,
        owners: new Int32Array(w * h).fill(-1), ids: [],
      };
  return { frame, registration };
}

function contextsFor(trueColors, angles = [0, 45, 180]) {
  return angles.map((az) => makeContext({ model: makeModel(), photoId: `v${az}`, trueColors, az }));
}

function rowFor(result, partId) {
  return result.rows.find((r) => r.partId === partId);
}

function snapshot(value) {
  if (value instanceof Uint8Array) return { t: 'u8', v: Array.from(value) };
  if (value instanceof Int32Array) return { t: 'i32', v: Array.from(value) };
  if (Array.isArray(value)) return value.map(snapshot);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = snapshot(value[k]);
    return out;
  }
  return value;
}

function assertJsonOnly(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return;
  assert.ok(Array.isArray(value) || (value && typeof value === 'object' && !ArrayBuffer.isView(value)),
    'report must contain only JSON primitives/arrays/plain objects');
  for (const v of Array.isArray(value) ? value : Object.values(value)) assertJsonOnly(v);
}

test('wrong draft colour is corrected from pixels; baseline swatch is never echoed as candidate', () => {
  const model = makeModel();
  const trueColors = { a: 4, b: 2, c: 14 };
  const contexts = contextsFor(trueColors);
  const result = trackPartColors(model, CATALOG, contexts);
  assert.equal(result.ok, true);
  assert.equal(result.identityAccepted, false);
  assert.equal(result.applied, 0);
  assert.equal(result.rows.length, 3);
  const a = rowFor(result, 'a');
  assert.equal(a.decision, 'review-candidate');
  assert.equal(a.candidate, 4);
  assert.notEqual(a.candidate, a.baselineColor);
  assert.ok(a.supportGroups >= 2);
  const b = rowFor(result, 'b');
  assert.equal(b.decision, 'review-candidate');
  assert.equal(b.candidate, 2);
  assert.equal(b.baselineColor, 1);
  const c = rowFor(result, 'c');
  assert.equal(c.decision, 'review-candidate');
  assert.equal(c.candidate, 14);
  assert.equal(c.baselineColor, 4);
});

test('same part number, different instances: colour votes never cross-contaminate', () => {
  const trueColors = { a: 4, b: 2, c: 71 };
  const result = trackPartColors(makeModel(), CATALOG, contextsFor(trueColors));
  const a = rowFor(result, 'a');
  const b = rowFor(result, 'b');
  assert.equal(a.candidate, 4);
  assert.equal(b.candidate, 2);
  assert.notEqual(a.candidate, b.candidate);
  assert.deepEqual(a.views.map((v) => v.result?.color).filter((v) => v != null), [4, 4, 4]);
  assert.deepEqual(b.views.map((v) => v.result?.color).filter((v) => v != null), [2, 2, 2]);
});

test('duplicate/sha-near directions do not become multiple independent votes', () => {
  const trueColors = { a: 4, b: 2, c: 14 };
  const model = makeModel();
  // Two identical-direction photos plus one slightly different; all within 20°.
  const contexts = [0, 5, 10].map((az, i) => makeContext({
    model, photoId: `dup${i}`, trueColors, az,
    sha256: i === 1 ? sha64('dup0') : sha64(`dup${i}`),
  }));
  const result = trackPartColors(model, CATALOG, contexts);
  const a = rowFor(result, 'a');
  assert.equal(a.decision, 'insufficient');
  assert.equal(a.candidate, null);
  assert.ok(a.reasons.includes('insufficient-independent-views'));
  assert.equal(a.supportGroups, 1);
});

test('independent direction yields a review candidate with the disclosed support count', () => {
  const trueColors = { a: 4, b: 2, c: 14 };
  const result = trackPartColors(makeModel(), CATALOG, contextsFor(trueColors, [0, 45, 180]));
  const a = rowFor(result, 'a');
  assert.equal(a.decision, 'review-candidate');
  assert.equal(a.supportGroups, 3);
  assert.equal(a.independentGroups, 3);
});

test('occluded / nearly absent pixels abstain instead of guessing', () => {
  const trueColors = { a: 4, b: 2, c: 14 };
  const contexts = contextsFor(trueColors).map((ctx) => {
    const next = { frame: { ...ctx.frame }, registration: ctx.registration };
    next.frame.mask = new Uint8Array(ctx.frame.w * ctx.frame.h);
    return next;
  });
  const result = trackPartColors(makeModel(), CATALOG, contexts);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'degenerate-photo-mask'));
  assert.ok(result.rows.every((r) => r.candidate === null && r.decision === 'insufficient'));
});

test('missing rgba is a conservative abstention, not an error', () => {
  const trueColors = { a: 4, b: 2, c: 14 };
  const model = makeModel();
  const contexts = [
    makeContext({ model, photoId: 'm0', trueColors, az: 0, missingRgba: true }),
    makeContext({ model, photoId: 'm45', trueColors, az: 45 }),
    makeContext({ model, photoId: 'm180', trueColors, az: 180 }),
  ];
  const result = trackPartColors(model, CATALOG, contexts);
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => w.code === 'rgba-missing'));
  const a = rowFor(result, 'a');
  assert.ok(a.views.some((v) => v.reasons.includes('rgba-missing')));
  // Remaining two independent views still produce a candidate.
  assert.equal(a.decision, 'review-candidate');
  assert.equal(a.candidate, 4);
});

test('conflicting view votes are ambiguous', () => {
  const model = makeModel();
  const contexts = [0, 45, 180].map((az) => makeContext({
    model, photoId: `conf${az}`, az,
    trueColors: az === 45 ? { a: 14, b: 2, c: 14 } : { a: 4, b: 2, c: 14 },
  }));
  const result = trackPartColors(model, CATALOG, contexts);
  const a = rowFor(result, 'a');
  assert.equal(a.decision, 'ambiguous');
  assert.equal(a.candidate, null);
  assert.ok(a.reasons.includes('view-conflict') || a.reasons.includes('near-color-ambiguous'));
});

test('protected / locked parts keep their draft colour without a candidate', () => {
  const model = makeModel();
  model.parts[1].locked = true;
  model.lockedPartIds = ['a'];
  const result = trackPartColors(model, CATALOG, contextsFor({ a: 4, b: 2, c: 14 }));
  assert.equal(rowFor(result, 'a').decision, 'keep');
  assert.equal(rowFor(result, 'a').candidate, null);
  assert.equal(rowFor(result, 'b').decision, 'keep');
  assert.equal(rowFor(result, 'b').candidate, null);
  assert.equal(rowFor(result, 'c').decision, 'review-candidate');
  assert.equal(rowFor(result, 'c').candidate, 14);
});

test('inputs are never mutated and report is deterministic / sanitized', () => {
  const model = makeModel();
  const trueColors = { a: 4, b: 2, c: 14 };
  const contexts = contextsFor(trueColors);
  const modelBefore = JSON.stringify(model);
  const ctxBefore = JSON.stringify(snapshot(contexts));

  const first = trackPartColors(model, CATALOG, contexts);
  const second = trackPartColors(model, CATALOG, contexts);
  assert.equal(JSON.stringify(model), modelBefore);
  assert.equal(JSON.stringify(snapshot(contexts)), ctxBefore);
  assert.deepEqual(first, second);
  assertJsonOnly(first);
  const text = JSON.stringify(first.rows);
  for (const forbidden of ['truth', 'C:\\', '/Users/', 'Buffer']) {
    assert.ok(!text.includes(forbidden), `report leaked ${forbidden}`);
  }
});

test('invalid input reports errors; valid input without evidence abstains', () => {
  const bad = trackPartColors(makeModel(), CATALOG, contextsFor({ a: 4, b: 2, c: 14 }), { maxTrials: 0 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'invalid-max-trials'));

  const noContexts = trackPartColors(makeModel(), CATALOG, []);
  assert.equal(noContexts.ok, true);
  assert.equal(noContexts.rows.length, 3);
  assert.ok(noContexts.rows.every((r) => r.candidate === null && r.decision === 'insufficient'));

  const emptyModel = trackPartColors({ parts: [] }, CATALOG, []);
  assert.equal(emptyModel.ok, true);
  assert.deepEqual(emptyModel.rows, []);
});

test('budget truncation keeps one row per draft instance and abstains past the limit', () => {
  const result = trackPartColors(makeModel(), CATALOG, contextsFor({ a: 4, b: 2, c: 14 }), { maxTrials: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, 3);
  assert.equal(result.truncated, true);
  assert.equal(result.rows[2].decision, 'insufficient');
  assert.ok(result.rows[2].reasons.includes('budget-truncated'));
  assert.equal(TRACK_PART_COLORS_LIMITS.defaultMaxTrials, 24);
});
