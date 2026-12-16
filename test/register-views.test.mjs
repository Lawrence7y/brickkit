import test from 'node:test';
import assert from 'node:assert/strict';
import {
  registerViews,
  REGISTER_PAD,
  REGISTRATION_THRESHOLDS,
  REGISTRATION_LIMITATIONS,
} from '../src/core/photos/register-views.js';
import { projectVisibleOwners } from '../src/core/repair/visibility.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';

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
    '3005': { size: [1, 1], h: 3, kind: 'brick' },
    base6x4: { size: [6, 4], h: 2, kind: 'brick' },
    bar8x2: { size: [8, 2], h: 2, kind: 'brick' },
    tower2x2: { size: [2, 2], h: 9, kind: 'brick' },
    wing4x1: { size: [4, 1], h: 3, kind: 'brick' },
    nose2x1: { size: [2, 1], h: 4, kind: 'brick' },
    cube2x2: { size: [2, 2], h: 3, kind: 'brick' },
    plate4x4: { size: [4, 4], h: 1, kind: 'plate' },
    fin1x3: { size: [1, 3], h: 6, kind: 'brick' },
  },
};

/** Distinctly asymmetric 3D model (breaks X, Y, Z and 90°/180° rotational symmetries). */
const ASYM_MODEL = {
  parts: [
    { id: 'base', part: 'base6x4', color: 71, at: [0, 0, 0], rot: 0 },
    { id: 'tower', part: 'tower2x2', color: 4, at: [0, 2, 0], rot: 0 },
    { id: 'wing', part: 'wing4x1', color: 14, at: [6, 2, 0], rot: 0 },
    { id: 'nose', part: 'nose2x1', color: 1, at: [3, 2, 4], rot: 0 },
    { id: 'fin', part: 'fin1x3', color: 2, at: [5, 2, 1], rot: 0 },
  ],
};

/** Bilaterally + 180° rotationally symmetric bar model for symmetry tests. */
const SYM_BAR_MODEL = {
  parts: [
    { id: 'bar', part: 'bar8x2', color: 15, at: [0, 0, 0], rot: 0 },
  ],
};

function makeSha(tag) {
  const hex = Buffer.from(tag, 'utf8').toString('hex');
  return (hex.repeat(Math.ceil(64 / Math.max(1, hex.length)))).slice(0, 64);
}

/**
 * Independent synthetic mask generator:
 * renders model silhouette via `projectModelBoxesOrtho` (distinct from `projectVisibleOwners`)
 * and applies exact clockwise roll about [w/2, h/2], then uniform scale, then translation (dx, dy).
 */
function warpMaskIndependent(srcMask, w, h, { scale = 1, dx = 0, dy = 0, roll = 0 }) {
  const out = new Uint8Array(w * h);
  const cx = w / 2, cy = h / 2;
  const rad = (roll * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const rx = (x + 0.5 - dx) / scale;
      const ry = (y + 0.5 - dy) / scale;
      const vx = rx - cx, vy = ry - cy;
      const sx = Math.floor(cx + c * vx + s * vy);
      const sy = Math.floor(cy - s * vx + c * vy);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h && srcMask[sy * w + sx]) {
        out[y * w + x] = 1;
      }
    }
  }
  return out;
}

/**
 * Reference contract warp of `projectVisibleOwners` output for exact bit-for-bit verification.
 */
function referenceWarpOwners(owners, w, h, { scale, dx, dy, roll }) {
  const out = new Int32Array(w * h).fill(-1);
  const cx = w / 2, cy = h / 2;
  const rad = (roll * Math.PI) / 180;
  const c = Math.cos(rad), s = Math.sin(rad);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const rx = (x + 0.5 - dx) / scale;
      const ry = (y + 0.5 - dy) / scale;
      const vx = rx - cx, vy = ry - cy;
      const sx = Math.floor(cx + c * vx + s * vy);
      const sy = Math.floor(cy - s * vx + c * vy);
      if (sx >= 0 && sx < w && sy >= 0 && sy < h) {
        out[y * w + x] = owners[sy * w + sx];
      }
    }
  }
  return out;
}

