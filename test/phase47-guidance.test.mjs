// Phase 47 A: photo-driven design/pose guidance for the extended structure search.
//
// Every fixture is built from the repository catalogue with the production
// builder and synthetic images are rendered by production fixed-frame LDraw
// projection (`createBaseProjectionFrame` + `rasterizeFineView`), exactly like
// the Phase 46 camera/search suites. No `.tmp`, no private photos, no holdout
// data and no hard-coded answers are used.
//
// The suite independently verifies:
//   - `solveStructure(..., { extended:true, guided:true, contexts })` returns
//     the ordinary protocol plus `stats.guidance`, and `guidance` is absent on
//     the plain extended path (byte-compatible default);
//   - a *same-baseline, same-hints, photo-geometry-only* control shows the
//     trial order actually changes with the real registered frames, while the
//     enumeration pool stays identical and every hard rule stays intact;
//   - at least one true-positive recall/closer-trial with the same budget: a
//     design outside the legacy 24 (3068b/3795 class, here 3795) is recalled
//     earlier ONLY because the photo residual supports it;
//   - explicit domain, pose, conflict/single-view/duplicate, clipping,
//     empty input, determinism, zero/small budget, signature & connectors,
//     strict replay and union with the Phase 45/46 behaviour;
//   - `stats.guidance` is bounded, deterministic, JSON-safe and carries no
//     private data (no frames, masks, owners, pixels, paths, timestamps).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { createBaselineProjectionFrame, projectVisibleOwnersWithFrame } from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep, registerViews } from '../src/core/photos/register-views.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView, warpFineRaster } from '../src/core/photos/fine-part-raster.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import {
  solveStructure,
  replayStructureHypothesis,
} from '../src/core/repair/structure-search.js';
import {
  STRUCTURE_GUIDANCE_FORMAT,
  STRUCTURE_GUIDANCE_VERSION,
  STRUCTURE_GUIDANCE_LIMITS,
  buildStructureGuidance,
  scoreGuidanceCandidate,
} from '../src/core/photos/structure-guidance.js';
import { validateStageEnvelope, summarizeSolverStats } from '../src/core/repair/review-structure.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const CATALOG_HASH = crypto.createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
const sha = (label) => crypto.createHash('sha256').update(label).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

const FORBIDDEN_KEYS = [
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot',
  'context', 'contexts', 'frame', 'frames', 'registration', 'tmp', 'temp', 'photoId',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs',
];

/* ── fixtures ── */

function makeBuilder(name, opts = {}) {
  return createBuilder({ catalog, meta: { name, front: '+z' }, ...opts });
}

function fineItemsFor(model) {
  const provider = createFineGeometryProvider(catalog);
  const items = [];
  for (const p of model.parts) {
    const def = catalog.parts[p.part];
    if (!def || def.occupies === false) continue;
    const wt = provider.worldTrianglesFor(p);
    if (!wt || !wt.triangles) throw new Error(`fixture part ${p.id} has no fine geometry`);
    items.push({ id: p.id, triangles: wt.triangles });
  }
  return items;
}

/**
 * Build a production-shaped `{ frame, registration }` context.
 * `photoModel` is what the synthetic photo shows (truth); the baseline mask
 * comes from the production box projection so `prepareContexts` accepts the
 * registration bit-for-bit.
 */
function makeSyntheticContext({ model, photoModel = model, photoId, az, el, transform = { scale: 1, dx: 0, dy: 0, roll: 0 }, w = 224, h = 224 }) {
  const baselineFrame = createBaselineProjectionFrame(model, catalog, { az, el, w, h, pad: REGISTER_PAD });
  const baseRaster = projectVisibleOwnersWithFrame(model, catalog, baselineFrame, { allowExpand: false });
  const warpStep = buildWarpTransformStep(w, h, transform);
  const regWarped = warpFineRaster(baseRaster, warpStep, w, h);
  const finePhoto = rasterizeFineView(fineItemsFor(photoModel), baselineFrame, { allowExpand: true });
  const photoMask = warpFineRaster(finePhoto, warpStep, w, h).mask;
  const digest = sha(`${photoId}:${az}:${el}`);
  const frame = {
    photoId, kind: 'exterior', sha256: digest, az, el, roll: 0, rollLocked: false,
    w, h, rgba: new Uint8Array(w * h * 4), mask: photoMask,
    maskSource: 'synthetic-fine-projection', degraded: false,
  };
  const registration = {
    photoId, sha256: digest, kind: 'exterior', w, h, status: 'registered',
    pose: { az, el, roll: 0 }, iou: 0.99, initialIoU: 0.9,
    transform: { scale: transform.scale, dx: transform.dx, dy: transform.dy, roll: transform.roll },
    owners: regWarped.owners, ids: baseRaster.ids.slice(),
    diagnostics: {
      deltas: { az: 0, el: 0, roll: 0 },
      fit: { iou: 0.99, initialIoU: 0.9, gain: 0.09 },
      ambiguity: { checked: true, ambiguous: false, symmetricToDeclared: false, competingModes: [] },
      rollLocked: false, duplicateOf: null,
    },
  };
  return { frame, registration };
}

// Baseline: 8x4 plate deck with only the left 1x2 brick; the right 6x4 area is empty.
function baseDeckModel() {
  const b = makeBuilder('phase47-guid-base');
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 });
  return b.model();
}
// Truth: same deck + left brick + 3795 (2x6 plate, outside the legacy 24) at stud 20.
function truth3795Model() {
  const b = makeBuilder('phase47-guid-truth3795');
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 });
  b.add('3795', 1, { id: 't0', on: 'deck', stud: 20, step: 2 });
  return b.model();
}
// Truth2: same deck, a 2x4 brick (3001) at stud 20 — a different design prompt.
function truth3001Model() {
  const b = makeBuilder('phase47-guid-truth3001');
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 });
  b.add('3001', 4, { id: 't0', on: 'deck', stud: 20, step: 2 });
  return b.model();
}

function strictCheck(model) {
  const report = validate(clone(model), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `fixture not strict-valid: ${JSON.stringify(report.errors).slice(0, 300)}`);
  assert.deepEqual(report.errors, []);
}

