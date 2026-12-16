import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { locateVisibleParts } from '../src/core/photos/locate-visible.js';

const SHA_A = crypto.createHash('sha256').update('synthetic-frame-a').digest('hex');
const SHA_B = crypto.createHash('sha256').update('synthetic-frame-b').digest('hex');

const TEST_CATALOG = {
  colors: {
    '0': { name: 'Black', hex: '#1B2A34' },
    '1': { name: 'Blue', hex: '#1E5AA8' },
    '4': { name: 'Red', hex: '#B40000' },
    '14': { name: 'Yellow', hex: '#FAC80A' },
    '15': { name: 'White', hex: '#F4F4F4' },
    '36': { name: 'Trans Red', hex: '#C91A09', alpha: 0.5 },
    '47': { name: 'Trans Clear', hex: '#FCFCFC', alpha: 0.35 },
  },
};

function makeModel(parts) {
  return {
    meta: { name: 'synthetic-test-model' },
    parts: parts.map((p) => ({
      id: p.id,
      part: p.part ?? '3001',
      color: p.color,
      at: p.at ?? [0, 0, 0],
      rot: p.rot ?? 0,
      up: p.up ?? '+y',
    })),
  };
}

function makeScene(w, h, {
  photoId = 'view_front',
  kind = 'exterior',
  sha256 = SHA_A,
  az = 15,
  el = 20,
  roll = 0,
  degraded = false,
  bgRgb = [220, 220, 220],
  status = 'registered',
  iou = 0.92,
  ids = [],
} = {}) {
  const rgba = new Uint8Array(w * h * 4);
  const mask = new Uint8Array(w * h);
  const owners = new Int32Array(w * h).fill(-1);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = bgRgb[0];
    rgba[i * 4 + 1] = bgRgb[1];
    rgba[i * 4 + 2] = bgRgb[2];
    rgba[i * 4 + 3] = 255;
  }
  const frame = {
    photoId,
    kind,
    sha256,
    az,
    el,
    roll,
    rollLocked: true,
    w,
    h,
    rgba,
    mask,
    maskSource: 'synthetic-test',
    degraded,
  };
  const registration = {
    photoId,
    sha256,
    kind,
    w,
    h,
    status,
    reasons: [],
    pose: { az, el, roll },
    iou,
    initialIoU: iou,
    transform: status === 'registered' ? { scale: 1, dx: 0, dy: 0, roll } : null,
    owners,
    ids: [...ids],
  };
  return { frame, registration };
}

function paintRect(frame, registration, x0, y0, rw, rh, {
  owner = undefined,
  fg = undefined,
  rgb = undefined,
  alpha = 255,
} = {}) {
  const { w, h, rgba, mask } = frame;
  const { owners } = registration;
  for (let y = y0; y < y0 + rh; y++) {
    if (y < 0 || y >= h) continue;
    for (let x = x0; x < x0 + rw; x++) {
      if (x < 0 || x >= w) continue;
      const idx = y * w + x;
      if (owner !== undefined) owners[idx] = owner;
      if (fg !== undefined) mask[idx] = fg;
      if (rgb !== undefined) {
        const p = idx * 4;
        rgba[p] = rgb[0];
        rgba[p + 1] = rgb[1];
        rgba[p + 2] = rgb[2];
        rgba[p + 3] = alpha;
      }
    }
  }
}

function assertNoDenseBuffers(value, pathLabel = 'root') {
  assert.ok(!ArrayBuffer.isView(value), `${pathLabel} must not contain TypedArray/Buffer`);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoDenseBuffers(value[i], `${pathLabel}[${i}]`);
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoDenseBuffers(v, `${pathLabel}.${k}`);
  }
}

function assertValidNormalizedRect(rect, label) {
  assert.ok(Array.isArray(rect) && rect.length === 4, `${label} must be 4-element array`);
  const [x, y, w, h] = rect;
  for (const v of rect) assert.ok(typeof v === 'number' && Number.isFinite(v), `${label} entries must be finite`);
  assert.ok(x >= 0 && x <= 1, `${label}.x in [0,1]`);
  assert.ok(y >= 0 && y <= 1, `${label}.y in [0,1]`);
  assert.ok(w > 0 && w <= 1, `${label}.w in (0,1]`);
  assert.ok(h > 0 && h <= 1, `${label}.h in (0,1]`);
  assert.ok(x + w <= 1 + 1e-6, `${label}.x+w <= 1`);
  assert.ok(y + h <= 1 + 1e-6, `${label}.y+h <= 1`);
}