function makeSyntheticFrame({
  model = ASYM_MODEL,
  photoId = 'p1',
  kind = 'exterior',
  sha256 = makeSha(photoId),
  trueAz = 0,
  trueEl = 0,
  declaredAz = trueAz,
  declaredEl = trueEl,
  declaredRoll = 0,
  rollLocked = false,
  w = 128,
  h = 128,
  warp = { scale: 1, dx: 0, dy: 0, roll: 0 },
  degraded = false,
  maskOverride = null,
}) {
  let mask = maskOverride;
  if (!mask) {
    const raw = projectModelBoxesOrtho(model, CATALOG, {
      az: trueAz,
      el: trueEl,
      roll: 0,
      w,
      h,
      pad: REGISTER_PAD,
      shading: false,
    });
    mask = warpMaskIndependent(raw.mask, w, h, warp);
  }
  return {
    photoId,
    kind,
    sha256,
    az: declaredAz,
    el: declaredEl,
    roll: declaredRoll,
    rollLocked,
    w,
    h,
    rgba: new Uint8Array(w * h * 4),
    mask,
    maskSource: 'synthetic-independent',
    degraded,
  };
}

function angDiff(a, b) {
  let d = (((a - b) % 360) + 540) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

test('contract shape, documented thresholds/limitations, and bit-for-bit transform-to-owners reproducibility', () => {
  assert.ok(REGISTRATION_THRESHOLDS.minIoU >= 0.55);
  assert.ok(Array.isArray(REGISTRATION_LIMITATIONS) && REGISTRATION_LIMITATIONS.length >= 4);

  const frame = makeSyntheticFrame({
    photoId: 'front_shifted',
    trueAz: 0,
    trueEl: 8,
    warp: { scale: 0.68, dx: 27, dy: 19, roll: 11 },
  });

  const res = registerViews(ASYM_MODEL, CATALOG, [frame]);
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.views.length, 1);

  const v = res.views[0];
  assert.equal(v.photoId, 'front_shifted');
  assert.equal(v.sha256, frame.sha256);
  assert.equal(v.kind, 'exterior');
  assert.equal(v.w, 128);
  assert.equal(v.h, 128);
  assert.equal(v.status, 'registered');
  assert.deepEqual(v.reasons, []);
  assert.ok(v.iou >= 0.90, `expected high IoU, got ${v.iou}`);
  assert.ok(v.iou > v.initialIoU, `expected refined iou (${v.iou}) > initialIoU (${v.initialIoU})`);
  assert.ok(v.transform && typeof v.transform === 'object');
  assert.equal(v.transform.roll, v.pose.roll);
  assert.ok(Math.abs(angDiff(v.pose.roll, 11)) <= 1.5, `expected roll ~11, got ${v.pose.roll}`);
  assert.ok(Math.abs(v.transform.scale - 0.68) <= 0.03, `expected scale ~0.68, got ${v.transform.scale}`);
  assert.ok(v.owners instanceof Int32Array && v.owners.length === 128 * 128);
  assert.deepEqual(v.ids, ASYM_MODEL.parts.map((p) => p.id));

  // Verify exact contract reproduction: projectVisibleOwners + forward clockwise roll -> scale -> translate
  const raw = projectVisibleOwners(ASYM_MODEL, CATALOG, {
    az: v.pose.az,
    el: v.pose.el,
    w: v.w,
    h: v.h,
    pad: REGISTER_PAD,
  });
  const expectedOwners = referenceWarpOwners(raw.owners, v.w, v.h, v.transform);
  assert.deepEqual(v.owners, expectedOwners, 'warped owners must match contract transform bit-for-bit');
});

test('explicit rollLocked preserves declared roll and abstains on severely wrong locked roll', () => {
  const frameWrongLock = makeSyntheticFrame({
    photoId: 'locked_wrong',
    trueAz: 0,
    trueEl: 0,
    declaredRoll: 0,
    rollLocked: true,
    warp: { scale: 0.72, dx: 18, dy: 14, roll: 45 },
  });
  const frameRightLock = makeSyntheticFrame({
    photoId: 'locked_right',
    trueAz: 0,
    trueEl: 0,
    declaredRoll: 14,
    rollLocked: true,
    warp: { scale: 0.72, dx: 18, dy: 14, roll: 14 },
  });

  const resWrong = registerViews(ASYM_MODEL, CATALOG, [frameWrongLock]);
  assert.equal(resWrong.ok, true);
  assert.equal(resWrong.views[0].pose.roll, 0);
  assert.equal(resWrong.views[0].diagnostics.deltas.roll, 0);
  assert.equal(resWrong.views[0].status, 'uncertain');
  assert.equal(resWrong.views[0].transform, null);
  assert.ok(resWrong.views[0].owners.every((x) => x === -1));

  const resRight = registerViews(ASYM_MODEL, CATALOG, [frameRightLock]);
  assert.equal(resRight.ok, true);
  assert.equal(resRight.views[0].status, 'registered');
  assert.equal(resRight.views[0].pose.roll, 14);
  assert.equal(resRight.views[0].transform.roll, 14);
  assert.ok(resRight.views[0].iou >= 0.94);
});

