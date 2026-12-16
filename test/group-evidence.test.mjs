/**
 * Phase 37 Task B unit tests: `compareGroupEvidence` rigid group multiview geometric evidence.
 *
 * Self-contained in memory (zero external files, zero `out/`, zero network, zero Phase 36 test edits).
 * Covers:
 * - G01: Rigid two-part moves (incl. SNOT member, non-root changes[0], real registerViews, bbox expansion, unchanged bystanders, union without double-counting, no fake partId)
 * - G02: Rigid 90/180/270 rotations around anchor (metric stud space with PLATE=0.4 via rotateLocalVec/partCenter) and arbitrary baseline shifts
 * - G03: Group self-occlusion, internal seam ties vs external bystander ties
 * - G04: Unchanged silhouette swapping owners (opaque owner permutation) and color blindness
 * - G05: Hidden/sliver-only groups, hiding a removed member behind others while partner stays visible, off-canvas clipping vs bounded expansion
 * - G06: Duplicate SHA-256, near-coincident angles (0/360 wrap, pole collapse, roll-only), and supporting + veto view
 * - G07: Invalid transforms (shear, scale, orientation mismatch, rotation mismatch), provenance & integrity rejections (recolor, replacement, metadata edits, nonmembers, omissions, unknown pose, injected transform, unsupported rigid constraints)
 * - G08: Zero input mutation & strict byte-for-byte determinism
 * - G09: Underconstrained registration / camera-vs-movement ambiguity (abstains with clear reason & actionable retake guidance without false regression, single fixed registration)
 * - G10: Controls (genuine shared camera yaw offsets NOT distrusted, shifted/zoomed framing, strong regression veto with reliable camera, mixed trustworthy + biased views, locked roll preservation, and ambiguity determinism)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  compareGroupEvidence,
  GROUP_EVIDENCE_FORMAT,
  GROUP_EVIDENCE_VERSION,
  GROUP_EVIDENCE_THRESHOLDS,
  GROUP_EVIDENCE_LIMITATIONS,
} from '../src/core/repair/group-evidence.js';
import {
  registerViews,
  REGISTER_PAD,
  buildWarpTransformStep,
} from '../src/core/photos/register-views.js';
import {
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
    base10x8: { size: [10, 8], h: 3, kind: 'brick' },
    wall6x1h6: { size: [6, 1], h: 6, kind: 'brick' },
    wall8x1h6: { size: [8, 1], h: 6, kind: 'brick' },
    wall8x1h5: { size: [8, 1], h: 5, kind: 'brick' },
    pillar2x2h6: { size: [2, 2], h: 6, kind: 'brick' },
    b1x1: { size: [1, 1], h: 3, kind: 'brick' },
    b1x2: { size: [1, 2], h: 3, kind: 'brick' },
    b2x1: { size: [2, 1], h: 3, kind: 'brick' },
    b1x4: { size: [1, 4], h: 3, kind: 'brick' },
    b2x2: { size: [2, 2], h: 3, kind: 'brick' },
    b2x4: { size: [2, 4], h: 3, kind: 'brick' },
    b2x8: { size: [8, 2], h: 3, kind: 'brick' },
    b3x1h6: { size: [3, 1], h: 6, kind: 'brick' },
    p1x1: { size: [1, 1], h: 1, kind: 'plate' },
    p1x2: { size: [1, 2], h: 1, kind: 'plate' },
    p2x2: { size: [2, 2], h: 1, kind: 'plate' },
    ghost: { size: [1, 1], h: 1, kind: 'brick', occupies: false },
  },
};

function sha64(tag) {
  return createHash('sha256').update(String(tag)).digest('hex');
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

function poseOf(part) {
  return {
    part: part.part,
    at: [...part.at],
    rot: part.rot ?? 0,
    up: part.up ?? '+y',
    ...(part.snot !== undefined ? { snot: part.snot } : {}),
    ...(part.rootAt !== undefined ? { rootAt: [...part.rootAt] } : {}),
    ...(part.snap !== undefined ? { snap: { ...part.snap } } : {}),
  };
}

function makeGroupTrial(trialId, groupId, memberIds, kind, changes, extra = {}) {
  return {
    trialId,
    groupId,
    memberIds,
    kind,
    changes,
    rotation: 0,
    status: 'feasible',
    reasons: ['synthetic-feasible'],
    identityAccepted: false,
    ...extra,
  };
}

function assertGroupComparisonContract(comp) {
  assert.equal(comp.identityAccepted, false);
  assert.equal(Object.prototype.hasOwnProperty.call(comp, 'partId'), false, 'GroupComparison must use groupId only, never fake partId');
  assert.equal(typeof comp.groupId, 'string');
  assert.equal(
    Math.round((comp.beforeError - comp.afterError) * 100),
    Math.round(comp.netPixels * 100),
    `trial ${comp.trialId}: beforeError - afterError must equal netPixels`,
  );
  for (const v of comp.views) {
    if (v.verdict !== 'unusable' || v.clipped) {
      assert.equal(v.beforeError - v.afterError, v.gainedPixels - v.lostPixels);
      assert.equal(v.netPixels, v.gainedPixels - v.lostPixels);
      assert.equal(v.changedPixels, v.gainedPixels + v.lostPixels);
    }
  }
}

function assertNoDenseBuffersInResult(obj) {
  const stack = [obj];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    assert.ok(!ArrayBuffer.isView(cur), 'returned report must not contain TypedArrays');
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

test('G01 rigid two-part move (non-root changes[0], real registerViews, union without double-count, unchanged bystanders)', () => {
  const bystanders = [
    { id: 'base', part: 'base10x8', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0, up: '+y' },
    { id: 'fin', part: 'b3x1h6', color: 1, at: [2, 3, 0], rot: 0, up: '+y' },
  ];
  const wrongBot = { id: 'pod_bot', part: 'b2x2', color: 14, at: [7, 3, 5], rot: 0, up: '+y', module: 'pod' };
  const wrongTop = { id: 'pod_top', part: 'b1x2', color: 2, at: [7, 6, 5], rot: 0, up: '+y', module: 'pod', snap: { on: 'pod_bot', stud: 0, receptor: 0 } };
  const trueBot = { ...wrongBot, at: [5, 3, 5] };
  const trueTop = { ...wrongTop, at: [5, 6, 5] };

  const baseline = { parts: [...bystanders, wrongBot, wrongTop] };
  const truth = { parts: [...bystanders, trueBot, trueTop] };

  // Real Phase 35 registerViews across 3 exterior views + top view (where pod_top overlaps pod_bot!)
  const viewDefs = [
    { photoId: 'v_front', az: 0, el: 0, kind: 'exterior' },
    { photoId: 'v_right', az: 90, el: 0, kind: 'exterior' },
    { photoId: 'v_back', az: 180, el: 0, kind: 'exterior' },
    { photoId: 'v_top', az: 0, el: 89.9, kind: 'top' },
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
  assert.equal(reg.stats.registered, 4);
  const contexts = frames.map((frame, i) => ({ frame, registration: reg.views[i] }));

  // Intentionally put child `pod_top` at changes[0] (NOT root) and `pod_bot` at changes[1]
  const fixTrial = makeGroupTrial(
    'gt_fix',
    'module:pod',
    ['pod_bot', 'pod_top'],
    'move',
    [
      { partId: 'pod_top', before: poseOf(wrongTop), after: poseOf(trueTop) },
      { partId: 'pod_bot', before: poseOf(wrongBot), after: poseOf(trueBot) },
    ],
    { anchor: { parentId: 'base', partId: 'pod_bot', stud: 0, receptor: 0 } },
  );

  // Wrong move trial shifting group further outward -> must regress
  const worseBot = { ...wrongBot, at: [9, 3, 5] };
  const worseTop = { ...wrongTop, at: [9, 6, 5] };
  const worseTrial = makeGroupTrial(
    'gt_worse',
    'module:pod',
    ['pod_bot', 'pod_top'],
    'move',
    [
      { partId: 'pod_bot', before: poseOf(wrongBot), after: poseOf(worseBot) },
      { partId: 'pod_top', before: poseOf(wrongTop), after: poseOf(worseTop) },
    ],
  );

  const res = compareGroupEvidence(baseline, CATALOG, contexts, [fixTrial, worseTrial]);
  assert.equal(res.ok, true);
  assert.equal(res.format, GROUP_EVIDENCE_FORMAT);
  assert.equal(res.version, GROUP_EVIDENCE_VERSION);
  assert.equal(res.comparisons.length, 2);
  assertNoDenseBuffersInResult(res);

  const [cFix, cWorse] = res.comparisons;
  assert.equal(cFix.groupId, 'module:pod');
  assert.equal(cFix.verdict, 'improved');
  assert.ok(cFix.supportViews >= 2, `expected >=2 independent support views, got ${cFix.supportViews}`);
  assert.equal(cFix.regressViews, 0);
  assert.ok(cFix.netPixels > 20);
  assert.ok(cFix.reasons.includes('multi-view-geometric-gain'));
  assertGroupComparisonContract(cFix);

  // Verify union without double-counting:
  // In v_front, pod_bot and pod_top both shift in X, and candUniqueFgPixels equals photo fg of the pair once.
  const frontView = cFix.views.find((v) => v.photoId === 'v_front');
  assert.equal(frontView.verdict, 'support');
  assert.equal(frontView.candUniqueFgPixels, frontView.candUniquePixels, 'group candUniqueFgPixels matches photo fg');

  assert.equal(cWorse.verdict, 'regressed');
  assert.ok(cWorse.regressViews >= 1);
  assert.ok(cWorse.netPixels < 0);
  assertGroupComparisonContract(cWorse);
});

test('G02 rigid 90/180/270 rotations (incl. SNOT up rotation via rotateLocalVec/partCenter) and arbitrary baseline shifts', () => {
  // Group rotates +90° around anchor center [5, 1.2, 3] of arm_base:
  // - arm_base (b2x2 at [4,3,2], rot:0) -> [4,3,2], rot:90
  // - arm_ext  (b2x2 at [6,3,2], rot:0) -> [4,3,0], rot:90
  // - arm_snot (p1x2 at [4,2,4], rot:0, up:'+z', snot:0) -> [6,2,3], rot:90, up:'+x', snot:0
  const baseParts = [
    { id: 'base', part: 'base10x8', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'pillar', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0, up: '+y' },
  ];
  const gBase0 = { id: 'arm_base', part: 'b2x2', color: 14, at: [4, 3, 2], rot: 0, up: '+y' };
  const gExt0 = { id: 'arm_ext', part: 'b2x2', color: 1, at: [6, 3, 2], rot: 0, up: '+y' };
  const gSnot0 = { id: 'arm_snot', part: 'p1x2', color: 2, at: [4, 2, 4], rot: 0, up: '+z', snot: 0 };

  const gBase90 = { ...gBase0, rot: 90 };
  const gExt90 = { ...gExt0, at: [4, 3, 0], rot: 90 };
  const gSnot90 = { ...gSnot0, at: [6, 2, 3], rot: 90, up: '+x', snot: 0 };

  // Combined 180° rotation + [+2, 0, +2] arbitrary shift
  const gBase180 = { ...gBase0, at: [6, 3, 4], rot: 180 };
  const gExt180 = { ...gExt0, at: [4, 3, 4], rot: 180 };
  const gSnot180Exact = { ...gSnot0, at: [7, 2, 4], rot: 180, up: '-z', snot: 0 };

  // Also 270° rotation around anchor center [5, 1.2, 3]:
  // rotXZ(x, z, 270) = [-z, x]
  // - arm_base: [4,3,2], rot: 270
  // - arm_ext center [7,3,3] -> rel [+2, 0] -> [0, +2] -> [5,3,5] -> at: [4,3,4], rot: 270
  // - arm_snot center [4.5, 4.5, 4] -> rel [-0.5, +1.0] -> [-1.0, -0.5] -> [4.0, 4.5, 2.5], up: '-x', rot: 90?
  //   Let's check up='-x': rotateLocalVec(lx,ly,lz,rot,'-x') = [-y1, x1, z1].
  //   Under R_y(270): ex=[0,0,1], ey=[-1,0,0], ez=[0,-1,0] -> x1=0,z1=1 for ex; x1=-1,z1=0 for ez -> rot=270!
  const gBase270 = { ...gBase0, rot: 270 };
  const gExt270 = { ...gExt0, at: [4, 3, 4], rot: 270 };
  const gSnot270 = { ...gSnot0, at: [4, 2, 2], rot: 270, up: '-x', snot: 0 };

  const rotBaseModel = { parts: [...baseParts, gBase0, gExt0, gSnot0] };
  const rotTruthModel = { parts: [...baseParts, gBase90, gExt90, gSnot90] };

  const rotContexts = [
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rotTruthModel, photoId: 'rf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rotTruthModel, photoId: 'rr', az: 90, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rotTruthModel, photoId: 'rb', az: 180, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rotTruthModel, photoId: 'rl', az: 270, el: 0 }),
  ];
  const rotTrial = makeGroupTrial(
    'gt_rot90',
    'branch:arm_base',
    ['arm_base', 'arm_ext', 'arm_snot'],
    'rotate',
    [
      { partId: 'arm_base', before: poseOf(gBase0), after: poseOf(gBase90) },
      { partId: 'arm_ext', before: poseOf(gExt0), after: poseOf(gExt90) },
      { partId: 'arm_snot', before: poseOf(gSnot0), after: poseOf(gSnot90) },
    ],
    { rotation: 90 },
  );

  const rotRes = compareGroupEvidence(rotBaseModel, CATALOG, rotContexts, [rotTrial]);
  assert.equal(rotRes.ok, true);
  assert.equal(rotRes.comparisons[0].verdict, 'improved');
  assert.ok(rotRes.comparisons[0].supportViews >= 2);
  assert.equal(rotRes.comparisons[0].regressViews, 0);
  assertGroupComparisonContract(rotRes.comparisons[0]);

  // Combined 180° rotation + [+2, 0, +2] arbitrary shift
  const combTruthModel = { parts: [...baseParts, gBase180, gExt180, gSnot180Exact] };
  const combContexts = [
    makeContextPair({ baselineModel: rotBaseModel, truthModel: combTruthModel, photoId: 'cf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: combTruthModel, photoId: 'cr', az: 90, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: combTruthModel, photoId: 'cb', az: 180, el: 0 }),
  ];
  const combTrial = makeGroupTrial(
    'gt_comb180',
    'branch:arm_base',
    ['arm_base', 'arm_ext', 'arm_snot'],
    'combined',
    [
      { partId: 'arm_snot', before: poseOf(gSnot0), after: poseOf(gSnot180Exact) },
      { partId: 'arm_base', before: poseOf(gBase0), after: poseOf(gBase180) },
      { partId: 'arm_ext', before: poseOf(gExt0), after: poseOf(gExt180) },
    ],
    { rotation: 180 },
  );
  const combRes = compareGroupEvidence(rotBaseModel, CATALOG, combContexts, [combTrial]);
  assert.equal(combRes.ok, true);
  assert.equal(combRes.comparisons[0].verdict, 'improved');
  assert.ok(combRes.comparisons[0].supportViews >= 2);
  assertGroupComparisonContract(combRes.comparisons[0]);

  // 270° rotation test
  const rot270Truth = { parts: [...baseParts, gBase270, gExt270, gSnot270] };
  const rot270Ctx = [
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rot270Truth, photoId: 'r270_f', az: 0, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rot270Truth, photoId: 'r270_r', az: 90, el: 0 }),
    makeContextPair({ baselineModel: rotBaseModel, truthModel: rot270Truth, photoId: 'r270_l', az: 270, el: 0 }),
  ];
  const rot270Trial = makeGroupTrial(
    'gt_rot270',
    'branch:arm_base',
    ['arm_base', 'arm_ext', 'arm_snot'],
    'rotate',
    [
      { partId: 'arm_base', before: poseOf(gBase0), after: poseOf(gBase270) },
      { partId: 'arm_ext', before: poseOf(gExt0), after: poseOf(gExt270) },
      { partId: 'arm_snot', before: poseOf(gSnot0), after: poseOf(gSnot270) },
    ],
    { rotation: 270 },
  );
  const rot270Res = compareGroupEvidence(rotBaseModel, CATALOG, rot270Ctx, [rot270Trial]);
  assert.equal(rot270Res.ok, true);
  assert.equal(rot270Res.comparisons[0].verdict, 'improved');
  assert.ok(rot270Res.comparisons[0].supportViews >= 2);

  // Arbitrary baseline shift (+12 X, +9 plates Y, +10 Z) with unchanged bystanders
  const shiftBase = {
    parts: [
      { id: 'base', part: 'base10x8', color: 71, at: [10, 9, 10], rot: 0, up: '+y' },
      { id: 'pillar', part: 'pillar2x2h6', color: 4, at: [10, 12, 10], rot: 0, up: '+y' },
      { id: 'sA', part: 'b2x2', color: 14, at: [18, 12, 12], rot: 0, up: '+y' },
      { id: 'sB', part: 'b1x2', color: 1, at: [18, 15, 12], rot: 0, up: '+y' },
    ],
  };
  const shiftTruth = {
    parts: [
      shiftBase.parts[0],
      shiftBase.parts[1],
      { ...shiftBase.parts[2], at: [14, 12, 12] },
      { ...shiftBase.parts[3], at: [14, 15, 12] },
    ],
  };
  const shiftCtx = [
    makeContextPair({ baselineModel: shiftBase, truthModel: shiftTruth, photoId: 'sh_f', az: 0, el: 0 }),
    makeContextPair({ baselineModel: shiftBase, truthModel: shiftTruth, photoId: 'sh_b', az: 180, el: 0 }),
  ];
  const shiftTrial = makeGroupTrial('gt_shift', 'module:shifted', ['sA', 'sB'], 'move', [
    { partId: 'sA', before: poseOf(shiftBase.parts[2]), after: poseOf(shiftTruth.parts[2]) },
    { partId: 'sB', before: poseOf(shiftBase.parts[3]), after: poseOf(shiftTruth.parts[3]) },
  ]);
  const shiftRes = compareGroupEvidence(shiftBase, CATALOG, shiftCtx, [shiftTrial]);
  assert.equal(shiftRes.ok, true);
  assert.equal(shiftRes.comparisons[0].verdict, 'improved');
  assert.equal(shiftRes.comparisons[0].supportViews, 2);
});

test('G03 group self-occlusion, internal co-planar seam ties vs external bystander ties', () => {
  // Part 1: Self-occlusion + internal seam tie!
  // Group { front_half, back_half } side-by-side in X sharing seam x=6 ([4,3,4] and [6,3,4]),
  // plus stacked/occluded member behind front_half in az=0: [4,3,2].
  // Move entire group -2 in X to [2,3,4], [4,3,4], [2,3,2].
  const base = { id: 'base', part: 'base10x8', color: 71, at: [0, 0, 0], rot: 0, up: '+y' };
  const bL = { id: 'g_left', part: 'b2x2', color: 4, at: [4, 3, 4], rot: 0, up: '+y' };
  const bR = { id: 'g_right', part: 'b2x2', color: 14, at: [6, 3, 4], rot: 0, up: '+y' };
  const bOcc = { id: 'g_behind', part: 'b2x2', color: 1, at: [4, 3, 2], rot: 0, up: '+y' };
  const tL = { ...bL, at: [2, 3, 4] };
  const tR = { ...bR, at: [4, 3, 4] };
  const tOcc = { ...bOcc, at: [2, 3, 2] };

  const selfBase = { parts: [base, bL, bR, bOcc] };
  const selfTruth = { parts: [base, tL, tR, tOcc] };
  const selfCtx = [
    makeContextPair({ baselineModel: selfBase, truthModel: selfTruth, photoId: 'sf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: selfBase, truthModel: selfTruth, photoId: 'sr', az: 90, el: 0 }),
    makeContextPair({ baselineModel: selfBase, truthModel: selfTruth, photoId: 'sb', az: 180, el: 0 }),
  ];
  const selfTrial = makeGroupTrial(
    'gt_self_occ',
    'module:cluster',
    ['g_left', 'g_right', 'g_behind'],
    'move',
    [
      { partId: 'g_left', before: poseOf(bL), after: poseOf(tL) },
      { partId: 'g_right', before: poseOf(bR), after: poseOf(tR) },
      { partId: 'g_behind', before: poseOf(bOcc), after: poseOf(tOcc) },
    ],
  );
  const selfRes = compareGroupEvidence(selfBase, CATALOG, selfCtx, [selfTrial]);
  assert.equal(selfRes.ok, true);
  assert.equal(selfRes.comparisons[0].verdict, 'improved');
  assert.ok(selfRes.comparisons[0].supportViews >= 2);
  assert.ok(selfRes.comparisons[0].views.every((v) => v.verdict !== 'unusable'), 'internal seam ties must not trigger unattributed-silhouette-change');
  assertGroupComparisonContract(selfRes.comparisons[0]);

  // Part 2: External bystander tie (-2 tie with bystander `mate` at exact same position) -> zero credit!
  const tieModel = {
    parts: [
      { id: 'floor', part: 'base6x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
      { id: 'mate', part: 'b2x2', color: 2, at: [2, 3, 4], rot: 0, up: '+y' },
      { id: 'tA', part: 'b2x2', color: 14, at: [2, 3, 4], rot: 0, up: '+y' },
      { id: 'tB', part: 'b1x1', color: 4, at: [2, 6, 4], rot: 0, up: '+y' },
    ],
  };
  const tieCtx = [
    makeContextPair({ baselineModel: tieModel, truthModel: tieModel, photoId: 'tf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: tieModel, truthModel: tieModel, photoId: 'tr', az: 90, el: 0 }),
  ];
  const tieTrial = makeGroupTrial(
    'gt_ext_tie',
    'module:tied',
    ['tA', 'tB'],
    'rotate',
    [
      { partId: 'tA', before: poseOf(tieModel.parts[2]), after: { ...poseOf(tieModel.parts[2]), rot: 90 } },
      { partId: 'tB', before: poseOf(tieModel.parts[3]), after: { ...poseOf(tieModel.parts[3]), at: [2, 6, 5], rot: 90 } },
    ],
    { rotation: 90 },
  );
  const tieRes = compareGroupEvidence(tieModel, CATALOG, tieCtx, [tieTrial]);
  assert.equal(tieRes.ok, true);
  assert.notEqual(tieRes.comparisons[0].verdict, 'improved');
  assert.equal(tieRes.comparisons[0].supportViews, 0);
});

test('G04 unchanged silhouette swapping owners (opaque owner permutation) and RGBA color blindness', () => {
  const b1 = { id: 'pL', part: 'b2x2', color: 4, at: [2, 3, 2], rot: 0, up: '+y' };
  const b2 = { id: 'pR', part: 'b2x2', color: 14, at: [4, 3, 2], rot: 0, up: '+y' };
  const model = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
      b1,
      b2,
    ],
  };
  const swapTrial = makeGroupTrial(
    'gt_swap',
    'module:pair',
    ['pL', 'pR'],
    'rotate',
    [
      { partId: 'pL', before: poseOf(b1), after: { ...poseOf(b1), at: [4, 3, 2], rot: 180 } },
      { partId: 'pR', before: poseOf(b2), after: { ...poseOf(b2), at: [2, 3, 2], rot: 180 } },
    ],
    { rotation: 180 },
  );

  const ctxRed = [
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'c1', az: 0, el: 0, rgbaFill: [220, 20, 20] }),
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'c2', az: 90, el: 0, rgbaFill: [220, 20, 20] }),
  ];
  const ctxBlue = [
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'c1', az: 0, el: 0, rgbaFill: [20, 20, 220] }),
    makeContextPair({ baselineModel: model, truthModel: model, photoId: 'c2', az: 90, el: 0, rgbaFill: [20, 20, 220] }),
  ];

  const rRed = compareGroupEvidence(model, CATALOG, ctxRed, [swapTrial]);
  const rBlue = compareGroupEvidence(model, CATALOG, ctxBlue, [swapTrial]);
  assert.equal(rRed.ok, true);
  assert.deepEqual(rRed, rBlue, 'photo RGBA color must have ZERO effect on group evidence');

  const comp = rRed.comparisons[0];
  assert.equal(comp.verdict, 'inconclusive');
  assert.equal(comp.supportViews, 0);
  assert.equal(comp.netPixels, 0);
  assert.equal(comp.changedPixels, 0);
  assert.ok(comp.reasons.includes('identical-projection'));
  assertGroupComparisonContract(comp);
});

test('G05 hidden/sliver-only groups, member hiding behind others, and off-canvas clipping vs bounded expansion', () => {
  // 1) Hiding an entire protruding group inside closed box walls
  const boxWalls = [
    { id: 'floor', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'wF', part: 'wall6x1h6', color: 71, at: [0, 3, 5], rot: 0, up: '+y' },
    { id: 'wB', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 0, up: '+y' },
    { id: 'wL', part: 'wall6x1h6', color: 71, at: [0, 3, 0], rot: 90, up: '+y' },
    { id: 'wR', part: 'wall6x1h6', color: 71, at: [5, 3, 0], rot: 90, up: '+y' },
  ];
  const strayA = { id: 'strayA', part: 'b2x2', color: 4, at: [8, 3, 2], rot: 0, up: '+y' };
  const strayB = { id: 'strayB', part: 'b1x2', color: 14, at: [8, 6, 2], rot: 0, up: '+y' };
  const hideBase = { parts: [...boxWalls, strayA, strayB] };
  const hideTruth = { parts: [...boxWalls] };
  const hideCtx = [
    makeContextPair({ baselineModel: hideBase, truthModel: hideTruth, photoId: 'hf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: hideBase, truthModel: hideTruth, photoId: 'hb', az: 180, el: 0 }),
  ];
  const hideAllTrial = makeGroupTrial(
    'gt_hide_all',
    'module:strays',
    ['strayA', 'strayB'],
    'move',
    [
      { partId: 'strayA', before: poseOf(strayA), after: { ...poseOf(strayA), at: [2, 3, 2] } },
      { partId: 'strayB', before: poseOf(strayB), after: { ...poseOf(strayB), at: [2, 6, 2] } },
    ],
  );
  const hideRes = compareGroupEvidence(hideBase, CATALOG, hideCtx, [hideAllTrial]);
  assert.equal(hideRes.ok, true);
  assert.equal(hideRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(hideRes.comparisons[0].supportViews, 0);
  assert.ok(hideRes.comparisons[0].reasons.includes('candidate-hidden'));

  // 2) Hiding ONE removed member (`strayOut`) inside the box while partner (`shield`) stays visible outside!
  const shield = { id: 'shield', part: 'b2x2', color: 1, at: [5, 3, 2], rot: 0, up: '+y' };
  const strayOut = { id: 'strayOut', part: 'b2x2', color: 4, at: [8, 3, 2], rot: 0, up: '+y' };
  const memHideBase = { parts: [...boxWalls, shield, strayOut] };
  const memHideTruth = { parts: [...boxWalls, shield] };
  const memHideCtx = [
    makeContextPair({ baselineModel: memHideBase, truthModel: memHideTruth, photoId: 'mf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: memHideBase, truthModel: memHideTruth, photoId: 'mb', az: 180, el: 0 }),
  ];
  // Rotate {shield, strayOut} by 180° around shield center [6, 1.2, 3]: shield stays at [5,3,2], strayOut hides at [2,3,2]!
  const memHideTrial = makeGroupTrial(
    'gt_hide_member',
    'module:pair',
    ['shield', 'strayOut'],
    'rotate',
    [
      { partId: 'shield', before: poseOf(shield), after: { ...poseOf(shield), rot: 180 } },
      { partId: 'strayOut', before: poseOf(strayOut), after: { ...poseOf(strayOut), at: [2, 3, 2], rot: 180 } },
    ],
    { rotation: 180 },
  );
  const memHideRes = compareGroupEvidence(memHideBase, CATALOG, memHideCtx, [memHideTrial]);
  assert.equal(memHideRes.ok, true);
  assert.equal(memHideRes.comparisons[0].verdict, 'inconclusive', 'hiding removed member behind wall while partner stays visible must NOT improve');
  assert.equal(memHideRes.comparisons[0].supportViews, 0);
  assert.ok(memHideRes.comparisons[0].reasons.includes('candidate-member-hidden'));

  // 3) Sliver-only group (< 4 unique fg pixels visible above a 5-plate wall)
  const sliverWalls = [
    { id: 'floor', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'wF', part: 'wall8x1h5', color: 71, at: [0, 3, 5], rot: 0, up: '+y' },
    { id: 'wB', part: 'wall8x1h5', color: 71, at: [0, 3, 0], rot: 0, up: '+y' },
  ];
  // Stray protruding at [8,3,2]; candidate tucks it behind wF/wB at [2,7,2] (1x1+1x1 tiny sliver above 5-plate wall -> <4 px at w=48)
  const slivA = { id: 'slivA', part: 'b2x2', color: 4, at: [8, 3, 2], rot: 0, up: '+y' };
  const slivB = { id: 'slivB', part: 'b1x1', color: 14, at: [8, 6, 2], rot: 0, up: '+y' };
  const slivBase = { parts: [...sliverWalls, slivA, slivB] };
  const slivTruth = { parts: [...sliverWalls] };
  const slivCtx = [
    makeContextPair({ baselineModel: slivBase, truthModel: slivTruth, photoId: 'sl_f', az: 0, el: 0, w: 48, h: 48, transform: { scale: 0.85, dx: 3.6, dy: 3.6, roll: 0 } }),
    makeContextPair({ baselineModel: slivBase, truthModel: slivTruth, photoId: 'sl_b', az: 180, el: 0, w: 48, h: 48, transform: { scale: 0.85, dx: 3.6, dy: 3.6, roll: 0 } }),
  ];
  const slivTrial = makeGroupTrial(
    'gt_sliver',
    'module:sliver',
    ['slivA', 'slivB'],
    'move',
    [
      { partId: 'slivA', before: poseOf(slivA), after: { ...poseOf(slivA), at: [2, 3, 2] } },
      { partId: 'slivB', before: poseOf(slivB), after: { ...poseOf(slivB), at: [2, 6, 2] } },
    ],
  );
  const slivRes = compareGroupEvidence(slivBase, CATALOG, slivCtx, [slivTrial]);
  assert.equal(slivRes.ok, true);
  assert.equal(slivRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(slivRes.comparisons[0].supportViews, 0);

  // 4) Off-canvas clipping (near & far past 512px) vs bounded expansion inside zoomed-out photo canvas
  const offBaseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0, up: '+y' },
  ];
  const oA = { id: 'oA', part: 'b2x2', color: 14, at: [8, 3, 2], rot: 0, up: '+y' };
  const oB = { id: 'oB', part: 'b1x2', color: 1, at: [8, 6, 2], rot: 0, up: '+y' };
  const offBase = { parts: [...offBaseParts, oA, oB] };
  const offTruth = { parts: [...offBaseParts] };
  const tightCtx = [
    makeContextPair({ baselineModel: offBase, truthModel: offTruth, photoId: 'ocf', az: 0, el: 0, transform: { scale: 1, dx: 0, dy: 0, roll: 0 } }),
    makeContextPair({ baselineModel: offBase, truthModel: offTruth, photoId: 'ocb', az: 180, el: 0, transform: { scale: 1, dx: 0, dy: 0, roll: 0 } }),
  ];
  const offNear = makeGroupTrial('gt_off_near', 'module:out', ['oA', 'oB'], 'move', [
    { partId: 'oA', before: poseOf(oA), after: { ...poseOf(oA), at: [16, 3, 2] } },
    { partId: 'oB', before: poseOf(oB), after: { ...poseOf(oB), at: [16, 6, 2] } },
  ]);
  const offFar = makeGroupTrial('gt_off_far', 'module:out', ['oA', 'oB'], 'move', [
    { partId: 'oA', before: poseOf(oA), after: { ...poseOf(oA), at: [200, 3, 2] } },
    { partId: 'oB', before: poseOf(oB), after: { ...poseOf(oB), at: [200, 6, 2] } },
  ]);
  const offRes = compareGroupEvidence(offBase, CATALOG, tightCtx, [offNear, offFar]);
  assert.equal(offRes.ok, true);
  for (const comp of offRes.comparisons) {
    assert.notEqual(comp.verdict, 'improved');
    assert.equal(comp.supportViews, 0);
    assert.equal(comp.clippedViews, 2);
    assert.ok(comp.netPixels <= 5);
    assert.ok(comp.views.every((v) => v.clipped === true && v.targetOffCanvasPixels > 0));
    assertGroupComparisonContract(comp);
  }

  // Positive control: zoomed-out photo canvas permits outward expansion inside photo bounds
  const outTruth = { parts: [...offBaseParts, { ...oA, at: [10, 3, 2] }, { ...oB, at: [10, 6, 2] }] };
  const zoCtx = [
    makeContextPair({ baselineModel: offBase, truthModel: outTruth, photoId: 'zof', az: 0, el: 0, transform: { scale: 0.65, dx: 22.4, dy: 22.4, roll: 0 } }),
    makeContextPair({ baselineModel: offBase, truthModel: outTruth, photoId: 'zob', az: 180, el: 0, transform: { scale: 0.65, dx: 22.4, dy: 22.4, roll: 0 } }),
  ];
  const zoTrial = makeGroupTrial('gt_outward_ok', 'module:out', ['oA', 'oB'], 'move', [
    { partId: 'oA', before: poseOf(oA), after: { ...poseOf(oA), at: [10, 3, 2] } },
    { partId: 'oB', before: poseOf(oB), after: { ...poseOf(oB), at: [10, 6, 2] } },
  ]);
  const zoRes = compareGroupEvidence(offBase, CATALOG, zoCtx, [zoTrial]);
  assert.equal(zoRes.ok, true);
  assert.equal(zoRes.comparisons[0].verdict, 'improved');
  assert.equal(zoRes.comparisons[0].clippedViews, 0);
  assert.equal(zoRes.comparisons[0].supportViews, 2);
});

test('G06 duplicate SHA, near angles (wrap/pole/roll), and supporting + veto view', () => {
  const baseParts = [
    { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0, up: '+y' },
  ];
  const bA = { id: 'gA', part: 'b2x2', color: 14, at: [7, 3, 2], rot: 0, up: '+y' };
  const bB = { id: 'gB', part: 'b1x2', color: 2, at: [7, 6, 2], rot: 0, up: '+y' };
  const tA = { ...bA, at: [5, 3, 2] };
  const tB = { ...bB, at: [5, 6, 2] };
  const baseline = { parts: [...baseParts, bA, bB] };
  const truth = { parts: [...baseParts, tA, tB] };

  const trial = makeGroupTrial('gt_mv', 'module:g', ['gA', 'gB'], 'move', [
    { partId: 'gA', before: poseOf(bA), after: poseOf(tA) },
    { partId: 'gB', before: poseOf(bB), after: poseOf(tB) },
  ]);

  // 1) Duplicate SHA-256 across opposite directions -> collapses to 1 group, netPixels not doubled
  const sharedSha = sha64('dup-group-photo');
  const dupRes = compareGroupEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'd1', sha256: sharedSha, az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'd2', sha256: sharedSha, az: 180, el: 0 }),
  ], [trial]);
  const singleRes = compareGroupEvidence(baseline, CATALOG, [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 's1', az: 0, el: 0 }),
  ], [trial]);
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.stats.duplicateShaViews, 1);
  assert.equal(dupRes.stats.independentViewGroups, 1);
  assert.equal(dupRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(dupRes.comparisons[0].supportViews, 1);
  assert.equal(dupRes.comparisons[0].rawSupportViews, 2);
  assert.equal(dupRes.comparisons[0].netPixels, singleRes.comparisons[0].netPixels);
  assert.ok(dupRes.comparisons[0].reasons.includes('duplicate-or-coincident-views-collapsed'));

  // 2) Near-angle collapse (355° vs 5°, pole el=88 az=0 vs az=180, roll-only)
  for (const nearCtx of [
    [
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'w1', az: 355, el: 0 }),
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'w2', az: 5, el: 0 }),
    ],
    [
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'p1', kind: 'top', az: 0, el: 88 }),
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'p2', kind: 'top', az: 180, el: 88 }),
    ],
    [
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'r1', az: 0, el: 0, roll: 0 }),
      makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'r2', az: 0, el: 0, roll: 90 }),
    ],
  ]) {
    const r = compareGroupEvidence(baseline, CATALOG, nearCtx, [trial]);
    assert.equal(r.ok, true);
    assert.equal(r.stats.independentViewGroups, 1);
    assert.equal(r.comparisons[0].verdict, 'inconclusive');
  }

  // 3) Two independent supporting views + one veto regression view (wrong Z!) -> regressed
  const vetoBase = {
    parts: [
      ...baseParts,
      { ...bA, at: [4, 3, 2] },
      { ...bB, at: [4, 6, 2] },
    ],
  };
  const vetoTruth = {
    parts: [
      ...baseParts,
      { ...bA, at: [6, 3, 2] },
      { ...bB, at: [6, 6, 2] },
    ],
  };
  const vetoTrial = makeGroupTrial('gt_veto', 'module:g', ['gA', 'gB'], 'move', [
    { partId: 'gA', before: poseOf(vetoBase.parts[2]), after: { ...poseOf(vetoBase.parts[2]), at: [6, 3, 5] } },
    { partId: 'gB', before: poseOf(vetoBase.parts[3]), after: { ...poseOf(vetoBase.parts[3]), at: [6, 6, 5] } },
  ]);
  const vetoRes = compareGroupEvidence(vetoBase, CATALOG, [
    makeContextPair({ baselineModel: vetoBase, truthModel: vetoTruth, photoId: 'vf', az: 0, el: 0 }),
    makeContextPair({ baselineModel: vetoBase, truthModel: vetoTruth, photoId: 'vb', az: 180, el: 0 }),
    makeContextPair({ baselineModel: vetoBase, truthModel: vetoTruth, photoId: 'vr', az: 90, el: 0 }),
  ], [vetoTrial]);
  assert.equal(vetoRes.ok, true);
  assert.equal(vetoRes.comparisons[0].supportViews, 2);
  assert.equal(vetoRes.comparisons[0].regressViews, 1);
  assert.equal(vetoRes.comparisons[0].verdict, 'regressed');
  assert.ok(vetoRes.comparisons[0].reasons.includes('view-regression'));
  assertGroupComparisonContract(vetoRes.comparisons[0]);
});

test('G07 invalid transforms (shear/scale/orientation/rotation mismatch), provenance & integrity rejections', () => {
  const b1 = { id: 'p1', part: 'b2x2', color: 4, at: [2, 3, 2], rot: 0, up: '+y' };
  const b2 = { id: 'p2', part: 'b1x2', color: 14, at: [2, 6, 2], rot: 0, up: '+y' };
  const model = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
      b1,
      b2,
    ],
    mechanisms: [
      { id: 'hinge1', type: 'hinge', parts: ['hinged'], pivot: [0, 0, 0], axis: [0, 1, 0], restAngle: 0 },
    ],
  };
  const modelWithMech = {
    ...model,
    parts: [...model.parts, { id: 'hinged', part: 'b1x2', color: 1, at: [0, 3, 0], rot: 0, up: '+y' }],
  };
  const contexts = [
    makeContextPair({ baselineModel: modelWithMech, truthModel: modelWithMech, photoId: 'v1', az: 0, el: 0 }),
    makeContextPair({ baselineModel: modelWithMech, truthModel: modelWithMech, photoId: 'v2', az: 90, el: 0 }),
  ];

  const badTrials = [
    null,
    { trialId: '', groupId: 'module:g', memberIds: ['p1', 'p2'], kind: 'move', status: 'feasible', changes: [] },
    makeGroupTrial('t_no_gid', '', ['p1', 'p2'], 'move', []),
    makeGroupTrial('t_non_feas', 'module:g', ['p1', 'p2'], 'move', [], { status: 'rejected' }),
    makeGroupTrial('t_replace_kind', 'module:g', ['p1', 'p2'], 'replace', []),
    makeGroupTrial('t_injected_tr', 'module:g', ['p1', 'p2'], 'move', [], { transform: { scale: 1 } }),
    makeGroupTrial('t_singleton', 'module:g', ['p1'], 'move', []),
    makeGroupTrial('t_dup_mem', 'module:g', ['p1', 'p1'], 'move', []),
    makeGroupTrial('t_unk_mem', 'module:g', ['p1', 'constructor'], 'move', []),
    makeGroupTrial('t_mech_mem', 'module:g', ['p1', 'hinged'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
      { partId: 'hinged', before: poseOf(modelWithMech.parts[3]), after: poseOf(modelWithMech.parts[3]) },
    ]),
    makeGroupTrial('t_bad_anchor', 'module:g', ['p1', 'p2'], 'move', [], {
      anchor: { parentId: 'p1', partId: 'p2', stud: 0, receptor: 0 },
    }),
    makeGroupTrial('t_nonmember_chg', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
      { partId: 'base', before: poseOf(model.parts[0]), after: poseOf(model.parts[0]) },
    ]),
    makeGroupTrial('t_omitted_chg', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
    ]),
    makeGroupTrial('t_dup_chg', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
    ]),
    makeGroupTrial('t_recolor', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), color: 1 } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_replace_part', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), part: 'b2x4' } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_meta_edit', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), module: 'hacked' } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_mutates_id', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), id: 'base' } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_unknown_pose', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: { part: 'b2x2', at: [2, 3, 2] }, after: poseOf(b1) },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_bad_rot', 'module:g', ['p1', 'p2'], 'rotate', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), rot: 45 } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ], { rotation: 90 }),
    makeGroupTrial('t_bad_up', 'module:g', ['p1', 'p2'], 'rotate', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), up: '+w' } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ], { rotation: 90 }),
    makeGroupTrial('t_before_mismatch', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: { ...poseOf(b1), at: [0, 0, 0] }, after: poseOf(b1) },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    // Shear / scale (non-rigid relative translation)
    makeGroupTrial('t_shear_scale', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), at: [3, 3, 2] } },
      { partId: 'p2', before: poseOf(b2), after: { ...poseOf(b2), at: [4, 7, 2] } },
    ]),
    // Non-rigid orientation mismatch (p1 rotates 90, p2 stays 0)
    makeGroupTrial('t_orient_mismatch', 'module:g', ['p1', 'p2'], 'rotate', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), rot: 90 } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ], { rotation: 90 }),
    // Rotation claim mismatch (kind='move' with actual rigid 90° rotation)
    makeGroupTrial('t_move_rotates', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), rot: 90 } },
      { partId: 'p2', before: poseOf(b2), after: { ...poseOf(b2), at: [2, 6, 3], rot: 90 } },
    ]),
    // Unrelated external snap attach
    makeGroupTrial('t_bad_snap', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: { ...poseOf(b1), snap: { on: 'base' } } },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_dup_tid', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
    makeGroupTrial('t_dup_tid', 'module:g', ['p1', 'p2'], 'move', [
      { partId: 'p1', before: poseOf(b1), after: poseOf(b1) },
      { partId: 'p2', before: poseOf(b2), after: poseOf(b2) },
    ]),
  ];

  const res = compareGroupEvidence(modelWithMech, CATALOG, contexts, badTrials);
  assert.equal(res.ok, false);
  const codes = new Set(res.errors.map((e) => e.code));
  for (const expected of [
    'malformed-trial',
    'invalid-trial-id',
    'invalid-group-id',
    'non-feasible-trial',
    'trial-replacement-forbidden',
    'injected-transform-forbidden',
    'group-too-small',
    'duplicate-member-id',
    'unknown-trial-member',
    'unsupported-rigid-constraint',
    'invalid-trial-anchor',
    'trial-nonmember-change',
    'omitted-member-change',
    'duplicate-member-change',
    'trial-recolor-forbidden',
    'trial-replacement-forbidden',
    'trial-metadata-edit-forbidden',
    'trial-mutates-id',
    'unknown-pose',
    'invalid-candidate-rot',
    'invalid-candidate-up',
    'trial-before-mismatch',
    'non-rigid-position-mismatch',
    'non-rigid-orientation-mismatch',
    'invalid-trial-rotation',
    'duplicate-trial-id',
  ]) {
    assert.ok(codes.has(expected), `expected error code ${expected}, got ${[...codes].join(', ')}`);
  }
  assert.ok(res.comparisons.every((c) => c.verdict === 'inconclusive'));
  for (const c of res.comparisons) {
    assert.equal(Object.prototype.hasOwnProperty.call(c, 'partId'), false);
  }
});

test('G08 zero input mutation and strict byte-for-byte determinism', () => {
  const b1 = { id: 'm1', part: 'b2x2', color: 4, at: [6, 3, 2], rot: 0, up: '+y' };
  const b2 = { id: 'm2', part: 'b1x2', color: 14, at: [6, 6, 2], rot: 0, up: '+y' };
  const baseline = {
    parts: [
      { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
      b1,
      b2,
    ],
  };
  const truth = {
    parts: [
      baseline.parts[0],
      { ...b1, at: [4, 3, 2] },
      { ...b2, at: [4, 6, 2] },
    ],
  };
  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'det1', az: 0, el: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'det2', az: 180, el: 0 }),
  ];
  const trials = [
    makeGroupTrial('gt_det', 'module:det', ['m1', 'm2'], 'move', [
      { partId: 'm1', before: poseOf(b1), after: poseOf(truth.parts[1]) },
      { partId: 'm2', before: poseOf(b2), after: poseOf(truth.parts[2]) },
    ]),
  ];

  deepFreezePlain(baseline);
  deepFreezePlain(CATALOG);
  deepFreezePlain(trials);
  const maskSnapshots = contexts.map((c) => new Uint8Array(c.frame.mask));
  const ownerSnapshots = contexts.map((c) => new Int32Array(c.registration.owners));
  for (const c of contexts) {
    Object.freeze(c);
    Object.freeze(c.frame);
    Object.freeze(c.registration);
    Object.freeze(c.registration.pose);
    Object.freeze(c.registration.transform);
    Object.freeze(c.registration.ids);
  }
  Object.freeze(contexts);

  const r1 = compareGroupEvidence(baseline, CATALOG, contexts, trials);
  const r2 = compareGroupEvidence(baseline, CATALOG, contexts, trials);
  assert.equal(r1.ok, true);
  assert.equal(r1.comparisons[0].verdict, 'improved');
  assert.equal(JSON.stringify(r1), JSON.stringify(r2), 'consecutive calls must be byte-for-byte deterministic');
  assert.ok(GROUP_EVIDENCE_THRESHOLDS.minIndependentSupportViews === 2);
  assert.ok(GROUP_EVIDENCE_LIMITATIONS.some((l) => l.includes('hidden / sliver-only')));

  for (let i = 0; i < contexts.length; i++) {
    assert.deepEqual(Array.from(contexts[i].frame.mask), Array.from(maskSnapshots[i]));
    assert.deepEqual(Array.from(contexts[i].registration.owners), Array.from(ownerSnapshots[i]));
  }
});

function buildRegisteredFramesFromModel(photoModel, viewSpecs, { yawOffsetDeg = 0, transform = null, w = 224, h = 112 } = {}) {
  return viewSpecs.map((vd) => {
    const actualAz = vd.kind === 'exterior' ? vd.az + yawOffsetDeg : vd.az;
    const bf = createBaselineProjectionFrame(photoModel, CATALOG, { az: actualAz, el: vd.el, w, h, pad: REGISTER_PAD });
    const tr = projectVisibleOwnersWithFrame(photoModel, CATALOG, bf, { allowExpand: true });
    const mask = new Uint8Array(w * h);
    if (transform) {
      const step = buildWarpTransformStep(w, h, transform);
      for (let y = 0; y < h; y++) {
        let sxF = step.sxBase + y * step.vx;
        let syF = step.syBase + y * step.vy;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const lx = Math.floor(sxF) - tr.offX;
          const ly = Math.floor(syF) - tr.offY;
          if (lx >= 0 && lx < tr.rw && ly >= 0 && ly < tr.rh && tr.mask[ly * tr.rw + lx]) {
            mask[row + x] = 1;
          }
          sxF += step.ux;
          syF += step.uy;
        }
      }
    } else {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const lx = x - tr.offX;
          const ly = y - tr.offY;
          if (lx >= 0 && lx < tr.rw && ly >= 0 && ly < tr.rh && tr.mask[ly * tr.rw + lx]) {
            mask[y * w + x] = 1;
          }
        }
      }
    }
    return {
      photoId: vd.photoId,
      kind: vd.kind,
      sha256: sha64(`${vd.photoId}:${yawOffsetDeg}:${JSON.stringify(transform)}`),
      az: vd.az,
      el: vd.el,
      roll: vd.roll ?? 0,
      rollLocked: vd.rollLocked ?? true,
      w,
      h,
      rgba: new Uint8Array(w * h * 4),
      mask,
      degraded: false,
    };
  });
}

test('G09 underconstrained registration / camera-vs-movement ambiguity abstains with retake guidance and preserves fixed registration', () => {
  const base = { id: 'base', part: 'b2x8', color: 1, at: [0, 0, 0], rot: 0, up: '+y' };
  const wrongMid = { id: 'mid', part: 'b2x1', color: 4, at: [1, 3, 0], rot: 0, up: '+y', module: 'tower', snap: { on: 'base', stud: 2, receptor: 0 } };
  const wrongTop = { id: 'top', part: 'p1x1', color: 14, at: [2, 6, 0], rot: 0, up: '+y', module: 'tower', snap: { on: 'mid', stud: 1, receptor: 0 } };
  const trueMid = { ...wrongMid, at: [2, 3, 0], snap: { on: 'base', stud: 4, receptor: 0 } };
  const trueTop = { ...wrongTop, at: [3, 6, 0] };
  const altMid = { ...wrongMid, at: [3, 3, 0], snap: { on: 'base', stud: 6, receptor: 0 } };
  const altTop = { ...wrongTop, at: [4, 6, 0] };

  const baseline = { parts: [base, wrongMid, wrongTop] };
  const truth = { parts: [base, trueMid, trueTop] };

  const desiredTrial = makeGroupTrial('gt_desired_1x', 'module:tower', ['mid', 'top'], 'move', [
    { partId: 'mid', before: poseOf(wrongMid), after: poseOf(trueMid) },
    { partId: 'top', before: poseOf(wrongTop), after: poseOf(trueTop) },
  ], { anchor: { parentId: 'base', partId: 'mid', stud: 4, receptor: 0 } });
  const otherTrial = makeGroupTrial('gt_alt_2x', 'module:tower', ['mid', 'top'], 'move', [
    { partId: 'mid', before: poseOf(wrongMid), after: poseOf(altMid) },
    { partId: 'top', before: poseOf(wrongTop), after: poseOf(altTop) },
  ], { anchor: { parentId: 'base', partId: 'mid', stud: 6, receptor: 0 } });

  // 1) Known ground-truth fixed camera succeeds cleanly (+4264 net pixels)
  const truthContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'kf', az: 0, el: 0, w: 224, h: 112, transform: { scale: 1, dx: 0, dy: 0, roll: 0 } }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'kb', az: 180, el: 0, w: 224, h: 112, transform: { scale: 1, dx: 0, dy: 0, roll: 0 } }),
  ];
  const knownRes = compareGroupEvidence(baseline, CATALOG, truthContexts, [desiredTrial]);
  assert.equal(knownRes.ok, true);
  assert.equal(knownRes.comparisons[0].verdict, 'improved');
  assert.equal(knownRes.comparisons[0].supportViews, 2);
  assert.equal(knownRes.comparisons[0].cameraConsistency.consistent, true);

  // 2) Underconstrained 0/180 with real registerViews: registration misfits common yaw (+23 deg) & shifts dx
  const colinearFrames = buildRegisteredFramesFromModel(truth, [
    { photoId: 'v_front', kind: 'exterior', az: 0, el: 0 },
    { photoId: 'v_back', kind: 'exterior', az: 180, el: 0 },
  ]);
  const colinearReg = registerViews(baseline, CATALOG, colinearFrames);
  assert.equal(colinearReg.ok, true);
  assert.ok(Math.abs(colinearReg.views[0].pose.az - 0) >= 15, 'fixture must trigger real registerViews yaw misfit');
  const colinearCtx = colinearFrames.map((frame, i) => ({ frame, registration: colinearReg.views[i] }));

  const ambigRes = compareGroupEvidence(baseline, CATALOG, colinearCtx, [desiredTrial, otherTrial]);
  assert.equal(ambigRes.ok, true);
  assert.equal(ambigRes.stats.cameraAmbiguousGroupViews, 2);
  assert.equal(ambigRes.warnings.filter((w) => w.code === 'camera-vs-movement-ambiguity').length, 2, 'at most one warning per (group, photo)');
  assert.ok(GROUP_EVIDENCE_LIMITATIONS.some((l) => l.includes('机位与组位移欠约束歧义')));
  assertNoDenseBuffersInResult(ambigRes);

  const [cDesired, cAlt] = ambigRes.comparisons;
  assert.equal(cDesired.verdict, 'inconclusive', 'must abstain rather than falsely report regression');
  assert.equal(cDesired.regressViews, 0);
  assert.equal(cDesired.supportViews, 0);
  assert.ok(cDesired.reasons.includes('camera-vs-movement-ambiguity'));
  assert.equal(cDesired.cameraConsistency.consistent, false);
  assert.equal(cDesired.cameraConsistency.ambiguousViews.length, 2);
  assert.match(cDesired.retakeGuidance, /v_front.*v_back/);
  assert.ok(cDesired.retakeGuidance.length <= 60, 'retakeGuidance must stay concise for downstream action msg limits');
  assert.ok(cDesired.views.every((v) => v.verdict === 'unusable' && v.independenceGroup === null && v.reasons.includes('camera-vs-movement-ambiguity')));
  assert.ok(cDesired.views.every((v) => v.cameraConsistency?.consistent === false && v.cameraConsistency?.reasonCode === 'camera-vs-movement-ambiguity'));
  assert.ok(cDesired.views.every((v) => Number.isInteger(v.beforeError) && v.beforeError > 0 && Number.isInteger(v.afterError) && v.afterError >= 0));
  assert.equal(cDesired.beforeError, 0, 'unusable ambiguous views excluded from aggregate beforeError');
  assert.equal(cDesired.afterError, 0, 'unusable ambiguous views excluded from aggregate afterError');
  assert.equal(cDesired.netPixels, 0, 'unusable ambiguous views excluded from aggregate netPixels');
  assertGroupComparisonContract(cDesired);

  // Single fixed registration invariant across all trials of the same group
  assert.deepEqual(cAlt.cameraConsistency, cDesired.cameraConsistency);
  assert.deepEqual(
    cAlt.views.map((v) => [v.photoId, v.verdict, v.independenceGroup]),
    cDesired.views.map((v) => [v.photoId, v.verdict, v.independenceGroup]),
  );

  // 3) Framed { scale: 0.85, dx: 9.6, dy: 9.6 } underconstrained 0/180 also detects ambiguity cleanly
  const framedFrames = buildRegisteredFramesFromModel(truth, [
    { photoId: 'vf_front', kind: 'exterior', az: 0, el: 0 },
    { photoId: 'vf_back', kind: 'exterior', az: 180, el: 0 },
  ], { transform: { scale: 0.85, dx: 9.6, dy: 9.6, roll: 0 } });
  const framedReg = registerViews(baseline, CATALOG, framedFrames);
  assert.equal(framedReg.stats.registered, 2);
  const framedRes = compareGroupEvidence(
    baseline,
    CATALOG,
    framedFrames.map((frame, i) => ({ frame, registration: framedReg.views[i] })),
    [desiredTrial],
  );
  assert.equal(framedRes.ok, true);
  assert.equal(framedRes.comparisons[0].verdict, 'inconclusive');
  assert.equal(framedRes.comparisons[0].regressViews, 0);
  assert.ok(framedRes.comparisons[0].reasons.includes('camera-vs-movement-ambiguity'));
  assertGroupComparisonContract(framedRes.comparisons[0]);

  // 4) 0/90/180 where commonYaw=0 but 2D dx overfits on v0 and v180 while v90 stays clean
  const triFrames = buildRegisteredFramesFromModel(truth, [
    { photoId: 't_0', kind: 'exterior', az: 0, el: 0 },
    { photoId: 't_90', kind: 'exterior', az: 90, el: 0 },
    { photoId: 't_180', kind: 'exterior', az: 180, el: 0 },
  ]);
  const triReg = registerViews(baseline, CATALOG, triFrames);
  assert.equal(triReg.stats.registered, 3);
  const triRes = compareGroupEvidence(
    baseline,
    CATALOG,
    triFrames.map((frame, i) => ({ frame, registration: triReg.views[i] })),
    [desiredTrial],
  );
  assert.equal(triRes.ok, true);
  const triComp = triRes.comparisons[0];
  assert.equal(triComp.verdict, 'inconclusive');
  assert.equal(triComp.regressViews, 0);
  assert.ok(triComp.reasons.includes('camera-vs-movement-ambiguity'));
  assert.equal(triComp.views.find((v) => v.photoId === 't_0').verdict, 'unusable');
  assert.equal(triComp.views.find((v) => v.photoId === 't_180').verdict, 'unusable');
  assert.notEqual(triComp.views.find((v) => v.photoId === 't_90').verdict, 'unusable', 'trustworthy 90 deg view must stay usable');
  assert.ok(triComp.views.find((v) => v.photoId === 't_90').independenceGroup !== null);
  assertGroupComparisonContract(triComp);
});

test('G10 controls: genuine shared yaw offsets, strong regression veto, framed controls, mixed views, locked roll & determinism', () => {
  // Control 1: Genuine +15 deg shared camera yaw offset when baseline is RIGHT & group trial moves wrongly -> MUST veto regressed!
  const base = { id: 'base', part: 'b2x8', color: 1, at: [0, 0, 0], rot: 0, up: '+y' };
  const mid0 = { id: 'mid', part: 'b2x1', color: 4, at: [1, 3, 0], rot: 0, up: '+y', module: 'tower', snap: { on: 'base', stud: 2, receptor: 0 } };
  const top0 = { id: 'top', part: 'p1x1', color: 14, at: [2, 6, 0], rot: 0, up: '+y', module: 'tower', snap: { on: 'mid', stud: 1, receptor: 0 } };
  const badMid = { ...mid0, at: [5, 3, 0], snap: { on: 'base', stud: 10, receptor: 0 } };
  const badTop = { ...top0, at: [6, 6, 0] };
  const simpleBaseline = { parts: [base, mid0, top0] };
  const badMoveTrial = makeGroupTrial('gt_bad_move', 'module:tower', ['mid', 'top'], 'move', [
    { partId: 'mid', before: poseOf(mid0), after: poseOf(badMid) },
    { partId: 'top', before: poseOf(top0), after: poseOf(badTop) },
  ]);

  const genuineYawBaselineFrames = buildRegisteredFramesFromModel(simpleBaseline, [
    { photoId: 'gy_f', kind: 'exterior', az: 0, el: 0 },
    { photoId: 'gy_b', kind: 'exterior', az: 180, el: 0 },
  ], { yawOffsetDeg: 15 });
  const genuineYawReg = registerViews(simpleBaseline, CATALOG, genuineYawBaselineFrames);
  assert.equal(genuineYawReg.stats.registered, 2);
  assert.ok(Math.abs(genuineYawReg.views[0].pose.az - 0) >= 10, 'must exercise nonzero registration yaw correction');
  const genuineYawVetoRes = compareGroupEvidence(
    simpleBaseline,
    CATALOG,
    genuineYawBaselineFrames.map((frame, i) => ({ frame, registration: genuineYawReg.views[i] })),
    [badMoveTrial],
  );
  assert.equal(genuineYawVetoRes.ok, true);
  assert.equal(genuineYawVetoRes.comparisons[0].verdict, 'regressed', 'genuine shared yaw offset with aligned non-group support must preserve strong regression veto');
  assert.equal(genuineYawVetoRes.comparisons[0].cameraConsistency.consistent, true);
  assert.equal(genuineYawVetoRes.comparisons[0].regressViews, 2);
  assert.ok(genuineYawVetoRes.comparisons[0].views.every((v) => v.pose.roll === 0), 'locked roll=0 preserved');
  assertGroupComparisonContract(genuineYawVetoRes.comparisons[0]);

  // Control 2: Genuine +15 deg shared yaw offset WITH moved group on rich 3D non-group support -> MUST improve!
  const richBystanders = [
    { id: 'base', part: 'base10x8', color: 71, at: [0, 0, 0], rot: 0, up: '+y' },
    { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0, up: '+y' },
    { id: 'fin', part: 'b3x1h6', color: 1, at: [2, 3, 0], rot: 0, up: '+y' },
  ];
  const wrongBot = { id: 'pod_bot', part: 'b2x2', color: 14, at: [7, 3, 5], rot: 0, up: '+y', module: 'pod' };
  const wrongTop = { id: 'pod_top', part: 'b1x2', color: 2, at: [7, 6, 5], rot: 0, up: '+y', module: 'pod', snap: { on: 'pod_bot', stud: 0, receptor: 0 } };
  const trueBot = { ...wrongBot, at: [5, 3, 5] };
  const trueTop = { ...wrongTop, at: [5, 6, 5] };
  const richBaseline = { parts: [...richBystanders, wrongBot, wrongTop] };
  const richTruth = { parts: [...richBystanders, trueBot, trueTop] };
  const richFixTrial = makeGroupTrial('gt_rich_fix', 'module:pod', ['pod_bot', 'pod_top'], 'move', [
    { partId: 'pod_bot', before: poseOf(wrongBot), after: poseOf(trueBot) },
    { partId: 'pod_top', before: poseOf(wrongTop), after: poseOf(trueTop) },
  ]);

  const richYawFrames = buildRegisteredFramesFromModel(richTruth, [
    { photoId: 'ry_f', kind: 'exterior', az: 0, el: 15 },
    { photoId: 'ry_r', kind: 'exterior', az: 90, el: 15 },
    { photoId: 'ry_b', kind: 'exterior', az: 180, el: 15 },
    { photoId: 'ry_t', kind: 'top', az: 0, el: 89.9 },
  ], { yawOffsetDeg: 15, w: 128, h: 128 });
  const richYawReg = registerViews(richBaseline, CATALOG, richYawFrames);
  assert.equal(richYawReg.stats.registered, 4);
  assert.ok(Math.abs(richYawReg.views[0].pose.az - 0) >= 10, 'rich 3D anchor must adopt genuine ~15 deg shared yaw');
  const richYawRes = compareGroupEvidence(
    richBaseline,
    CATALOG,
    richYawFrames.map((frame, i) => ({ frame, registration: richYawReg.views[i] })),
    [richFixTrial],
  );
  assert.equal(richYawRes.ok, true);
  assert.equal(richYawRes.comparisons[0].verdict, 'improved', 'valid nonzero registration backed by 3D non-group support must not be distrusted');
  assert.equal(richYawRes.comparisons[0].cameraConsistency.consistent, true);
  assert.ok(richYawRes.comparisons[0].supportViews >= 2);
  assertGroupComparisonContract(richYawRes.comparisons[0]);

  // Control 3: Shifted/zoomed framing { scale: 0.85, dx: 9.6, dy: 9.6 } preserves genuine regression veto
  const framedVetoCtx = [
    makeContextPair({ baselineModel: simpleBaseline, truthModel: simpleBaseline, photoId: 'fv0', az: 0, el: 0, w: 224, h: 112, transform: { scale: 0.85, dx: 9.6, dy: 9.6, roll: 0 } }),
    makeContextPair({ baselineModel: simpleBaseline, truthModel: simpleBaseline, photoId: 'fv1', az: 180, el: 0, w: 224, h: 112, transform: { scale: 0.85, dx: 9.6, dy: 9.6, roll: 0 } }),
  ];
  const framedVetoRes = compareGroupEvidence(simpleBaseline, CATALOG, framedVetoCtx, [badMoveTrial]);
  assert.equal(framedVetoRes.ok, true);
  assert.equal(framedVetoRes.comparisons[0].verdict, 'regressed');
  assert.equal(framedVetoRes.comparisons[0].cameraConsistency.consistent, true);
  assertGroupComparisonContract(framedVetoRes.comparisons[0]);

  // Control 4: Mixed biased (0/180) + trustworthy oblique (45/315, framed + locked non-zero roll) preserves trustworthy views & roll
  const shiftedTruth = { parts: [base, { ...mid0, at: [2, 3, 0], snap: { on: 'base', stud: 4, receptor: 0 } }, { ...top0, at: [3, 6, 0] }] };
  const shiftedTrial = makeGroupTrial('gt_shift_mix', 'module:tower', ['mid', 'top'], 'move', [
    { partId: 'mid', before: poseOf(mid0), after: poseOf(shiftedTruth.parts[1]) },
    { partId: 'top', before: poseOf(top0), after: poseOf(shiftedTruth.parts[2]) },
  ]);
  const biasedHalfFrames = buildRegisteredFramesFromModel(shiftedTruth, [
    { photoId: 'mix_b0', kind: 'exterior', az: 0, el: 0 },
    { photoId: 'mix_b180', kind: 'exterior', az: 180, el: 0 },
  ]);
  const biasedHalfReg = registerViews(simpleBaseline, CATALOG, biasedHalfFrames);
  const mixedContexts = [
    ...biasedHalfFrames.map((frame, i) => ({ frame, registration: biasedHalfReg.views[i] })),
    makeContextPair({
      baselineModel: simpleBaseline,
      truthModel: shiftedTruth,
      photoId: 'mix_c45',
      az: 45,
      el: 20,
      roll: 12,
      rollLocked: true,
      w: 224,
      h: 112,
      transform: { scale: 0.85, dx: 9.6, dy: 9.6, roll: 12 },
    }),
    makeContextPair({
      baselineModel: simpleBaseline,
      truthModel: shiftedTruth,
      photoId: 'mix_c315',
      az: 315,
      el: 20,
      roll: 0,
      rollLocked: true,
      w: 224,
      h: 112,
      transform: { scale: 0.85, dx: 9.6, dy: 9.6, roll: 0 },
    }),
  ];

  // Also assert zero mutation & strict determinism under deepFreezePlain
  deepFreezePlain(simpleBaseline);
  deepFreezePlain(shiftedTrial);
  const maskSnaps = mixedContexts.map((c) => new Uint8Array(c.frame.mask));
  const ownerSnaps = mixedContexts.map((c) => new Int32Array(c.registration.owners));
  for (const c of mixedContexts) {
    Object.freeze(c);
    Object.freeze(c.frame);
    Object.freeze(c.registration);
    Object.freeze(c.registration.pose);
    Object.freeze(c.registration.transform);
    Object.freeze(c.registration.ids);
  }
  Object.freeze(mixedContexts);

  const mixR1 = compareGroupEvidence(simpleBaseline, CATALOG, mixedContexts, [shiftedTrial]);
  const mixR2 = compareGroupEvidence(simpleBaseline, CATALOG, mixedContexts, [shiftedTrial]);
  assert.equal(mixR1.ok, true);
  assert.equal(JSON.stringify(mixR1), JSON.stringify(mixR2), 'camera consistency diagnostic must be strictly deterministic');
  for (let i = 0; i < mixedContexts.length; i++) {
    assert.deepEqual(Array.from(mixedContexts[i].frame.mask), Array.from(maskSnaps[i]));
    assert.deepEqual(Array.from(mixedContexts[i].registration.owners), Array.from(ownerSnaps[i]));
  }

  const mixComp = mixR1.comparisons[0];
  assert.equal(mixComp.verdict, 'improved', 'preserved independent trustworthy views should govern when biased views are excluded');
  assert.equal(mixComp.supportViews, 2);
  assert.equal(mixComp.regressViews, 0);
  assert.equal(mixComp.unusableViews, 2);
  assert.equal(mixComp.views.find((v) => v.photoId === 'mix_b0').verdict, 'unusable');
  assert.equal(mixComp.views.find((v) => v.photoId === 'mix_b180').verdict, 'unusable');
  const c45View = mixComp.views.find((v) => v.photoId === 'mix_c45');
  assert.equal(c45View.verdict, 'support');
  assert.equal(c45View.pose.roll, 12, 'locked non-zero roll must remain intact');
  assert.equal(mixComp.views.find((v) => v.photoId === 'mix_c315').verdict, 'support');
  assertGroupComparisonContract(mixComp);
});
