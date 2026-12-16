/**
 * Phase 36 Task B unit tests: `compareCorrectionEvidence` + fixed-frame baseline rasterization.
 *
 * All fixtures are self-contained in memory (zero external files, zero `out/`, zero LDraw mirror).
 * Verifies exact Phase 35 baseline owner reproduction (including `-2` ties, non-square frames,
 * non-zero roll, and angled subassemblies/hinges), fixed-frame bystander invariance when candidate
 * geometry changes model bounding box, full-support off-canvas clipping guards, unique attribution
 * and anti-hiding, 1-px boundary uncertainty filtering, view-independence deduplication (SHA-256,
 * az wrap, roll-only, pole collapse, vs independent az 0/180), single-view regression veto,
 * provenance & malformed-trial rejection, color blindness, zero input mutation, and determinism.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  compareCorrectionEvidence,
  CORRECTION_EVIDENCE_FORMAT,
  CORRECTION_EVIDENCE_VERSION,
  CORRECTION_EVIDENCE_THRESHOLDS,
  CORRECTION_EVIDENCE_LIMITATIONS,
} from '../src/core/repair/correction-evidence.js';
import {
  registerViews,
  REGISTER_PAD,
  buildWarpTransformStep,
} from '../src/core/photos/register-views.js';
import {
  projectVisibleOwners,
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';

/* ───────────────────────── Self-contained catalog & helpers ───────────────────────── */

const CATALOG = {
  colors: {
    '1': { hex: '#0055BF' },
    '2': { hex: '#237841' },
    '4': { hex: '#C91A09' },
    '14': { hex: '#F2CD37' },
    '15': { hex: '#FFFFFF' },
    '71': { hex: '#A0A5A9' },
  },
  parts: {
    base6x6: { size: [6, 6], h: 3, kind: 'brick' },
    base8x6: { size: [8, 6], h: 3, kind: 'brick' },
    wall6x1h6: { size: [6, 1], h: 6, kind: 'brick' },
    pillar2x2h6: { size: [2, 2], h: 6, kind: 'brick' },
    b1x1: { size: [1, 1], h: 3, kind: 'brick' },
    b1x2: { size: [1, 2], h: 3, kind: 'brick' },
    b1x4: { size: [1, 4], h: 3, kind: 'brick' },
    b2x2: { size: [2, 2], h: 3, kind: 'brick' },
    b2x4: { size: [2, 4], h: 3, kind: 'brick' },
    b2x4_alt: { size: [2, 4], h: 3, kind: 'brick' },
    b2x4_tiny: { size: [2, 4], h: 3.25, kind: 'brick' },
    p2x4: { size: [2, 4], h: 1, kind: 'plate' },
    b3x1h6: { size: [3, 1], h: 6, kind: 'brick' },
    ghost: { size: [1, 1], h: 1, kind: 'brick', occupies: false },
  },
};

function sha64(tag) {
  return createHash('sha256').update(String(tag)).digest('hex');
}

function warpMask(srcMask, w, h, transform) {
  const out = new Uint8Array(w * h);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h && srcMask[sy * w + sx]) {
        out[row + x] = 1;
      }
      sxF += ux;
      syF += uy;
    }
  }
  return out;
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
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        out[row + x] = srcOwners[sy * w + sx];
      }
      sxF += ux;
      syF += uy;
    }
  }
  return out;
}

/**
 * Render a ground-truth photo mask from `truthModel` under the EXACT same fixed baseline
 * camera computed from `baselineModel` and warped with `transform`.
 * This simulates a real photo whose camera is aligned to the baseline model's fixed body
 * while a single brick in `truthModel` differs from `baselineModel`.
 */
function makeContextPair({
  baselineModel,
  truthModel,
  photoId,
  sha256 = sha64(photoId),
  kind = 'exterior',
  az = 0,
  el = 0,
  roll = 0,
  rollLocked = true,
  w = 128,
  h = 128,
  transform = { scale: 0.85, dx: 9.6, dy: 9.6, roll },
  degraded = false,
  status = 'registered',
  rgbaFill = null,
}) {
  const baselineFrame = createBaselineProjectionFrame(baselineModel, CATALOG, {
    az, el, w, h, pad: REGISTER_PAD,
  });
  const baseRaster = projectVisibleOwnersWithFrame(baselineModel, CATALOG, baselineFrame, { allowExpand: false });
  const truthRaster = projectVisibleOwnersWithFrame(truthModel, CATALOG, baselineFrame, { allowExpand: true });

  // Warp truth raster (possibly expanded) into photo space using exact transform
  const photoMask = new Uint8Array(w * h);
  const { ux, vx, uy, vy, sxBase, syBase } = buildWarpTransformStep(w, h, transform);
  for (let y = 0; y < h; y++) {
    let sxF = sxBase + y * vx;
    let syF = syBase + y * vy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(sxF);
      const sy = Math.floor(syF);
      const lx = sx - truthRaster.offX;
      const ly = sy - truthRaster.offY;
      if (lx >= 0 && lx < truthRaster.rw && ly >= 0 && ly < truthRaster.rh && truthRaster.mask[ly * truthRaster.rw + lx]) {
        photoMask[row + x] = 1;
      }
      sxF += ux;
      syF += uy;
    }
  }

  const baseOwnersWarped = warpOwners(baseRaster.owners, w, h, transform);
  const rgba = new Uint8Array(w * h * 4);
  if (rgbaFill) {
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = rgbaFill[0];
      rgba[i * 4 + 1] = rgbaFill[1];
      rgba[i * 4 + 2] = rgbaFill[2];
      rgba[i * 4 + 3] = 255;
    }
  }

  const frame = {
    photoId,
    kind,
    sha256,
    az,
    el,
    roll,
    rollLocked,
    w,
    h,
    rgba,
    mask: photoMask,
    degraded,
  };
  const registration = status === 'registered'
    ? {
        photoId,
        sha256,
        kind,
        w,
        h,
        status: 'registered',
        reasons: [],
        pose: { az, el, roll: transform.roll },
        iou: 0.85,
        initialIoU: 0.85,
        transform: { ...transform },
        owners: baseOwnersWarped,
        ids: baseRaster.ids.slice(),
      }
    : {
        photoId,
        sha256,
        kind,
        w,
        h,
        status: 'uncertain',
        reasons: ['poor-silhouette-fit'],
        pose: { az, el, roll },
        iou: 0.3,
        initialIoU: 0.3,
        transform: null,
        owners: new Int32Array(w * h).fill(-1),
        ids: [],
      };
  return { frame, registration };
}

