/**
 * Phase 41A unit tests: `rankPartHypotheses` fixed-camera multi-view evidence ranking.
 *
 * Mostly self-contained in memory (zero `out/`, zero network, zero dependency on sibling
 * Phase 41B/41C/41D modules); H11 additionally reads the real local `catalog/parts.json` +
 * `catalog/colors.json` and uses the production `createBuilder` for the 3004→11211 reproduction.
 * Uses the real projection pipeline (`createBaselineProjectionFrame` / `projectVisibleOwners` /
 * `projectVisibleOwnersWithFrame` / `registerViews`) and synthetic truth-mask photos.
 *
 * Covers:
 *  - H01: positive discrimination (thick brick vs thin plate), partial/wrong hypotheses,
 *         deterministic ranking order, input-order independence, real `registerViews` end-to-end.
 *  - H02: same-shape different-part candidates (SNOT-like) flagged indistinguishable → ambiguous.
 *  - H03: multi-part non-rigid hypotheses (part number + position together), id-based association,
 *         changes-order independence, regression veto even with positive net pixels.
 *  - H04: duplicate SHA / same-direction views collapse votes; opposite views stay independent.
 *  - H05: occluded/hidden candidate and clipped candidate abstain (no evidence, not keep).
 *  - H06: slope real geometry support (partBoxes stepped boxes) and slope direction discrimination.
 *  - H07: `options.truncated === true` preserves ranking but forbids unique claim.
 *  - H08: metadata tamper / id/color/status edits / duplicate & malformed inputs rejected; allowed
 *         snap (扣位) changes accepted.
 *  - H09: degenerate contexts, single direction, all-regressed, clipped, empty hypotheses.
 *  - H10: input immutability, byte-for-byte determinism, no dense buffers, no timestamps.
 *  - H11/H11b: single same-shape substitution vs baseline marked indistinguishable and abstains.
 *  - H12: mixed regressed + inconclusive candidates abstain instead of keep.
 *  - H13: explicit all-regressed control stays keep.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  rankPartHypotheses,
  PART_HYPOTHESIS_EVIDENCE_FORMAT,
  PART_HYPOTHESIS_EVIDENCE_VERSION,
  PART_HYPOTHESIS_THRESHOLDS,
  PART_HYPOTHESIS_LIMITATIONS,
} from '../src/core/photos/part-hypothesis-evidence.js';
import {
  registerViews,
  REGISTER_PAD,
  buildWarpTransformStep,
} from '../src/core/photos/register-views.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwners,
  projectVisibleOwnersWithFrame,
} from '../src/core/repair/visibility.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ───────────────────────── Self-contained catalog & helpers ───────────────────────── */

const CATALOG = {
  colors: {
    '1': { hex: '#0055BF' },
    '2': { hex: '#237841' },
    '4': { hex: '#C91A09' },
    '14': { hex: '#F2CD37' },
    '71': { hex: '#A0A5A9' },
  },
  parts: {
    base8x6: { size: [8, 6], h: 3, kind: 'brick' },
    pillar2x2h6: { size: [2, 2], h: 6, kind: 'brick' },
    b2x2: { size: [2, 2], h: 3, kind: 'brick' },
    b2x2_h2: { size: [2, 2], h: 2, kind: 'brick' },
    p2x2: { size: [2, 2], h: 1, kind: 'plate' },
    snot2x2: { size: [2, 2], h: 3, kind: 'snot' },
    slope2x2: { size: [2, 2], h: 3, kind: 'slope' },
    b1x1: { size: [1, 1], h: 3, kind: 'brick' },
    p1x1: { size: [1, 1], h: 1, kind: 'plate' },
    ghost: { size: [1, 1], h: 1, kind: 'brick', occupies: false },
  },
};

const VALID_DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);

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

/**
 * Render a synthetic photo mask from `truthModel` under the EXACT fixed baseline camera
 * computed from `baselineModel`, warped by a known similarity transform; registration.owners
 * is the real baseline owners warped identically so `prepareContexts` reproduces it bit-for-bit.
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
    rgba: new Uint8Array(w * h * 4),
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

/** Synthetic unwarped photo frame for a real `registerViews` end-to-end run. */
function makeUnwarpedFrame(baselineModel, truthModel, { photoId, az, el = 0, kind = 'exterior', w = 128, h = 128 }) {
  const frame = createBaselineProjectionFrame(baselineModel, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const truthRaster = projectVisibleOwnersWithFrame(truthModel, CATALOG, frame, { allowExpand: true });
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const lx = x - truthRaster.offX;
      const ly = y - truthRaster.offY;
      if (lx >= 0 && lx < truthRaster.rw && ly >= 0 && ly < truthRaster.rh && truthRaster.mask[ly * truthRaster.rw + lx]) {
        mask[y * w + x] = 1;
      }
    }
  }
  return {
    photoId,
    kind,
    sha256: sha64(photoId),
    az,
    el,
    roll: 0,
    rollLocked: true,
    w,
    h,
    rgba: new Uint8Array(w * h * 4),
    mask,
    degraded: false,
  };
}

function brickScene() {
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const target = { id: 'target', part: 'p2x2', color: 2, at: [4, 3, 2], rot: 0, status: 'inferred', note: '目标件' };
  const baseline = { parts: [base, tower, target] };
  const truth = { parts: [base, tower, { ...target, part: 'b2x2' }] };
  return { baseline, truth, base, tower, target };
}

function threeViewContexts(scene) {
  return [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'v_front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'v_right', az: 90 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'v_back', az: 180 }),
  ];
}

function singleHypothesis(id, partId, baselinePart, overrides) {
  return { id, changes: [{ partId, after: { ...baselinePart, ...overrides } }] };
}