test('shared exterior yaw bias recovery across az 0, 90, 180 preserves relative azimuth differences', () => {
  const plantedYaw = 14;
  const frames = [
    makeSyntheticFrame({
      photoId: 'ext_0',
      trueAz: 0 + plantedYaw,
      trueEl: 6,
      declaredAz: 0,
      declaredEl: 6,
      warp: { scale: 0.74, dx: 20, dy: 12, roll: 5 },
    }),
    makeSyntheticFrame({
      photoId: 'ext_90',
      trueAz: 90 + plantedYaw,
      trueEl: 6,
      declaredAz: 90,
      declaredEl: 6,
      warp: { scale: 0.66, dx: 25, dy: 22, roll: -4 },
    }),
    makeSyntheticFrame({
      photoId: 'ext_180',
      trueAz: 180 + plantedYaw,
      trueEl: 6,
      declaredAz: 180,
      declaredEl: 6,
      warp: { scale: 0.70, dx: 14, dy: 24, roll: 3 },
    }),
  ];

  const res = registerViews(ASYM_MODEL, CATALOG, frames);
  assert.equal(res.ok, true);
  assert.equal(res.stats.commonYawApplied, true);
  assert.ok(
    Math.abs(res.stats.commonYawDelta - plantedYaw) <= 2,
    `expected commonYawDelta ~${plantedYaw}, got ${res.stats.commonYawDelta}`,
  );
  assert.equal(res.stats.registered, 3);

  const [v0, v90, v180] = res.views;
  // Relative azimuth differences are strictly respected
  assert.equal(Math.round(angDiff(v90.pose.az, v0.pose.az)), 90);
  assert.equal(Math.abs(Math.round(angDiff(v180.pose.az, v0.pose.az))), 180);
  for (const v of res.views) {
    assert.equal(v.status, 'registered');
    assert.ok(v.iou >= 0.88, `${v.photoId} expected IoU >= 0.88, got ${v.iou}`);
    assert.ok(v.iou > v.initialIoU, `${v.photoId} expected IoU improvement`);
  }
});

test('negative shared yaw bias wraps cleanly across 0/360 on az 0 and 180', () => {
  const plantedYaw = -12;
  const frames = [
    makeSyntheticFrame({
      photoId: 'neg_0',
      trueAz: 348,
      trueEl: 5,
      declaredAz: 0,
      declaredEl: 5,
      warp: { scale: 0.75, dx: 16, dy: 16, roll: 0 },
    }),
    makeSyntheticFrame({
      photoId: 'neg_180',
      trueAz: 168,
      trueEl: 5,
      declaredAz: 180,
      declaredEl: 5,
      warp: { scale: 0.75, dx: 18, dy: 14, roll: 0 },
    }),
  ];

  const res = registerViews(ASYM_MODEL, CATALOG, frames);
  assert.equal(res.ok, true);
  assert.equal(res.stats.commonYawApplied, true);
  assert.ok(Math.abs(res.stats.commonYawDelta - plantedYaw) <= 2, `got ${res.stats.commonYawDelta}`);
  assert.ok(res.views[0].pose.az >= 346 && res.views[0].pose.az <= 350);
  assert.ok(res.views[1].pose.az >= 166 && res.views[1].pose.az <= 170);
  assert.equal(Math.abs(Math.round(angDiff(res.views[1].pose.az, res.views[0].pose.az))), 180);
});

test('declared pose default when no meaningful improvement and conflict abstention on opposing exterior yaws', () => {
  // Exact declared poses -> stays at commonYawDelta = 0
  const exactFrames = [
    makeSyntheticFrame({ photoId: 'ok0', trueAz: 0, trueEl: 0, declaredAz: 0 }),
    makeSyntheticFrame({ photoId: 'ok180', trueAz: 180, trueEl: 0, declaredAz: 180 }),
  ];
  const exactRes = registerViews(ASYM_MODEL, CATALOG, exactFrames);
  assert.equal(exactRes.stats.commonYawDelta, 0);
  assert.equal(exactRes.stats.commonYawApplied, false);
  assert.equal(exactRes.stats.commonYawReason, 'declared-pose-default');
  assert.equal(exactRes.stats.registered, 2);

  // Conflicting exterior yaws (+22° vs -22°) -> refuse to adopt conflicting shared yaw
  const conflictFrames = [
    makeSyntheticFrame({ photoId: 'c0', trueAz: 22, trueEl: 5, declaredAz: 0, declaredEl: 5 }),
    makeSyntheticFrame({ photoId: 'c90', trueAz: 68, trueEl: 5, declaredAz: 90, declaredEl: 5 }),
  ];
  const conflictRes = registerViews(ASYM_MODEL, CATALOG, conflictFrames);
  assert.equal(conflictRes.stats.commonYawApplied, false);
  assert.equal(conflictRes.stats.commonYawDelta, 0);
});