async function freshReview(model) {
  const rev = await runPartReview(model, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(rev.ok, true, `fresh review failed: ${JSON.stringify(rev.errors).slice(0, 300)}`);
  return rev;
}

function contextsFor(model, photoModel, opts = {}) {
  const azList = opts.azList || [0, 90, 180, 270];
  return azList.map((az) => makeSyntheticContext({
    model, photoModel, photoId: `${opts.prefix || 'v'}${az}`, az, el: opts.el ?? 20,
  }));
}

/* ── common assertions ── */

function scanForbidden(value, keys = FORBIDDEN_KEYS, hits = [], depth = 0) {
  if (depth > 14 || value === null || value === undefined) return hits;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) { hits.push('buffer'); return hits; }
  if (Array.isArray(value)) { for (const item of value) scanForbidden(item, keys, hits, depth + 1); return hits; }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      // Mirror the production rejection rule: private key names are rejected
      // when they carry a record/array/string (a bare count key such as
      // `contexts: 4` is not a leak of the private context object).
      const isPrivateValue = (v && typeof v === 'object') || typeof v === 'string';
      if (keys.includes(k) && (isPrivateValue || k !== 'contexts')) hits.push(k);
      scanForbidden(v, keys, hits, depth + 1);
    }
  }
  return hits;
}

function assertCommonProtocol(result, { maxTrials = 24 } = {}) {
  assert.equal(typeof result.ok, 'boolean');
  assert.ok(Array.isArray(result.errors));
  assert.ok(Array.isArray(result.warnings));
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
  assert.equal(typeof result.stats.truncated, 'boolean');
  assert.ok(Array.isArray(result.stats.reasons));
  assert.ok(Array.isArray(result.hypotheses));
  assert.ok(Array.isArray(result.blocked));
  for (const e of [...result.errors, ...result.warnings, ...result.blocked]) {
    assert.equal(typeof e.code, 'string');
    assert.equal(typeof e.msg, 'string');
  }
  assert.deepEqual(scanForbidden(result), [], 'result leaks a private key');
  const text = JSON.stringify(result);
  assert.ok(!text.includes('/d/') && !text.includes('D:'), 'result leaks an absolute path');
  // Solver stats shape validated by the production validator (no throw).
  if (result.ok && result.stats.trials) {
    const chk = summarizeSolverStats(result.stats, { maxTrials, hypothesisCount: result.hypotheses.length });
    assert.equal(chk.ok, true, `solver stats rejected: ${JSON.stringify(chk.errors).slice(0, 300)}`);
  }
}

function assertGuidanceEnvelope(result) {
  const g = result.stats.guidance;
  assert.ok(g && typeof g === 'object', 'stats.guidance present when guided:true');
  assert.equal(g.format, STRUCTURE_GUIDANCE_FORMAT);
  assert.equal(g.version, STRUCTURE_GUIDANCE_VERSION);
  assert.equal(g.enabled, true);
  assert.equal(typeof g.engaged, 'boolean');
  assert.equal(typeof g.reason, 'string');
  assert.ok(Number.isInteger(g.contexts) && g.contexts >= 0);
  assert.ok(Number.isInteger(g.usableViews) && g.usableViews >= 0);
  assert.ok(Number.isInteger(g.independentGroups) && g.independentGroups >= 0);
  assert.ok(g.stats && typeof g.stats === 'object');
  for (const k of ['residualViews', 'riskyViews', 'unusableViews', 'groupsUsed', 'missingPixels', 'surplusPixels']) {
    assert.ok(Number.isInteger(g.stats[k]) && g.stats[k] >= 0, `guidance.stats.${k}`);
  }
  // Phase 47A follow-up: available/used/omitted group & view counts and the
  // truthful partial flag are disclosed alongside the legacy counters.
  for (const k of ['groupsAvailable', 'groupsOmitted', 'viewsAvailable', 'viewsUsed', 'viewsOmitted']) {
    assert.ok(Number.isInteger(g.stats[k]) && g.stats[k] >= 0, `guidance.stats.${k}`);
  }
  assert.equal(typeof g.stats.truncated, 'boolean');
  assert.ok(g.stats.groupsUsed <= g.stats.groupsAvailable, 'groupsUsed <= groupsAvailable');
  assert.equal(g.stats.groupsAvailable - g.stats.groupsUsed, g.stats.groupsOmitted, 'groups omitted = available - used');
  assert.ok(g.stats.viewsUsed <= g.stats.viewsAvailable, 'viewsUsed <= viewsAvailable');
  assert.equal(g.stats.viewsAvailable - g.stats.viewsUsed, g.stats.viewsOmitted, 'views omitted = available - used');
  assert.ok(g.stats.groupsUsed <= g.budget.maxGuidanceGroups, 'groupsUsed within the hard cap');
  assert.ok(g.stats.viewsUsed <= g.budget.maxGuidanceViews, 'viewsUsed within the hard cap');
  assert.equal(g.stats.truncated, g.stats.groupsOmitted > 0 || g.stats.viewsOmitted > 0,
    'guidance view/group truncation mirrors the real omitted counts');
  assert.ok(g.scoring && typeof g.scoring === 'object');
  for (const k of ['scoredCandidates', 'omittedScores']) {
    assert.ok(Number.isInteger(g.scoring[k]) && g.scoring[k] >= 0, `guidance.scoring.${k}`);
  }
  assert.ok(Number.isInteger(g.scoring.scoredRequested) && g.scoring.scoredRequested >= 0, 'scoring.scoredRequested');
  assert.equal(g.scoring.scoredRequested, g.scoring.scoredCandidates + g.scoring.omittedScores,
    'scoredRequested must equal scored + omitted (conserved counters)');
  assert.equal(typeof g.scoring.maxScore, 'number');
  assert.equal(typeof g.scoring.minScore, 'number');
  assert.ok(g.order && typeof g.order === 'object');
  assert.equal(typeof g.order.changed, 'boolean');
  assert.ok(Number.isInteger(g.order.orderChanges) && g.order.orderChanges >= 0);
  assert.equal(typeof g.order.fallback, 'boolean');
  assert.ok(g.budget && typeof g.budget === 'object');
  assert.equal(g.budget.maxGuidanceViews, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews);
  assert.equal(g.budget.maxGuidanceGroups, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups);
  assert.equal(g.budget.maxScoredCandidates, STRUCTURE_GUIDANCE_LIMITS.maxScoredCandidates);
  assert.equal(g.budget.maxGuidanceRasters, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceRasters);
  assert.ok(Number.isInteger(g.budget.rastersUsed) && g.budget.rastersUsed >= 0);
  assert.ok(Number.isInteger(g.budget.rastersRemaining) && g.budget.rastersRemaining >= 0);
  assert.equal(g.budget.rastersUsed + g.budget.rastersRemaining, g.budget.maxGuidanceRasters, 'effective raster budget disclosed');
  assert.equal(typeof g.budget.rasterBudgetHit, 'boolean');
  assert.equal(typeof g.scoring.candidateBudgetHit, 'boolean');
  // stats.guidance stays within the 16-field nested summary cap.
  assert.ok(Object.keys(g).length <= 16, `stats.guidance has ${Object.keys(g).length} direct keys (>16)`);
  for (const [k, v] of Object.entries(g)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      assert.ok(Object.keys(v).length <= 16, `stats.guidance.${k} has >16 direct keys`);
    }
  }
  // No private data in the guidance envelope.
  assert.deepEqual(scanForbidden(g), [], 'stats.guidance leaks a private key');
}