function makeTrial(trialId, partId, kind, before, after, extra = {}) {
  return {
    trialId,
    partId,
    kind,
    before,
    after,
    status: 'feasible',
    reasons: ['synthetic-feasible'],
    identityAccepted: false,
    ...extra,
  };
}

function assertLossConsistency(comp) {
  assert.equal(comp.identityAccepted, false);
  assert.equal(
    Math.round((comp.beforeError - comp.afterError) * 100),
    Math.round(comp.netPixels * 100),
    `trial ${comp.trialId}: beforeError - afterError must equal netPixels`,
  );
  for (const v of comp.views) {
    if (v.verdict !== 'unusable' || v.clipped) {
      assert.equal(v.beforeError - v.afterError, v.gainedPixels - v.lostPixels, `view ${v.photoId}: before-after must equal gained-lost`);
      assert.equal(v.netPixels, v.gainedPixels - v.lostPixels, `view ${v.photoId}: netPixels must equal gained-lost`);
      assert.equal(v.changedPixels, v.gainedPixels + v.lostPixels, `view ${v.photoId}: changedPixels must equal gained+lost`);
    }
  }
}

function assertNoDenseBuffersInResult(obj) {
  const stack = [obj];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    assert.ok(!ArrayBuffer.isView(cur), 'returned report must not contain TypedArrays / dense buffers');
    assert.ok(!Buffer.isBuffer(cur), 'returned report must not contain Node Buffers');
    for (const v of Object.values(cur)) stack.push(v);
  }
}

function deepFreezePlain(v) {
  if (!v || typeof v !== 'object' || ArrayBuffer.isView(v) || Object.isFrozen(v)) return v;
  Object.freeze(v);
  for (const key of Object.keys(v)) deepFreezePlain(v[key]);
  return v;
}

/* ───────────────────────── Tests ───────────────────────── */

test('B01 fixed-frame helper reproduces projectVisibleOwners bit-for-bit (incl -2 ties, angled pose, non-square) and keeps bystanders fixed when candidate changes bbox', () => {
  const baseline = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'tieA', part: 'b2x2', color: 4, at: [0, 3, 0], rot: 0 },
      { id: 'tieB', part: 'b2x2', color: 14, at: [0, 3, 0], rot: 0 }, // exact co-planar -2 tie
      { id: 'flap', part: 'b1x4', color: 1, at: [2, 3, 1], rot: 0 },
      { id: 'mover', part: 'b2x2', color: 2, at: [6, 3, 4], rot: 0 },
    ],
    subassemblies: [
      { id: 'wingFlap', parts: ['flap'], pivot: [2, 3, 1], axis: [0, 0, 1], restAngle: 25 },
    ],
  };

  const w = 160, h = 96;
  const view = { az: 25, el: 18, w, h, pad: REGISTER_PAD };
  const ref = projectVisibleOwners(baseline, CATALOG, view);
  const fixedFrame = createBaselineProjectionFrame(baseline, CATALOG, view);
  const repro = projectVisibleOwnersWithFrame(baseline, CATALOG, fixedFrame, { allowExpand: false, targetPartId: 'mover' });

  assert.deepEqual(repro.ids, ref.ids);
  assert.ok(repro.ids.includes('flap'), 'angled subassembly flap must resolve and participate in raster');
  assert.deepEqual(Array.from(repro.owners), Array.from(ref.owners), 'fixed-frame baseline owners must match projectVisibleOwners bit-for-bit');
  assert.deepEqual(Array.from(repro.mask), Array.from(ref.mask), 'fixed-frame baseline mask must match bit-for-bit');
  assert.ok(repro.owners.includes(-2), 'fixture must contain real -2 depth-tie pixels');

  // Move `mover` far outward (+4 studs in X), dramatically enlarging model 3D bounding box.
  const candidate = {
    ...baseline,
    parts: baseline.parts.map((p) => (p.id === 'mover' ? { ...p, at: [10, 3, 4] } : p)),
  };

  // Raw projectVisibleOwners(candidate) auto-recenters & rescales, moving bystanders!
  const rawCand = projectVisibleOwners(candidate, CATALOG, view);
  const fixedCand = projectVisibleOwnersWithFrame(candidate, CATALOG, fixedFrame, { allowExpand: true, targetPartId: 'mover' });
  const moverIdx = repro.ids.indexOf('mover');

  let rawBystanderDiff = 0;
  let fixedBystanderDiff = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const bo = repro.owners[i];
      const fIdx = (y - fixedCand.offY) * fixedCand.rw + (x - fixedCand.offX);
      const fo = fixedCand.owners[fIdx];
      const ro = rawCand.owners[i];
      const touchesMoverFixed = bo === moverIdx || fo === moverIdx || repro.targetTied[i] === 1 || fixedCand.targetTied[fIdx] === 1;
      if (!touchesMoverFixed && bo !== fo) fixedBystanderDiff += 1;
      if (bo !== moverIdx && ro !== moverIdx && repro.targetTied[i] !== 1 && bo !== ro) rawBystanderDiff += 1;
    }
  }
  assert.ok(rawBystanderDiff > 200, `expected raw projectVisibleOwners to spuriously shift bystanders (got ${rawBystanderDiff})`);
  assert.equal(fixedBystanderDiff, 0, 'fixed baseline frame must keep EVERY bystander pixel (including -2 ties and angled flap) 100% invariant');
});