test('independent top/bottom 360-degree in-plane alignment and symmetric ambiguity abstention', () => {
  const frames = [
    makeSyntheticFrame({
      photoId: 'top_rot',
      kind: 'top',
      trueAz: 0,
      trueEl: 88,
      declaredAz: 0,
      declaredEl: 88,
      declaredRoll: 0,
      warp: { scale: 0.72, dx: 22, dy: 14, roll: 96 },
    }),
    makeSyntheticFrame({
      photoId: 'bottom_rot',
      kind: 'bottom',
      trueAz: 0,
      trueEl: -88,
      declaredAz: 0,
      declaredEl: -88,
      declaredRoll: 0,
      warp: { scale: 0.68, dx: 18, dy: 24, roll: 215 },
    }),
  ];

  const res = registerViews(ASYM_MODEL, CATALOG, frames);
  assert.equal(res.ok, true);
  assert.equal(res.stats.registered, 2);
  assert.equal(res.stats.commonYawDelta, 0);
  assert.ok(Math.abs(angDiff(res.views[0].pose.roll, 96)) <= 2, `top roll got ${res.views[0].pose.roll}`);
  assert.ok(Math.abs(angDiff(res.views[1].pose.roll, 215)) <= 2, `bottom roll got ${res.views[1].pose.roll}`);
  assert.ok(res.views[0].iou >= 0.90);
  assert.ok(res.views[1].iou >= 0.90);

  // Symmetric 8x2 bar rotated 90° from declared 0° -> 90° and 270° tie -> MUST abstain
  const symRotated = makeSyntheticFrame({
    model: SYM_BAR_MODEL,
    photoId: 'sym_ambig',
    kind: 'top',
    trueAz: 0,
    trueEl: 89,
    declaredRoll: 0,
    warp: { scale: 0.75, dx: 16, dy: 16, roll: 90 },
  });
  const symAmbigRes = registerViews(SYM_BAR_MODEL, CATALOG, [symRotated]);
  assert.equal(symAmbigRes.views[0].status, 'uncertain');
  assert.equal(symAmbigRes.views[0].transform, null);
  assert.ok(symAmbigRes.views[0].reasons.includes('ambiguous-in-plane-roll'));
  assert.equal(symAmbigRes.views[0].diagnostics.ambiguity.ambiguous, true);
  assert.ok(symAmbigRes.views[0].diagnostics.ambiguity.competingModes.length >= 1);

  // Symmetric 8x2 bar already at declared 0° -> defaults to declared 0°, does NOT flip to 180°
  const symDeclared = makeSyntheticFrame({
    model: SYM_BAR_MODEL,
    photoId: 'sym_decl',
    kind: 'top',
    trueAz: 0,
    trueEl: 89,
    declaredRoll: 0,
    warp: { scale: 0.75, dx: 16, dy: 16, roll: 0 },
  });
  const symDeclRes = registerViews(SYM_BAR_MODEL, CATALOG, [symDeclared]);
  assert.equal(symDeclRes.views[0].status, 'registered');
  assert.equal(symDeclRes.views[0].pose.roll, 0);
  assert.equal(symDeclRes.views[0].diagnostics.ambiguity.symmetricToDeclared, true);
  assert.equal(symDeclRes.views[0].diagnostics.ambiguity.swapsInstanceOwnership, false);
  assert.equal(symDeclRes.views[0].diagnostics.ambiguity.ownershipSwapRatio, 0);
});