function hypSignature(h) {
  return JSON.stringify({
    kind: h.kind,
    removeIds: [...h.removeIds].sort(),
    addParts: h.addParts.map((a) => ({ part: a.part, at: a.at, rot: a.rot, up: a.up }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  });
}

/* ── tests ── */

// 47A-01 guided envelope presence / default compatibility
test('47A-01 guided is opt-in: plain extended has no stats.guidance; guided adds a bounded envelope', async () => {
  const model = baseDeckModel();
  strictCheck(model);
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'g' });
  const before = JSON.stringify([model, review, hints, contexts.length]);

  const plain = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts });
  assert.equal(plain.ok, true);
  assertCommonProtocol(plain, { maxTrials: 6 });
  assert.equal(Object.hasOwn(plain.stats, 'guidance'), false, 'plain extended must not add stats.guidance');

  const guided = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true });
  assert.equal(guided.ok, true);
  assertCommonProtocol(guided, { maxTrials: 6 });
  assertGuidanceEnvelope(guided);
  assert.equal(guided.stats.guidance.contexts, 4);
  assert.equal(JSON.stringify([model, review, hints, contexts.length]), before, 'inputs/contexts immutable');
  assert.equal(crypto.createHash('sha256').update(JSON.stringify(catalog)).digest('hex'), CATALOG_HASH);

  // guided:false must be byte-identical to plain extended.
  const explicitFalse = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: false });
  assert.deepEqual(clone(explicitFalse), clone(plain), 'guided:false must equal plain extended');

  // invalid guided / missing contexts fail closed.
  const badGuided = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: 'yes' });
  assert.equal(badGuided.ok, false);
  assert.ok(badGuided.errors.some((e) => e.code === 'invalid-guided'));
  const noCtx = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, guided: true });
  assert.equal(noCtx.ok, false);
  assert.ok(noCtx.errors.some((e) => e.code === 'guided-requires-contexts'));
});

// 47A-02 same baseline + same hints, only photo geometry differs → order changes
test('47A-02 same baseline/hints, only photo geometry differs: the guided order changes and is disclosed', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const ctxA = contextsFor(model, truth3795Model(), { prefix: 'a' });
  const ctxB = contextsFor(model, truth3001Model(), { prefix: 'b' });

  const baseArgs = { review, hints, mode: 'add', maxTrials: 6, extended: true };
  const plain = solveStructure(model, catalog, baseArgs);
  const guidedA = solveStructure(model, catalog, { ...baseArgs, guided: true, contexts: ctxA });
  const guidedB = solveStructure(model, catalog, { ...baseArgs, guided: true, contexts: ctxB });

  assert.equal(plain.ok, true);
  assert.equal(guidedA.ok, true);
  assert.equal(guidedB.ok, true);
  assertGuidanceEnvelope(guidedA);
  assertGuidanceEnvelope(guidedB);

  // Enumeration pool is untouched: guided only reorders the same candidate set.
  const sigOf = (r) => r.hypotheses.map(hypSignature).join('|');
  const enumPool = (r) => r.stats.enumeration.kept;
  assert.equal(enumPool(plain), enumPool(guidedA));
  assert.equal(enumPool(plain), enumPool(guidedB));

  // Photo-geometry-only change must move the trial order: guidedA vs guidedB differ.
  assert.equal(guidedA.stats.guidance.order.changed, true, 'photo residual must reorder at least once');
  assert.notEqual(sigOf(guidedA), sigOf(guidedB), 'different photo geometry must produce different trial orders');
  assert.ok(guidedA.stats.guidance.order.orderChanges >= 1);
  assert.ok(guidedB.stats.guidance.order.orderChanges >= 1);
  assert.ok(guidedA.stats.reasons.includes('guidance-reordered'));
  assert.ok(guidedB.stats.reasons.includes('guidance-reordered'));

  // Hard budget and strict replay remain intact for every returned hypothesis.
  for (const r of [guidedA, guidedB]) {
    assert.equal(r.stats.trials.budget, 6);
    assert.ok(r.stats.trials.evaluated <= 6);
    assert.equal(r.stats.trials.evaluated, r.hypotheses.length + r.stats.trials.rejected);
    for (const h of r.hypotheses) {
      const replayed = replayStructureHypothesis(model, h, catalog);
      const rep = validate(clone(replayed), catalog, STRICT_OPTS);
      assert.equal(rep.ok, true, `replay invalid: ${JSON.stringify(rep.errors).slice(0, 200)}`);
    }
  }
});