function assertSampleStrictlyOwned(frame, registration, ownerIdx, sampleRectNorm) {
  const { w, h, mask } = frame;
  const { owners } = registration;
  const [sx, sy, sw, sh] = sampleRectNorm;
  const x0 = Math.round(sx * w);
  const y0 = Math.round(sy * h);
  const x1 = Math.round((sx + sw) * w);
  const y1 = Math.round((sy + sh) * h);
  assert.ok(x1 > x0 && y1 > y0, 'sampleRectNorm must cover >= 1x1 pixel');
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = y * w + x;
      assert.equal(owners[idx], ownerIdx, `pixel (${x},${y}) in sampleRectNorm must be uniquely owned by ${ownerIdx}`);
      assert.equal(mask[idx], 1, `pixel (${x},${y}) in sampleRectNorm must be inside foreground mask`);
    }
  }
}

test('asymmetric rectangles, normalized coordinates, uniform match & compact non-buffer output', () => {
  const w = 160;
  const h = 80;
  const model = makeModel([
    { id: 'p_red', color: 4 },
    { id: 'p_blue', color: 1 },
    { id: 'p_white', color: 15 },
    { id: 'p_black', color: 0 },
  ]);
  const { frame, registration } = makeScene(w, h, {
    ids: ['p_red', 'p_blue', 'p_white', 'p_black'],
    az: 35,
    el: 25,
    roll: -12,
  });

  // Wide horizontal red bar (40x12) at (10, 8)
  paintRect(frame, registration, 10, 8, 40, 12, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  // Tall vertical blue column (10x44) at (70, 20)
  paintRect(frame, registration, 70, 20, 10, 44, { owner: 1, fg: 1, rgb: [30, 90, 168] });
  // White block (16x16) at (100, 10)
  paintRect(frame, registration, 100, 10, 16, 16, { owner: 2, fg: 1, rgb: [244, 244, 244] });
  // Black block (16x16) at (124, 40)
  paintRect(frame, registration, 124, 40, 16, 16, { owner: 3, fg: 1, rgb: [27, 42, 52] });

  const res = locateVisibleParts(model, TEST_CATALOG, frame, registration);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assertNoDenseBuffers(res);
  assert.equal(res.observations.length, 4);

  const byId = new Map(res.observations.map((o) => [o.partId, o]));
  const red = byId.get('p_red');
  assert.deepEqual(red.rectNorm, [10 / 160, 8 / 80, 40 / 160, 12 / 80]);
  assert.equal(red.ownerPixels, 480);
  assert.equal(red.coverage, 1);
  assert.equal(red.colorVerdict, 'consistent');
  assert.equal(red.observedHex, '#B40000');
  assert.ok(red.deltaE <= 0.1);
  assert.equal(red.identityAccepted, false);
  assert.deepEqual(red.pose, { az: 35, el: 25, roll: -12 });
  assertValidNormalizedRect(red.rectNorm, 'red.rectNorm');
  assertValidNormalizedRect(red.sampleRectNorm, 'red.sampleRectNorm');
  assertSampleStrictlyOwned(frame, registration, 0, red.sampleRectNorm);

  const blue = byId.get('p_blue');
  assert.deepEqual(blue.rectNorm, [70 / 160, 20 / 80, 10 / 160, 44 / 80]);
  assert.equal(blue.ownerPixels, 440);
  assert.equal(blue.colorVerdict, 'consistent');
  assert.equal(blue.observedHex, '#1E5AA8');
  assertSampleStrictlyOwned(frame, registration, 1, blue.sampleRectNorm);

  assert.equal(byId.get('p_white').colorVerdict, 'consistent');
  assert.equal(byId.get('p_black').colorVerdict, 'consistent');
});

test('holes, ties (-2), occlusion & silhouette boundary uncertainty do not leak into sampleRectNorm or colors', () => {
  const w = 96;
  const h = 96;
  const model = makeModel([
    { id: 'p_base', color: 4 },     // Red
    { id: 'p_occluder', color: 1 }, // Blue
    { id: 'p_tied_only', color: 14 },
    { id: 'p_hidden', color: 0 },
  ]);
  const { frame, registration } = makeScene(w, h, {
    ids: ['p_base', 'p_occluder', 'p_tied_only', 'p_hidden'],
  });

  // Base red block 32x32 at (16, 16)
  paintRect(frame, registration, 16, 16, 32, 32, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  // Silhouette boundary uncertainty: 1-px outer rim painted green/white bleed inside mask=1
  paintRect(frame, registration, 16, 16, 32, 1, { rgb: [245, 245, 245] });
  paintRect(frame, registration, 16, 47, 32, 1, { rgb: [245, 245, 245] });
  paintRect(frame, registration, 16, 16, 1, 32, { rgb: [0, 200, 0] });
  paintRect(frame, registration, 47, 16, 1, 32, { rgb: [0, 200, 0] });

  // Central hole (mask=0, owner=-1) and ties (-2) + bright yellow/blue occlusion right in middle of p_base
  paintRect(frame, registration, 28, 28, 8, 4, { owner: -1, fg: 0, rgb: [250, 200, 10] }); // hole
  paintRect(frame, registration, 28, 32, 8, 4, { owner: -2, fg: 1, rgb: [30, 90, 168] });  // tie band
  paintRect(frame, registration, 60, 20, 12, 12, { owner: 1, fg: 1, rgb: [30, 90, 168] }); // occluder/neighbor

  // p_tied_only has only -2 pixels -> must never be scored
  paintRect(frame, registration, 60, 50, 10, 10, { owner: -2, fg: 1, rgb: [250, 200, 10] });
  // p_hidden has 0 pixels -> must never be scored

  const res = locateVisibleParts(model, TEST_CATALOG, frame, registration);
  assert.equal(res.ok, true);
  assert.deepEqual(res.observations.map((o) => o.partId), ['p_base', 'p_occluder']);

  const baseObs = res.observations[0];
  assert.equal(baseObs.colorVerdict, 'consistent');
  assert.equal(baseObs.observedHex, '#B40000');
  assert.ok(baseObs.sampleRectNorm !== null);
  assertSampleStrictlyOwned(frame, registration, 0, baseObs.sampleRectNorm);

  // Confirm sampleRectNorm pixels are strictly outside the central hole/tie band
  const [sx, sy, sw, sh] = baseObs.sampleRectNorm;
  const x0 = Math.round(sx * w);
  const y0 = Math.round(sy * h);
  const x1 = Math.round((sx + sw) * w);
  const y1 = Math.round((sy + sh) * h);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      assert.ok(!(x >= 28 && x < 36 && y >= 28 && y < 36), 'sampleRectNorm must avoid central hole/tie');
    }
  }
});