test('B02 planted shifted brick improves across >=2 independent views (real registerViews end-to-end + bbox expansion)', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 },
    { id: 'fin', part: 'b3x1h6', color: 1, at: [2, 3, 0], rot: 0 },
  ];
  // Baseline has `brick` planted 2 studs too far right (+x = 7 instead of true x = 5)
  const baseline = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [7, 3, 4], rot: 0 }],
  };
  const truth = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [5, 3, 4], rot: 0 }],
  };

  // Run REAL Phase 35 registerViews against synthetic truth photos from 3 independent directions
  const viewDefs = [
    { photoId: 'v_front', az: 0, el: 0, kind: 'exterior' },
    { photoId: 'v_right', az: 90, el: 0, kind: 'exterior' },
    { photoId: 'v_back', az: 180, el: 0, kind: 'exterior' },
  ];
  const frames = viewDefs.map((vd) => {
    const bf = createBaselineProjectionFrame(baseline, CATALOG, { az: vd.az, el: vd.el, w: 128, h: 128, pad: REGISTER_PAD });
    const tr = projectVisibleOwnersWithFrame(truth, CATALOG, bf, { allowExpand: true });
    const mask = new Uint8Array(128 * 128);
    for (let y = 0; y < 128; y++) {
      for (let x = 0; x < 128; x++) {
        const lx = x - tr.offX;
        const ly = y - tr.offY;
        if (lx >= 0 && lx < tr.rw && ly >= 0 && ly < tr.rh && tr.mask[ly * tr.rw + lx]) {
          mask[y * 128 + x] = 1;
        }
      }
    }
    return {
      photoId: vd.photoId,
      kind: vd.kind,
      sha256: sha64(vd.photoId),
      az: vd.az,
      el: vd.el,
      roll: 0,
      rollLocked: true,
      w: 128,
      h: 128,
      rgba: new Uint8Array(128 * 128 * 4),
      mask,
      degraded: false,
    };
  });

  const reg = registerViews(baseline, CATALOG, frames);
  assert.equal(reg.ok, true);
  assert.equal(reg.stats.registered, 3, 'all 3 views should register cleanly with Phase 35 registerViews');
  const contexts = frames.map((frame, i) => ({ frame, registration: reg.views[i] }));

  // Trial 1: fix shifted brick back to true position [5, 3, 4] (also shrinks model bbox on +x!)
  // Trial 2: move correct `fin` away from [2, 3, 0] to [4, 3, 0] (must clearly regress!)
  // Trial 3: push already-wrong `brick` off-canvas to [8, 3, 4] (full-support clipping conservation: netPixels === 0, clipped!)
  const trials = [
    makeTrial('t_fix', 'brick', 'move', { part: 'b2x2', at: [7, 3, 4], rot: 0, up: '+y' }, { at: [5, 3, 4] }),
    makeTrial('t_worse', 'fin', 'move', { part: 'b3x1h6', at: [2, 3, 0], rot: 0, up: '+y' }, { at: [4, 3, 0] }),
    makeTrial('t_clip_push', 'brick', 'move', { part: 'b2x2', at: [7, 3, 4], rot: 0, up: '+y' }, { at: [8, 3, 4] }),
  ];

  const res = compareCorrectionEvidence(baseline, CATALOG, contexts, trials);
  assert.equal(res.ok, true);
  assert.equal(res.format, CORRECTION_EVIDENCE_FORMAT);
  assert.equal(res.version, CORRECTION_EVIDENCE_VERSION);
  assert.equal(res.comparisons.length, 3);
  assertNoDenseBuffersInResult(res);

  const [cFix, cWorse, cClip] = res.comparisons;
  assert.equal(cFix.verdict, 'improved');
  assert.ok(cFix.supportViews >= 2, `expected >=2 supporting views, got ${cFix.supportViews}`);
  assert.equal(cFix.regressViews, 0);
  assert.ok(cFix.netPixels > 20, `expected strong positive netPixels, got ${cFix.netPixels}`);
  assert.ok(cFix.reasons.includes('multi-view-geometric-gain'));
  assertLossConsistency(cFix);

  assert.equal(cWorse.verdict, 'regressed');
  assert.ok(cWorse.regressViews >= 1);
  assert.ok(cWorse.netPixels < 0);
  assert.ok(cWorse.reasons.includes('view-regression'));
  assertLossConsistency(cWorse);

  assert.equal(cClip.verdict, 'inconclusive');
  assert.equal(cClip.netPixels, 0, 'full-support off-canvas accounting must conserve loss (no fake clipping gain)');
  assert.ok(cClip.clippedViews >= 2);
  assert.ok(cClip.reasons.includes('clipped-evidence'));
  assertLossConsistency(cClip);
});