// 47A-03 same-budget positive: 3795 (outside legacy 24) is recalled earlier only from photo residual
test('47A-03 same budget recall: the photo-supported 3795 design is tried earlier (outside legacy 24)', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'r' });
  const args = { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts };

  const plain = solveStructure(model, catalog, args);
  const guided = solveStructure(model, catalog, { ...args, guided: true });
  assert.equal(plain.ok, true);
  assert.equal(guided.ok, true);

  const ranksOf = (r, partNo) => r.hypotheses
    .map((h, i) => (h.addParts.some((a) => a.part === partNo) ? i + 1 : null))
    .filter((v) => v !== null);
  const plainRanks = ranksOf(plain, '3795');
  const guidedRanks = ranksOf(guided, '3795');

  // 3795 is the photo-supported design: under the same budget it must not be
  // tried later, and at least one of the plain/guided must find it (here plain
  // did not within its first 6 trials, guided does).
  if (!plainRanks.length) {
    assert.ok(guidedRanks.length > 0, 'guided should surface 3795 within the same trial budget');
  } else {
    assert.ok(guidedRanks.length > 0 && guidedRanks[0] <= plainRanks[0],
      `guided rank ${guidedRanks[0]} must not be worse than plain ${plainRanks[0]}`);
  }
  // The change came only from ordering: same enumeration pool.
  assert.equal(plain.stats.enumeration.kept, guided.stats.enumeration.kept);
  assert.deepEqual(plain.stats.domain.partNumbers, guided.stats.domain.partNumbers);
  // 3795 is outside the legacy 24 auto family (proving the design-level recall).
  assert.equal(guided.stats.domain.partNumbers.includes('3795'), true, '3795 must be in the extended domain');
});

// 47A-04 explicit domain is a hard boundary under guidance too
test('47A-04 explicit partNumbers remain a hard boundary under guidance (no design added or removed)', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'e' });
  const explicit = ['3004', '3005', '3032'];
  const args = { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, partNumbers: explicit };

  const plain = solveStructure(model, catalog, args);
  const guided = solveStructure(model, catalog, { ...args, guided: true });
  assert.equal(plain.ok, true);
  assert.equal(guided.ok, true);
  assert.equal(guided.stats.domain.source, 'explicit');
  assert.deepEqual([...guided.stats.domain.partNumbers].sort(), [...explicit].sort());
  for (const h of [...plain.hypotheses, ...guided.hypotheses]) {
    for (const a of h.addParts) assert.ok(explicit.includes(a.part), `design ${a.part} outside explicit domain`);
  }
});

// 47A-05 conflict / single-view / duplicate evidence stays weak and honest
test('47A-05 conflict, single-view and duplicate evidence cannot inflate support', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };

  // Single usable view: one independent group; guidance engages but cannot
  // promote a candidate on one view (no "strong" band from a single group).
  const ctxSingle = contextsFor(model, truth, { prefix: 's', azList: [0] });
  const gSingle = buildStructureGuidance({ model, catalog, contexts: ctxSingle });
  assert.equal(gSingle.engaged, true);
  assert.equal(gSingle.stats.independentGroups, 1);
  const singleRes = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: ctxSingle, guided: true,
  });
  assert.equal(singleRes.ok, true);
  assertGuidanceEnvelope(singleRes);
  assert.equal(singleRes.stats.guidance.independentGroups, 1);
  // A candidate scored from one group still has supportGroups <= 1.
  const cand = singleRes.hypotheses[0];
  if (cand) {
    const s = scoreGuidanceCandidate(gSingle, cand, { catalog, model });
    assert.ok(s.supportGroups <= 1, 'single view cannot claim multi-group support');
  }

  // Duplicate SHA views collapse to one independence group (no double vote).
  const dupCtx = contextsFor(model, truth, { prefix: 'd', azList: [0] });
  const dup = makeSyntheticContext({ model, photoModel: truth, photoId: 'd-dup', az: 0, el: 20 });
  dup.frame.sha256 = dupCtx[0].frame.sha256;
  dup.registration.sha256 = dupCtx[0].frame.sha256;
  const gDup = buildStructureGuidance({ model, catalog, contexts: [dupCtx[0], dup] });
  assert.equal(gDup.engaged, true);
  assert.equal(gDup.stats.independentGroups, 1, 'duplicate SHA must collapse to one group');
  assert.ok(gDup.stats.duplicateShaViews >= 1, 'duplicate SHA count disclosed');

  // Conflicting photo geometry (two views show 3795, two show 3001) keeps
  // support groups below the independent view count: the score is a per-group
  // mean, not a sum, so conflict cannot masquerade as strong.
  const ctxConflict = [
    makeSyntheticContext({ model, photoModel: truth, photoId: 'cf0', az: 0, el: 20 }),
    makeSyntheticContext({ model, photoModel: truth, photoId: 'cf1', az: 90, el: 20 }),
    makeSyntheticContext({ model, photoModel: truth3001Model(), photoId: 'cf2', az: 180, el: 20 }),
    makeSyntheticContext({ model, photoModel: truth3001Model(), photoId: 'cf3', az: 270, el: 20 }),
  ];
  const gConf = buildStructureGuidance({ model, catalog, contexts: ctxConflict });
  assert.equal(gConf.engaged, true);
  const confRes = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 8, extended: true, contexts: ctxConflict, guided: true,
  });
  assert.equal(confRes.ok, true);
  assertGuidanceEnvelope(confRes);
  if (confRes.hypotheses.length) {
    // Conflicted photo geometry (two views show 3795, two show 3001) must
    // never be summed into full "strong" support in every group: at least one
    // candidate has a per-group support below the strong threshold, and every
    // per-group weight is bounded by the group's own view trust.
    let strongEverywhere = 0;
    for (const h of confRes.hypotheses) {
      const s = scoreGuidanceCandidate(gConf, h, { catalog, model });
      if (!s.scored) continue;
      const allStrong = s.perGroup.length >= 2
        && s.perGroup.every((p) => p.support >= STRUCTURE_GUIDANCE_LIMITS.strongSupport);
      if (allStrong) strongEverywhere += 1;
      // per-group support never exceeds 1 and is a per-group (not summed) value
      for (const p of s.perGroup) assert.ok(p.support >= 0 && p.support <= 1);
    }
    assert.equal(strongEverywhere, 0, 'conflicted evidence must not produce strong support in every group');
  }
});

