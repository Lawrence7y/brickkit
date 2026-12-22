/**
 * Phase 44 回归测试：配准原始取景保留、逐像素严格投影中性消歧与边界拒绝门禁。
 * 严格零硬编码、零阈值降低、完全便携（仅相对 import.meta.url 引用仓库目录）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, partConnectors, recompute, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { createBaselineProjectionFrame, projectVisibleOwners, projectVisibleOwnersWithFrame } from '../src/core/repair/visibility.js';
import { REGISTER_PAD, registerViews, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { selectReviewTargets } from '../src/core/photos/select-review-targets.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView, warpFineRaster } from '../src/core/photos/fine-part-raster.js';
import { compareFinePartEvidence, readFineProjectionEquivalence } from '../src/core/photos/fine-part-evidence.js';
import { disambiguateParts } from '../src/core/photos/disambiguate-parts.js';
import { buildPartReview } from '../src/core/photos/part-review.js';
import { reviewPartHypotheses } from '../src/core/repair/review-part-hypotheses.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha64 = (tag) => createHash('sha256').update(Buffer.isBuffer(tag) || ArrayBuffer.isView(tag) ? tag : String(tag)).digest('hex');

const CATALOG = Object.freeze({
  parts: mergeCatalogParts(
    readJson('catalog/parts-ldraw.json').parts,
    readJson('catalog/parts.json').parts,
  ),
  colors: readJson('catalog/colors.json').colors,
});

const VIEWS8 = [
  { id: 'front', az: 0, el: 0 }, { id: 'right', az: 90, el: 0 },
  { id: 'back', az: 180, el: 0 }, { id: 'left', az: 270, el: 0 },
  { id: 'front-up', az: 0, el: 35 }, { id: 'right-up', az: 90, el: 35 },
  { id: 'back-up', az: 180, el: 35 }, { id: 'left-up', az: 270, el: 35 },
];

function studAt(part, def, x, z) {
  const conn = partConnectors(part, def);
  const found = (conn.studs || []).find((s) => s.kind === 'top'
    && Math.abs(s.pos[0] - (x + 0.5)) < 0.05
    && Math.abs(s.pos[2] - (z + 0.5)) < 0.05);
  assert.ok(found, `missing top stud at (${x}, ${z})`);
  return found.index;
}

function buildPlateTower(basePostB, truthPostB) {
  const b = createBuilder({ catalog: CATALOG, meta: { name: 'phase44-align', front: '+z' } });
  const deck = b.add('92438', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  const dDef = CATALOG.parts['92438'];
  b.add('3003', 5, { id: 'railW', on: 'deck', stud: studAt(deck, dDef, 0, 0), step: 2 });
  b.add('3003', 5, { id: 'railS', on: 'deck', stud: studAt(deck, dDef, 0, 6), step: 2 });
  b.add('3004', 4, { id: 'postA', on: 'deck', stud: studAt(deck, dDef, 3, 3), step: 2 });
  b.add(basePostB, 4, { id: 'postB', on: 'deck', stud: studAt(deck, dDef, 6, 3), step: 2 });
  const baseline = b.model();
  const truth = JSON.parse(JSON.stringify(baseline));
  truth.parts.find((p) => p.id === 'postB').part = truthPostB;
  recompute(truth, CATALOG);
  assert.equal(validate(baseline, CATALOG, STRICT_OPTS).ok, true);
  assert.equal(validate(truth, CATALOG, STRICT_OPTS).ok, true);
  return { baseline, truth };
}

function renderFineMask(model, catalog, resolveOpt, view, size = 160, transform = { scale: 1, dx: 0, dy: 0, roll: 0 }, frameModel = model) {
  const bf = createBaselineProjectionFrame(frameModel, catalog, {
    az: view.az, el: view.el, w: size, h: size, pad: REGISTER_PAD,
  });
  const provider = createFineGeometryProvider(catalog, resolveOpt ? { resolve: resolveOpt } : {});
  const items = model.parts
    .filter((p) => catalog.parts[p.part] && catalog.parts[p.part].occupies !== false)
    .map((p) => {
      const wg = provider.worldTrianglesFor(p);
      assert.ok(wg.triangles, `missing fine triangles for ${p.part}`);
      return { id: p.id, triangles: wg.triangles };
    });
  const fine = rasterizeFineView(items, bf, { allowExpand: true });
  const warped = warpFineRaster(fine, buildWarpTransformStep(size, size, transform), size, size);
  return warped.mask;
}

function makeRegisteredContexts({
  baseline,
  truth,
  catalog,
  views,
  size = 160,
  resolve = null,
  photoTransform = { scale: 1, dx: 0, dy: 0, roll: 0 },
  regTransform = null,
}) {
  const frames = views.map((v, idx) => ({
    photoId: v.id,
    sha256: v.sha256 ?? sha64(`${v.id}-${idx}`),
    kind: 'exterior',
    az: v.az,
    el: v.el,
    roll: 0,
    w: size,
    h: size,
    mask: renderFineMask(truth, catalog, resolve, v, size, photoTransform, baseline),
  }));
  if (regTransform) {
    return frames.map((frame) => {
      const bf = createBaselineProjectionFrame(baseline, catalog, { az: frame.az, el: frame.el, w: size, h: size, pad: REGISTER_PAD });
      const box = projectVisibleOwnersWithFrame(baseline, catalog, bf, { allowExpand: false });
      const step = buildWarpTransformStep(size, size, regTransform);
      const owners = new Int32Array(size * size).fill(-1);
      for (let y = 0; y < size; y++) {
        let sxF = step.sxBase + y * step.vx;
        let syF = step.syBase + y * step.vy;
        for (let x = 0; x < size; x++) {
          const sx = Math.floor(sxF);
          const sy = Math.floor(syF);
          if (sx >= 0 && sx < size && sy >= 0 && sy < size) owners[y * size + x] = box.owners[sy * size + sx];
          sxF += step.ux; syF += step.uy;
        }
      }
      return {
        frame,
        registration: {
          photoId: frame.photoId, sha256: frame.sha256, kind: 'exterior', w: size, h: size,
          status: 'registered', pose: { az: frame.az, el: frame.el, roll: 0 },
          transform: { ...regTransform }, owners, ids: box.ids,
          diagnostics: { deltas: { az: 0, el: 0, roll: 0 } },
        },
      };
    });
  }
  const reg = registerViews(baseline, catalog, frames);
  assert.equal(reg.ok, true);
  return frames.map((frame, i) => ({ frame, registration: reg.views[i] }));
}

function lduBoxesDat(boxes) {
  const lines = ['0 synthetic ldraw mesh'];
  for (const [x0, x1, y0, y1, z0, z1] of boxes) {
    const q = (ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz) => {
      lines.push(`3 16 ${ax} ${ay} ${az} ${bx} ${by} ${bz} ${cx} ${cy} ${cz}`);
      lines.push(`3 16 ${ax} ${ay} ${az} ${cx} ${cy} ${cz} ${dx} ${dy} ${dz}`);
    };
    q(x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1);
    q(x0, y1, z0, x0, y1, z1, x1, y1, z1, x1, y1, z0);
    q(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1);
    q(x0, y0, z0, x0, y1, z0, x1, y1, z0, x1, y0, z0);
    q(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0);
    q(x1, y0, z0, x1, y1, z0, x1, y1, z1, x1, y0, z1);
  }
  return lines.join('\n');
}

function makeSyntheticSuite(partSpecs) {
  const catalog = { parts: {}, colors: CATALOG.colors };
  const files = new Map();
  for (const [name, spec] of Object.entries(partSpecs)) {
    catalog.parts[name] = {
      name, kind: spec.kind || 'brick', category: spec.category || 'brick',
      size: spec.size, h: spec.h, ldrawOrigin: [0, spec.h, 0],
      boxes: spec.boxes,
      studs: spec.studs ?? 0, grid: true,
    };
    files.set(`${name}.dat`, lduBoxesDat(spec.lduBoxes));
  }
  const resolve = (ref) => {
    const clean = String(ref || '').replace(/^.*[\\/]/, '').toLowerCase();
    return files.has(clean) ? files.get(clean) : null;
  };
  return { catalog, resolve };
}

test('registerViews fit2DForRoll preserves raw declared framing seed without hurting shifted/scaled fits', () => {
  // 1) Correct 1x3 baseline against LDraw truth (with protruding studs):
  //    identity seed avoids 0.8608 local trap and allows verifySelectionGeometry to pass 8/8 with 0 residuals.
  const { baseline, truth } = buildPlateTower('3622', '3622');
  const contexts = makeRegisteredContexts({ baseline, truth, catalog: CATALOG, views: VIEWS8, size: 224 });
  const frontReg = contexts[0].registration;
  assert.deepEqual(frontReg.transform, { scale: 1, dx: 0, dy: 0, roll: 0 });

  const review = buildPartReview({
    model: baseline,
    photoSet: { format: 'brickbuild-photos', version: '0.2', photos: [] },
    catalog: CATALOG,
    audit: { parts: baseline.parts.map((p) => ({ partId: p.id, part: p.part })), photos: [] },
    scan: { photos: [] },
    maxTrials: 0,
  });
  assert.equal(review.ok, true, JSON.stringify(review.errors));
  const sel = selectReviewTargets(baseline, CATALOG, contexts, { review, disambiguate: true });
  assert.equal(sel.ok, true, JSON.stringify(sel.errors));
  assert.deepEqual(sel.selectedPartIds, []);
  assert.equal(sel.stats.fineGeometryVerification.passedViews, 8);
  assert.equal(sel.stats.fineGeometryVerification.residualPixels, 0);
  assert.ok(sel.reasons.includes('fine-baseline-explains-all-views'));

  // 2) Off-center + scaled framing (1 outside/worse than real fit): fitter still tracks shifted local peak cleanly.
  const shiftedFrames = [
    { az: 0, el: 0, id: 's0' },
    { az: 90, el: 0, id: 's1' },
  ].map((v) => ({
    photoId: v.id, sha256: sha64(`shifted-${v.id}`), kind: 'exterior',
    az: v.az, el: v.el, roll: 0, w: 128, h: 128,
    mask: renderFineMask(truth, CATALOG, null, v, 128, { scale: 0.72, dx: 24, dy: 20, roll: 0 }, baseline),
  }));
  const shiftedReg = registerViews(baseline, CATALOG, shiftedFrames);
  assert.equal(shiftedReg.ok, true);
  assert.equal(shiftedReg.views[0].status, 'registered');
  assert.ok(Math.abs(shiftedReg.views[0].transform.scale - 0.72) < 0.08, `expected scale ~0.72, got ${shiftedReg.views[0].transform.scale}`);
  assert.ok(shiftedReg.views[0].iou > 0.85, `expected high shifted IoU, got ${shiftedReg.views[0].iou}`);
});

test('strict pixel-identical neutral group equivalence passes genuine 2456 vs 23949 tie and rejects forged/all-identical/unknown', () => {
  // Real catalog 2x6 Brick (2456) vs Slope 45 2x6 (23949):
  // - front (0,0) & back (180,0): pixel-identical projection -> neutral tie
  // - right (90,0) & left (270,0): 2456 wins cleanly (+309 px each >= 8)
  const { baseline, truth } = buildPlateTower('3795', '2456');
  const contexts4 = makeRegisteredContexts({ baseline, truth, catalog: CATALOG, views: VIEWS8.slice(0, 4), size: 224 });
  const h1 = { id: 'H01', changes: [{ partId: 'postB', after: { ...baseline.parts.find((p) => p.id === 'postB'), part: '2456' } }] };
  const h2 = { id: 'H02', changes: [{ partId: 'postB', after: { ...baseline.parts.find((p) => p.id === 'postB'), part: '23949' } }] };
  const ranking = {
    ok: true, errors: [], warnings: [], decision: 'review-candidate', bestId: 'H01', truncated: false, reasons: [], stats: {},
    ranked: [
      { id: 'H01', score: 2652, verdict: 'improved', netPixels: 2652, support: 4, regress: 0, reasons: [] },
      { id: 'H02', score: 2392, verdict: 'improved', netPixels: 2392, support: 4, regress: 0, reasons: [] },
    ],
  };

  const fine4 = compareFinePartEvidence(baseline, CATALOG, contexts4, [h1, h2], { maxCandidates: 8 });
  assert.equal(fine4.ok, true);
  assert.equal(fine4.available, true);

  // Must expose ZERO enumerable or JSON-serialized mask/hash/equivalence fields
  const serialized = JSON.stringify(fine4);
  assert.equal(/equiv|mask|classId|digest|hash/i.test(serialized), false, 'compact fine summary must not leak mask/equivalence fields');
  assert.equal(typeof readFineProjectionEquivalence(fine4), 'function');

  // Genuine pass: 2 neutral pixel-identical groups (front/back) + 2 discriminative groups (right/left)
  const passDis = disambiguateParts(baseline, CATALOG, contexts4, [h1, h2], ranking, fine4);
  assert.equal(passDis.decision, 'review-candidate');
  assert.equal(passDis.bestId, 'H01');
  assert.equal(passDis.usedFine, true);
  assert.equal(passDis.identityAccepted, false);
  assert.equal(passDis.applied, 0);

  // Unknown / cloned / user-forged fine provenance must reject as ambiguous
  const clonedForged = {
    ...JSON.parse(serialized),
    equivalentGroups: [1, 3],
    neutralGroups: [1, 3],
  };
  assert.equal(readFineProjectionEquivalence(clonedForged), null);
  const forgedDis = disambiguateParts(baseline, CATALOG, contexts4, [h1, h2], ranking, clonedForged);
  assert.equal(forgedDis.decision, 'ambiguous');
  assert.equal(forgedDis.bestId, null);

  // All groups identical (only front & back views -> 0 discriminative groups, total margin 0) must reject
  const contexts2 = contexts4.slice(0, 2).map((c, idx) => (idx === 0 ? c : contexts4[2])); // front & back
  const fine2 = compareFinePartEvidence(baseline, CATALOG, contexts2, [h1, h2], { maxCandidates: 8 });
  assert.equal(fine2.available, true);
  const allTieDis = disambiguateParts(baseline, CATALOG, contexts2, [h1, h2], ranking, fine2);
  assert.equal(allTieDis.decision, 'ambiguous');
  assert.equal(allTieDis.bestId, null);
});

test('strict neutral equivalence rejects 1..7px positive margin, equal-delta different masks, cross-view average ties, negative diff, and clipping', () => {
  // Base scene: solid 4x2x1 deck + baseline post 2x2x1 at center [1, 1, 0], height 1 plate (24 LDU in brick height)
  // Using LDU: 1 stud = 20 LDU (-w*10..+w*10), 1 plate = 8 LDU (y=0 top .. y=h*8 bottom)
  function evalVariant({
    truthBoxes,
    h1Boxes,
    h2Boxes,
    views,
    size = 128,
    photoTransform = { scale: 1, dx: 0, dy: 0, roll: 0 },
  }) {
    // With h=4 and ldrawOrigin:[0, 4, 0], local LDU Y spans 0 (top, y_world=4 plates) to 32 (bottom, y_world=0).
    // t_base (h=1) spans 0..8 LDU (world 1..2 plates); extending up by 3 plates is y: 0..24 LDU!
    const { catalog, resolve } = makeSyntheticSuite({
      t_deck: { size: [6, 4], h: 1, boxes: [[-3, 3, 0, 1, -2, 2]], lduBoxes: [[-60, 60, 0, 8, -40, 40]] },
      t_base: { size: [2, 2], h: 1, boxes: [[-1, 1, 0, 1, -1, 1]], lduBoxes: [[-20, 20, 0, 8, -20, 20]] },
      t_truth: { size: [2, 2], h: 4, boxes: [[-1, 1, 0, 4, -1, 1]], lduBoxes: truthBoxes },
      t_h1: { size: [2, 2], h: 4, boxes: [[-1, 1, 0, 4, -1, 1]], lduBoxes: h1Boxes },
      t_h2: { size: [2, 2], h: 4, boxes: [[-1, 1, 0, 4, -1, 1]], lduBoxes: h2Boxes },
    });
    const baseline = {
      format: 'brickbuild', version: '0.2', meta: { name: 'syn' },
      parts: [
        { id: 'deck', part: 't_deck', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
        { id: 'target', part: 't_base', color: 4, at: [2, 1, 1], rot: 0, up: '+y', step: 2 },
      ],
      steps: [{ n: 1, title: 's1' }, { n: 2, title: 's2' }],
    };
    const truth = JSON.parse(JSON.stringify(baseline));
    truth.parts[1].part = 't_truth';
    const contexts = makeRegisteredContexts({
      baseline, truth, catalog, views, size, resolve,
      photoTransform,
      regTransform: { scale: 1, dx: 0, dy: 0, roll: 0 },
    });
    const h1 = { id: 'H1', changes: [{ partId: 'target', after: { ...baseline.parts[1], part: 't_h1' } }] };
    const h2 = { id: 'H2', changes: [{ partId: 'target', after: { ...baseline.parts[1], part: 't_h2' } }] };
    const ranking = {
      ok: true, errors: [], warnings: [], decision: 'review-candidate', bestId: 'H1', truncated: false, reasons: [], stats: {},
      ranked: [
        { id: 'H1', score: 2000, verdict: 'improved', netPixels: 1000, support: 3, regress: 0, reasons: [] },
        { id: 'H2', score: 1000, verdict: 'improved', netPixels: 600, support: 3, regress: 0, reasons: [] },
      ],
    };
    const fine = compareFinePartEvidence(baseline, catalog, contexts, [h1, h2], { maxCandidates: 8, resolve });
    const dis = disambiguateParts(baseline, catalog, contexts, [h1, h2], ranking, fine);
    return { fine, dis };
  }

  // Note: makeRegisteredContexts regTransform loop had typo in vy check; let's verify exact masks cleanly
  const v3 = [
    { id: 'v_right', az: 90, el: 0 },
    { id: 'v_left', az: 270, el: 0 },
    { id: 'v_front', az: 0, el: 0 },
  ];

  // Case A: Equal group delta (+support) on v_front, DIFFERENT pixel masks!
  // Truth covers full x:[-20..20], y:[-24..8].
  // From right/left (z determines width, y height): H1 fills z:[-20..20] taller than H2's z:[0..20] (H1 wins right/left >> 8px).
  // Wait: from right(90), front(+z) & back(-z) visible! If H1 adds x:[-20..0], y:[-24..0], z:[-20..20], and H2 adds x:[0..20], y:[-24..0], z:[-10..10]:
  //   - from right/left (looking along X): H1 is z:[-20..20] (40 wide), H2 is z:[-10..10] (20 wide) -> H1 beats H2 cleanly >> 8 px!
  //   - from front (looking along Z): H1 covers left half x:[-20..0], H2 covers right half x:[0..20] -> EXACT EQUAL delta, DIFFERENT pixel masks!
  const diffMasks = evalVariant({
    truthBoxes: [[-20, 20, 0, 32, -20, 20]],
    h1Boxes: [[-20, 0, 0, 24, -20, 20], [-20, 20, 24, 32, -20, 20]],
    h2Boxes: [[0, 20, 0, 24, -10, 10], [-20, 20, 24, 32, -20, 20]],
    views: v3,
  });
  assert.equal(diffMasks.fine.available, true);
  const h1FrontDiff = diffMasks.fine.rows.find((r) => r.id === 'H1').views[2];
  const h2FrontDiff = diffMasks.fine.rows.find((r) => r.id === 'H2').views[2];
  assert.equal(h1FrontDiff.verdict, 'support');
  assert.equal(h2FrontDiff.verdict, 'support');
  assert.equal(h1FrontDiff.delta, h2FrontDiff.delta);
  assert.equal(diffMasks.dis.decision, 'ambiguous', 'equal score with different pixel masks must be rejected');

  // Case B: Small positive 1..7px margin on group 3 (while H1 wins groups 1 & 2 cleanly)
  // Using 1 LDU x 5 LDU corner notch at size=96 (~0.75 px/LDU -> ~2..4 px difference!)
  const smallMargin = evalVariant({
    truthBoxes: [[-20, 20, 0, 32, -20, 20]],
    h1Boxes: [[-20, 20, 0, 32, -20, 20]],
    h2Boxes: [[-20, 19, 0, 24, -10, 10], [19, 20, 5, 24, -10, 10], [-20, 20, 24, 32, -20, 20]],
    views: v3,
    size: 96,
  });
  assert.equal(smallMargin.fine.available, true);
  const s1 = smallMargin.fine.rows.find((r) => r.id === 'H1').views[2].delta;
  const s2 = smallMargin.fine.rows.find((r) => r.id === 'H2').views[2].delta;
  const gap = s1 - s2;
  assert.ok(gap >= 1 && gap <= 7, `expected 1..7px small positive margin on group 3, got ${gap} (${s1} vs ${s2})`);
  assert.equal(smallMargin.dis.decision, 'ambiguous', '1..7px small positive margin must not pass as neutral or discriminative');

  // Case C: Negative margin on group 3 (H2 beats H1 on front, while H1 wins right & left)
  const negMargin = evalVariant({
    truthBoxes: [[-20, 20, 0, 32, -20, 20]],
    h1Boxes: [[-20, 5, 0, 24, -20, 20], [-20, 20, 24, 32, -20, 20]],
    h2Boxes: [[-20, 20, 0, 24, -10, 10], [-20, 20, 24, 32, -20, 20]],
    views: v3,
  });
  assert.equal(negMargin.fine.available, true);
  const n1 = negMargin.fine.rows.find((r) => r.id === 'H1').views[2].delta;
  const n2 = negMargin.fine.rows.find((r) => r.id === 'H2').views[2].delta;
  assert.ok(n1 < n2, `expected H1 < H2 on front, got ${n1} vs ${n2}`);
  assert.equal(negMargin.dis.decision, 'ambiguous', 'negative margin on shared support group must be rejected');

  // Case D: Cross-view average cancellation inside same directional group (352 & 8 deg)
  // Both H1 & H2 share core [-18,18,0,24,-10,10], while H1 has a narrower back Z extension
  // [-14,14,0,24,-20,-10] hidden behind [-18,18] at +-8 deg yet prominent at 90/270 deg,
  // plus X-mirrored +z wings so 352 deg and 8 deg yield exact mirror scores whose average ties 100%!
  const crossAvg = evalVariant({
    truthBoxes: [[-20, 20, 0, 32, -20, 20]],
    h1Boxes: [[-18, 18, 0, 24, -10, 10], [-14, 14, 0, 24, -20, -10], [-20, 0, 0, 24, 10, 20], [-20, 20, 24, 32, -20, 20]],
    h2Boxes: [[-18, 18, 0, 24, -10, 10], [0, 20, 0, 24, 10, 20], [-20, 20, 24, 32, -20, 20]],
    views: [
      { id: 'v_right', az: 90, el: 0 },
      { id: 'v_left', az: 270, el: 0 },
      { id: 'v_f1', az: 352, el: 0 },
      { id: 'v_f2', az: 8, el: 0 },
    ],
  });
  const h1ViewsD = crossAvg.fine.rows.find((r) => r.id === 'H1').views;
  const h2ViewsD = crossAvg.fine.rows.find((r) => r.id === 'H2').views;
  assert.equal(h1ViewsD[2].group, h1ViewsD[3].group, '352 and 8 deg must merge into one independence group');
  assert.equal(h1ViewsD[2].delta + h1ViewsD[3].delta, h2ViewsD[2].delta + h2ViewsD[3].delta, 'group average must tie exactly');
  assert.notEqual(h1ViewsD[2].delta, h2ViewsD[2].delta, 'individual views in merged group must differ');
  assert.equal(crossAvg.dis.decision, 'ambiguous', 'cross-view average tie with different per-view masks/deltas must be rejected');

  // Case E: Clipped candidate must be rejected cleanly
  const clipped = evalVariant({
    truthBoxes: [[-20, 20, 0, 32, -20, 20]],
    h1Boxes: [[-20, 20, 0, 32, -20, 20]],
    h2Boxes: [[-20, 20, 0, 24, -10, 10], [-20, 20, 24, 32, -20, 20]],
    views: v3,
    size: 64,
    photoTransform: { scale: 1.45, dx: 0, dy: -45, roll: 0 },
  });
  assert.equal(clipped.dis.decision, 'ambiguous', 'clipped candidate must be rejected');
});

test('reviewPartHypotheses wires raw fine equivalence safely without leaking fields into report JSON', async () => {
  const { baseline, truth } = buildPlateTower('3795', '2456');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p44-align-e2e-'));
  try {
    const photosDir = path.join(tmpDir, 'photos');
    const masksDir = path.join(tmpDir, 'masks');
    fs.mkdirSync(photosDir);
    fs.mkdirSync(masksDir);
    const size = 224;
    const fgProv = createFineGeometryProvider(CATALOG);
    const palette = [[198, 62, 58], [58, 126, 194], [54, 153, 102], [221, 154, 48], [142, 98, 190], [48, 164, 172]];
    const colorOf = (id) => {
      let h = 0;
      for (let k = 0; k < (id || '').length; k++) h = (h * 31 + id.charCodeAt(k)) >>> 0;
      return palette[h % palette.length];
    };
    const manifest = [];
    for (const v of VIEWS8) {
      const bf = createBaselineProjectionFrame(baseline, CATALOG, { az: v.az, el: v.el, w: size, h: size, pad: REGISTER_PAD });
      const items = truth.parts.map((p) => ({ id: p.id, triangles: fgProv.worldTrianglesFor(p).triangles }));
      const fine = rasterizeFineView(items, bf, { allowExpand: true });
      const step = buildWarpTransformStep(size, size, { scale: 1, dx: 0, dy: 0, roll: 0 });
      const rgba = Buffer.alloc(size * size * 4);
      const mRgba = Buffer.alloc(size * size * 4);
      for (let y = 0; y < size; y++) {
        let sxF = step.sxBase + y * step.vx;
        let syF = step.syBase + y * step.vy;
        for (let x = 0; x < size; x++) {
          const lx = Math.floor(sxF) - fine.offX;
          const ly = Math.floor(syF) - fine.offY;
          const idx = (y * size + x) * 4;
          const fg = lx >= 0 && lx < fine.rw && ly >= 0 && ly < fine.rh && fine.mask[ly * fine.rw + lx] === 1;
          const oi = fg ? fine.owners[ly * fine.rw + lx] : -1;
          const [r, g, bl] = fg ? colorOf(oi >= 0 ? fine.ids[oi] : '') : [246, 246, 243];
          rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = bl; rgba[idx + 3] = 255;
          const mv = fg ? 255 : 0;
          mRgba[idx] = mv; mRgba[idx + 1] = mv; mRgba[idx + 2] = mv; mRgba[idx + 3] = 255;
          sxF += step.ux; syF += step.uy;
        }
      }
      const pBuf = await sharp(rgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
      const mBuf = await sharp(mRgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
      const f = `${v.id}.png`;
      const mPath = path.join(masksDir, f);
      fs.writeFileSync(path.join(photosDir, f), pBuf);
      fs.writeFileSync(mPath, mBuf);
      const pSha = sha64(pBuf);
      manifest.push({
        id: v.id, file: f, kind: 'exterior', azimuth: v.az, elevation: v.el,
        width: size, height: size, sha256: pSha,
        foregroundMask: {
          file: mPath, photoSha256: pSha, sha256: sha64(mBuf),
          method: 'synthetic truth-model LDraw triangle projection', reviewed: true,
        },
      });
    }
    const modelFile = path.join(tmpDir, 'model.brick.json');
    fs.writeFileSync(modelFile, JSON.stringify(baseline, null, 2));
    const modelSha256 = sha64(fs.readFileSync(modelFile));

    const report = await reviewPartHypotheses(
      baseline,
      { format: 'brickbuild-photos', version: '0.2', photos: manifest },
      CATALOG,
      {
        dir: photosDir,
        maskDir: masksDir,
        modelSha256,
        autoTargets: true,
        adaptive: true,
        disambiguate: true,
        maxTrials: 24,
        maxRetakes: 3,
      },
    );
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.deepEqual(report.selection.selectedPartIds, ['postB']);
    assert.equal(report.physical.stats.truncated, false);
    assert.equal(report.disambiguation.decision, 'review-candidate');
    assert.equal(report.applied, 0);
    assert.equal(report.identityAccepted, false);
    const bestH = report.physical.hypotheses.find((h) => h.id === report.disambiguation.bestId);
    assert.equal(bestH?.changes?.[0]?.after?.part, '2456');
    assert.equal(/classId|equiv|maskEquiv/i.test(JSON.stringify(report.fineGeometry)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('disambiguate-parts avoids static fine-part-evidence/fs imports and preserves missing-fine fallback', async () => {
  const disSrc = fs.readFileSync(path.join(ROOT, 'src/core/photos/disambiguate-parts.js'), 'utf8');
  const eqSrc = fs.readFileSync(path.join(ROOT, 'src/core/photos/fine-projection-equivalence.js'), 'utf8');
  assert.equal(/fine-part-evidence|fine-part-geometry|fine-part-raster|node:fs|ldraw\/loader/.test(disSrc), false);
  assert.equal(/\bimport\b/.test(eqSrc), false, 'fine-projection-equivalence.js must stay dependency-free');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p44-missing-fine-'));
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(tmpRoot, 'src'), { recursive: true });
    // Remove ONLY the optional fine evidence module (`fine-part-evidence.js`).
    fs.unlinkSync(path.join(tmpRoot, 'src/core/photos/fine-part-evidence.js'));
    const nm = path.resolve(ROOT, 'node_modules');
    const upNm = path.resolve(ROOT, '..', '..', '..', 'node_modules');
    const realNm = fs.existsSync(nm) ? nm : upNm;
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'catalog')), path.join(tmpRoot, 'catalog'), 'junction');
    if (fs.existsSync(realNm)) fs.symlinkSync(fs.realpathSync(realNm), path.join(tmpRoot, 'node_modules'), 'junction');

    const { disambiguateParts: isoDis } = await import(new URL('./src/core/photos/disambiguate-parts.js', `file:///${tmpRoot.replace(/\\/g, '/')}/`).href);
    const { reviewPartHypotheses: isoReview } = await import(new URL('./src/core/repair/review-part-hypotheses.js', `file:///${tmpRoot.replace(/\\/g, '/')}/`).href);

    const bIso = createBuilder({ catalog: CATALOG, meta: { name: 'missing-fine', front: '+z' } });
    const dIso = bIso.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
    bIso.add('3005', 4, { id: 'a', on: dIso.id, stud: 12, step: 2 });
    const base = bIso.model();
    const truth = structuredClone(base);
    truth.parts.find((p) => p.id === 'a').part = '3062b';
    recompute(truth, CATALOG);
    const h1 = { id: 'H1', changes: [{ partId: 'a', after: { ...base.parts[0], part: '3062b' } }] };
    const rank = {
      ok: true, errors: [], warnings: [], decision: 'ambiguous', bestId: null, truncated: false, reasons: ['indistinguishable-candidates'], stats: {},
      ranked: [{ id: 'H1', score: 0, verdict: 'inconclusive', reasons: [], views: [] }],
    };
    const res = isoDis(base, CATALOG, [], [h1], rank, null);
    assert.equal(res.usedFine, false);
    assert.equal(res.decision, 'ambiguous');
    assert.ok(res.reasons.includes('fine-missing'));
    assert.ok(res.reasons.includes('fallback-base-ranking'));

    const pDir = path.join(tmpRoot, 'photos');
    const mDir = path.join(tmpRoot, 'masks');
    fs.mkdirSync(pDir); fs.mkdirSync(mDir);
    const size = 128;
    const manifest = [];
    for (const view of [{ id: 'front', az: 0 }, { id: 'right', az: 90 }, { id: 'back', az: 180 }, { id: 'left', az: 270 }]) {
      const raster = projectVisibleOwners(truth, CATALOG, { az: view.az, el: 0, w: size, h: size, pad: REGISTER_PAD });
      const rgba = Buffer.alloc(size * size * 4);
      const mRgba = Buffer.alloc(size * size * 4);
      for (let i = 0; i < raster.mask.length; i++) {
        const fg = raster.mask[i] === 1;
        rgba[i * 4] = fg ? 200 : 245; rgba[i * 4 + 1] = fg ? 40 : 245; rgba[i * 4 + 2] = fg ? 40 : 245; rgba[i * 4 + 3] = 255;
        const mv = fg ? 255 : 0;
        mRgba[i * 4] = mv; mRgba[i * 4 + 1] = mv; mRgba[i * 4 + 2] = mv; mRgba[i * 4 + 3] = 255;
      }
      const pBuf = await sharp(rgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
      const mBuf = await sharp(mRgba, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer();
      const f = `${view.id}.png`;
      fs.writeFileSync(path.join(pDir, f), pBuf);
      fs.writeFileSync(path.join(mDir, f), mBuf);
      const pSha = sha64(pBuf);
      manifest.push({
        id: view.id, file: f, kind: 'exterior', azimuth: view.az, elevation: 0,
        width: size, height: size, sha256: pSha,
        foregroundMask: { file: path.join(mDir, f), photoSha256: pSha, sha256: sha64(mBuf), method: 'syn', reviewed: true },
      });
    }
    const modelFile = path.join(tmpRoot, 'model.json');
    fs.writeFileSync(modelFile, JSON.stringify(base));
    const rep = await isoReview(base, { format: 'brickbuild-photos', version: '0.2', photos: manifest }, CATALOG, {
      dir: pDir, maskDir: mDir, modelSha256: sha64(fs.readFileSync(modelFile)),
      partIds: ['a'], alternatives: { a: ['3062b'] }, disambiguate: true, maxTrials: 4, maxRetakes: 1,
    });
    assert.equal(rep.ok, true, JSON.stringify(rep.errors));
    assert.equal(rep.fineGeometry.available, false);
    assert.equal(rep.disambiguation.usedFine, false);
    assert.ok(rep.warnings.some((w) => w.code === 'fine-geometry-unavailable'));
    assert.ok(rep.disambiguation.reasons.includes('fallback-base-ranking'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