test('B03 planted rotated brick and genuine part replacement improve across independent views', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 },
  ];

  // Rotated brick scenario: baseline has b1x4 at rot=0 (spans z=2..6), truth has rot=90 (spans x=4..8)
  const rotBase = {
    parts: [...baseParts, { id: 'bar', part: 'b1x4', color: 14, at: [4, 3, 2], rot: 0 }],
  };
  const rotTruth = {
    parts: [...baseParts, { id: 'bar', part: 'b1x4', color: 14, at: [4, 3, 2], rot: 90 }],
  };
  const rotContexts = [
    makeContextPair({ baselineModel: rotBase, truthModel: rotTruth, photoId: 'r_front', az: 0, el: 0 }),
    makeContextPair({ baselineModel: rotBase, truthModel: rotTruth, photoId: 'r_right', az: 90, el: 0 }),
    makeContextPair({ baselineModel: rotBase, truthModel: rotTruth, photoId: 'r_top', kind: 'top', az: 0, el: 89.9 }),
  ];
  const rotRes = compareCorrectionEvidence(rotBase, CATALOG, rotContexts, [
    makeTrial('t_rot', 'bar', 'rotate', { part: 'b1x4', at: [4, 3, 2], rot: 0, up: '+y' }, { rot: 90 }),
  ]);
  assert.equal(rotRes.ok, true);
  assert.equal(rotRes.comparisons[0].verdict, 'improved');
  assert.equal(rotRes.comparisons[0].supportViews, 2, 'front and right improve; top silhouette stays inside base8x6 footprint');
  assert.equal(rotRes.comparisons[0].views.find((v) => v.photoId === 'r_top').verdict, 'neutral');
  assert.equal(rotRes.comparisons[0].regressViews, 0);
  assertLossConsistency(rotRes.comparisons[0]);

  // Genuine replacement scenario: baseline has b2x2, truth has b2x4 at [4, 3, 1] (stays inside base8x6)
  const repBase = {
    parts: [...baseParts, { id: 'deck', part: 'b2x2', color: 1, at: [4, 3, 1], rot: 0 }],
  };
  const repTruth = {
    parts: [...baseParts, { id: 'deck', part: 'b2x4', color: 1, at: [4, 3, 1], rot: 0 }],
  };
  const repContexts = [
    makeContextPair({ baselineModel: repBase, truthModel: repTruth, photoId: 'p_right', az: 90, el: 0 }),
    makeContextPair({ baselineModel: repBase, truthModel: repTruth, photoId: 'p_left', az: 270, el: 0 }),
    makeContextPair({ baselineModel: repBase, truthModel: repTruth, photoId: 'p_top', kind: 'top', az: 0, el: 89.9 }),
  ];
  const repRes = compareCorrectionEvidence(repBase, CATALOG, repContexts, [
    makeTrial('t_rep', 'deck', 'replace', { part: 'b2x2', at: [4, 3, 1], rot: 0, up: '+y' }, { part: 'b2x4' }),
  ]);
  assert.equal(repRes.ok, true);
  assert.equal(repRes.comparisons[0].verdict, 'improved');
  assert.equal(repRes.comparisons[0].supportViews, 2, 'left and right side views clearly show b2x2 -> b2x4 lengthening; top footprint stays inside base8x6');
  assert.equal(repRes.comparisons[0].views.find((v) => v.photoId === 'p_top').verdict, 'neutral');
  assert.equal(repRes.comparisons[0].regressViews, 0);
  assertLossConsistency(repRes.comparisons[0]);
});

test('B04 unchanged / geometrically equivalent silhouette and color changes never establish improvement', () => {
  const model = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'block', part: 'b2x4', color: 4, at: [4, 3, 1], rot: 0 },
      { id: 'cube', part: 'b2x2', color: 14, at: [0, 3, 0], rot: 0 },
    ],
  };
  const ctxA = [
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'eq1', az: 0, el: 0, rgbaFill: [200, 20, 20] }),
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'eq2', az: 90, el: 0, rgbaFill: [200, 20, 20] }),
  ];
  const ctxB = [
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'eq1', az: 0, el: 0, rgbaFill: [20, 20, 220] }),
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'eq2', az: 90, el: 0, rgbaFill: [20, 20, 220] }),
  ];

  const trials = [
    // Exact no-op
    makeTrial('t_noop', 'block', 'move', { part: 'b2x4', at: [4, 3, 1], rot: 0, up: '+y' }, { at: [4, 3, 1] }),
    // Square brick rotated 90° -> identical silhouette
    makeTrial('t_sym90', 'cube', 'rotate', { part: 'b2x2', at: [0, 3, 0], rot: 0, up: '+y' }, { rot: 90 }),
    // Equivalent catalog part with identical AABB silhouette
    makeTrial('t_equiv_part', 'block', 'replace', { part: 'b2x4', at: [4, 3, 1], rot: 0, up: '+y' }, { part: 'b2x4_alt' }),
  ];

  const resA = compareCorrectionEvidence(model, CATALOG, ctxA, trials);
  const resB = compareCorrectionEvidence(model, CATALOG, ctxB, trials);
  assert.equal(resA.ok, true);
  assert.deepEqual(resA, resB, 'photo RGBA color must have ZERO influence on geometric comparison');

  for (const comp of resA.comparisons) {
    assert.equal(comp.verdict, 'inconclusive');
    assert.equal(comp.supportViews, 0);
    assert.equal(comp.netPixels, 0);
    assert.equal(comp.changedPixels, 0);
    assert.ok(comp.reasons.includes('identical-projection'));
    assertLossConsistency(comp);
  }
});

test('B05 single-view regression veto overrides strong gains in two other independent views', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 },
  ];
  // Baseline has `brick` at [4, 3, 2].
  // True position is [6, 3, 2] (shifted +2 in X, SAME z=2).
  // Trial moves `brick` to [6, 3, 5] — right X (so az=0 front & az=180 back both IMPROVE!),
  // but WRONG Z (so az=90 right side REGRESSES!).
  const baseline = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [4, 3, 2], rot: 0 }],
  };
  const truth = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [6, 3, 2], rot: 0 }],
  };

  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'back', az: 180, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90, el: 0 }),
  ];

  const trials = [
    makeTrial('t_vetoed', 'brick', 'move', { part: 'b2x2', at: [4, 3, 2], rot: 0, up: '+y' }, { at: [6, 3, 5] }),
  ];

  const res = compareCorrectionEvidence(baseline, CATALOG, contexts, trials);
  assert.equal(res.ok, true);
  const comp = res.comparisons[0];
  assert.equal(comp.views.find((v) => v.photoId === 'front').verdict, 'support');
  assert.equal(comp.views.find((v) => v.photoId === 'back').verdict, 'support');
  assert.equal(comp.views.find((v) => v.photoId === 'right').verdict, 'regression');
  assert.equal(comp.supportViews, 2);
  assert.equal(comp.regressViews, 1);
  assert.equal(comp.verdict, 'regressed', 'regression in right view must veto improvement even with 2 supporting views');
  assert.ok(comp.reasons.includes('view-regression'));
  assertLossConsistency(comp);
});