function assertNoDenseBuffers(obj) {
  const stack = [obj];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    assert.ok(!ArrayBuffer.isView(cur), 'result must not contain TypedArrays');
    assert.ok(!Buffer.isBuffer(cur), 'result must not contain Node Buffers');
    assert.ok(!(cur instanceof Date), 'result must not contain Date objects');
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else {
      for (const v of Object.values(cur)) stack.push(v);
    }
  }
}

function assertNoTimestampKeys(obj) {
  const stack = [obj];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    for (const [key, value] of Object.entries(cur)) {
      assert.ok(!/^(timestamp|createdAt|updatedAt|generatedAt|time)$/i.test(key), `unexpected timestamp-like key ${key}`);
      stack.push(value);
    }
  }
}

function assertResultContract(res) {
  assert.equal(typeof res, 'object');
  assert.ok(VALID_DECISIONS.has(res.decision), `decision must be one of enum, got ${JSON.stringify(res.decision)}`);
  assert.ok(Array.isArray(res.errors), 'errors must be an array');
  assert.ok(Array.isArray(res.warnings), 'warnings must be an array');
  assert.ok(Array.isArray(res.ranked), 'ranked must be an array');
  assert.equal(res.identityAccepted, false, 'identityAccepted must always be false');
  assert.equal(res.applied, 0, 'applied must always be 0');
  assert.equal(typeof res.ok, 'boolean');
  if (res.ok) assert.equal(res.errors.length, 0, 'ok:true must carry zero errors');
  if (res.errors.length > 0) assert.equal(res.ok, false, 'errors require ok:false');
  assert.ok(res.bestId === null || typeof res.bestId === 'string', 'bestId must be string|null');
  if (res.decision !== 'review-candidate') {
    assert.equal(res.bestId, null, 'only review-candidate may carry a non-null bestId');
  }
  if (res.bestId !== null) {
    assert.equal(res.decision, 'review-candidate');
    const hits = res.ranked.filter((row) => row.id === res.bestId);
    assert.equal(hits.length, 1, 'bestId must exist exactly once in ranked');
    assert.equal(res.ranked[0].id, res.bestId, 'bestId must be the top-ranked candidate');
  }
  for (const row of res.ranked) {
    assert.equal(typeof row.id, 'string');
    assert.ok(Number.isFinite(row.score), `score must be finite for ${row.id}`);
    assert.ok(Number.isInteger(row.support) && row.support >= 0);
    assert.ok(Number.isInteger(row.regress) && row.regress >= 0);
    assert.ok(Array.isArray(row.reasons) && row.reasons.every((r) => typeof r === 'string'));
    assert.ok(Array.isArray(row.views));
    for (const v of row.views) {
      assert.equal(typeof v.photoId, 'string');
      assert.equal(typeof v.verdict, 'string');
      assert.ok(Array.isArray(v.reasons));
      assert.equal(typeof v.clipped, 'boolean');
    }
  }
  assertNoDenseBuffers(res);
  assertNoTimestampKeys(res);
}

function deepFreezePlain(v) {
  if (!v || typeof v !== 'object' || ArrayBuffer.isView(v) || Object.isFrozen(v)) return v;
  Object.freeze(v);
  for (const key of Object.keys(v)) deepFreezePlain(v[key]);
  return v;
}

/* ───────────────────────── Tests ───────────────────────── */

test('H01 thick-brick vs thin-plate positive discrimination, partial/wrong ranking, deterministic order', () => {
  const scene = brickScene();
  const contexts = threeViewContexts(scene);
  const { target } = scene;

  const hBrick = singleHypothesis('h_brick', 'target', target, { part: 'b2x2' });
  const hMedium = singleHypothesis('h_medium', 'target', target, { part: 'b2x2_h2' });
  const hHigh = singleHypothesis('h_high', 'target', target, { part: 'b2x2', at: [4, 5, 2] });

  const res = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hBrick, hMedium, hHigh]);
  assert.equal(res.ok, true);
  assert.equal(res.format, PART_HYPOTHESIS_EVIDENCE_FORMAT);
  assert.equal(res.version, PART_HYPOTHESIS_EVIDENCE_VERSION);
  assertResultContract(res);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_brick');
  assert.ok(res.warnings.every((w) => typeof w.code === 'string' && typeof w.msg === 'string'));

  assert.equal(res.ranked.length, 3);
  assert.deepEqual(res.ranked.map((r) => r.id), ['h_brick', 'h_medium', 'h_high']);
  const [rBrick, rMedium, rHigh] = res.ranked;
  assert.ok(rBrick.score > rMedium.score, 'full-height brick must outrank partial-height candidate');
  assert.ok(rMedium.score > 0);
  assert.ok(rHigh.score < 0, 'regressed candidate must have a negative score');
  assert.ok(rBrick.support >= 2 && rBrick.regress === 0);
  assert.ok(rBrick.reasons.includes('multi-view-geometric-gain'));
  assert.equal(rBrick.verdict, 'improved');
  assert.equal(rMedium.verdict, 'improved');
  assert.ok(rHigh.regress >= 1);
  assert.equal(rHigh.verdict, 'regressed');
  assert.equal(rBrick.views.length, 3);

  const front = rBrick.views.find((v) => v.photoId === 'v_front');
  assert.ok(front);
  assert.equal(front.verdict, 'support');
  assert.ok(front.netPixels > 0);
  assert.equal(front.beforeError - front.afterError, front.gainedPixels - front.lostPixels);
  assert.ok(PART_HYPOTHESIS_THRESHOLDS.minIndependentSupportViews === 2);
  assert.ok(PART_HYPOTHESIS_LIMITATIONS.length >= 4);

  // Input order must not affect deterministic ranking, decision or bytes.
  const reordered = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hHigh, hMedium, hBrick]);
  assert.equal(JSON.stringify(reordered), JSON.stringify(res), 'ranking must be deterministic and input-order independent');
  assert.equal(reordered.bestId, 'h_brick');
});