test('excluded background shrinks rectNorm & coverage; tiny strips preserve marker with nonscorable color', () => {
  const w = 80;
  const h = 80;
  const model = makeModel([
    { id: 'p_partial_bg', color: 4 },
    { id: 'p_strip_2px', color: 1 },
    { id: 'p_strip_3px', color: 14 },
    { id: 'p_tiny_2px', color: 4 },
    { id: 'p_all_bg', color: 4 },
  ]);
  const { frame, registration } = makeScene(w, h, {
    ids: ['p_partial_bg', 'p_strip_2px', 'p_strip_3px', 'p_tiny_2px', 'p_all_bg'],
  });

  // p_partial_bg: 20x20 projected, but left half (10x20) is mask=0 background with green bg pixels
  paintRect(frame, registration, 10, 10, 10, 20, { owner: 0, fg: 0, rgb: [0, 200, 0] });
  paintRect(frame, registration, 20, 10, 10, 20, { owner: 0, fg: 1, rgb: [180, 0, 0] });

  // p_strip_2px: 2x24 tiny strip -> 48 foreground owner pixels, zero eroded interior
  paintRect(frame, registration, 40, 10, 2, 24, { owner: 1, fg: 1, rgb: [30, 90, 168] });

  // p_strip_3px: 3x20 strip -> 60 foreground owner pixels, eroded core is only 1px wide (< 2x2)
  paintRect(frame, registration, 48, 10, 3, 20, { owner: 2, fg: 1, rgb: [250, 200, 10] });

  // p_tiny_2px: only 2 foreground pixels -> skipped (< MIN_OWNER_PIXELS)
  paintRect(frame, registration, 60, 10, 2, 1, { owner: 3, fg: 1, rgb: [180, 0, 0] });

  // p_all_bg: 10x10 projected, 0 foreground pixels -> skipped
  paintRect(frame, registration, 60, 30, 10, 10, { owner: 4, fg: 0, rgb: [220, 220, 220] });

  const res = locateVisibleParts(model, TEST_CATALOG, frame, registration);
  assert.equal(res.ok, true);
  assert.deepEqual(res.observations.map((o) => o.partId), ['p_partial_bg', 'p_strip_2px', 'p_strip_3px']);

  const partial = res.observations[0];
  assert.deepEqual(partial.rectNorm, [20 / w, 10 / h, 10 / w, 20 / h]);
  assert.equal(partial.ownerPixels, 200);
  assert.equal(partial.coverage, 0.5);
  assert.equal(partial.colorVerdict, 'consistent');
  assert.equal(partial.observedHex, '#B40000');

  const strip2 = res.observations[1];
  assert.deepEqual(strip2.rectNorm, [40 / w, 10 / h, 2 / w, 24 / h]);
  assert.equal(strip2.ownerPixels, 48);
  assert.equal(strip2.sampleRectNorm, null);
  assert.equal(strip2.samplePixels, 0);
  assert.equal(strip2.colorVerdict, 'unknown');
  assert.equal(strip2.observedHex, null);
  assert.equal(strip2.deltaE, null);
  assert.ok(strip2.reasons.includes('edge-only-sample'));
  assert.equal(strip2.identityAccepted, false);

  const strip3 = res.observations[2];
  assert.equal(strip3.ownerPixels, 60);
  assert.equal(strip3.sampleRectNorm, null);
  assert.equal(strip3.samplePixels, 0);
  assert.equal(strip3.colorVerdict, 'unknown');
  assert.ok(strip3.reasons.includes('insufficient-sample-pixels'));
});