test('B06 hidden/occluded parts, -2 tied parts, and hiding a protruding part behind a wall get NO reward', () => {
  // Part A: fully enclosed behind tall walls in front/back/left/right -> moving it stays occluded
  const boxModel = {
    parts: [
      { id: 'floor', part: 'base6x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'wF', part: 'wall6x1h6', color: 71, at: [0, 3, 5], rot: 0 },
      { id: 'wB', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 0 },
      { id: 'wL', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 90 },
      { id: 'wR', part: 'wall6x1h6', color: 71, at: [5, 3, 0], rot: 90 },
      { id: 'inner', part: 'b1x1', color: 4, at: [2, 3, 2], rot: 0 },
      // Two overlapping tied bricks at [2, 3, 5] co-planar with wF -> -2 tie
      { id: 'tied', part: 'b2x2', color: 14, at: [2, 3, 4], rot: 0 },
      { id: 'tiedMate', part: 'b2x2', color: 2, at: [2, 3, 4], rot: 0 },
    ],
  };

  const occludedCtxs = [
    makeContextPair({ baselineModel: boxModel, truthModel: boxModel, photoId: 'occ_f', az: 0, el: 0 }),
    makeContextPair({ baselineModel: boxModel, truthModel: boxModel, photoId: 'occ_r', az: 90, el: 0 }),
  ];

  const occRes = compareCorrectionEvidence(boxModel, CATALOG, occludedCtxs, [
    makeTrial('t_occ', 'inner', 'move', { part: 'b1x1', at: [2, 3, 2], rot: 0, up: '+y' }, { at: [3, 3, 3] }),
    makeTrial('t_tied', 'tied', 'rotate', { part: 'b2x2', at: [2, 3, 4], rot: 0, up: '+y' }, { rot: 90 }),
  ]);
  assert.equal(occRes.ok, true);
  assert.equal(occRes.comparisons[0].verdict, 'inconclusive');
  assert.ok(occRes.comparisons[0].reasons.includes('occluded-or-tied-only'));
  assert.equal(occRes.comparisons[1].verdict, 'inconclusive');
  assert.equal(occRes.comparisons[1].netPixels, 0);

  // Part B: anti-hiding! A protruding wrong brick sticks out at [6, 3, 2] where photo has background.
  // An adversarial trial tries to "fix" it by stuffing it inside the closed box at [2, 3, 2] where
  // it becomes completely invisible in all exterior views (candUniqueFgPixels === 0).
  const hideBase = {
    parts: [
      { id: 'floor', part: 'base6x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'wF', part: 'wall6x1h6', color: 71, at: [0, 3, 5], rot: 0 },
      { id: 'wB', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 0 },
      { id: 'wL', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 90 },
      { id: 'wR', part: 'wall6x1h6', color: 71, at: [5, 3, 0], rot: 90 },
      { id: 'stray', part: 'b2x2', color: 4, at: [6, 3, 2], rot: 0 },
    ],
  };
  const hideTruth = {
    parts: hideBase.parts.filter((p) => p.id !== 'stray'), // photo doesn't show the stray protrusion
  };
  const hideCtxs = [
    makeContextPair({ baselineModel: hideBase, truthModel: hideTruth, photoId: 'h_f', az: 0, el: 0 }),
    makeContextPair({ baselineModel: hideBase, truthModel: hideTruth, photoId: 'h_b', az: 180, el: 0 }),
  ];

  const hideRes = compareCorrectionEvidence(hideBase, CATALOG, hideCtxs, [
    makeTrial('t_hide', 'stray', 'move', { part: 'b2x2', at: [6, 3, 2], rot: 0, up: '+y' }, { at: [2, 3, 2] }),
  ]);
  assert.equal(hideRes.ok, true);
  const cHide = hideRes.comparisons[0];
  assert.equal(cHide.verdict, 'inconclusive', 'hiding a protruding part inside/behind opaque walls must NOT be rewarded as improved');
  assert.equal(cHide.supportViews, 0);
  assert.ok(cHide.reasons.includes('candidate-hidden'));
  assert.ok(cHide.views.every((v) => v.candUniqueFgPixels === 0 && v.verdict === 'neutral'));
  assertLossConsistency(cHide);
});

test('B07 off-canvas clipping guard prevents hiding parts off-screen while allowing bounded raster expansion inside photo canvas', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 },
  ];
  // Baseline has `stray` sticking out at [8, 3, 2]; photo has NO protrusion there.
  const baseline = {
    parts: [...baseParts, { id: 'stray', part: 'b2x2', color: 14, at: [8, 3, 2], rot: 0 }],
  };
  const truthNoStray = { parts: [...baseParts] };

  // Tightly framed transform (scale=1, dx=0, dy=0) so moving `stray` to x=16 pushes it off-canvas
  const tightContexts = [
    makeContextPair({
      baselineModel: baseline, truthModel: truthNoStray, photoId: 'oc_f', az: 0, el: 0,
      transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    }),
    makeContextPair({
      baselineModel: baseline, truthModel: truthNoStray, photoId: 'oc_b', az: 180, el: 0,
      transform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    }),
  ];

  // Trial 1: move `stray` off-canvas (x=16); Trial 2: send `stray` way past 512px raster cap (x=200)
  const offRes = compareCorrectionEvidence(baseline, CATALOG, tightContexts, [
    makeTrial('t_off_near', 'stray', 'move', { part: 'b2x2', at: [8, 3, 2], rot: 0, up: '+y' }, { at: [16, 3, 2] }),
    makeTrial('t_off_far', 'stray', 'move', { part: 'b2x2', at: [8, 3, 2], rot: 0, up: '+y' }, { at: [200, 3, 2] }),
  ]);
  assert.equal(offRes.ok, true);
  for (const comp of offRes.comparisons) {
    assert.notEqual(comp.verdict, 'improved', `${comp.trialId} must NEVER improve by moving off-canvas`);
    assert.equal(comp.supportViews, 0);
    assert.ok(comp.clippedViews === 2);
    assert.ok(comp.netPixels <= 5, `full-support off-canvas accounting must offset in-frame gain (got netPixels=${comp.netPixels})`);
    assert.ok(comp.reasons.includes('clipped-evidence') || comp.reasons.includes('view-regression'));
    assert.ok(comp.views.every((v) => v.clipped === true && v.targetOffCanvasPixels > 0));
    assertLossConsistency(comp);
  }

  // Now verify positive case: transform has scale=0.65 (lots of room inside photo canvas),
  // candidate moves `stray` outward to [10, 3, 2] (outside [0,w) model-raster canvas, but INSIDE photo canvas!)
  const truthOutward = {
    parts: [...baseParts, { id: 'stray', part: 'b2x2', color: 14, at: [10, 3, 2], rot: 0 }],
  };
  const zoomedOutContexts = [
    makeContextPair({
      baselineModel: baseline, truthModel: truthOutward, photoId: 'zo_f', az: 0, el: 0,
      transform: { scale: 0.65, dx: 22.4, dy: 22.4, roll: 0 },
    }),
    makeContextPair({
      baselineModel: baseline, truthModel: truthOutward, photoId: 'zo_b', az: 180, el: 0,
      transform: { scale: 0.65, dx: 22.4, dy: 22.4, roll: 0 },
    }),
  ];
  const zoRes = compareCorrectionEvidence(baseline, CATALOG, zoomedOutContexts, [
    makeTrial('t_outward_in_photo', 'stray', 'move', { part: 'b2x2', at: [8, 3, 2], rot: 0, up: '+y' }, { at: [10, 3, 2] }),
  ]);
  assert.equal(zoRes.ok, true);
  const cZo = zoRes.comparisons[0];
  assert.equal(cZo.verdict, 'improved', 'expanded raster inside photo canvas should be evaluated accurately without false clipping');
  assert.equal(cZo.clippedViews, 0);
  assert.equal(cZo.supportViews, 2);
  assertLossConsistency(cZo);
});