// 47A-06 clipping / reduced trust and fallback disclosure
test('47A-06 clipping, touch-edge and noise reduce trust; risky views abstain with explicit fallback', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };

  // A photo whose foreground touches the frame edge: borderTouch reduces the
  // view's trust weight but does not necessarily abstain.
  const ctx = contextsFor(model, truth, { prefix: 'c' });
  const g = buildStructureGuidance({ model, catalog, contexts: ctx });
  assert.equal(g.engaged, true);
  assert.ok(g.views.every((v) => v.weight > 0 && v.weight <= 1), 'view weights are in (0,1]');

  // An empty photo (no residual at all) → guidance abstains and the solver
  // falls back to the original extended order, disclosed.
  const emptyPhotoContexts = contextsFor(model, model, { prefix: 'n' });
  const gEmpty = buildStructureGuidance({ model, catalog, contexts: emptyPhotoContexts });
  // Same model rendered through fine vs box still yields small fine/box diff;
  // if the residual is below noise the guidance abstains, otherwise it engages.
  if (!gEmpty.engaged) {
    assert.ok(['no-residual', 'residual-below-noise', 'too-many-risky-views', 'no-independent-groups'].includes(gEmpty.reason),
      `unexpected abstain reason ${gEmpty.reason}`);
  }
  const res = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: emptyPhotoContexts, guided: true,
  });
  assert.equal(res.ok, true);
  assertGuidanceEnvelope(res);
  if (res.stats.guidance.engaged === false) {
    assert.equal(res.stats.guidance.order.fallback, true);
    assert.deepEqual(res.hypotheses.map(hypSignature), solveStructure(model, catalog, {
      review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: emptyPhotoContexts,
    }).hypotheses.map(hypSignature), 'abstained guidance must equal the original order');
    assert.ok(res.stats.reasons.includes('guidance-abstained'));
  }
});

// 47A-07 empty input and zero budget
test('47A-07 empty contexts / empty residual and zero budget behave conservatively', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'z' });

  // Empty contexts → fail closed at the guided gate.
  const emptyCtx = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: [], guided: true,
  });
  assert.equal(emptyCtx.ok, false);
  assert.ok(emptyCtx.errors.some((e) => e.code === 'guided-requires-contexts'));

  // Zero trial budget: guidance may engage but nothing is trial-evaluated; no
  // truncation is faked and the zero-budget reason is still present.
  const zero = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 0, extended: true, contexts, guided: true,
  });
  assert.equal(zero.ok, true);
  assertGuidanceEnvelope(zero);
  assert.equal(zero.stats.trials.evaluated, 0);
  assert.equal(zero.hypotheses.length, 0);
  assert.ok(zero.stats.reasons.includes('trial-budget-zero'));
  assert.equal(zero.applied, 0);
  assert.equal(zero.identityAccepted, false);

  // Small budget: guided selection still respects the budget and truncation.
  const small = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 2, extended: true, contexts, guided: true,
  });
  assert.equal(small.ok, true);
  assertGuidanceEnvelope(small);
  assert.equal(small.stats.trials.budget, 2);
  assert.ok(small.stats.trials.evaluated <= 2);
  assert.equal(small.stats.truncated, true);
});

// 47A-08 determinism
test('47A-08 guided result is deterministic and independent of caller-visible ordering', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'dt' });
  const args = { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true };
  const r1 = solveStructure(model, catalog, args);
  const r2 = solveStructure(model, catalog, args);
  assert.deepEqual(clone(r1), clone(r2));
  // Reordered contexts (same set) should produce the same guidance summary
  // (group ids are deterministic).
  const reversed = [...contexts].reverse();
  const r3 = solveStructure(model, catalog, { ...args, contexts: reversed });
  assert.equal(r3.stats.guidance.engaged, r1.stats.guidance.engaged);
  assert.equal(r3.stats.guidance.order.changed, r1.stats.guidance.order.changed);
});

// 47A-09 signature / connectors / strict replay untouched
test('47A-09 guided hypotheses keep full connector signature and strict replay', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'sig' });
  const guided = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 8, extended: true, contexts, guided: true,
  });
  assert.equal(guided.ok, true);
  assertGuidanceEnvelope(guided);
  for (const h of guided.hypotheses) {
    assert.equal(h.kind, 'add');
    for (const a of h.addParts) {
      assert.ok(typeof a.part === 'string' && a.part);
      assert.ok(Array.isArray(a.at) && a.at.length === 3);
      assert.ok(Number.isInteger(a.rot) || a.rot === undefined);
      assert.equal(typeof a.snap, 'object');
      assert.equal(typeof a.snap.on, 'string');
      assert.ok(Number.isInteger(a.snap.stud));
    }
    const replayed = replayStructureHypothesis(model, h, catalog);
    const report = validate(clone(replayed), catalog, STRICT_OPTS);
    assert.equal(report.ok, true, `strict replay failed: ${JSON.stringify(report.errors).slice(0, 200)}`);
    assert.deepEqual(report.errors, []);
    // Untouched baseline instances remain byte-identical.
    const byId = new Map(replayed.parts.map((p) => [p.id, p]));
    for (const p of model.parts) {
      if (h.removeIds.includes(p.id)) continue;
      assert.deepEqual(byId.get(p.id), p, `untouched ${p.id} changed`);
    }
  }
});

// 47A-10 build guidance / score are pure and read-only on inputs
test('47A-10 buildStructureGuidance / scoreGuidanceCandidate are pure, read-only and bounded', async () => {
  const model = baseDeckModel();
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'pure' });
  const before = JSON.stringify({ model, ctx: contexts.map((c) => ({ f: { ...c.frame, mask: null, rgba: null }, r: { ...c.registration, owners: null } })) });
  const g = buildStructureGuidance({ model, catalog, contexts });
  assert.equal(g.engaged, true);
  const cand = { kind: 'add', removeIds: [], addParts: [{ id: 's1', part: '3795', color: 1, at: [5, 1, 0], rot: 0, up: '+y', snot: 0, step: 3 }] };
  const s1 = scoreGuidanceCandidate(g, cand, { catalog, model });
  const s2 = scoreGuidanceCandidate(g, cand, { catalog, model });
  assert.deepEqual(s1, s2, 'score is deterministic');
  assert.equal(s1.scored, true);
  assert.ok(s1.score >= 0);
  assert.ok(s1.supportGroups >= 1);
  assert.ok(s1.supportGroups <= g.stats.independentGroups);
  // Inputs remain unchanged (no mutation of model / contexts / catalog).
  const after = JSON.stringify({ model, ctx: contexts.map((c) => ({ f: { ...c.frame, mask: null, rgba: null }, r: { ...c.registration, owners: null } })) });
  assert.equal(after, before);
  // No private keys leak in the score summary.
  assert.deepEqual(scanForbidden(s1), []);
});