test('unlocked top/bottom with two symmetric instances (L/R) abstains on 0/180 ownership swap; rollLocked control registers', () => {
  const twoModel = {
    parts: [
      { id: 'L', part: '3005', color: 4, at: [0, 0, 0], rot: 0 },
      { id: 'R', part: '3005', color: 1, at: [1, 0, 0], rot: 0 },
    ],
  };
  const twoModelSwappedColors = {
    parts: [
      { id: 'L', part: '3005', color: 1, at: [0, 0, 0], rot: 0 },
      { id: 'R', part: '3005', color: 4, at: [1, 0, 0], rot: 0 },
    ],
  };

  const w = 160, h = 120;
  const topRaster = projectVisibleOwners(twoModel, CATALOG, { az: 0, el: 89.9, w, h, pad: REGISTER_PAD });
  const botRaster = projectVisibleOwners(twoModel, CATALOG, { az: 0, el: -89.9, w, h, pad: REGISTER_PAD });
  const topRot180Mask = warpMaskIndependent(topRaster.mask, w, h, { scale: 1, dx: 0, dy: 0, roll: 180 });
  const botRot180Mask = warpMaskIndependent(botRaster.mask, w, h, { scale: 1, dx: 0, dy: 0, roll: 180 });

  const mkFrame = (photoId, kind, el, mask, roll, rollLocked) => ({
    photoId,
    kind,
    sha256: makeSha(photoId),
    az: 0,
    el,
    roll,
    rollLocked,
    w,
    h,
    rgba: new Uint8Array(w * h * 4),
    mask,
    maskSource: 'synthetic-owner-mask',
    degraded: false,
  });

  // 1) Unlocked top & bottom at 0° and 180°: silhouette ties at 0°/180° and swaps L/R ownership -> abstain
  const unlockedFrames = [
    mkFrame('lr_top_0', 'top', 89.9, topRaster.mask, 0, false),
    mkFrame('lr_top_180', 'top', 89.9, topRot180Mask, 0, false),
    mkFrame('lr_bot_0', 'bottom', -89.9, botRaster.mask, 0, false),
    mkFrame('lr_bot_180', 'bottom', -89.9, botRot180Mask, 0, false),
  ];
  const unlockedRes = registerViews(twoModel, CATALOG, unlockedFrames);
  assert.equal(unlockedRes.ok, true);
  assert.equal(unlockedRes.stats.registered, 0);
  for (const v of unlockedRes.views) {
    assert.equal(v.status, 'uncertain', `${v.photoId} must abstain when competing 180° swaps L/R`);
    assert.equal(v.transform, null);
    assert.deepEqual(v.ids, []);
    assert.ok(v.owners.every((x) => x === -1), `${v.photoId} uncertain view must emit no owner claims`);
    assert.ok(v.reasons.includes('ambiguous-in-plane-roll'));
    assert.ok(v.reasons.includes('symmetry-swaps-instance-owners'));
    assert.equal(v.diagnostics.ambiguity.ambiguous, true);
    assert.equal(v.diagnostics.ambiguity.swapsInstanceOwnership, true);
    assert.ok(v.diagnostics.ambiguity.ownershipSwapRatio > 0.9, `expected near-100% swap, got ${v.diagnostics.ambiguity.ownershipSwapRatio}`);
    assert.deepEqual(v.diagnostics.ambiguity.swappedPartIds, ['L', 'R']);
  }

  // Color independence: swapping model colors + photo RGBA yields identical abstention
  const swappedColorRes = registerViews(twoModelSwappedColors, CATALOG, unlockedFrames.map((f) => ({
    ...f,
    rgba: new Uint8Array(f.rgba.length).fill(177),
  })));
  assert.deepEqual(
    swappedColorRes.views.map(({ owners, ...rest }) => rest),
    unlockedRes.views.map(({ owners, ...rest }) => rest),
  );

  // 2) Locked-roll control: explicit rollLocked=true preserves declared orientation and distinct L/R owners
  const lockedFrames = [
    mkFrame('lr_top_locked_0', 'top', 89.9, topRaster.mask, 0, true),
    mkFrame('lr_top_locked_180', 'top', 89.9, topRot180Mask, 180, true),
    mkFrame('lr_bot_locked_0', 'bottom', -89.9, botRaster.mask, 0, true),
  ];
  const lockedRes = registerViews(twoModel, CATALOG, lockedFrames);
  assert.equal(lockedRes.ok, true);
  assert.equal(lockedRes.stats.registered, 3);
  for (const v of lockedRes.views) {
    assert.equal(v.status, 'registered', `${v.photoId} locked roll must register`);
    assert.ok(v.iou >= 0.95);
    assert.deepEqual(v.ids, ['L', 'R']);
    let lPx = 0, rPx = 0, lSumX = 0, rSumX = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = v.owners[y * w + x];
        if (o === 0) { lPx++; lSumX += x; }
        else if (o === 1) { rPx++; rSumX += x; }
      }
    }
    assert.ok(lPx > 500 && rPx > 500, `${v.photoId} must assign distinct L and R pixels`);
    if (v.photoId === 'lr_top_locked_0') assert.ok(lSumX / lPx < rSumX / rPx, 'at roll=0, L is on left of R');
    if (v.photoId === 'lr_top_locked_180') assert.ok(lSumX / lPx > rSumX / rPx, 'at roll=180, L is on right of R');
  }
});