test('H01b real registerViews end-to-end on synthetic truth photos', () => {
  const scene = brickScene();
  const viewDefs = [
    { photoId: 'rv_front', az: 0 },
    { photoId: 'rv_right', az: 90 },
    { photoId: 'rv_back', az: 180 },
  ];
  const frames = viewDefs.map((vd) => makeUnwarpedFrame(scene.baseline, scene.truth, vd));
  const reg = registerViews(scene.baseline, CATALOG, frames);
  assert.equal(reg.ok, true);
  assert.equal(reg.stats.registered, 3, 'all three synthetic truth views should register');
  const contexts = frames.map((frame, i) => ({ frame, registration: reg.views[i] }));

  const hBrick = singleHypothesis('h_brick', 'target', scene.target, { part: 'b2x2' });
  const hMedium = singleHypothesis('h_medium', 'target', scene.target, { part: 'b2x2_h2' });
  const res = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hMedium, hBrick]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_brick');
  assert.ok(res.ranked[0].support >= 2);
  assert.equal(res.ranked[0].regress, 0);
  assert.ok(res.ranked[0].score > res.ranked[1].score);
});

test('H02 same-shape different-part (SNOT) candidates are flagged indistinguishable and never identify a winner', () => {
  const scene = brickScene();
  const contexts = [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'right', az: 90 }),
  ];
  const { target } = scene;
  const hBrick = singleHypothesis('h_brick', 'target', target, { part: 'b2x2' });
  const hSnot = singleHypothesis('h_snot', 'target', target, { part: 'snot2x2' });
  const hHigh = singleHypothesis('h_high', 'target', target, { part: 'b2x2', at: [4, 5, 2] });

  const res = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hBrick, hSnot, hHigh]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.equal(res.decision, 'ambiguous');
  assert.equal(res.bestId, null, '同外形不同件绝不能凭评分确认身份');

  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  const a = byId.get('h_brick');
  const b = byId.get('h_snot');
  assert.ok(a && b);
  assert.equal(a.score, b.score);
  assert.equal(a.support, b.support);
  assert.equal(a.verdict, 'improved');
  assert.equal(b.verdict, 'improved');
  assert.ok(a.reasons.includes('indistinguishable-geometry'));
  assert.ok(b.reasons.includes('indistinguishable-geometry'));
  assert.deepEqual(a.indistinguishableWith, ['h_snot']);
  assert.deepEqual(b.indistinguishableWith, ['h_brick']);
  assert.ok(res.reasons.includes('indistinguishable-candidates'));
  assert.ok(res.reasons.includes('no-unique-winner'));
  assert.ok(byId.get('h_high').score < 0);
  // Deterministic even when indistinguishable candidates are supplied in a different order.
  const reversed = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hHigh, hSnot, hBrick]);
  assert.equal(JSON.stringify(reversed), JSON.stringify(res));
});

test('H03 multi-part non-rigid hypothesis: simultaneous part/pose changes, id association and changes-order independence', () => {
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const slotA = { id: 'slotA', part: 'p2x2', color: 2, at: [2, 3, 1], rot: 0 };
  const slotB = { id: 'slotB', part: 'p2x2', color: 1, at: [4, 3, 1], rot: 0 };
  const baseline = { parts: [base, tower, slotA, slotB] };
  const truth = {
    parts: [
      base,
      tower,
      { ...slotA, part: 'b2x2' },
      { ...slotB, part: 'b2x2', at: [5, 3, 1] },
    ],
  };
  const contexts = threeViewContexts({ baseline, truth });

  // Intentionally list slotB first (id association, never array-order pairing).
  const hBoth = {
    id: 'h_both',
    changes: [
      { partId: 'slotB', after: { ...slotB, part: 'b2x2', at: [5, 3, 1] } },
      { partId: 'slotA', after: { ...slotA, part: 'b2x2' } },
    ],
  };
  const hOne = { id: 'h_one', changes: [{ partId: 'slotA', after: { ...slotA, part: 'b2x2' } }] };
  const hWrongB = {
    id: 'h_wrongB',
    changes: [{ partId: 'slotB', after: { ...slotB, part: 'b2x2', at: [4, 3, 1] } }],
  };

  const res = rankPartHypotheses(baseline, CATALOG, contexts, [hBoth, hOne, hWrongB]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.equal(res.decision, 'review-candidate');
  assert.equal(res.bestId, 'h_both');
  assert.ok(res.ranked[0].support >= 2);
  assert.equal(res.ranked[0].regress, 0);
  assert.equal(res.ranked[0].views.length, 3);
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  assert.ok(byId.get('h_both').score > byId.get('h_one').score);
  assert.equal(byId.get('h_both').verdict, 'improved');
  assert.equal(byId.get('h_one').verdict, 'improved');
  assert.equal(byId.get('h_one').support, byId.get('h_both').support);
  const wrong = byId.get('h_wrongB');
  assert.ok(wrong.regress >= 1);
  assert.ok(wrong.score < 0, 'regression veto must stay negative even when raw netPixels is positive');
  assert.equal(wrong.verdict, 'regressed');

  // Reversing both `changes` inside a hypothesis and the hypotheses array must be byte-identical.
  const hBothReversed = { id: 'h_both', changes: [hBoth.changes[1], hBoth.changes[0]] };
  const res2 = rankPartHypotheses(baseline, CATALOG, contexts, [hOne, hBothReversed, hWrongB]);
  assert.equal(JSON.stringify(res2), JSON.stringify(res), 'result must associate changes by partId and ignore order');
  assert.equal(res2.decision, 'review-candidate');
  assert.equal(res2.bestId, 'h_both');
});

test('H04 duplicate SHA and same-direction views collapse votes; opposite directions remain independent', () => {
  const scene = brickScene();
  const { baseline, truth, target } = scene;
  const hBrick = singleHypothesis('h_brick', 'target', target, { part: 'b2x2' });

  // Same sha256 across different orientations: still only one independent view group.
  const dupShaContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'dup_a', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'dup_b', az: 90, sha256: sha64('dup_a') }),
  ];
  const dupRes = rankPartHypotheses(baseline, CATALOG, dupShaContexts, [hBrick]);
  assert.equal(dupRes.ok, true);
  assertResultContract(dupRes);
  assert.notEqual(dupRes.decision, 'review-candidate');
  assert.equal(dupRes.bestId, null);
  assert.equal(dupRes.ranked[0].support, 1);
  assert.notEqual(dupRes.ranked[0].verdict, 'improved');
  assert.ok(dupRes.warnings.some((w) => w.code === 'duplicate-photo-sha'));
  assert.ok(dupRes.warnings.some((w) => w.code === 'insufficient-independent-views'));

  // Distinct sha but near-coincident directions (az 0 vs az 10, <=20°): same independence group.
  const sameDirContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'dir_a', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'dir_b', az: 10 }),
  ];
  const sameDirRes = rankPartHypotheses(baseline, CATALOG, sameDirContexts, [hBrick]);
  assert.equal(sameDirRes.ok, true);
  assertResultContract(sameDirRes);
  assert.notEqual(sameDirRes.decision, 'review-candidate');
  assert.equal(sameDirRes.bestId, null);
  assert.equal(sameDirRes.ranked[0].support, 1);

  // Opposite directions (az 0 vs az 180) are genuinely independent (angle 180° > 20°).
  const oppositeContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'opp_a', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'opp_b', az: 180 }),
  ];
  const oppRes = rankPartHypotheses(baseline, CATALOG, oppositeContexts, [hBrick]);
  assert.equal(oppRes.ok, true);
  assertResultContract(oppRes);
  assert.equal(oppRes.decision, 'review-candidate');
  assert.equal(oppRes.bestId, 'h_brick');
  assert.equal(oppRes.ranked[0].support, 2);
  assert.equal(oppRes.ranked[0].verdict, 'improved');
});