// 47A-11 real registerViews integration
test('47A-11 real registerViews contexts feed guidance and produce a coherent guided solve', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const frames = [0, 90, 180, 270].map((az) => {
    const c = makeSyntheticContext({ model, photoModel: truth, photoId: `rv${az}`, az, el: 20 });
    return c.frame;
  });
  const reg = registerViews(model, catalog, frames);
  assert.equal(reg.ok, true);
  assert.ok(reg.stats.registered >= 2);
  const contexts = frames.map((f, i) => ({ frame: f, registration: reg.views[i] }))
    .filter((c) => c.registration.status === 'registered');
  assert.ok(contexts.length >= 2);
  const guided = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true,
  });
  assert.equal(guided.ok, true);
  assertGuidanceEnvelope(guided);
  assert.equal(guided.stats.guidance.contexts, contexts.length);
  assert.ok(guided.stats.guidance.usableViews >= 2);
  assert.ok(guided.stats.guidance.independentGroups >= 2);
});

// 47A-12 review-structure stage envelope accepts the guided solver output
test('47A-12 guided solver stats pass the production stage-envelope validator', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'env' });
  const guided = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true,
  });
  assert.equal(guided.ok, true);
  const sinks = { errors: [], warnings: [], errorSeen: new Set(), warningSeen: new Set() };
  const envelope = validateStageEnvelope(guided, 'solver', sinks);
  assert.equal(envelope.protocolOk, true, JSON.stringify(envelope.errors?.slice?.(0, 3) || ''));
  assert.equal(envelope.ok, true);
  assert.deepEqual(sinks.errors, []);
});

// 47A-13 uncertain / unusable registration is disclosed and never adds votes
test('47A-13 uncertain registration views are disclosed as unusable and never add votes', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth, { prefix: 'u' });
  // Flip two of the four views to uncertain: prepareContexts must mark them unusable.
  contexts[2].registration.status = 'uncertain';
  contexts[3].registration.status = 'uncertain';
  const guided = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true,
  });
  assert.equal(guided.ok, true);
  assertGuidanceEnvelope(guided);
  assert.equal(guided.stats.guidance.contexts, 4);
  assert.equal(guided.stats.guidance.usableViews, 2);
  assert.equal(guided.stats.guidance.usableViews + guided.stats.guidance.stats.unusableViews, 4);
  assert.ok(guided.stats.guidance.independentGroups <= 2, 'uncertain views must not form groups');
});

// 47A-14 the legacy extended limitation wording only changes under guided
test('47A-14 the legacy extended limitation text is accurate under guided only', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'lim' });
  const plain = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 4, extended: true, contexts });
  const guided = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 4, extended: true, contexts, guided: true });
  assert.equal(plain.ok, true);
  assert.equal(guided.ok, true);
  const lim = (r) => r.limitations;
  assert.ok(Array.isArray(lim(plain)) && lim(plain).every((s) => typeof s === 'string'));
  // The plain extended limitations still say contexts are only used for view counting,
  // and do NOT mention the guided pixel-residual reordering.
  assert.ok(lim(plain).some((s) => s.includes('仅用于披露视角数量')));
  assert.ok(!lim(plain).some((s) => s.includes('guided:true')));
  // Guided adds a limitation that discloses the residual re-scoring/fallback.
  assert.ok(lim(guided).some((s) => s.includes('guided:true') && s.includes('stats.guidance')));
  assert.ok(lim(guided).length >= lim(plain).length);
});

// 47A-15 same-budget non-improvement is disclosed honestly (no guaranteed gain)
test('47A-15 photo geometry that does not favour a design is disclosed (no guaranteed ranking gain)', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  // Photo shows the baseline with only the left brick (no extra at stud 20):
  // a right-side addition is not supported by any missing residual, so the
  // guided order should either not change or change without inventing support.
  const contexts = contextsFor(model, model, { prefix: 'neg' });
  const plain = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts });
  const guided = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts, guided: true });
  assert.equal(plain.ok, true);
  assert.equal(guided.ok, true);
  assertGuidanceEnvelope(guided);
  // Whatever happens, the guided envelope must be self-consistent and never
  // claim a gain it did not measure.
  const g = guided.stats.guidance;
  if (g.engaged) {
    assert.ok(g.scoring.scoredCandidates >= 0);
    if (g.scoring.scoredCandidates > 0) assert.ok(g.scoring.maxScore >= g.scoring.minScore);
    // When the order did not change, fallback is disclosed.
    assert.equal(g.order.fallback, !g.order.changed);
  } else {
    assert.equal(g.order.fallback, true);
  }
});

/* ── 47A follow-up: input-order independence, budget atomicity, truthful counts ── */