test('non-square landscape and portrait frames with off-center translation and 90-degree roll', () => {
  const landscape = makeSyntheticFrame({
    photoId: 'land_top',
    kind: 'top',
    trueAz: 0,
    trueEl: 88,
    w: 160,
    h: 96,
    warp: { scale: 0.58, dx: 48, dy: 12, roll: 90 },
  });
  const portrait = makeSyntheticFrame({
    photoId: 'port_ext',
    kind: 'exterior',
    trueAz: 90,
    trueEl: 5,
    w: 96,
    h: 160,
    warp: { scale: 0.65, dx: 12, dy: 42, roll: -8 },
  });

  const res = registerViews(ASYM_MODEL, CATALOG, [landscape, portrait]);
  assert.equal(res.ok, true);
  assert.equal(res.stats.registered, 2);

  assert.equal(res.views[0].w, 160);
  assert.equal(res.views[0].h, 96);
  assert.equal(res.views[0].owners.length, 160 * 96);
  assert.ok(res.views[0].iou >= 0.88, `landscape iou=${res.views[0].iou}`);
  assert.ok(Math.abs(angDiff(res.views[0].pose.roll, 90)) <= 2);

  assert.equal(res.views[1].w, 96);
  assert.equal(res.views[1].h, 160);
  assert.equal(res.views[1].owners.length, 96 * 160);
  assert.ok(res.views[1].iou >= 0.88, `portrait iou=${res.views[1].iou}`);
  assert.ok(Math.abs(angDiff(res.views[1].pose.roll, -8)) <= 2);
});

test('empty, tiny, overfull, noisy, degraded, and unsupported-kind masks all abstain cleanly', () => {
  const w = 96, h = 96;
  const emptyMask = new Uint8Array(w * h);
  const tinyMask = new Uint8Array(w * h);
  tinyMask[48 * w + 48] = 1;
  tinyMask[48 * w + 49] = 1;
  const fullMask = new Uint8Array(w * h).fill(1);
  // Deterministic checkerboard / salt-and-pepper noise mask
  const noisyMask = new Uint8Array(w * h);
  let state = 0x12345678;
  for (let i = 0; i < noisyMask.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    noisyMask[i] = (state & 3) === 0 ? 1 : 0;
  }
  const corruptValuesMask = new Uint8Array(w * h).fill(255);

  const frames = [
    makeSyntheticFrame({ photoId: 'f_empty', w, h, maskOverride: emptyMask }),
    makeSyntheticFrame({ photoId: 'f_tiny', w, h, maskOverride: tinyMask }),
    makeSyntheticFrame({ photoId: 'f_full', w, h, maskOverride: fullMask }),
    makeSyntheticFrame({ photoId: 'f_noisy', w, h, maskOverride: noisyMask }),
    makeSyntheticFrame({ photoId: 'f_corrupt', w, h, maskOverride: corruptValuesMask }),
    makeSyntheticFrame({ photoId: 'f_degraded', w, h, degraded: true }),
    makeSyntheticFrame({ photoId: 'f_detail', kind: 'detail', w, h }),
  ];

  const res = registerViews(ASYM_MODEL, CATALOG, frames);
  assert.equal(res.ok, true);
  assert.equal(res.stats.registered, 0);
  assert.equal(res.stats.uncertain, frames.length);
  for (const v of res.views) {
    assert.equal(v.status, 'uncertain', `${v.photoId} must abstain`);
    assert.equal(v.transform, null);
    assert.deepEqual(v.ids, []);
    assert.ok(v.owners.every((x) => x === -1));
    assert.ok(v.reasons.length >= 1);
  }
  assert.ok(res.views[0].reasons.includes('empty-photo-mask'));
  assert.ok(res.views[1].reasons.includes('tiny-photo-mask'));
  assert.ok(res.views[2].reasons.includes('overfull-photo-mask'));
  assert.ok(
    res.views[3].reasons.includes('noisy-photo-mask') || res.views[3].reasons.includes('fragmented-photo-mask'),
  );
  assert.ok(res.views[4].reasons.includes('invalid-mask-values'));
  assert.ok(res.views[5].reasons.includes('degraded-frame'));
  assert.ok(res.views[6].reasons.includes('unsupported-view-kind'));
});