test('H05 occluded/hidden candidate yields no support (explicit insufficient abstention), clipped candidate cannot win', () => {
  // Target is completely enclosed inside the base brick in every exterior view.
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const hidden = { id: 'hidden', part: 'p1x1', color: 2, at: [3, 1, 3], rot: 0 };
  const baseline = { parts: [base, tower, hidden] };
  const truth = { parts: [base, tower, { ...hidden, part: 'b1x1', at: [3, 0, 3] }] };
  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  const hHidden = {
    id: 'h_hidden',
    changes: [{ partId: 'hidden', after: { ...hidden, part: 'b1x1', at: [3, 0, 3] } }],
  };
  const hiddenRes = rankPartHypotheses(baseline, CATALOG, contexts, [hHidden]);
  assert.equal(hiddenRes.ok, true);
  assertResultContract(hiddenRes);
  assert.equal(hiddenRes.decision, 'insufficient', 'occluded/no-evidence candidate must abstain, not keep');
  assert.equal(hiddenRes.bestId, null);
  assert.equal(hiddenRes.ranked[0].support, 0);
  assert.equal(hiddenRes.ranked[0].verdict, 'inconclusive');
  assert.ok(hiddenRes.ranked[0].reasons.includes('occluded-or-tied-only'));
  assert.ok(hiddenRes.reasons.includes('occluded-or-tied-only'));
  for (const v of hiddenRes.ranked[0].views) {
    assert.equal(v.verdict, 'neutral');
    assert.ok(v.reasons.includes('part-occluded') || v.reasons.includes('identical-projection'));
    assert.equal(v.changedPixels, 0);
  }

  // Candidate moved far off-canvas: clipped evidence must never win.
  const scene = brickScene();
  const visibleCtxs = [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'right', az: 90 }),
  ];
  const hClip = singleHypothesis('h_clip', 'target', scene.target, { part: 'b2x2', at: [60, 3, 2] });
  const clipRes = rankPartHypotheses(scene.baseline, CATALOG, visibleCtxs, [hClip]);
  assert.equal(clipRes.ok, true);
  assertResultContract(clipRes);
  assert.notEqual(clipRes.decision, 'review-candidate');
  assert.equal(clipRes.bestId, null);
  assert.ok(clipRes.ranked[0].score < 0);
  assert.ok(clipRes.ranked[0].views.some((v) => v.clipped || v.verdict === 'unusable'));
});