test('planted red/blue mismatch and color independence from localization', () => {
  const w = 64;
  const h = 64;
  const model = makeModel([
    { id: 'p_expect_red', color: 4 },
    { id: 'p_expect_blue', color: 1 },
  ]);

  // First run: true colors
  const s1 = makeScene(w, h, { ids: ['p_expect_red', 'p_expect_blue'] });
  paintRect(s1.frame, s1.registration, 8, 8, 20, 20, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  paintRect(s1.frame, s1.registration, 34, 8, 20, 20, { owner: 1, fg: 1, rgb: [30, 90, 168] });
  const r1 = locateVisibleParts(model, TEST_CATALOG, s1.frame, s1.registration);

  // Second run: swapped colors (planted red/blue mismatch), identical owners & mask
  const s2 = makeScene(w, h, { ids: ['p_expect_red', 'p_expect_blue'] });
  paintRect(s2.frame, s2.registration, 8, 8, 20, 20, { owner: 0, fg: 1, rgb: [30, 90, 168] });
  paintRect(s2.frame, s2.registration, 34, 8, 20, 20, { owner: 1, fg: 1, rgb: [180, 0, 0] });
  const r2 = locateVisibleParts(model, TEST_CATALOG, s2.frame, s2.registration);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(r2.observations[i].rectNorm, r1.observations[i].rectNorm);
    assert.deepEqual(r2.observations[i].sampleRectNorm, r1.observations[i].sampleRectNorm);
    assert.equal(r2.observations[i].ownerPixels, r1.observations[i].ownerPixels);
    assert.equal(r2.observations[i].samplePixels, r1.observations[i].samplePixels);
    assert.equal(r2.observations[i].coverage, r1.observations[i].coverage);
  }

  assert.equal(r2.observations[0].colorVerdict, 'mismatch');
  assert.equal(r2.observations[0].observedHex, '#1E5AA8');
  assert.ok(r2.observations[0].deltaE > 30);
  assert.ok(r2.observations[0].reasons.includes('color-mismatch'));

  assert.equal(r2.observations[1].colorVerdict, 'mismatch');
  assert.equal(r2.observations[1].observedHex, '#B40000');
  assert.ok(r2.observations[1].deltaE > 30);
});