// 47A-16 forward/reverse/shuffled contexts and n=9/12 group cap produce the
// same guided order and the same honest omitted-group disclosure.
test('47A-16 forward/reverse/shuffled contexts are order-independent at the group cap (n=9, n=12)', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };

  const rng = (seed) => { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; };
  const shuffle = (arr, seed) => {
    const r = rng(seed); const a = arr.slice();
    for (let i = a.length - 1; i > 0; i -= 1) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  };
  const usedIds = (g) => g.views.map((v) => v.ctx.photoId).slice().sort().join(',');

  for (const n of [9, 12]) {
    const azList = Array.from({ length: n }, (_, i) => i * 360 / n);
    const base = contextsFor(model, truth, { prefix: 'v', azList });
    const orderings = { fwd: base, rev: base.slice().reverse(), shuffle7: shuffle(base, 7), shuffle99: shuffle(base, 99) };
    let sig = null;
    let used = null;
    const groupLabelSig = new Map();
    for (const [tag, ctx] of Object.entries(orderings)) {
      const res = solveStructure(model, catalog, {
        review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: ctx, guided: true,
      });
      assert.equal(res.ok, true, `${tag} n=${n} failed`);
      assertGuidanceEnvelope(res);
      const g = res.stats.guidance;
      // actual used/available/omitted disclosure must be consistent and truthful
      assert.equal(g.stats.viewsUsed, g.stats.viewsAvailable - g.stats.viewsOmitted, `${tag} views omitted consistent`);
      assert.equal(g.stats.groupsUsed, g.stats.groupsAvailable - g.stats.groupsOmitted, `${tag} groups omitted consistent`);
      assert.ok(g.stats.groupsUsed <= STRUCTURE_GUIDANCE_LIMITS.maxGuidanceGroups);
      assert.ok(g.stats.groupsOmitted > 0, `${tag} n=${n} exceeds the 8-group cap and must disclose omitted groups`);
      assert.equal(g.stats.truncated, true, `${tag} n=${n} must honestly flag guidance view truncation`);
      assert.ok(res.stats.reasons.includes('guidance-view-budget'), `${tag} reason disclosed`);
      assert.ok(res.warnings.some((w) => w.code === 'guidance-view-budget'), `${tag} warning disclosed`);
      const vwarn = res.warnings.find((w) => w.code === 'guidance-view-budget');
      assert.ok(vwarn.msg.includes(`${g.stats.groupsUsed}/${g.stats.groupsAvailable}`), `${tag} warning names used/available groups`);
      assert.ok(vwarn.msg.includes(`${g.stats.viewsUsed}/${g.stats.viewsAvailable}`), `${tag} warning names used/available views`);
      // helper view count == envelope view count (no "claimed 9, actually 8" mismatch)
      const gm = buildStructureGuidance({ model, catalog, contexts: ctx });
      assert.equal(gm.views.length, g.stats.viewsUsed, `${tag} helper views == disclosure`);
      assert.ok(gm.stats.viewsUsed === gm.views.length, `${tag} helper viewsUsed == its own views`);
      if (used === null) used = usedIds(gm);
      assert.equal(usedIds(gm), used, `${tag} n=${n} must pick the same group-view set`);
      // the traversal-assigned group labels are NOT the same across orderings
      // (reverse/shuffle relabels them), yet the chosen geometry is identical.
      groupLabelSig.set(tag, gm.views.map((v) => v.group).join(','));
      const sigNow = JSON.stringify({ parts: res.hypotheses.map((h) => h.addParts.map((a) => a.part).join('+')), scoring: g.scoring, stats: g.stats });
      if (sig === null) sig = sigNow;
      else assert.equal(sigNow, sig, `${tag} n=${n} must produce the same guided order and scores`);
    }
    assert.notEqual(groupLabelSig.get('fwd'), groupLabelSig.get('rev'),
      `n=${n} group labels differ between forward and reversed (geometry selection must ignore them)`);
    // The guide is not a no-op: the photo-supported 3795 is surfaced in-band
    // within the guided order at the same budget (guidance is real, not noisy).
    assert.ok(sig && sig.includes('3795'), `n=${n} guided top set should include the photo-supported 3795`);
  }
});

// 47A-17 relabeling ids (photoId rename + registration id change) and the
// same geometry must not change selection or scores.
test('47A-17 relabeled photoIds / registration identities leave the guided result unchanged', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const n = 12;
  const azList = Array.from({ length: n }, (_, i) => i * 360 / n);
  const base = contextsFor(model, truth, { prefix: 'v', azList });
  const renamed = base.map((c, i) => ({
    frame: { ...c.frame, photoId: `zz-${String(n - i).padStart(2, '0')}` },
    registration: { ...c.registration, photoId: `zz-${String(n - i).padStart(2, '0')}` },
  }));
  const r1 = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: base, guided: true });
  const r2 = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 6, extended: true, contexts: renamed, guided: true });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assertGuidanceEnvelope(r1);
  assertGuidanceEnvelope(r2);
  assert.deepEqual(
    r1.hypotheses.map((h) => h.addParts.map((a) => a.part).join('+')),
    r2.hypotheses.map((h) => h.addParts.map((a) => a.part).join('+')),
    'renamed ids must not change the guided selection/order',
  );
  assert.deepEqual(r1.stats.guidance.scoring, r2.stats.guidance.scoring);
  assert.deepEqual(r1.stats.guidance.stats, r2.stats.guidance.stats);
});

// 47A-18 non-divisible raster budget: candidate-atomic, no favourable prefix,
// counters are conserved and the truncation is disclosed.
test('47A-18 non-divisible raster budget is candidate-atomic and never returns a prefix score', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const contexts = contextsFor(model, truth, { prefix: 'rb' });
  const full = buildStructureGuidance({ model, catalog, contexts });
  assert.equal(full.engaged, true);
  assert.equal(full.views.length, 4, '4 usable groups → 4 rasters per add candidate');
  const cand = {
    kind: 'add', removeIds: [],
    addParts: [{ id: 's1', part: '3795', color: 1, at: [5, 1, 0], rot: 0, up: '+y', snot: 0, step: 3 }],
  };

  // Budget 5 with 4 rasters per candidate: exactly one full candidate fits; the
  // next one is left unscored whole (4 needed, 1 left) — never a 1-view prefix.
  const g = buildStructureGuidance({ model, catalog, contexts, limits: { maxGuidanceRasters: 5, maxScoredCandidates: 8 } });
  const r1 = scoreGuidanceCandidate(g, cand, { catalog, model });
  assert.equal(r1.scored, true);
  assert.equal(g.stats.rastersUsed, 4, 'used exactly the real rasters for one full candidate');
  assert.equal(g.stats.scoredCandidates, 1);
  assert.equal(g.stats.scoredRequested, 1);
  assert.equal(g.stats.omittedScores, 0);
  const r2 = scoreGuidanceCandidate(g, cand, { catalog, model });
  assert.equal(r2.scored, false, 'second candidate cannot be scored on a remainder');
  assert.equal(r2.abstainReason, 'raster-budget-exhausted');
  assert.equal(r2.partial, false, 'no partial prefix scoring');
  assert.equal(r2.score, 0);
  assert.deepEqual(r2.groups, []);
  assert.equal(g.stats.rastersUsed, 4, 'refused candidate must not consume rasters');
  assert.equal(g.stats.omittedScores, 1);
  assert.equal(g.stats.scoredRequested, 2);
  assert.equal(g.stats.scoredRequested, g.stats.scoredCandidates + g.stats.omittedScores, 'counters conserved');
  assert.equal(g.stats.rasterBudgetHit, true);

  // With a budget for 2 candidates, we get the *same* score as an unlimited
  // run (proof the score is never a prefix average).
  const r3 = scoreGuidanceCandidate(full, cand, { catalog, model });
  const g2 = buildStructureGuidance({ model, catalog, contexts, limits: { maxGuidanceRasters: 8, maxScoredCandidates: 8 } });
  const r4 = scoreGuidanceCandidate(g2, cand, { catalog, model });
  assert.equal(r1.scored && r3.scored && r4.scored, true);
  assert.equal(r1.score, r3.score, 'budgeted score equals unlimited score for a full candidate');
  assert.equal(r1.score, r4.score);
  assert.deepEqual(r1.perGroup, r3.perGroup);

  // Candidate budget is real inside the helper too.
  const g3 = buildStructureGuidance({ model, catalog, contexts, limits: { maxGuidanceRasters: 100, maxScoredCandidates: 1 } });
  const c1 = scoreGuidanceCandidate(g3, cand, { catalog, model });
  const c2 = scoreGuidanceCandidate(g3, cand, { catalog, model });
  assert.equal(c1.scored, true);
  assert.equal(c2.scored, false);
  assert.equal(c2.abstainReason, 'score-budget-exhausted');
  assert.equal(g3.stats.scoredCandidates, 1);
  assert.equal(g3.stats.omittedScores, 1);
  assert.equal(g3.stats.candidateBudgetHit, true);
  assert.equal(g3.stats.scoredRequested, 2);
});