test('H06 slope geometry produces real support and discriminates slope direction', () => {
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const target = { id: 'target', part: 'b2x2', color: 2, at: [4, 3, 2], rot: 0 };
  const baseline = { parts: [base, tower, target] };

  const viewDefs = [
    { photoId: 's_front', az: 0 },
    { photoId: 's_right', az: 90 },
    { photoId: 's_left', az: 270 },
    { photoId: 's_back', az: 180 },
  ];

  for (const [truthRot, expectedWinner] of [[0, 'h_slope_rot0'], [180, 'h_slope_rot180']]) {
    const truth = { parts: [base, tower, { ...target, part: 'slope2x2', rot: truthRot }] };
    const contexts = viewDefs.map((vd) => makeContextPair({
      baselineModel: baseline,
      truthModel: truth,
      photoId: vd.photoId,
      az: vd.az,
    }));
    const hRot0 = singleHypothesis('h_slope_rot0', 'target', target, { part: 'slope2x2', rot: 0 });
    const hRot180 = singleHypothesis('h_slope_rot180', 'target', target, { part: 'slope2x2', rot: 180 });
    const hRot90 = singleHypothesis('h_slope_rot90', 'target', target, { part: 'slope2x2', rot: 90 });

    const res = rankPartHypotheses(baseline, CATALOG, contexts, [hRot0, hRot180, hRot90]);
    assert.equal(res.ok, true);
    assertResultContract(res);
    assert.equal(res.decision, 'review-candidate', `truth slope rot=${truthRot} should be uniquely supported`);
    assert.equal(res.bestId, expectedWinner);
    const byId = new Map(res.ranked.map((r) => [r.id, r]));
    const winner = byId.get(expectedWinner);
    const loser = byId.get(expectedWinner === 'h_slope_rot0' ? 'h_slope_rot180' : 'h_slope_rot0');
    assert.ok(winner.support >= 2, 'slope winner needs >=2 independent side profiles');
    assert.equal(winner.regress, 0);
    assert.ok(winner.score > 0);
    assert.ok(loser.regress >= 1, 'opposite slope direction must regress');
    assert.ok(loser.score < 0);

    // The side views must show real silhouette improvement from partBoxes slope steps;
    // head-on front/back silhouettes are identical to the full-height brick.
    const sideViews = winner.views.filter((v) => v.photoId === 's_right' || v.photoId === 's_left');
    assert.ok(sideViews.length === 2);
    for (const v of sideViews) {
      assert.equal(v.verdict, 'support');
      assert.ok(v.netPixels > 0);
      assert.ok(v.reasons.includes('silhouette-error-reduced'));
    }
    const frontView = winner.views.find((v) => v.photoId === 's_front');
    assert.equal(frontView.changedPixels, 0);
    assert.ok(frontView.reasons.includes('identical-projection'));
  }
});

test('H07 options.truncated preserves ranking but forbids claiming a unique best', () => {
  const scene = brickScene();
  const contexts = [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'right', az: 90 }),
  ];
  const hBrick = singleHypothesis('h_brick', 'target', scene.target, { part: 'b2x2' });
  const hMedium = singleHypothesis('h_medium', 'target', scene.target, { part: 'b2x2_h2' });

  const normal = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hBrick, hMedium]);
  assert.equal(normal.ok, true);
  assert.equal(normal.decision, 'review-candidate');
  assert.equal(normal.bestId, 'h_brick');

  const truncated = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hBrick, hMedium], { truncated: true });
  assert.equal(truncated.ok, true);
  assertResultContract(truncated);
  assert.equal(truncated.decision, 'ambiguous');
  assert.equal(truncated.bestId, null, 'truncated pruning must never claim a unique best');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.stats.truncated, true);
  assert.equal(truncated.ranked.length, 2);
  assert.deepEqual(truncated.ranked.map((r) => ({ id: r.id, score: r.score, support: r.support, regress: r.regress })),
    normal.ranked.map((r) => ({ id: r.id, score: r.score, support: r.support, regress: r.regress })),
    'ranking and scores must be preserved under truncation');
  assert.ok(truncated.ranked[0].reasons.includes('truncated-pruning'));
  assert.ok(truncated.warnings.some((w) => w.code === 'truncated-hypotheses'));
  assert.ok(truncated.reasons.includes('truncated-pruning'));
});