test('occlusion, co-planar depth ties (-2), discrete owner preservation, and outside-fg owner retention', () => {
  const occModel = {
    parts: [
      { id: 'plinth', part: 'base6x4', color: 71, at: [0, 0, 0], rot: 0 },
      { id: 'front', part: 'cube2x2', color: 4, at: [0, 2, 2], rot: 0 },
      { id: 'hidden_back', part: 'cube2x2', color: 1, at: [0, 2, 0], rot: 0 },
      { id: 'tie_a', part: 'cube2x2', color: 14, at: [4, 2, 2], rot: 0 },
      { id: 'tie_b', part: 'cube2x2', color: 2, at: [4, 2, 2], rot: 0 },
      { id: 'top_cap', part: 'nose2x1', color: 15, at: [0, 5, 2], rot: 0 },
    ],
  };

  // Generate photo mask WITHOUT `top_cap` so `top_cap` projects outside photo foreground
  // while overall IoU stays well above threshold.
  const withoutCap = { parts: occModel.parts.filter((p) => p.id !== 'top_cap') };
  const frame = makeSyntheticFrame({
    model: withoutCap,
    photoId: 'occ_view',
    trueAz: 0,
    trueEl: 0,
    declaredAz: 0,
    declaredEl: 0,
    w: 128,
    h: 128,
    warp: { scale: 0.78, dx: 16, dy: 18, roll: 6 },
  });

  const res = registerViews(occModel, CATALOG, [frame]);
  assert.equal(res.ok, true);
  const v = res.views[0];
  assert.equal(v.status, 'registered', `expected registered, got ${JSON.stringify(v.reasons)}`);

  const frontIdx = v.ids.indexOf('front');
  const backIdx = v.ids.indexOf('hidden_back');
  const tieAIdx = v.ids.indexOf('tie_a');
  const tieBIdx = v.ids.indexOf('tie_b');
  const capIdx = v.ids.indexOf('top_cap');

  let frontPx = 0, backPx = 0, tieAPx = 0, tieBPx = 0, tiePx = 0, capOutsideFgPx = 0;
  for (let i = 0; i < v.owners.length; i++) {
    const o = v.owners[i];
    assert.ok(o === -1 || o === -2 || (o >= 0 && o < v.ids.length), `invalid owner id ${o}`);
    if (o === frontIdx) frontPx++;
    else if (o === backIdx) backPx++;
    else if (o === tieAIdx) tieAPx++;
    else if (o === tieBIdx) tieBPx++;
    else if (o === -2) tiePx++;
    else if (o === capIdx && frame.mask[i] === 0) capOutsideFgPx++;
  }

  assert.ok(frontPx > 100, 'front part must own pixels');
  assert.equal(backPx, 0, 'occluded back part must own 0 pixels');
  assert.ok(tiePx > 100, 'co-planar parts must preserve -2 tie pixels');
  assert.equal(tieAPx, 0, 'tied part A must not steal tie pixels');
  assert.equal(tieBPx, 0, 'tied part B must not steal tie pixels');
  assert.ok(capOutsideFgPx > 20, 'owners projected outside photo foreground must be retained');
});

test('duplicate SHA-256 views are deduplicated in global yaw voting and flagged cleanly', () => {
  const dupSha = makeSha('repeated-frame');
  const uniqueSha = makeSha('unique-opposing-frame');
  // 4 copies of an exterior frame with +18° yaw vs 1 unique frame with -18° yaw:
  // without SHA dedup, the 4 copies would dominate 4:1 and force +18°; with dedup it is 1:1 conflict!
  const dupBase = makeSyntheticFrame({
    photoId: 'dup_0',
    sha256: dupSha,
    trueAz: 18,
    trueEl: 5,
    declaredAz: 0,
    declaredEl: 5,
  });
  const frames = [
    dupBase,
    { ...dupBase, photoId: 'dup_1' },
    { ...dupBase, photoId: 'dup_2' },
    { ...dupBase, photoId: 'dup_3' },
    makeSyntheticFrame({
      photoId: 'other_90',
      sha256: uniqueSha,
      trueAz: 72,
      trueEl: 5,
      declaredAz: 90,
      declaredEl: 5,
    }),
  ];

  const res = registerViews(ASYM_MODEL, CATALOG, frames);
  assert.equal(res.ok, true);
  assert.equal(res.stats.exteriorFrames, 5);
  assert.equal(res.stats.independentExteriorFrames, 2);
  assert.equal(res.stats.duplicateFrames, 3);
  assert.equal(res.stats.commonYawApplied, false, 'duplicated SHA must not outvote independent frame');
  assert.equal(res.stats.commonYawDelta, 0);
  assert.equal(res.views[1].diagnostics.duplicateOf, 'dup_0');
  assert.notEqual(res.views[0].owners, res.views[1].owners, 'cloned duplicate must not alias owners buffer');
});