test('B08 duplicate SHA, near-coincident wrap/pole/roll collapse (never dropping regressions), while independent az 0 vs 180 improves', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 },
  ];
  const baseline = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [7, 3, 2], rot: 0 }],
  };
  const truth = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [5, 3, 2], rot: 0 }],
  };
  const trial = makeTrial('t_move', 'brick', 'move', { part: 'b2x2', at: [7, 3, 2], rot: 0, up: '+y' }, { at: [5, 3, 2] });

  // 1) Duplicate SHA-256 even at opposite declared directions -> collapses to 1 independent group!
  const sharedSha = sha64('same-photo-bytes');
  const dupShaRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'd1', sha256: sharedSha, az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'd2', sha256: sharedSha, az: 180, el: 0 }),
  ], [trial]);
  assert.equal(dupShaRes.ok, true);
  assert.equal(dupShaRes.stats.duplicateShaViews, 1);
  assert.equal(dupShaRes.stats.independentViewGroups, 1);
  assert.equal(dupShaRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(dupShaRes.comparisons[0].supportViews, 1);
  assert.equal(dupShaRes.comparisons[0].rawSupportViews, 2);
  assert.ok(dupShaRes.comparisons[0].reasons.includes('duplicate-or-coincident-views-collapsed'));
  // Net pixels must not double when duplicated
  const singleRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 's1', az: 0, el: 0 }),
  ], [trial]);
  assert.equal(dupShaRes.comparisons[0].netPixels, singleRes.comparisons[0].netPixels, 'duplicate SHA must not inflate netPixels');

  // 2) Azimuth 0/360 wrap (355° vs 5° = 10° <= 20°) -> collapses to 1 group!
  const wrapRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'w1', az: 355, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'w2', az: 5, el: 0 }),
  ], [trial]);
  assert.equal(wrapRes.ok, true);
  assert.equal(wrapRes.stats.independentViewGroups, 1);
  assert.equal(wrapRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(wrapRes.comparisons[0].supportViews, 1);

  // 3) Roll-only difference at same (az, el) -> collapses to 1 group!
  const rollRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'rl1', az: 0, el: 0, roll: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'rl2', az: 0, el: 0, roll: 90 }),
  ], [trial]);
  assert.equal(rollRes.ok, true);
  assert.equal(rollRes.stats.independentViewGroups, 1);
  assert.equal(rollRes.comparisons[0].verdict, 'inconclusive');

  // 4) Pole collapse (az=0 vs az=180 at el=88 -> 4° separation on sphere) -> collapses to 1 group!
  const poleRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'pl1', kind: 'top', az: 0, el: 88 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'pl2', kind: 'top', az: 180, el: 88 }),
  ], [trial]);
  assert.equal(poleRes.ok, true);
  assert.equal(poleRes.stats.independentViewGroups, 1);
  assert.equal(poleRes.comparisons[0].verdict, 'inconclusive');

  // 5) Conflict inside a near-coincident group: one supports, one regresses -> NEVER drop regression!
  const truthWrong = {
    parts: [...baseParts, { id: 'brick', part: 'b2x2', color: 14, at: [7, 3, 2], rot: 0 }],
  };
  const conflictGroupRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'cg_sup', az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truthWrong, photoId: 'cg_reg', az: 5, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'cg_ind', az: 180, el: 0 }),
  ], [trial]);
  assert.equal(conflictGroupRes.ok, true);
  assert.equal(conflictGroupRes.comparisons[0].verdict, 'regressed', 'regression inside a near-coincident group must never be dropped');
  assert.equal(conflictGroupRes.comparisons[0].regressViews, 1);

  // 6) True opposing views: independent az=0 vs az=180 with distinct SHA -> 2 independent groups -> improved!
  const oppRes = compareCorrectionEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'opp0', az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'opp180', az: 180, el: 0 }),
  ], [trial]);
  assert.equal(oppRes.ok, true);
  assert.equal(oppRes.stats.independentViewGroups, 2);
  assert.equal(oppRes.comparisons[0].verdict, 'improved');
  assert.equal(oppRes.comparisons[0].supportViews, 2);
  assertLossConsistency(oppRes.comparisons[0]);
});