test('H08 invalid hypotheses and metadata tampering are rejected; pose/snap changes are accepted', () => {
  const scene = brickScene();
  const { baseline, truth, target } = scene;
  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  const validAfter = { ...target, part: 'b2x2' };
  const validHyp = { id: 'h_valid', changes: [{ partId: 'target', after: validAfter }] };

  const expectCode = (hypotheses, code, options = {}) => {
    const res = rankPartHypotheses(baseline, CATALOG, contexts, hypotheses, options);
    assert.equal(res.ok, false, `expected rejection ${code}`);
    assertResultContract(res);
    assert.equal(res.decision, 'insufficient');
    assert.equal(res.bestId, null);
    assert.deepEqual(res.ranked, []);
    assert.ok(res.errors.some((e) => e.code === code), `expected error code ${code}, got ${res.errors.map((e) => e.code).join(', ')}`);
    return res;
  };

  const afterWithoutId = { ...validAfter };
  delete afterWithoutId.id;

  expectCode([{ id: 'h_id', changes: [{ partId: 'target', after: { ...validAfter, id: 'other' } }] }], 'hypothesis-mutates-id');
  expectCode([{ id: 'h_id2', changes: [{ partId: 'target', after: afterWithoutId }] }], 'hypothesis-mutates-id');
  expectCode([{ id: 'h_color', changes: [{ partId: 'target', after: { ...validAfter, color: 1 } }] }], 'hypothesis-recolor-forbidden');
  expectCode([{ id: 'h_status', changes: [{ partId: 'target', after: { ...validAfter, status: 'confirmed' } }] }], 'hypothesis-metadata-edit-forbidden');
  expectCode([{ id: 'h_note', changes: [{ partId: 'target', after: { ...validAfter, note: '改备注' } }] }], 'hypothesis-metadata-edit-forbidden');
  expectCode([{ id: 'h_extra', changes: [{ partId: 'target', after: { ...validAfter, custom: 1 } }] }], 'hypothesis-metadata-edit-forbidden');
  expectCode([{ id: 'h_inject', changes: [{ partId: 'target', after: { ...validAfter, transform: [1, 0, 0] } }] }], 'hypothesis-injected-field-forbidden');
  expectCode([{ id: 'h_unknown_part', changes: [{ partId: 'target', after: { ...validAfter, part: '404' } }] }], 'hypothesis-unknown-part');
  expectCode([{ id: 'h_ghost', changes: [{ partId: 'target', after: { ...validAfter, part: 'ghost' } }] }], 'hypothesis-invalid-geometry');
  expectCode([{ id: 'h_noop', changes: [{ partId: 'target', after: { ...target } }] }], 'hypothesis-no-op');
  expectCode([{ id: 'h_bad_partid', changes: [{ partId: 'nope', after: { ...target, part: 'b2x2' } }] }], 'hypothesis-unknown-part-id');
  expectCode([{ id: 'h_dup_change', changes: [{ partId: 'target', after: validAfter }, { partId: 'target', after: { ...target, part: 'snot2x2' } }] }], 'hypothesis-duplicate-change');
  expectCode([{ id: 'same', changes: [{ partId: 'target', after: validAfter }] }, { id: 'same', changes: [{ partId: 'target', after: { ...target, part: 'b2x2_h2' } }] }], 'hypothesis-duplicate-id');
  expectCode([{ id: 'h_empty', changes: [] }], 'hypothesis-empty-changes');
  expectCode([{ id: 'h_many', changes: [1, 2, 3, 4].map(() => ({ partId: 'target', after: validAfter })) }], 'hypothesis-too-many-changes');
  expectCode([{ id: 'h_malformed_change', changes: [null] }], 'hypothesis-invalid-change');
  expectCode([{ id: 'h_null_after', changes: [{ partId: 'target', after: null }] }], 'hypothesis-invalid-after');
  expectCode([{ id: 'h_bad_at', changes: [{ partId: 'target', after: { ...validAfter, at: [1, 2] } }] }], 'hypothesis-invalid-pose');
  expectCode([{ id: 'h_bad_rot', changes: [{ partId: 'target', after: { ...validAfter, rot: 45 } }] }], 'hypothesis-invalid-pose');
  expectCode([{ id: 'h_bad_up', changes: [{ partId: 'target', after: { ...validAfter, up: '+q' } }] }], 'hypothesis-invalid-pose');
  expectCode([{ id: 'h_bad_snot', changes: [{ partId: 'target', after: { ...validAfter, snot: -1 } }] }], 'hypothesis-invalid-pose');
  expectCode([{ id: 'h_bad_root', changes: [{ partId: 'target', after: { ...validAfter, rootAt: [1, 2] } }] }], 'hypothesis-invalid-pose');
  expectCode([{ id: 'h_bad_snap', changes: [{ partId: 'target', after: { ...validAfter, snap: { on: 'missing', stud: 0, receptor: 0 } } }] }], 'hypothesis-invalid-snap');
  expectCode([{ id: 'h_bad_snap2', changes: [{ partId: 'target', after: { ...validAfter, snap: { on: 'base', bogus: 1 } } }] }], 'hypothesis-invalid-snap');
  expectCode([{ id: 'h_mount_meta', changes: [{ partId: 'target', after: { ...validAfter, mount: 'base' } }] }], 'hypothesis-metadata-edit-forbidden');
  expectCode([{ id: 'h_pose_meta', changes: [{ partId: 'target', after: { ...validAfter, pose: 'seated-v1' } }] }], 'hypothesis-metadata-edit-forbidden');

  // Invalid options object is rejected before evaluation.
  expectCode([validHyp], 'invalid-options', 5);

  // Duplicate photoId context provenance failure is reported and fails closed.
  const dupPhotoCtx = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'same_photo', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'same_photo', az: 90 }),
  ];
  const dupPhotoRes = rankPartHypotheses(baseline, CATALOG, dupPhotoCtx, [validHyp]);
  assert.equal(dupPhotoRes.ok, false);
  assert.equal(dupPhotoRes.decision, 'insufficient');
  assert.equal(dupPhotoRes.bestId, null);
  assert.ok(dupPhotoRes.errors.some((e) => e.code === 'duplicate-photo-id'));

  // Allowed pose / snap (扣位) / mount changes are not metadata tampering and stay reviewable.
  const hSnap = {
    id: 'h_snap_ok',
    changes: [{
      partId: 'target',
      after: { ...target, part: 'b2x2', snap: { on: 'base', stud: 0, receptor: 0, under: false, along: 0.5 } },
    }],
  };
  const snapRes = rankPartHypotheses(baseline, CATALOG, contexts, [hSnap]);
  assert.equal(snapRes.ok, true);
  assertResultContract(snapRes);
  assert.equal(snapRes.decision, 'review-candidate');
  assert.equal(snapRes.bestId, 'h_snap_ok');
});

test('H09 degenerate evidence and empty hypotheses always abstain; single direction is insufficient', () => {
  const scene = brickScene();
  const { baseline, truth, target } = scene;
  const hBrick = singleHypothesis('h_brick', 'target', target, { part: 'b2x2' });
  const hHigh = singleHypothesis('h_high', 'target', target, { part: 'b2x2', at: [4, 5, 2] });

  // Empty hypotheses: legal return with no candidates.
  const emptyContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  const emptyRes = rankPartHypotheses(baseline, CATALOG, emptyContexts, []);
  assert.equal(emptyRes.ok, true);
  assertResultContract(emptyRes);
  assert.equal(emptyRes.decision, 'insufficient');
  assert.equal(emptyRes.bestId, null);
  assert.deepEqual(emptyRes.ranked, []);
  assert.ok(emptyRes.reasons.includes('no-hypotheses'));
  assert.equal(emptyRes.stats.hypotheses, 0);

  // No usable views (all degraded) → insufficient, no claim.
  const degradedContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'deg_front', az: 0, degraded: true }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'deg_right', az: 90, degraded: true }),
  ];
  const degRes = rankPartHypotheses(baseline, CATALOG, degradedContexts, [hBrick]);
  assert.equal(degRes.ok, true);
  assertResultContract(degRes);
  assert.equal(degRes.decision, 'insufficient');
  assert.equal(degRes.bestId, null);
  assert.equal(degRes.ranked.length, 1);
  assert.equal(degRes.ranked[0].support, 0);
  assert.equal(degRes.ranked[0].score, 0);
  assert.ok(degRes.warnings.some((w) => w.code === 'degraded-frame'));
  assert.ok(degRes.warnings.some((w) => w.code === 'no-usable-views'));

  // All contexts registered uncertain → no usable views.
  const uncertainContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'u_front', az: 0, status: 'uncertain' }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'u_right', az: 90, status: 'uncertain' }),
  ];
  const uncertaintyRes = rankPartHypotheses(baseline, CATALOG, uncertainContexts, [hBrick]);
  assert.equal(uncertaintyRes.ok, true);
  assertResultContract(uncertaintyRes);
  assert.equal(uncertaintyRes.decision, 'insufficient');
  assert.equal(uncertaintyRes.bestId, null);
  assert.ok(uncertaintyRes.warnings.some((w) => w.code === 'registration-uncertain'));

  // Only one independent direction → insufficient (min 2), never review-candidate.
  const singleDirContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'only', az: 0 }),
  ];
  const singleRes = rankPartHypotheses(baseline, CATALOG, singleDirContexts, [hBrick]);
  assert.equal(singleRes.ok, true);
  assertResultContract(singleRes);
  assert.equal(singleRes.decision, 'insufficient');
  assert.equal(singleRes.bestId, null);
  assert.equal(singleRes.ranked[0].support, 1);
  assert.ok(singleRes.warnings.some((w) => w.code === 'insufficient-independent-views'));

  // All candidates regress → keep baseline.
  const keepContexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  const keepRes = rankPartHypotheses(baseline, CATALOG, keepContexts, [hHigh]);
  assert.equal(keepRes.ok, true);
  assertResultContract(keepRes);
  assert.equal(keepRes.decision, 'keep');
  assert.equal(keepRes.bestId, null);
  assert.deepEqual(keepRes.reasons, ['all-hypotheses-regressed']);
  assert.equal(keepRes.ranked[0].verdict, 'regressed');
  assert.ok(keepRes.ranked[0].regress >= 1);
  assert.ok(keepRes.ranked[0].score < 0);
});