test('missing catalog parts, unresolved poses, and missing physical parts are rejected rather than projected through', () => {
  const frame = makeSyntheticFrame({ photoId: 'ref', trueAz: 0, trueEl: 0 });

  // 1) Unknown part number in catalog -> incomplete geometry error, ok=false, all uncertain
  const missingCatalogModel = {
    parts: [
      ...ASYM_MODEL.parts,
      { id: 'ghost', part: 'unknown_part_9999', color: 4, at: [2, 2, 2], rot: 0 },
    ],
  };
  const r1 = registerViews(missingCatalogModel, CATALOG, [frame]);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.code === 'incomplete-model-geometry' && e.partId === 'ghost'));
  assert.equal(r1.views[0].status, 'uncertain');
  assert.equal(r1.views[0].transform, null);
  assert.deepEqual(r1.views[0].ids, []);
  assert.ok(r1.views[0].owners.every((x) => x === -1));

  // 2) Unresolved hinge angle (missing pivot/axis) -> incomplete geometry error
  const unresolvedPoseModel = {
    parts: ASYM_MODEL.parts,
    mechanisms: [{ id: 'bad_hinge', type: 'hinge', parts: ['wing'], restAngle: 35 }],
  };
  const r2 = registerViews(unresolvedPoseModel, CATALOG, [frame]);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some((e) => e.code === 'incomplete-model-geometry' && e.partId === 'wing'));
  assert.equal(r2.views[0].status, 'uncertain');

  // 3) Model missing major physical parts that are present in photo mask -> poor fit abstention
  const partialModel = { parts: [ASYM_MODEL.parts[0]] }; // only base, missing tower/wing/nose/fin
  const r3 = registerViews(partialModel, CATALOG, [frame]);
  assert.equal(r3.ok, true);
  assert.equal(r3.views[0].status, 'uncertain');
  assert.equal(r3.views[0].transform, null);
  assert.ok(
    r3.views[0].reasons.includes('poor-silhouette-fit') || r3.views[0].reasons.includes('low-mask-recall'),
  );
});

test('color independence and strict determinism (no timestamps, bit-for-bit repeatable)', () => {
  const framesA = [
    makeSyntheticFrame({
      photoId: 'det_0',
      trueAz: 10,
      trueEl: 5,
      declaredAz: 0,
      declaredEl: 5,
      warp: { scale: 0.72, dx: 20, dy: 15, roll: 6 },
    }),
    makeSyntheticFrame({
      photoId: 'det_top',
      kind: 'top',
      trueAz: 0,
      trueEl: 88,
      warp: { scale: 0.68, dx: 18, dy: 22, roll: 132 },
    }),
  ];

  // Perturb all expected colors and photo RGBA bytes — must have ZERO effect on registration
  const recoloredModel = {
    parts: ASYM_MODEL.parts.map((p, i) => ({ ...p, color: [1, 2, 4, 14, 15][i % 5] })),
  };
  const framesB = framesA.map((f) => {
    const rgba = new Uint8Array(f.rgba.length);
    for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 73) & 255;
    return { ...f, rgba, mask: new Uint8Array(f.mask) };
  });

  const run1 = registerViews(ASYM_MODEL, CATALOG, framesA);
  const run2 = registerViews(ASYM_MODEL, CATALOG, framesA);
  const runRecolored = registerViews(recoloredModel, CATALOG, framesB);

  const stripBuffers = (r) => ({
    ...r,
    views: r.views.map(({ owners, ...rest }) => rest),
  });

  const json1 = JSON.stringify(stripBuffers(run1));
  const json2 = JSON.stringify(stripBuffers(run2));
  const jsonRecolored = JSON.stringify(stripBuffers(runRecolored));

  assert.equal(json1, json2, 'repeated runs must be bit-for-bit deterministic');
  assert.equal(json1, jsonRecolored, 'colors and RGBA pixels must not influence registration');
  for (let i = 0; i < run1.views.length; i++) {
    assert.deepEqual(run1.views[i].owners, run2.views[i].owners);
    assert.deepEqual(run1.views[i].owners, runRecolored.views[i].owners);
  }
  assert.equal(/durationMs|timestamp|D:\\|C:\\/i.test(json1), false, 'output must not leak timestamps or paths');
});