test('B09 non-square frames, non-zero roll, and angled subassembly pose work accurately', () => {
  const baseline = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'wing', part: 'b1x4', color: 1, at: [0, 3, 1], rot: 0 },
      { id: 'pod', part: 'b2x2', color: 14, at: [7, 3, 3], rot: 0 },
    ],
    subassemblies: [
      { id: 'angledWing', parts: ['wing'], pivot: [0, 3, 1], axis: [0, 0, 1], restAngle: -20 },
    ],
  };
  const truth = {
    ...baseline,
    parts: baseline.parts.map((p) => (p.id === 'pod' ? { ...p, at: [5, 3, 3] } : p)),
  };

  const contexts = [
    makeContextPair({
      baselineModel: baseline, truthModel: truth, photoId: 'ns_land', az: 0, el: 10,
      roll: 14, w: 160, h: 96, transform: { scale: 0.8, dx: 18, dy: 8, roll: 14 },
    }),
    makeContextPair({
      baselineModel: baseline, truthModel: truth, photoId: 'ns_port', az: 180, el: 10,
      roll: -11, w: 96, h: 144, transform: { scale: 0.82, dx: 7, dy: 14, roll: -11 },
    }),
  ];

  const res = compareCorrectionEvidence(baseline, CATALOG, contexts, [
    makeTrial('t_pod', 'pod', 'move', { part: 'b2x2', at: [7, 3, 3], rot: 0, up: '+y' }, { at: [5, 3, 3] }),
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.comparisons[0].verdict, 'improved');
  assert.equal(res.comparisons[0].supportViews, 2);
  assertLossConsistency(res.comparisons[0]);
});

test('B10 registration uncertain and provenance mismatches fail closed properly', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'brick', part: 'b2x2', color: 14, at: [7, 3, 2], rot: 0 },
  ];
  const baseline = { parts: baseParts };
  const truth = {
    parts: [baseParts[0], { id: 'brick', part: 'b2x2', color: 14, at: [5, 3, 2], rot: 0 }],
  };
  const trial = makeTrial('t1', 'brick', 'move', { part: 'b2x2', at: [7, 3, 2], rot: 0, up: '+y' }, { at: [5, 3, 2] });

  // 1) Uncertain registration: handled cleanly without error, does not grant support
  const ctxGood = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'g1', az: 0, el: 0 });
  const ctxUnc = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'u1', az: 90, el: 0, status: 'uncertain' });
  const uncRes = compareCorrectionEvidence(baseline, CATALOG, [ctxGood, ctxUnc], [trial]);
  assert.equal(uncRes.ok, true);
  assert.equal(uncRes.stats.usableViews, 1);
  assert.equal(uncRes.stats.unusableViews, 1);
  assert.equal(uncRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(uncRes.comparisons[0].views[1].verdict, 'unusable');
  assert.ok(uncRes.comparisons[0].views[1].reasons.includes('registration-uncertain'));

  // 2) Tampered registration.owners (model provenance / baseline alignment mismatch) -> ok: false, fail closed!
  const ctxTampered = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'tamp', az: 90, el: 0 });
  const badOwners = new Int32Array(ctxTampered.registration.owners);
  const flipIdx = badOwners.findIndex((v) => v >= 0);
  badOwners[flipIdx] = -1;
  const ctxTamperedMod = { ...ctxTampered, registration: { ...ctxTampered.registration, owners: badOwners } };
  const tampRes = compareCorrectionEvidence(baseline, CATALOG, [ctxGood, ctxTamperedMod], [trial]);
  assert.equal(tampRes.ok, false);
  assert.ok(tampRes.errors.some((e) => e.code === 'baseline-alignment-mismatch' && e.photoId === 'tamp'));
  assert.equal(tampRes.comparisons[0].verdict, 'inconclusive');

  // 3) SHA mismatch between frame and registration -> ok: false
  const ctxBadSha = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'bsha', az: 90, el: 0 });
  const badShaRes = compareCorrectionEvidence(baseline, CATALOG, [
    ctxGood,
    { frame: ctxBadSha.frame, registration: { ...ctxBadSha.registration, sha256: sha64('different') } },
  ], [trial]);
  assert.equal(badShaRes.ok, false);
  assert.ok(badShaRes.errors.some((e) => e.code === 'registration-sha256-mismatch'));

  // 4) Pose/transform roll mismatch -> ok: false
  const ctxBadRoll = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'broll', az: 90, el: 0 });
  const badRollRes = compareCorrectionEvidence(baseline, CATALOG, [
    ctxGood,
    {
      frame: ctxBadRoll.frame,
      registration: { ...ctxBadRoll.registration, pose: { ...ctxBadRoll.registration.pose, roll: 15 } },
    },
  ], [trial]);
  assert.equal(badRollRes.ok, false);
  assert.ok(badRollRes.errors.some((e) => e.code === 'pose-transform-roll-mismatch'));

  // 5) Elevation mismatch -> ok: false
  const ctxBadEl = makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'bel', az: 90, el: 0 });
  const badElRes = compareCorrectionEvidence(baseline, CATALOG, [
    ctxGood,
    {
      frame: ctxBadEl.frame,
      registration: { ...ctxBadEl.registration, pose: { ...ctxBadEl.registration.pose, el: 10 } },
    },
  ], [trial]);
  assert.equal(badElRes.ok, false);
  assert.ok(badElRes.errors.some((e) => e.code === 'pose-elevation-mismatch'));

  // 6) Stale registration built from a DIFFERENT model -> baseline-alignment-mismatch!
  const wrongModelRes = compareCorrectionEvidence(truth, CATALOG, [ctxGood], [
    makeTrial('t_stale', 'brick', 'move', { part: 'b2x2', at: [5, 3, 2], rot: 0, up: '+y' }, { at: [7, 3, 2] }),
  ]);
  assert.equal(wrongModelRes.ok, false);
  assert.ok(wrongModelRes.errors.some((e) => e.code === 'baseline-alignment-mismatch'));
});