test('H10 inputs are immutable, results are byte-deterministic, buffer-free and timestamp-free', () => {
  const scene = brickScene();
  const contexts = [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'right', az: 90 }),
  ];
  const hypotheses = [
    singleHypothesis('h_brick', 'target', scene.target, { part: 'b2x2' }),
    singleHypothesis('h_high', 'target', scene.target, { part: 'b2x2', at: [4, 5, 2] }),
  ];

  deepFreezePlain(scene.baseline);
  deepFreezePlain(scene.truth);
  deepFreezePlain(CATALOG);
  deepFreezePlain(hypotheses);
  const maskSnapshots = contexts.map((c) => new Uint8Array(c.frame.mask));
  const ownerSnapshots = contexts.map((c) => new Int32Array(c.registration.owners));
  for (const c of contexts) {
    deepFreezePlain(c.frame);
    deepFreezePlain(c.registration);
    deepFreezePlain(c.registration.pose);
    deepFreezePlain(c.registration.transform);
    deepFreezePlain(c.registration.ids);
    Object.freeze(c);
  }
  Object.freeze(contexts);
  Object.freeze(scene.baseline);
  Object.freeze(scene.baseline.parts);
  Object.freeze(scene.baseline.parts[2]);

  const first = rankPartHypotheses(scene.baseline, CATALOG, contexts, hypotheses);
  const second = rankPartHypotheses(scene.baseline, CATALOG, contexts, hypotheses);
  assert.equal(first.ok, true);
  assertResultContract(first);
  assert.equal(first.decision, 'review-candidate');
  assert.equal(first.bestId, 'h_brick');
  assert.equal(JSON.stringify(second), JSON.stringify(first), 'consecutive calls must be byte-for-byte identical');

  // TypedArrays inside contexts must remain untouched.
  for (let i = 0; i < contexts.length; i++) {
    assert.deepEqual(Array.from(contexts[i].frame.mask), Array.from(maskSnapshots[i]));
    assert.deepEqual(Array.from(contexts[i].registration.owners), Array.from(ownerSnapshots[i]));
  }
  // No dense buffers / no timestamps anywhere in the returned report.
  assertNoDenseBuffers(first);
  assertNoTimestampKeys(first);
  // Compact per-view evidence stays small: bounded fields per view, no raw masks/owners.
  for (const row of first.ranked) {
    for (const v of row.views) {
      assert.equal(Object.prototype.hasOwnProperty.call(v, 'mask'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(v, 'owners'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(v, 'rgba'), false);
      assert.ok(Object.keys(v).length <= 20);
    }
  }
});