test('abstains from confident colors on transparent surfaces, deep shadows, highlight glare & mixed patches', () => {
  const w = 128;
  const h = 64;
  const model = makeModel([
    { id: 'p_trans', color: 36 },  // Trans Red (alpha: 0.5)
    { id: 'p_glare', color: 4 },   // Red blown out by glare
    { id: 'p_shadow', color: 4 },  // Red crushed in deep shadow
    { id: 'p_mixed', color: 4 },   // 50/50 Red + Blue split
    { id: 'p_glint_ok', color: 4 }, // Red with < 20% minor glint -> still consistent
  ]);
  const { frame, registration } = makeScene(w, h, {
    ids: ['p_trans', 'p_glare', 'p_shadow', 'p_mixed', 'p_glint_ok'],
  });

  paintRect(frame, registration, 4, 4, 18, 18, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  paintRect(frame, registration, 28, 4, 18, 18, { owner: 1, fg: 1, rgb: [255, 255, 255] });
  paintRect(frame, registration, 52, 4, 18, 18, { owner: 2, fg: 1, rgb: [20, 20, 20] });
  // 50/50 mixed red/blue patch
  paintRect(frame, registration, 76, 4, 9, 18, { owner: 3, fg: 1, rgb: [180, 0, 0] });
  paintRect(frame, registration, 85, 4, 9, 18, { owner: 3, fg: 1, rgb: [30, 90, 168] });
  // Red patch with small 3x3 specular glint inside a 14x14 interior (< 10% pixels)
  paintRect(frame, registration, 100, 4, 18, 18, { owner: 4, fg: 1, rgb: [180, 0, 0] });
  paintRect(frame, registration, 106, 10, 3, 3, { rgb: [255, 255, 255] });

  const res = locateVisibleParts(model, TEST_CATALOG, frame, registration);
  assert.equal(res.ok, true);
  const byId = new Map(res.observations.map((o) => [o.partId, o]));

  assert.equal(byId.get('p_trans').colorVerdict, 'unknown');
  assert.equal(byId.get('p_trans').observedHex, null);
  assert.ok(byId.get('p_trans').reasons.includes('transparent-surface'));

  assert.equal(byId.get('p_glare').colorVerdict, 'unknown');
  assert.equal(byId.get('p_glare').observedHex, null);
  assert.ok(byId.get('p_glare').reasons.includes('highlight-glare'));

  assert.equal(byId.get('p_shadow').colorVerdict, 'unknown');
  assert.equal(byId.get('p_shadow').observedHex, null);
  assert.ok(byId.get('p_shadow').reasons.includes('deep-shadow'));

  assert.equal(byId.get('p_mixed').colorVerdict, 'unknown');
  assert.equal(byId.get('p_mixed').observedHex, null);
  assert.ok(byId.get('p_mixed').reasons.includes('mixed-sample'));

  assert.equal(byId.get('p_glint_ok').colorVerdict, 'consistent');
  assert.equal(byId.get('p_glint_ok').observedHex, '#B40000');
});

test('skips untrusted views (uncertain registration, degraded frame, empty mask) and rejects non-whole kinds', () => {
  const w = 48;
  const h = 48;
  const model = makeModel([{ id: 'p1', color: 4 }]);

  // Uncertain registration
  const sUnc = makeScene(w, h, { status: 'uncertain', iou: 0.25, ids: ['p1'] });
  paintRect(sUnc.frame, sUnc.registration, 8, 8, 16, 16, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  const rUnc = locateVisibleParts(model, TEST_CATALOG, sUnc.frame, sUnc.registration);
  assert.equal(rUnc.ok, true);
  assert.deepEqual(rUnc.observations, []);
  assert.ok(rUnc.warnings.some((x) => x.code === 'uncertain-registration-skipped'));

  // Degraded frame
  const sDeg = makeScene(w, h, { degraded: true, ids: ['p1'] });
  paintRect(sDeg.frame, sDeg.registration, 8, 8, 16, 16, { owner: 0, fg: 1, rgb: [180, 0, 0] });
  const rDeg = locateVisibleParts(model, TEST_CATALOG, sDeg.frame, sDeg.registration);
  assert.equal(rDeg.ok, true);
  assert.deepEqual(rDeg.observations, []);
  assert.ok(rDeg.warnings.some((x) => x.code === 'degraded-frame-skipped'));

  // Empty foreground mask
  const sEmpty = makeScene(w, h, { ids: ['p1'] });
  const rEmpty = locateVisibleParts(model, TEST_CATALOG, sEmpty.frame, sEmpty.registration);
  assert.equal(rEmpty.ok, true);
  assert.deepEqual(rEmpty.observations, []);
  assert.ok(rEmpty.warnings.some((x) => x.code === 'empty-foreground-mask'));

  // Local detail photo kind must be rejected
  const sDetail = makeScene(w, h, { kind: 'detail', ids: ['p1'] });
  const rDetail = locateVisibleParts(model, TEST_CATALOG, sDetail.frame, sDetail.registration);
  assert.equal(rDetail.ok, false);
  assert.ok(rDetail.errors.some((e) => e.code === 'unsupported-photo-kind'));
});

test('rejects malformed frames, id/hash binding mismatches, invalid indices, duplicates and unknown IDs', () => {
  const w = 32;
  const h = 32;
  const model = makeModel([{ id: 'p1', color: 4 }]);

  // 1. photoId mismatch
  const s1 = makeScene(w, h, { ids: ['p1'] });
  s1.registration.photoId = 'other_view';
  let r = locateVisibleParts(model, TEST_CATALOG, s1.frame, s1.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'photo-id-mismatch'));

  // 2. sha256 mismatch
  const s2 = makeScene(w, h, { ids: ['p1'] });
  s2.registration.sha256 = SHA_B;
  r = locateVisibleParts(model, TEST_CATALOG, s2.frame, s2.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'photo-sha256-mismatch'));

  // 3. Invalid sha256 format (uppercase)
  const s3 = makeScene(w, h, { sha256: SHA_A.toUpperCase(), ids: ['p1'] });
  r = locateVisibleParts(model, TEST_CATALOG, s3.frame, s3.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'invalid-sha256'));

  // 4. Wrong rgba / mask / owners types or sizes
  const s4 = makeScene(w, h, { ids: ['p1'] });
  s4.frame.rgba = new Uint8Array(10);
  r = locateVisibleParts(model, TEST_CATALOG, s4.frame, s4.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'invalid-frame-rgba'));

  const s5 = makeScene(w, h, { ids: ['p1'] });
  s5.frame.mask[0] = 2;
  r = locateVisibleParts(model, TEST_CATALOG, s5.frame, s5.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'invalid-mask-values'));

  const s6 = makeScene(w, h, { ids: ['p1'] });
  s6.registration.owners = Array.from(s6.registration.owners);
  r = locateVisibleParts(model, TEST_CATALOG, s6.frame, s6.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'invalid-owners'));

  // 5. Out-of-range owner index
  const s7 = makeScene(w, h, { ids: ['p1'] });
  s7.registration.owners[5] = 3;
  r = locateVisibleParts(model, TEST_CATALOG, s7.frame, s7.registration);
  assert.equal(r.ok, false);
  assert.deepEqual(r.observations, []);
  assert.ok(r.errors.some((e) => e.code === 'invalid-owner-index'));

  const s8 = makeScene(w, h, { ids: ['p1'] });
  s8.registration.owners[5] = -3;
  r = locateVisibleParts(model, TEST_CATALOG, s8.frame, s8.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'invalid-owner-index'));

  // 6. Duplicate registration IDs & unknown IDs
  const s9 = makeScene(w, h, { ids: ['p1', 'p1'] });
  r = locateVisibleParts(model, TEST_CATALOG, s9.frame, s9.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'duplicate-registration-id'));

  const s10 = makeScene(w, h, { ids: ['p1', 'ghost_part'] });
  r = locateVisibleParts(model, TEST_CATALOG, s10.frame, s10.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'unknown-part-id'));

  // 7. Duplicate model part IDs
  const dupModel = makeModel([{ id: 'p1', color: 4 }, { id: 'p1', color: 1 }]);
  const s11 = makeScene(w, h, { ids: ['p1'] });
  r = locateVisibleParts(dupModel, TEST_CATALOG, s11.frame, s11.registration);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === 'duplicate-part-id'));
});