test('B11 malformed trials, prototype-pollution keys, recolor attempts, and bad inputs are rejected cleanly', () => {
  const model = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'brick', part: 'b2x2', color: 4, at: [5, 3, 2], rot: 0 },
    ],
  };
  const contexts = [
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'm1', az: 0, el: 0 }),
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'm2', az: 90, el: 0 }),
  ];

  // Non-array trials / invalid model / invalid catalog
  assert.equal(compareCorrectionEvidence(null, CATALOG, contexts, []).ok, false);
  assert.equal(compareCorrectionEvidence(model, null, contexts, []).ok, false);
  assert.equal(compareCorrectionEvidence(model, CATALOG, 'not-array', []).ok, false);
  assert.equal(compareCorrectionEvidence(model, CATALOG, contexts, 'not-array').ok, false);

  const malformed = [
    null,
    { trialId: '', partId: 'brick', status: 'feasible', after: { at: [5, 3, 2] } },
    makeTrial('t_proto_part', 'constructor', 'move', undefined, { at: [0, 0, 0] }),
    makeTrial('t_proto_cat', 'brick', 'replace', undefined, { part: '__proto__' }),
    makeTrial('t_rejected', 'brick', 'move', undefined, { at: [6, 3, 2] }, { status: 'rejected' }),
    makeTrial('t_recolor', 'brick', 'move', undefined, { at: [5, 3, 2], color: 14 }),
    makeTrial('t_rename', 'brick', 'move', undefined, { id: 'base', at: [5, 3, 2] }),
    makeTrial('t_bad_at', 'brick', 'move', undefined, { at: [NaN, 3, 2] }),
    makeTrial('t_bad_rot', 'brick', 'rotate', undefined, { rot: 45 }),
    makeTrial('t_bad_up', 'brick', 'rotate', undefined, { up: '+w' }),
    makeTrial('t_before_bad', 'brick', 'move', { part: 'b2x2', at: [0, 0, 0], rot: 0, up: '+y' }, { at: [6, 3, 2] }),
    makeTrial('t_ghost', 'brick', 'replace', undefined, { part: 'ghost' }),
    makeTrial('t_dup', 'brick', 'move', undefined, { at: [5, 3, 2] }),
    makeTrial('t_dup', 'brick', 'move', undefined, { at: [5, 3, 2] }),
  ];

  const res = compareCorrectionEvidence(model, CATALOG, contexts, malformed);
  assert.equal(res.ok, false);
  const codes = new Set(res.errors.map((e) => e.code));
  for (const expected of [
    'malformed-trial',
    'invalid-trial-id',
    'unknown-trial-part',
    'unknown-candidate-part',
    'non-feasible-trial',
    'trial-recolor-forbidden',
    'trial-mutates-id',
    'invalid-candidate-at',
    'invalid-candidate-rot',
    'invalid-candidate-up',
    'trial-before-mismatch',
    'invalid-candidate-geometry',
    'duplicate-trial-id',
  ]) {
    assert.ok(codes.has(expected), `expected error code ${expected}, got ${[...codes].join(', ')}`);
  }
  assert.ok(res.comparisons.every((c) => c.verdict === 'inconclusive'));
});

test('B12 1-px dual-boundary uncertainty rejects tiny edge jitter while allowing genuine change; inputs never mutated & strictly deterministic', () => {
  const baseline = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'cap', part: 'b2x4', color: 4, at: [4, 3, 1], rot: 0 },
    ],
  };
  // Synthesize a 1-px-only outer-boundary jitter on the top edge of `cap` in both views:
  // `b2x4_tiny` raises the top silhouette edge by 0.25 plates (~1 px) with no interior gap,
  // so every changed pixel sits strictly on the 1-px dual (photo + baseline) boundary.
  const jittered = {
    parts: [
      baseline.parts[0],
      { id: 'cap', part: 'b2x4_tiny', color: 4, at: [4, 3, 1], rot: 0 },
    ],
  };
  const jitterCtxs = [
    makeContextPair({ baselineModel: baseline, truthModel: jittered, photoId: 'j1', az: 0, el: 0, w: 64, h: 64, transform: { scale: 0.85, dx: 4.8, dy: 4.8, roll: 0 } }),
    makeContextPair({ baselineModel: baseline, truthModel: jittered, photoId: 'j2', az: 90, el: 0, w: 64, h: 64, transform: { scale: 0.85, dx: 4.8, dy: 4.8, roll: 0 } }),
  ];
  const jitterTrials = [
    makeTrial('t_jitter', 'cap', 'replace', { part: 'b2x4', at: [4, 3, 1], rot: 0, up: '+y' }, { part: 'b2x4_tiny' }),
  ];

  // Freeze plain inputs & snapshot TypedArrays to verify zero mutation
  deepFreezePlain(baseline);
  deepFreezePlain(CATALOG);
  deepFreezePlain(jitterTrials);
  const maskSnapshots = jitterCtxs.map((c) => new Uint8Array(c.frame.mask));
  const ownerSnapshots = jitterCtxs.map((c) => new Int32Array(c.registration.owners));
  for (const c of jitterCtxs) {
    Object.freeze(c);
    Object.freeze(c.frame);
    Object.freeze(c.registration);
    Object.freeze(c.registration.pose);
    Object.freeze(c.registration.transform);
    Object.freeze(c.registration.ids);
  }
  Object.freeze(jitterCtxs);

  const r1 = compareCorrectionEvidence(baseline, CATALOG, jitterCtxs, jitterTrials);
  const r2 = compareCorrectionEvidence(baseline, CATALOG, jitterCtxs, jitterTrials);

  assert.equal(r1.ok, true);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2), 'consecutive calls must be byte-for-byte deterministic');
  assert.equal(r1.comparisons[0].verdict, 'inconclusive', '1-px boundary jitter must not pass uncertainty/noise gate');
  assert.ok(
    r1.comparisons[0].reasons.includes('within-boundary-uncertainty')
      || r1.comparisons[0].reasons.includes('below-noise-threshold')
      || r1.comparisons[0].reasons.includes('identical-projection'),
    `expected noise/uncertainty reason, got ${r1.comparisons[0].reasons.join(', ')}`,
  );
  assert.ok(CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews === 2);
  assert.ok(CORRECTION_EVIDENCE_LIMITATIONS.length >= 4);

  // Verify TypedArrays untouched
  for (let i = 0; i < jitterCtxs.length; i++) {
    assert.deepEqual(Array.from(jitterCtxs[i].frame.mask), Array.from(maskSnapshots[i]));
    assert.deepEqual(Array.from(jitterCtxs[i].registration.owners), Array.from(ownerSnapshots[i]));
  }
});