test('H11 real catalog 3004→11211 same-shape single substitution is marked indistinguishable and abstains (not keep)', () => {
  const partsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
  const colorsJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8'));
  const catalog = { parts: partsJson.parts, colors: colorsJson.colors };
  const builder = createBuilder({ catalog, meta: { name: 'phase41-hypothesis-repro', front: '+z' } });
  builder.add('3001', 1, { id: 'base', at: [0, 0, 0], step: 1 });
  builder.add('3004', 4, { id: 'a', at: [0, 3, 0], step: 2 });
  const model = builder.model();

  const W = 128;
  const H = 128;
  const frames = [0, 90, 180, 270].map((az) => {
    const raster = projectVisibleOwners(model, catalog, { az, el: 0, w: W, h: H, pad: 0.08 });
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < raster.mask.length; i++) {
      const on = raster.mask[i] === 1;
      rgba[i * 4] = on ? 196 : 245;
      rgba[i * 4 + 1] = on ? 32 : 245;
      rgba[i * 4 + 2] = on ? 32 : 245;
      rgba[i * 4 + 3] = 255;
    }
    return {
      photoId: `repro_${az}`,
      kind: 'exterior',
      sha256: createHash('sha256').update(Buffer.from(rgba)).digest('hex'),
      az,
      el: 0,
      roll: 0,
      rollLocked: true,
      w: W,
      h: H,
      rgba,
      mask: Uint8Array.from(raster.mask),
      degraded: false,
    };
  });
  const reg = registerViews(model, catalog, frames);
  assert.equal(reg.ok, true);
  assert.equal(reg.stats.registered, 4, 'four baseline-mask views should register');
  const contexts = frames.map((frame, i) => ({ frame, registration: reg.views[i] }));

  const a = model.parts.find((p) => p.id === 'a');
  assert.ok(a);
  const res = rankPartHypotheses(model, catalog, contexts, [
    { id: 'h_11211', changes: [{ partId: 'a', after: { ...a, part: '11211' } }] },
  ]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.notEqual(res.decision, 'keep', 'same-shape single alternative must not fall back to keep');
  assert.ok(res.decision === 'ambiguous' || res.decision === 'insufficient');
  assert.equal(res.bestId, null);
  assert.equal(res.identityAccepted, false);
  assert.equal(res.applied, 0);
  assert.ok(res.reasons.includes('indistinguishable-from-baseline'));
  assert.ok(res.reasons.includes('indistinguishable-geometry'));
  assert.ok(res.reasons.includes('identical-projection'));

  assert.equal(res.ranked.length, 1);
  const row = res.ranked[0];
  assert.equal(row.id, 'h_11211');
  assert.equal(row.verdict, 'inconclusive');
  assert.equal(row.support, 0);
  assert.equal(row.regress, 0);
  assert.equal(row.indistinguishableFromBaseline, true);
  assert.ok(row.reasons.includes('indistinguishable-from-baseline'));
  assert.ok(row.reasons.includes('indistinguishable-geometry'));
  assert.ok(row.reasons.includes('identical-projection'));
  assert.equal(row.views.length, 4);
  for (const v of row.views) {
    assert.equal(v.verdict, 'neutral');
    assert.equal(v.changedPixels, 0);
    assert.ok(v.reasons.includes('identical-projection'));
  }
});

test('H11b self-contained same-shape single substitution vs baseline is marked indistinguishable', () => {
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const target = { id: 'target', part: 'b2x2', color: 2, at: [4, 3, 2], rot: 0 };
  const baseline = { parts: [base, tower, target] };
  const truth = { parts: [base, tower, { ...target, part: 'slope2x2', rot: 0 }] };
  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  // snot2x2 has identical partBoxes geometry to the baseline b2x2 at the same pose.
  const hSame = singleHypothesis('h_same', 'target', target, { part: 'snot2x2' });
  const res = rankPartHypotheses(baseline, CATALOG, contexts, [hSame]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.ok(res.decision === 'ambiguous' || res.decision === 'insufficient');
  assert.equal(res.bestId, null);
  assert.ok(res.ranked[0].reasons.includes('indistinguishable-from-baseline'));
  assert.ok(res.ranked[0].reasons.includes('indistinguishable-geometry'));
  assert.ok(res.ranked[0].reasons.includes('identical-projection'));
  assert.equal(res.ranked[0].indistinguishableFromBaseline, true);
});

test('H12 mixed regressed and inconclusive candidates abstain instead of keep', () => {
  const base = { id: 'base', part: 'base8x6', color: 71, at: [0, 0, 0], rot: 0 };
  const tower = { id: 'tower', part: 'pillar2x2h6', color: 4, at: [0, 3, 0], rot: 0 };
  const hidden = { id: 'hidden', part: 'p1x1', color: 2, at: [3, 1, 3], rot: 0 };
  const baseline = { parts: [base, tower, hidden] };
  const truth = { parts: [base, tower, { ...hidden, part: 'b1x1', at: [3, 0, 3] }] };
  const contexts = [
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: baseline, truthModel: truth, photoId: 'right', az: 90 }),
  ];
  const hHidden = {
    id: 'h_hidden',
    changes: [{ partId: 'hidden', after: { ...hidden, part: 'b1x1', at: [3, 0, 3] } }],
  };
  // Shortening the visible tower strictly loses silhouette -> explicit regression.
  const hShort = { id: 'h_short', changes: [{ partId: 'tower', after: { ...tower, part: 'b2x2' } }] };
  const res = rankPartHypotheses(baseline, CATALOG, contexts, [hHidden, hShort]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.notEqual(res.decision, 'keep');
  assert.notEqual(res.decision, 'review-candidate');
  assert.equal(res.bestId, null);
  assert.ok(res.reasons.includes('mixed-regression-and-inconclusive'));
  assert.ok(res.reasons.includes('occluded-or-tied-only'));
  const byId = new Map(res.ranked.map((r) => [r.id, r]));
  assert.equal(byId.get('h_hidden').verdict, 'inconclusive');
  assert.equal(byId.get('h_hidden').support, 0);
  assert.equal(byId.get('h_short').verdict, 'regressed');
  assert.ok(byId.get('h_short').regress >= 1);
  assert.ok(byId.get('h_short').score < 0);
});

test('H13 explicit all-regressed control stays keep', () => {
  const scene = brickScene();
  const contexts = [
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'front', az: 0 }),
    makeContextPair({ baselineModel: scene.baseline, truthModel: scene.truth, photoId: 'right', az: 90 }),
  ];
  const hHigh = singleHypothesis('h_high', 'target', scene.target, { part: 'b2x2', at: [4, 5, 2] });
  const hHigh2 = singleHypothesis('h_high2', 'target', scene.target, { part: 'b2x2', at: [2, 5, 2] });
  const res = rankPartHypotheses(scene.baseline, CATALOG, contexts, [hHigh, hHigh2]);
  assert.equal(res.ok, true);
  assertResultContract(res);
  assert.equal(res.decision, 'keep');
  assert.equal(res.bestId, null);
  assert.deepEqual(res.reasons, ['all-hypotheses-regressed']);
  assert.equal(res.ranked.length, 2);
  for (const row of res.ranked) {
    assert.equal(row.verdict, 'regressed');
    assert.ok(row.regress >= 1);
    assert.ok(row.score < 0);
  }
});