test('deterministic output and zero mutation of model, catalog, frame and registration', () => {
  const w = 64;
  const h = 48;
  const model = makeModel([{ id: 'p1', color: 4 }, { id: 'p2', color: 1 }]);
  const { frame, registration } = makeScene(w, h, { ids: ['p2', 'p1'] });
  paintRect(frame, registration, 6, 6, 16, 16, { owner: 1, fg: 1, rgb: [180, 0, 0] });
  paintRect(frame, registration, 30, 10, 16, 16, { owner: 0, fg: 1, rgb: [30, 90, 168] });

  const modelSnap = JSON.stringify(model);
  const catalogSnap = JSON.stringify(TEST_CATALOG);
  const rgbaSnap = Buffer.from(frame.rgba);
  const maskSnap = Buffer.from(frame.mask);
  const ownersSnap = new Int32Array(registration.owners);
  const idsSnap = [...registration.ids];

  const r1 = locateVisibleParts(model, TEST_CATALOG, frame, registration);
  const r2 = locateVisibleParts(model, TEST_CATALOG, frame, registration);

  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.observations.map((o) => o.partId), ['p1', 'p2']);
  assert.equal(JSON.stringify(model), modelSnap);
  assert.equal(JSON.stringify(TEST_CATALOG), catalogSnap);
  assert.equal(Buffer.compare(Buffer.from(frame.rgba), rgbaSnap), 0);
  assert.equal(Buffer.compare(Buffer.from(frame.mask), maskSnap), 0);
  assert.deepEqual(registration.owners, ownersSnap);
  assert.deepEqual(registration.ids, idsSnap);
});