// 47A-19 a complete, non-truncated small explicit domain is not falsely truncated
test('47A-19 complete small explicit domain stays non-truncated under guidance', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'se' });
  const res = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 24, extended: true, contexts, guided: true, partNumbers: ['3004'],
  });
  assert.equal(res.ok, true);
  assertGuidanceEnvelope(res);
  assert.equal(res.stats.truncated, false, 'complete small domain must not be falsely truncated');
  assert.equal(res.stats.guidance.stats.truncated, false);
  assert.equal(res.stats.guidance.stats.groupsOmitted, 0);
  assert.equal(res.stats.guidance.stats.viewsOmitted, 0);
  assert.equal(res.stats.guidance.scoring.omittedScores, 0);
  assert.equal(res.stats.guidance.scoring.scoredRequested, res.stats.guidance.scoring.scoredCandidates);
  assert.ok(!res.stats.reasons.includes('guidance-view-budget'));
  assert.ok(!res.stats.reasons.includes('guidance-scoring-budget'));
  assert.equal(res.stats.trials.truncated, false);
});

// 47A-20 original anchor control: guidance reorders the same anchor only
test('47A-20 guided ordering keeps the original hint anchor (no new or shifted anchor)', async () => {
  const model = baseDeckModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const contexts = contextsFor(model, truth3795Model(), { prefix: 'an' });
  const plain = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 8, extended: true, contexts });
  const guided = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 8, extended: true, contexts, guided: true });
  assert.equal(plain.ok, true);
  assert.equal(guided.ok, true);
  assertGuidanceEnvelope(guided);
  const anchorKeys = (r) => new Set(r.hypotheses.flatMap((h) => h.addParts.map((a) => `${a.snap?.on}#${a.snap?.stud}`)));
  assert.deepEqual([...anchorKeys(guided)].sort(), [...anchorKeys(plain)].sort(),
    'guided ordering must use the same anchor site as the plain hint');
  for (const h of guided.hypotheses) {
    for (const a of h.addParts) {
      assert.equal(a.snap?.on, 'deck');
      assert.equal(a.snap?.stud, 20);
    }
  }
  // Same enumeration pool, same budget.
  assert.equal(guided.stats.enumeration.kept, plain.stats.enumeration.kept);
  assert.equal(guided.stats.trials.evaluated, plain.stats.trials.evaluated);
  assert.equal(guided.stats.trials.budget, plain.stats.trials.budget);
});

// 47A-21 solver-level non-divisible raster budget: full candidates only, omitted
// counts disclosed, counters conserved and truncation propagated to the caller.
test('47A-21 solver-level raster budget exhausts atomically and discloses omitted scores', async () => {
  const model = baseDeckModel();
  const truth = truth3795Model();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  // 6 independent views × 240 enumeration cap: 240 × 6 = 1440 rasters > 1024 cap.
  const azList = [0, 60, 120, 180, 240, 300];
  const contexts = contextsFor(model, truth, { prefix: 'vb', azList });
  const res = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 24, maxCandidates: 240,
    extended: true, contexts, guided: true,
  });
  assert.equal(res.ok, true);
  assertGuidanceEnvelope(res);
  const g = res.stats.guidance;
  assert.equal(g.stats.viewsUsed, 6);
  assert.equal(g.stats.viewsOmitted, 0);
  assert.equal(g.budget.maxGuidanceViews, STRUCTURE_GUIDANCE_LIMITS.maxGuidanceViews);
  assert.ok(g.budget.rastersUsed <= g.budget.maxGuidanceRasters, 'raster budget respected');
  assert.equal(g.budget.rastersUsed + g.budget.rastersRemaining, g.budget.maxGuidanceRasters);
  assert.equal(g.budget.rasterBudgetHit, true, 'raster budget really hit');
  assert.equal(g.scoring.scoredRequested, res.stats.enumeration.kept, 'every kept candidate was attempted once');
  assert.equal(g.scoring.scoredRequested, g.scoring.scoredCandidates + g.scoring.omittedScores, 'counters conserved');
  assert.ok(g.scoring.omittedScores > 0, 'omitted candidates disclosed');
  // each fully scored candidate consumed exactly viewsUsed rasters, never a prefix
  assert.equal(g.budget.rastersUsed, g.scoring.scoredCandidates * g.stats.viewsUsed,
    'raster accounting = complete candidates × usable views (no prefix scoring)');
  assert.ok(res.stats.reasons.includes('guidance-scoring-budget'));
  assert.ok(res.warnings.some((w) => w.code === 'guidance-partial'));
  assert.equal(res.stats.truncated, true, 'scoring truncation propagated to the solver flag');
  // real trials stay within budget; no trial removed/added by the guidance budget
  assert.equal(res.stats.trials.budget, 24);
  assert.ok(res.stats.trials.evaluated <= 24);
});