test('split islands by occluder, default catalog fallback, shading tolerance, ambiguous gray & transparent RGBA', () => {
  const w = 96;
  const h = 64;
  const model = makeModel([
    { id: 'p_split_red', color: 4 },   // Split by p_mid, mildly shaded Red
    { id: 'p_mid_blue', color: 1 },    // Occluding bridge in middle
    { id: 'p_ambig_gray', color: 71 }, // Light Bluish Grey with ambiguous mid-gray pixels
    { id: 'p_alpha_zero', color: 14 }, // Transparent RGBA alpha=0 inside sample
  ]);
  const { frame, registration } = makeScene(w, h, {
    ids: ['p_split_red', 'p_mid_blue', 'p_ambig_gray', 'p_alpha_zero'],
  });
  delete frame.roll; // contract: zero if absent

  // Split p_split_red into left 8x12 and right 8x12 islands separated by 6x12 p_mid_blue
  paintRect(frame, registration, 8, 8, 8, 12, { owner: 0, fg: 1, rgb: [160, 4, 4] });
  paintRect(frame, registration, 16, 8, 6, 12, { owner: 1, fg: 1, rgb: [30, 90, 168] });
  paintRect(frame, registration, 22, 8, 8, 12, { owner: 0, fg: 1, rgb: [160, 4, 4] });

  // Ambiguous mid-gray halfway between LBG #969696 (150,150,150) and DBG #646464 (100,100,100)
  paintRect(frame, registration, 40, 8, 14, 14, { owner: 2, fg: 1, rgb: [125, 125, 125] });

  // Transparent RGBA pixels (alpha = 0)
  paintRect(frame, registration, 64, 8, 14, 14, { owner: 3, fg: 1, rgb: [250, 200, 10], alpha: 0 });

  // Pass null catalog to exercise catalog/colors.json fallback
  const res = locateVisibleParts(model, null, frame, registration);
  assert.equal(res.ok, true);
  const byId = new Map(res.observations.map((o) => [o.partId, o]));

  const splitObs = byId.get('p_split_red');
  assert.equal(Math.round(splitObs.rectNorm[0] * w), 8);
  assert.equal(Math.round(splitObs.rectNorm[1] * h), 8);
  assert.equal(Math.round(splitObs.rectNorm[2] * w), 22);
  assert.equal(Math.round(splitObs.rectNorm[3] * h), 12);
  assert.equal(splitObs.ownerPixels, 192);
  assert.equal(splitObs.colorVerdict, 'consistent');
  assertSampleStrictlyOwned(frame, registration, 0, splitObs.sampleRectNorm);

  const grayObs = byId.get('p_ambig_gray');
  assert.equal(grayObs.colorVerdict, 'unknown');
  assert.ok(
    grayObs.reasons.includes('ambiguous-color-match') || grayObs.reasons.includes('borderline-color-distance'),
    `expected ambiguity reason, got ${JSON.stringify(grayObs.reasons)}`,
  );

  const alphaObs = byId.get('p_alpha_zero');
  assert.equal(alphaObs.colorVerdict, 'unknown');
  assert.ok(alphaObs.reasons.includes('transparent-rgba-sample'));

  // Empty catalog.colors -> catalog-color-unavailable
  const resEmptyCat = locateVisibleParts(model, { colors: {} }, frame, registration);
  assert.equal(resEmptyCat.ok, true);
  assert.equal(resEmptyCat.observations[0].colorVerdict, 'unknown');
  assert.ok(resEmptyCat.observations[0].reasons.includes('catalog-color-unavailable'));
});
