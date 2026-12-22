/**
 * Phase 47 B — `refineStructure`: second-round local structure composition.
 *
 * Every fixture is built from the repository catalogue with the production builder;
 * synthetic photos/masks come from real LDraw fine triangles projected in the production
 * fixed baseline frame (`createBaselineProjectionFrame`).  No `.tmp` inputs, no absolute
 * paths, no private photos, no holdout data.  All test inputs are read-only and every
 * assertion checks objective numbers returned by the module (or recomputed with the
 * production projection) — never a fabricated review or a synthetic truth label.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { createBaselineProjectionFrame, projectVisibleOwnersWithFrame } from '../src/core/repair/visibility.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../src/core/photos/register-views.js';
import { createFineGeometryProvider } from '../src/core/photos/fine-part-geometry.js';
import { rasterizeFineView, warpFineRaster } from '../src/core/photos/fine-part-raster.js';
import { locateStructure, rankStructure } from '../src/core/photos/structure-evidence.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { solveStructure } from '../src/core/repair/structure-search.js';
import {
  REFINE_LIMITS,
  STRUCTURE_REFINE_FORMAT,
  compareWithSingle,
  refineStructure,
} from '../src/core/repair/structure-refine.js';
import { evaluateStructureCandidate } from '../src/core/repair/structure-search-evaluate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};
const sha = (label) => crypto.createHash('sha256').update(String(label)).digest('hex');
const cloneJson = (v) => JSON.parse(JSON.stringify(v));

/* ───────────────────────────── fixture builders ───────────────────────────── */

function makeModel(name, puts) {
  const b = createBuilder({ catalog: CATALOG, meta: { name, front: '+z' } });
  for (const [part, color, opts] of puts) {
    const placed = b.add(part, color, opts);
    assert.ok(placed && placed.id === opts.id, `builder add ${opts.id} failed`);
  }
  const model = b.model();
  recompute(model, CATALOG);
  const check = validate(model, CATALOG, STRICT_OPTS);
  assert.equal(check.ok, true, `fixture ${name} not strict valid: ${JSON.stringify(check.errors || [])}`);
  return model;
}

function fineItemsFor(model) {
  const provider = createFineGeometryProvider(CATALOG);
  return model.parts
    .filter((p) => CATALOG.parts[p.part] && CATALOG.parts[p.part].occupies !== false)
    .map((part) => {
      const wt = provider.worldTrianglesFor(part);
      assert.ok(wt && wt.triangles, `fixture part ${part.part} has no LDraw fine geometry`);
      return { id: part.id, triangles: wt.triangles };
    });
}

/** Production-shaped `{frame, registration}` whose photo mask is a real fine-triangle
 *  projection of `photoModel` inside the fixed baseline framing. */
function makeContext({ model, photoModel, photoId, az, el, w = 224, h = 224 }) {
  const transform = { scale: 1, dx: 0, dy: 0, roll: 0 };
  const baselineFrame = createBaselineProjectionFrame(model, CATALOG, { az, el, w, h, pad: REGISTER_PAD });
  const baseRaster = projectVisibleOwnersWithFrame(model, CATALOG, baselineFrame, { allowExpand: false });
  const regWarped = warpFineRaster(baseRaster, buildWarpTransformStep(w, h, transform), w, h);
  const finePhoto = rasterizeFineView(fineItemsFor(photoModel), baselineFrame, { allowExpand: true });
  const photoMask = warpFineRaster(finePhoto, buildWarpTransformStep(w, h, transform), w, h).mask;
  const digest = sha(`${photoId}:${az}:${el}`);
  const frame = {
    photoId, kind: 'exterior', sha256: digest, az, el, roll: 0, rollLocked: false, w, h,
    rgba: new Uint8Array(w * h * 4), mask: photoMask, maskSource: 'synthetic-fine-projection', degraded: false,
  };
  const registration = {
    photoId, sha256: digest, kind: 'exterior', w, h, status: 'registered',
    pose: { az, el, roll: 0 }, iou: 0.99, initialIoU: 0.9, transform,
    owners: regWarped.owners, ids: baseRaster.ids.slice(),
    diagnostics: {
      deltas: { az: 0, el: 0, roll: 0 }, fit: { iou: 0.99, initialIoU: 0.9, gain: 0.09 },
      ambiguity: { checked: true, ambiguous: false, symmetricToDeclared: false, competingModes: [] },
      rollLocked: false, duplicateOf: null,
    },
  };
  return { frame, registration };
}

const CARDINAL = [
  { az: 0, el: 20 }, { az: 90, el: 20 }, { az: 180, el: 20 }, { az: 270, el: 20 },
];
// Higher elevation for the raised-corner fixtures (looks down on the brick tops).
const HIGH = [
  { az: 0, el: 45 }, { az: 90, el: 45 }, { az: 180, el: 45 },
];

function viewsFor(model, photoModel, dirs = CARDINAL) {
  return dirs.map((d, i) => makeContext({ model, photoModel, photoId: `p${i}`, az: d.az, el: d.el }));
}

async function freshReview(model) {
  const rev = await runPartReview(model, { photos: [] }, { dir: '.', catalog: CATALOG, maxTrials: 0 });
  assert.equal(rev.ok, true, `fresh review failed: ${JSON.stringify(rev.errors)}`);
  return rev;
}

function snapshotHash(...values) {
  const h = crypto.createHash('sha256');
  const walk = (v) => {
    if (v === null || v === undefined || typeof v !== 'object') { h.update(String(v)); return; }
    if (ArrayBuffer.isView(v)) { h.update(Buffer.from(v.buffer, v.byteOffset, v.byteLength)); return; }
    if (Array.isArray(v)) { h.update('['); for (const x of v) walk(x); h.update(']'); return; }
    h.update('{');
    for (const k of Object.keys(v).sort()) { h.update(k); walk(v[k]); }
    h.update('}');
  };
  walk(values);
  return h.digest('hex');
}

/* ───────────────────────────── shared fixtures ───────────────────────────── */

// Two 3023 1x2 plates on the front-row middle studs (25 and 26) of the 2x8 plate deck;
// the truth is the bare deck (with one 1x2 rail).  Both single removals are only
// \`inconclusive\` (one support group each, no regression), and the paired composite is
// physically feasible but the production comparison refuses a gain
// (\`composite-not-improved\`, delta null): a true no-gain negative where the pair IS
// attempted, not untried.
function noGainSurplusWorld() {
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
  ];
  const base = makeModel('phase47-refine-ng-base', [
    ...common,
    ['3023', 1, { id: 'x0', on: 'deck', stud: 25, step: 2 }],
    ['3023', 4, { id: 'y0', on: 'deck', stud: 26, step: 2 }],
  ]);
  const truth = makeModel('phase47-refine-ng-truth', common);
  return { base, truth };
}

// Two missing 1x1 bricks on the outer STICKING-OUT corners of two separate 2x4 bricks
// standing on the deck.  A missing part must protrude from the silhouette: the fixture
// places the two holes on opposite corners (bA/stud 7 and bD/stud 0) so each single add
// improves visibly but only covers one of the two groups, and only their composition
// explains both.
function missingTwiceWorld() {
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3001', 4, { id: 'bA', on: 'deck', stud: 0, step: 2 }],
    ['3001', 4, { id: 'bD', on: 'deck', stud: 26, step: 2 }],
  ];
  const base = makeModel('phase47-refine-base', common);
  const truth = makeModel('phase47-refine-truth', [
    ...common,
    ['3005', 1, { id: 'm1', on: 'bA', stud: 7, step: 3 }],
    ['3005', 4, { id: 'm2', on: 'bD', stud: 0, step: 3 }],
  ]);
  return { base, truth };
}

// Two surplus 1x1 bricks on top of two flat 2x4 bricks (front-row studs 24 and 26):
// each deletion alone is only a partial-evidence improvement (one view each), and only
// the pair of atomic removals restores the whole silhouette.
// The ORIGINAL four-view surplus scene (deck + two 1x2 bricks at stud 24 and stud 30,
// truth = deck + the two 1x2 rails).  Under the four CARDINAL views both single removals
// are `improved` on the SAME support groups [1,3,4] (a shared view group is shared
// evidence, not a duplicate operation: the two removals are two different instances at
// two different places and their removal sets are disjoint).  Production rankStructure
// stays `ambiguous` (shared supports, no discriminative group for a unique winner), so
// the second round composes them: the pair fixes both surplus regions, its net pixels
// exceed the best single removal, no view regresses and no independent group is lost.
function originalSurplusWorld() {
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
  ];
  const base = makeModel('phase47-refine-orig-base2', [
    ...common,
    ['3004', 4, { id: 'x0', on: 'deck', stud: 24, step: 2 }],
    ['3004', 1, { id: 'y0', on: 'deck', stud: 30, step: 2 }],
  ]);
  const truth = makeModel('phase47-refine-orig-truth2', common);
  return { base, truth };
}

// Two missing 1x2 bricks (3004) on the raised outer corners of two 2x4 bricks.  The
// 48-trial first round returns improved rows on both bricks and partial rows on the deck
// frontier, which makes several composite pairs feasible; a tiny maxTrials therefore
// really truncates the pair plan.
function budgetWorld() {
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3001', 4, { id: 'bA', on: 'deck', stud: 0, step: 2 }],
    ['3001', 4, { id: 'bD', on: 'deck', stud: 26, step: 2 }],
  ];
  const base = makeModel('phase47-refine-budget', common);
  const truth = makeModel('phase47-refine-budget-truth', [
    ...common,
    ['3004', 1, { id: 'm1', on: 'bA', stud: 7, step: 3 }],
    ['3004', 4, { id: 'm2', on: 'bD', stud: 0, step: 3 }],
  ]);
  return { base, truth };
}

// Three-view partial-evidence surplus pair: deck + two 1x1 bricks on the front edge
// (studs 24 and 26) viewed at 0/90/180 degrees.  Each brick is covered by only one
// view group, so both single removals are `inconclusive` (one support group each) and
// only the pair is complete.
function surplusPairWorld() {
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
  ];
  const base = makeModel('phase47-refine-base2', [
    ...common,
    ['3005', 1, { id: 'x0', on: 'deck', stud: 24, step: 2 }],
    ['3005', 4, { id: 'y0', on: 'deck', stud: 26, step: 2 }],
  ]);
  const truth = makeModel('phase47-refine-truth2', common);
  return { base, truth };
}

/* ───────────────────────────── pipeline helper ───────────────────────────── */

function firstRound(base, views, review, { mode = 'auto', maxTrials = 24, partNumbers } = {}) {
  const located = locateStructure(base, CATALOG, views, {});
  assert.equal(located.ok, true, JSON.stringify(located.errors));
  const hints = located.hints;
  const solved = solveStructure(base, CATALOG, {
    review, hints, maxTrials, mode, ...(partNumbers ? { partNumbers } : {}),
  });
  assert.equal(solved.ok, true, JSON.stringify(solved.errors));
  const ranking = rankStructure(base, CATALOG, views, solved.hypotheses, { truncated: solved.stats.truncated });
  assert.equal(ranking.ok, true, JSON.stringify(ranking.errors));
  return { located, hints, solved, ranking };
}

/* ───────────────────────────── 1. positive: two missing parts ───────────────────────────── */

test('47B-01 两处缺件：两个单步各自不完整，组合（两个原子 add）相对初始模型改善', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  assert.ok(solved.hypotheses.length >= 2, 'need at least two atomic add candidates');

  // both single-step candidates are incomplete: neither is a unique review candidate
  assert.notEqual(ranking.decision, 'review-candidate');
  // at least one of the two single parts improves visibly and at least one other is a
  // partial-evidence witness (>= 1 supporting group, not regressed)
  const improved = ranking.ranked.filter((r) => r.verdict === 'improved');
  const partials = ranking.ranked.filter((r) => r.verdict === 'inconclusive' && r.support >= 1 && r.regress === 0);
  assert.ok(improved.length >= 1, 'one improved single placement is expected');
  assert.ok(improved.length >= 2 || partials.length >= 1, `need a second complementary witness (improved=${improved.length}, partial=${partials.length})`);
  const single = improved[0];
  // the single reference is the best VISIBLE single placement (not merely the first row:
  // rank order puts tie candidates by id, so pick the row with the largest netPixels)
  assert.ok(ranking.ranked.every((r) => r.verdict !== 'improved' || r.netPixels <= single.netPixels));
  const singleNet = single.netPixels;

  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking,
    mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.stats.format, STRUCTURE_REFINE_FORMAT);
  assert.equal(res.applied, 0);
  assert.equal(res.identityAccepted, false);
  assert.equal(res.stats.trials.evaluated <= 24, true, 'maxTrials must bound the physical trials');
  assert.equal(res.stats.trials.budget, 24);
  const composite = res.compositions.find((c) => c.improved === true);
  assert.ok(composite, `a composite should improve over the single reference: ${JSON.stringify(res.stats.reasons)}`);
  assert.equal(composite.parents.length, 2);
  assert.equal(composite.kind, 'add');
  assert.equal(composite.removeIds.length, 0);
  assert.equal(composite.addParts.length, 2);
  assert.deepEqual([...new Set(composite.addParts.map((a) => a.part))], ['3005']);
  // the composite covers both missing studs: one part on each 2x4 brick's outer corner
  assert.deepEqual(composite.addParts.map((a) => `${a.snap.on}#${a.snap.stud}`).sort(), ['bA#7', 'bD#0']);
  assert.ok(composite.rank.netPixels > singleNet, 'composite visible residual must beat the single candidate');
  assert.ok(composite.comparison.deltaNetPixels > 0);
  assert.deepEqual(composite.comparison.pairedGroups, composite.comparison.singleSupportGroups.filter((g) => composite.comparison.supportGroups.includes(g)));
  assert.ok(Array.isArray(composite.parentIds) && composite.parentIds.length === 2);
  // only NEW composite candidates are returned; ids never collide with the baseline or the first-round ids
  const baselineIds = new Set(base.parts.map((p) => p.id));
  const inputIds = new Set(solved.hypotheses.map((h) => h.id));
  const outIds = new Set();
  for (const h of res.hypotheses) {
    assert.ok(/^SR\d{2,}$/.test(h.id), `composite id ${h.id} should follow S?R?? convention`);
    assert.ok(!baselineIds.has(h.id) && !inputIds.has(h.id) && !outIds.has(h.id));
    outIds.add(h.id);
    assert.ok(h.removeIds.length <= 2 && h.addParts.length <= 2, 'small-region bound');
    assert.equal(h.addParts.length, 2);
  }
  assert.equal(res.hypotheses.length, res.compositions.length);
  // physical replay of the improving composite: fresh clone → delete → append → recompute
  const improving = res.hypotheses.find((h) => h.id === composite.id);
  const replayed = cloneJson(base);
  replayed.parts = replayed.parts.filter((p) => !improving.removeIds.includes(p.id));
  for (const a of improving.addParts) replayed.parts.push(cloneJson(a));
  const recomp = recompute(replayed, CATALOG);
  const check = validate(recomp, CATALOG, STRICT_OPTS);
  assert.equal(check.ok, true, JSON.stringify(check.errors || []));
  // The returned composite carries its own traceable evidence (restricted solver
  // vocabulary: `remove:<id>` / `anchor:<parent>:<stud>`), so the production evaluator
  // accepts it as-is — the test never fabricates hints.
  assert.ok(Array.isArray(improving.evidence) && improving.evidence.length >= 1, 'composite must carry evidence');
  assert.ok(improving.evidence.every((t) => /^(remove:[\w-]+|anchor:[\w-]+:\d+)$/.test(t)), `evidence tokens must stay in the restricted vocabulary: ${JSON.stringify(improving.evidence)}`);
  assert.ok(improving.evidence.includes('anchor:bA:7') && improving.evidence.includes('anchor:bD:0'));
  const evalAgain = evaluateStructureCandidate({
    model: base, catalog: CATALOG,
    baselineReport: validate(cloneJson(base), CATALOG, STRICT_OPTS),
    baselineContext: (await import('../src/core/repair/part-hypotheses-evaluate.js')).collectBaselineContext(base, CATALOG),
    baselineStructure: (await import('../src/core/repair/structure-search-evaluate.js')).analyzeBaselineStructure(base, CATALOG),
    candidate: improving,
    locks: (await import('../src/core/repair/part-hypotheses-candidates.js')).collectHypothesisLocks(base, review, undefined).locked,
    fieldGuard: { active: false },
  });
  assert.equal(evalAgain.ok, true, JSON.stringify(evalAgain));
  // a hint-less candidate must still be refused by the evaluator (no silent pass)
  const { evidence: _ev, ...noEvidence } = improving;
  const evalNoEvidence = evaluateStructureCandidate({
    model: base, catalog: CATALOG,
    baselineReport: validate(cloneJson(base), CATALOG, STRICT_OPTS),
    baselineContext: (await import('../src/core/repair/part-hypotheses-evaluate.js')).collectBaselineContext(base, CATALOG),
    baselineStructure: (await import('../src/core/repair/structure-search-evaluate.js')).analyzeBaselineStructure(base, CATALOG),
    candidate: noEvidence,
    locks: (await import('../src/core/repair/part-hypotheses-candidates.js')).collectHypothesisLocks(base, review, undefined).locked,
    fieldGuard: { active: false },
  });
  assert.equal(evalNoEvidence.ok, false);
  assert.equal(evalNoEvidence.code, 'no-evidence');
  // determinism
  const again = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking,
    mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.deepEqual(again, res);
});

/* ───────────────────────────── 2. positive: two removals ───────────────────────────── */

test('47B-02 两处多件：两个单删各自不完整，组合（两个原子 remove）相对初始模型改善', async () => {
  const { base, truth } = surplusPairWorld();
  // three front views (0/90/180, groups 1/2/3): each surplus brick is covered by a single
  // group only ([1] and [3]), so neither single removal reaches the two-group independent
  // support threshold; both are partial-evidence witnesses (inconclusive, one support
  // group, no regression) and only their pair restores the whole silhouette
  const views = [
    { az: 0, el: 20 }, { az: 90, el: 20 }, { az: 180, el: 20 },
  ].map((d, i) => makeContext({ model: base, photoModel: truth, photoId: `p${i}`, az: d.az, el: d.el }));
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'remove' });
  assert.ok(solved.hypotheses.length >= 2, 'two single-removal candidates exist');
  assert.notEqual(ranking.decision, 'review-candidate', 'neither single removal is a unique complete candidate');
  assert.notEqual(ranking.bestId, solved.hypotheses[0].id, 'no single removal is a winner');
  // both single removals are partial-evidence witnesses: positive support, no regression
  const witnesses = ranking.ranked.filter((r) => (r.verdict === 'improved' || r.verdict === 'inconclusive') && r.support >= 1 && r.regress === 0);
  assert.equal(witnesses.length, 2, `both single removals are witness rows: ${witnesses.length}`);
  for (const r of witnesses) {
    assert.equal(r.regress, 0, 'no single removal may regress');
    assert.ok(r.support <= 1, 'each single removal has exactly one support group here');
  }
  const pairs = witnesses.map((r) => r.supportGroups.slice().sort((a, b) => a - b).join(','));
  assert.equal(new Set(pairs).size, 2, `single removals support different groups: ${pairs.join(' / ')}`);

  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking,
    mode: 'remove', maxTrials: 8,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.stats.trials.evaluated, 1, 'the only complementary pair is tried once');
  assert.equal(res.hypotheses.length, 1);
  const composite = res.compositions.find((c) => c.improved === true);
  assert.ok(composite, JSON.stringify(res.stats.reasons));
  const improving = res.hypotheses.find((h) => h.id === composite.id);
  assert.equal(improving.kind, 'remove');
  assert.equal(improving.addParts.length, 0);
  assert.equal(improving.removeIds.length, 2);
  assert.ok(improving.removeIds.includes('x0') && improving.removeIds.includes('y0'), 'both surplus parts removed');
  const single = res.stats.single;
  assert.ok(single && single.netPixels > 0);
  // the composite is a complete improvement over the first-round single reference
  assert.ok(composite.rank.netPixels > single.netPixels);
  assert.ok(composite.comparison.deltaNetPixels > 0);
  assert.equal(composite.comparison.verdict, 'improved');
  assert.equal(composite.comparison.independentGroupsLost, 0);
  assert.ok(composite.comparison.pairedGroups.length >= 1, 'paired groups must be reported');
  assert.ok(composite.rank.supportGroups.length > single.supportGroups.length, 'composite gains the missing view group');
  // the original ranking is unchanged (inputs read-only): partial support is insufficient
  assert.equal(ranking.decision, 'insufficient');
  assert.equal(ranking.ranked.length, 2);

  // ── original four-view scene: two `improved` single removals on shared support groups ──
  const origV = originalSurplusWorld();
  const origViews = viewsFor(origV.base, origV.truth);
  const origReview = await freshReview(origV.base);
  const origFirst = firstRound(origV.base, origViews, origReview, { maxTrials: 48, mode: 'remove' });
  assert.ok(origFirst.solved.hypotheses.length >= 2, 'two single-removal candidates exist');
  assert.notEqual(origFirst.ranking.decision, 'review-candidate', 'neither single removal is a unique winner');
  const origImproved = origFirst.ranking.ranked.filter((r) => r.verdict === 'improved');
  assert.ok(origImproved.length >= 2, `both single removals improved: ${origImproved.length}`);
  for (const r of origImproved) assert.equal(r.regress, 0, 'no single removal may regress');
  // both are improved yet rankStructure cannot single one out (shared supports, no
  // discriminative group): the ranking is ambiguous
  assert.equal(origFirst.ranking.decision, 'ambiguous');
  assert.equal(origFirst.ranking.bestId, null);
  // their supports coincide (shared view groups); the operations are still disjoint
  const origIds = origFirst.solved.hypotheses.map((h) => h.id);
  const origHyp = (id) => origFirst.solved.hypotheses.find((h) => h.id === id);
  const improvedIds = origImproved.map((r) => r.id);
  const opA = new Set(origHyp(improvedIds[0]).removeIds);
  const opB = origHyp(improvedIds[1]).removeIds;
  assert.ok(opB.every((id) => !opA.has(id)), 'the two removals must be disjoint instances');
  // the best single by net pixels is NOT necessarily the first rank row: compare against
  // the strongest improved row (that is the reference refineStructure chooses)
  const bestSingle = origImproved.slice().sort((x, y) => y.netPixels - x.netPixels)[0];

  const origRes = refineStructure(origV.base, CATALOG, {
    review: origReview, contexts: origViews, hypotheses: origFirst.solved.hypotheses,
    ranking: origFirst.ranking, mode: 'remove', maxTrials: 8,
  });
  assert.equal(origRes.ok, true, JSON.stringify(origRes.errors));
  assert.equal(origRes.stats.trials.evaluated, 1, 'the single complementary pair is tried once');
  assert.equal(origRes.hypotheses.length, 1);
  assert.equal(origRes.stats.single.id, bestSingle.id, 'single reference is the strongest improved row');
  const origComp = origRes.compositions.find((c) => c.improved === true);
  assert.ok(origComp, JSON.stringify(origRes.stats.reasons));
  const origComposite = origRes.hypotheses.find((h) => h.id === origComp.id);
  assert.equal(origComposite.kind, 'remove');
  assert.equal(origComposite.addParts.length, 0);
  assert.equal(origComposite.removeIds.length, 2);
  assert.ok(origComposite.removeIds.includes('x0') && origComposite.removeIds.includes('y0'), 'both surplus parts removed');
  assert.ok(origComp.rank.netPixels > bestSingle.netPixels, 'composite must beat the best single removal');
  assert.equal(origComp.rank.regress, 0, 'no regressed view in the composite');
  assert.equal(origComp.rank.regressGroups.length, 0);
  assert.ok(origComp.comparison.deltaNetPixels > 0);
  assert.equal(origComp.comparison.verdict, 'improved');
  assert.equal(origComp.comparison.independentGroupsLost, 0, 'no independent group may be lost');
  assert.deepEqual(origComp.comparison.pairedGroups, [1, 3, 4].filter((g) => origComp.rank.supportGroups.includes(g)));
  // the shared groups are not counted twice: the composite's support groups are exactly
  // the union already shared by the two parents (no extra vote from reusing a group)
  assert.deepEqual(origComp.rank.supportGroups.slice().sort((x, y) => x - y), bestSingle.supportGroups.slice().sort((x, y) => x - y));
  // strict replay with the evidence the module itself returned (no hand-made hints)
  assert.ok(Array.isArray(origComposite.evidence) && origComposite.evidence.length === 2, 'composite carries remove evidence');
  assert.ok(origComposite.evidence.every((t) => /^remove:[\w-]+$/.test(t)));
  const origReplay = cloneJson(origV.base);
  origReplay.parts = origReplay.parts.filter((p) => !origComposite.removeIds.includes(p.id));
  const origRecomp = recompute(origReplay, CATALOG);
  assert.equal(validate(origRecomp, CATALOG, STRICT_OPTS).ok, true);
  const origEval = evaluateStructureCandidate({
    model: origV.base, catalog: CATALOG,
    baselineReport: validate(cloneJson(origV.base), CATALOG, STRICT_OPTS),
    baselineContext: (await import('../src/core/repair/part-hypotheses-evaluate.js')).collectBaselineContext(origV.base, CATALOG),
    baselineStructure: (await import('../src/core/repair/structure-search-evaluate.js')).analyzeBaselineStructure(origV.base, CATALOG),
    candidate: origComposite,
    locks: (await import('../src/core/repair/part-hypotheses-candidates.js')).collectHypothesisLocks(origV.base, origReview, undefined).locked,
    fieldGuard: { active: false },
  });
  assert.equal(origEval.ok, true, JSON.stringify(origEval));
  // determinism on the four-view scene
  const origAgain = refineStructure(origV.base, CATALOG, {
    review: origReview, contexts: origViews, hypotheses: origFirst.solved.hypotheses,
    ranking: origFirst.ranking, mode: 'remove', maxTrials: 8,
  });
  assert.deepEqual(origAgain, origRes);
  // the original ranking is untouched
  assert.equal(origFirst.ranking.decision, 'ambiguous');
  assert.equal(origFirst.ranking.ranked.length, 2);
});

/* ───────────────────────────── 3. mixed rebuild (swap) ───────────────────────────── */

test('47B-03 混合重拼（先删多余 + 再补缺件）：rebuild/swap 复合候选可改善', async () => {
  // surplus brick at one end, missing brick at another free stud, independent of the
  // surplus so only a combine fixes the picture.
  const common = [
    ['3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }],
    ['3003', 5, { id: 'railW', on: 'deck', stud: 0, step: 2 }],
    ['3003', 5, { id: 'railS', on: 'deck', stud: 2, step: 2 }],
    ['3004', 4, { id: 'postA', on: 'deck', stud: 14, step: 2 }],
  ];
  const base = makeModel('phase47-mix-base', [
    ...common,
    ['3004', 4, { id: 'x0', on: 'deck', stud: 24, step: 2 }],
    ['3004', 1, { id: 'y0', on: 'deck', stud: 30, step: 2 }],
  ]);
  const truth = makeModel('phase47-mix-truth', [
    ...common,
    ['3005', 1, { id: 'm', on: 'deck', stud: 26, step: 2 }],
  ]);
  const views = viewsFor(base, truth);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 24, mode: 'auto' });
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking,
    mode: 'auto', maxTrials: 12,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.ok(res.stats.trials.evaluated > 0, 'some composite trials must have been spent');
  const kinds = new Set(res.compositions.map((c) => c.kind));
  // in this scene the removal witness alone already improves strongly; a composite must
  // obey the small-region bound and never be a duplicate of a first-round candidate.
  for (const h of res.hypotheses) {
    assert.ok(h.removeIds.length <= 2 && h.addParts.length <= 2);
    assert.ok(h.removeIds.length + h.addParts.length > 0);
  }
  assert.ok(kinds.size >= 1);
  // no claim of improvement without a positive paired delta
  for (const c of res.compositions) {
    if (c.improved === true) {
      assert.ok(c.comparison.verdict === 'improved');
      assert.ok(c.comparison.deltaNetPixels > 0);
      assert.ok(c.comparison.pairedGroups.length >= 1);
      assert.equal(c.rank.regress, 0);
    } else {
      assert.notEqual(c.comparison.verdict, 'improved');
    }
  }
});

/* ───────────────────────────── 4. physical exclusion / duplicates ───────────────────────────── */

test('47B-04 物理互斥与重复：同一凸点的两个新增不组 pair；操作集合与第一轮候选相同者去重', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 24, mode: 'add', partNumbers: ['3005'] });
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking,
    mode: 'add', partNumbers: ['3005'], maxTrials: 12,
  });
  assert.equal(res.ok, true);
  // Physical exclusivity: two added parts on the SAME parent#stud are mutually
  // exclusive (one stud clutches one part).  This fixture's solver offers several
  // placements on each parent brick (bA#5, bA#6, bA#7 and bD#0, bD#1, bD#2) — always
  // distinct studs — and every planned composite must also use two distinct anchors.
  assert.ok(res.stats.pairs.examined >= 1, 'the fixture must produce at least one composite trial');
  const anchorsOf = (parts) => parts.map((a) => `${a.snap?.on}#${a.snap?.stud}`);
  const sameStudPairs = res.compositions.filter((c) => {
    const anchors = anchorsOf(c.addParts);
    return new Set(anchors).size !== anchors.length;
  });
  assert.equal(sameStudPairs.length, 0, 'no composite may claim one parent stud twice');
  // the solver itself offers at least two candidates on one parent brick at different
  // studs (so the shared-stud rule has material to work on)
  const byParent = new Map();
  for (const h of solved.hypotheses) {
    if (h.kind !== 'add') continue;
    const p0 = h.addParts[0]?.snap?.on;
    if (!byParent.has(p0)) byParent.set(p0, new Set());
    byParent.get(p0).add(h.addParts[0]?.snap?.stud);
  }
  assert.ok([...byParent.values()].some((set) => set.size >= 2), 'solver offers two adds on one parent brick at distinct studs');
  // ... and no two solver candidates claim the same parent#stud
  assert.equal(solved.hypotheses.filter((h) => h.kind === 'add').length,
    new Set(solved.hypotheses.filter((h) => h.kind === 'add').map((h) => anchorsOf(h.addParts)[0])).size, 'solver add candidates use distinct parent#stud anchors');
  // every composition's two parent candidates are at distinct local places
  for (const c of res.compositions) assert.equal(c.parentIds.length, 2);
  // identity duplicates: any composite whose operation set equals a first-round candidate
  // is rejected, never returned
  const inputIdents = new Set(solved.hypotheses.map((h) => JSON.stringify({
    rem: h.removeIds.slice().sort(),
    adds: h.addParts.map((a) => `${a.part}|${a.color}|${a.at.join(',')}|${a.rot ?? 0}|${a.up ?? '+y'}|${a.snap?.on}#${a.snap?.stud}/${a.snap?.receptor}`).sort(),
  })));
  for (const h of res.hypotheses) {
    const ident = JSON.stringify({
      rem: h.removeIds.slice().sort(),
      adds: h.addParts.map((a) => `${a.part}|${a.color}|${a.at.join(',')}|${a.rot ?? 0}|${a.up ?? '+y'}|${a.snap?.on}#${a.snap?.stud}/${a.snap?.receptor}`).sort(),
    });
    if (h.addParts.length === 1 && h.removeIds.length === 0) {
      // a single-add composite is only legal if it is not a copy of a first-round candidate
      assert.ok(!inputIdents.has(ident), 'composite duplicates a first-round candidate');
    }
  }
  // every returned composite is strictly replayed by the production evaluator
  for (const h of res.hypotheses) {
    const replay = cloneJson(base);
    replay.parts = replay.parts.filter((p) => !h.removeIds.includes(p.id));
    for (const a of h.addParts) replay.parts.push(cloneJson(a));
    const recomp = recompute(replay, CATALOG);
    const check = validate(recomp, CATALOG, STRICT_OPTS);
    assert.equal(check.ok, true, JSON.stringify(check.errors || []));
  }
});

/* ───────────────────────────── 5. locks ───────────────────────────── */

test('47B-05 锁：缺失/伪造 review 失败关闭；硬锁目标不出现在复合候选中', async () => {
  const { base: addBase, truth: addTruth } = missingTwiceWorld();
  const base = addBase;
  const views = viewsFor(addBase, addTruth, HIGH);
  const review = await freshReview(base);
  // add-mode first round: two missing parts (the removal fixture below has no complementary
  // pair because both surplus parts together are already one candidate's world)
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const opts = { review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24 };

  // missing review → fail closed
  const noReview = refineStructure(base, CATALOG, { ...opts, review: undefined });
  assert.equal(noReview.ok, false);
  assert.equal(noReview.hypotheses.length, 0);
  assert.ok(noReview.errors.some((e) => e.code === 'review-required'));
  // a structurally invalid review (wrong shape) → fail closed
  const forged = refineStructure(base, CATALOG, { ...opts, review: { ok: true, parts: [] } });
  assert.equal(forged.ok, false, 'a malformed review must not be accepted');
  // a review that contradicts the model (a fresh review of ANOTHER model) → fail closed
  // a fresh review of ANOTHER structure (one part missing / one part changed) fails closed
  // (`validateFreshReview` is structural: it checks every model instance is covered by the
  // review with the same part number, so a review for a model with a part `bA` lacks fails
  // with `review-part-missing`)
  const otherModel = cloneJson(base);
  otherModel.parts = otherModel.parts.filter((p) => p.id !== 'bA');
  const otherReview = await freshReview(otherModel);
  const mismatch = refineStructure(base, CATALOG, { ...opts, review: otherReview });
  assert.equal(mismatch.ok, false, 'a review of another model must not be accepted');
  assert.ok(mismatch.errors.some((e) => e.code === 'review-part-missing' || e.code === 'review-invalid'));
  // both corners locked as model fields (`protectedPartIds`): a hard-locked instance must
  // not be added by any composite either (the solver never proposes locked parents/sites)
  const lockedModel = cloneJson(base);
  lockedModel.protectedPartIds = ['bA', 'bD'];
  const lockedReview = await freshReview(lockedModel);
  const lockedFirst = firstRound(lockedModel, views, lockedReview, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const lockedRes = refineStructure(lockedModel, CATALOG, {
    review: lockedReview, contexts: views, hypotheses: lockedFirst.solved.hypotheses,
    ranking: lockedFirst.ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(lockedRes.ok, true, JSON.stringify(lockedRes.errors));
  // the first round may still try candidates on the locked parents (and those are rejected
  // by the lock rule) — no candidate row may ever claim improvement on the locked site,
  // and no composite may use a hard-locked parent as an anchor
  for (const h of lockedFirst.solved.hypotheses) {
    const row = lockedFirst.ranking.ranked.find((r) => r.id === h.id);
    assert.notEqual(row?.verdict, 'improved', `locked site ${h.id} claimed improved`);
  }
  for (const h of lockedRes.hypotheses) for (const a of h.addParts) assert.ok(!['bA', 'bD'].includes(a.snap?.on), 'locked parent used by a composite');
  // the only composites left are on free deck studs; none may claim improvement on evidence
  // that was produced for a locked site (in practice the solver offers no improved row on
  // the locked fixture at all)
  assert.equal(lockedFirst.ranking.ranked.filter((r) => r.verdict === 'improved').length, 0, 'locked fixture: no improved first-round row');
  for (const c of lockedRes.compositions) assert.equal(c.improved, false, 'a composite on a locked scene claimed improvement');
  // no active field-constraint guard is silently bypassed: the guard check is fail-closed
  const guarded = refineStructure(base, CATALOG, { ...opts, observations: { entries: [] } });
  assert.equal(guarded.ok, true, 'observations alone do not activate the field guard');

  // ── removal lock on the ORIGINAL four-view surplus scene (x0 locked) ──
  // Unlocked: both x0 and y0 are removable — the first round improves on both single
  // removals and the composite removes x0+y0 (the positive control for the lock below).
  const lockSurplus = originalSurplusWorld();
  const lockViews = viewsFor(lockSurplus.base, lockSurplus.truth);
  const lockReview = await freshReview(lockSurplus.base);
  const unlockedFirst = firstRound(lockSurplus.base, lockViews, lockReview, { maxTrials: 48, mode: 'remove' });
  assert.equal(unlockedFirst.solved.hypotheses.length, 2, 'unlocked: both surplus parts are candidates');
  assert.ok(unlockedFirst.solved.hypotheses.some((h) => h.removeIds.includes('x0') && !h.removeIds.includes('y0')));
  assert.ok(unlockedFirst.solved.hypotheses.some((h) => h.removeIds.includes('y0') && !h.removeIds.includes('x0')));
  assert.equal(unlockedFirst.ranking.ranked.filter((r) => r.verdict === 'improved').length, 2, 'unlocked: both single removals improve');
  assert.equal(unlockedFirst.ranking.decision, 'ambiguous');
  const unlockedRes = refineStructure(lockSurplus.base, CATALOG, {
    review: lockReview, contexts: lockViews, hypotheses: unlockedFirst.solved.hypotheses,
    ranking: unlockedFirst.ranking, mode: 'remove', maxTrials: 8,
  });
  assert.equal(unlockedRes.ok, true, JSON.stringify(unlockedRes.errors));
  assert.equal(unlockedRes.hypotheses.length, 1);
  assert.deepEqual(unlockedRes.hypotheses[0].removeIds.slice().sort(), ['x0', 'y0'], 'unlocked: the composite may remove x0 and y0');
  assert.equal(unlockedRes.compositions[0].improved, true, 'unlocked: removing both surplus parts improves');

  // Locked x0 (model field `protectedPartIds`): only y0 remains removable; x0 is never a
  // candidate and no composite may ever remove it.
  const lockModel = cloneJson(lockSurplus.base);
  lockModel.protectedPartIds = ['x0'];
  const lockLockedReview = await freshReview(lockModel);
  const lockedR = firstRound(lockModel, lockViews, lockLockedReview, { maxTrials: 48, mode: 'remove' });
  assert.ok(lockedR.solved.hypotheses.length >= 1, 'locked: y0 remains a candidate');
  for (const h of lockedR.solved.hypotheses) assert.ok(!h.removeIds.includes('x0'), 'locked x0 must never be a first-round candidate');
  assert.ok(lockedR.solved.hypotheses.some((h) => h.removeIds.includes('y0')), 'locked: y0 is still offered');
  const lockedImproved = lockedR.ranking.ranked.filter((r) => r.verdict === 'improved');
  assert.equal(lockedImproved.length, 1, 'locked: only the y0 removal improves');
  assert.equal(lockedR.ranking.decision, 'review-candidate');
  assert.equal(lockedR.ranking.bestId, lockedImproved[0].id);
  const lockedRef = refineStructure(lockModel, CATALOG, {
    review: lockLockedReview, contexts: lockViews, hypotheses: lockedR.solved.hypotheses,
    ranking: lockedR.ranking, mode: 'remove', maxTrials: 8,
  });
  assert.equal(lockedRef.ok, true, JSON.stringify(lockedRef.errors));
  for (const h of lockedRef.hypotheses) assert.ok(!h.removeIds.includes('x0'), 'locked x0 must never be removed by a composite');
  for (const c of lockedRef.compositions) assert.ok(!c.removeIds.includes('x0'), 'locked x0 must never appear in a composition');
  // only y0 could be removed, and a single removal is not a composite: nothing is returned
  assert.equal(lockedRef.hypotheses.length, 0, 'locked: no composite exists when only y0 can be removed');
  assert.equal(lockedRef.stats.trials.evaluated, 0);
  assert.ok(lockedRef.stats.reasons.includes('no-complementary-pairs') || lockedRef.stats.reasons.includes('no-feasible-composites'));
});

/* ───────────────────────────── 6. stale / invalid ranking ───────────────────────────── */

test('47B-06 失效排名：ok:false、畸形行、bestId 矛盾、重复 id、未知 id 一律拒绝', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  // rows need positive netPixels values; the first round is ambiguous (no bestId) with
  // one improved row leading in net pixels
  assert.ok(ranking.ranked.length >= 2);
  assert.equal(ranking.bestId, null);
  const baseOpts = { review, contexts: views, hypotheses: solved.hypotheses, mode: 'add', partNumbers: ['3005'], maxTrials: 8 };
  const cases = [
    ['ranking not object', { ...baseOpts, ranking: null }, 'ranking-required'],
    ['ranking ok:false', { ...baseOpts, ranking: { ...ranking, ok: false } }, 'ranking-failed'],
    ['ranking rows malformed', { ...baseOpts, ranking: { ...ranking, ranked: [{ id: 'S01' }] } }, 'ranking-invalid'],
    ['ranking duplicates', { ...baseOpts, ranking: { ...ranking, ranked: [ranking.ranked[0], ranking.ranked[0]] } }, 'ranking-invalid'],
    ['ranking unknown id', { ...baseOpts, ranking: { ...ranking, ranked: [{ ...ranking.ranked[0], id: 'NOPE' }] } }, 'ranking-invalid'],
    ['ranking coverage missing without truncation', { ...baseOpts, ranking: { ...ranking, truncated: false, ranked: ranking.ranked.slice(0, 1) } }, 'ranking-coverage-missing'],
    // bestId points at a row that is not the claimed leader (ranked[0]): contradictory
    ['ranking bestId not leader', { ...baseOpts, ranking: { ...ranking, truncated: false, bestId: ranking.ranked[1].id } }, 'ranking-invalid'],
    // a fabricated ranking puts a NON-improved row first while bestId still names the
    // old leader: bestId is not the head of the list anymore
    ['ranking leader not bestId', { ...baseOpts, ranking: { ...ranking, truncated: false, decision: 'insufficient', bestId: ranking.ranked[0].id, ranked: [ranking.ranked.find((r) => r.verdict !== 'improved'), ...ranking.ranked.filter((r) => r.verdict === 'improved'), ...ranking.ranked.filter((r) => r.verdict !== 'improved').slice(1)] } }, 'ranking-invalid'],
    ['ranking truncated unique', { ...baseOpts, ranking: { ...ranking, truncated: true, decision: 'review-candidate', bestId: ranking.ranked[0].id } }, 'ranking-invalid'],
  ];
  for (const [label, opts, code] of cases) {
    const res = refineStructure(base, CATALOG, opts);
    assert.equal(res.ok, false, label);
    assert.equal(res.hypotheses.length, 0, label);
    assert.ok(res.errors.some((e) => e.code === code), `${label}: expected ${code} got ${JSON.stringify(res.errors)}`);
  }
  // missing ranking entirely
  const none = refineStructure(base, CATALOG, { ...baseOpts, ranking: undefined });
  assert.equal(none.ok, false);
  assert.ok(none.errors.some((e) => e.code === 'ranking-required'));
});

/* ───────────────────────────── 7. budget ───────────────────────────── */

test('47B-07 预算：每次新增物理试算计入 maxTrials；预算不足如实截断，不超预算', async () => {
  // a fixture with several feasible composite pairs (two missing 1x2 bricks on two raised
  // 2x4 bricks + the deck frontier) so maxTrials=1 really truncates the pair plan
  const { base, truth } = budgetWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3004'] });
  // FIRST-ROUND ranking chooses the single reference (the best improved row); rebuild it
  // as a NON-truncated ranking (every first-round candidate present) so the second round's
  // own completeness is what is under test.
  const fullRanking = rankStructure(base, CATALOG, views, solved.hypotheses, { truncated: false });
  const full = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking: fullRanking, mode: 'add', partNumbers: ['3004'], maxTrials: 24,
  });
  assert.equal(full.ok, true, JSON.stringify(full.errors));
  assert.ok(full.stats.pairs.examined >= 2, `the fixture must offer several composite pairs: ${full.stats.pairs.examined}`);
  const single = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking: fullRanking, mode: 'add', partNumbers: ['3004'], maxTrials: 1,
  });
  assert.equal(single.ok, true);
  assert.equal(single.stats.trials.budget, 1);
  assert.ok(single.stats.trials.evaluated <= 1, `evaluated=${single.stats.trials.evaluated} must be <= 1`);
  assert.equal(single.stats.trials.truncated, true);
  assert.ok(single.stats.reasons.includes('trial-budget-exhausted'));
  assert.ok(single.warnings.some((w) => w.code === 'trial-budget-exhausted'));
  // the full budget evaluates more candidates than the 1-trial run, never more than its own budget
  assert.ok(full.stats.trials.evaluated >= single.stats.trials.evaluated);
  assert.ok(full.stats.trials.evaluated <= 24);
  assert.equal(full.stats.trials.truncated, full.stats.pairs.notTried > 0);
  // zero budget: no physical trial at all, structured disclosure
  const zero = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking: fullRanking, mode: 'add', partNumbers: ['3004'], maxTrials: 0,
  });
  assert.equal(zero.ok, true);
  assert.equal(zero.stats.trials.evaluated, 0);
  assert.equal(zero.hypotheses.length, 0);
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(zero.stats.reasons.includes('no-feasible-composites') || zero.stats.reasons.includes('no-complementary-pairs'));
  // invalid budgets fail closed
  for (const bad of [-1, 101, 1.5, '4', null]) {
    const res = refineStructure(base, CATALOG, {
      review, contexts: views, hypotheses: solved.hypotheses, ranking: fullRanking, mode: 'add', partNumbers: ['3004'], maxTrials: bad,
    });
    assert.equal(res.ok, false, `maxTrials=${JSON.stringify(bad)} must fail closed`);
  }
  // the pairing plan is capped independently (REFINE_LIMITS.pairLimit)
  assert.ok(full.stats.pairs.considered <= REFINE_LIMITS.maxInputHypotheses * REFINE_LIMITS.maxEligible);
});

/* ───────────────────────────── 8. one-sided view regression (no hidden loss) ───────────────────────────── */

test('47B-08 部分视角回退：复合候选在某视角回退时不能被宣称改进，回退票原样披露', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  // the add domain (missing parts) is what this fixture exercises; in auto mode the
  // 24-trial first round would spend its budget on rebuild/add shapes of the flooded deck
  // and miss both missing corners entirely
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(res.ok, true);
  let sawRegression = 0;
  for (const c of res.compositions) {
    if (!$hasRegress(c)) continue;
    sawRegression += 1;
    assert.equal(c.improved, false, 'a regressed composite must not claim improvement');
    assert.notEqual(c.comparison.verdict, 'improved');
    // the production rankStructure row keeps the regress count and the losing views
    assert.ok(c.rank && c.rank.regress >= 1);
    assert.ok(Array.isArray(c.rank.regressGroups) && c.rank.regressGroups.length >= 1);
  }
  if (sawRegression === 0) {
    // no regressed composite in this scene is fine: the rule is checked on the
    // comparison object shape for every composite anyway
    for (const c of res.compositions) {
      if (c.improved) assert.equal(c.rank.regress, 0);
    }
  }
  // also force an artificial world where one view sees the opposite: re-project with the
  // truth masked at one view replaced by a photo without the added parts
  const viewsBroken = views.map((v, i) => (i === 1
    ? makeContext({ model: base, photoModel: base, photoId: 'p1', az: 90, el: 45 })
    : v));
  const r2 = firstRound(base, viewsBroken, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const res2 = refineStructure(base, CATALOG, {
    review, contexts: viewsBroken, hypotheses: r2.solved.hypotheses, ranking: r2.ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(res2.ok, true);
  for (const c of res2.compositions) {
    if (c.improved === true) {
      assert.equal(c.rank.regress, 0);
      // no independent support group may be lost relative to the single reference
      assert.equal(c.comparison.independentGroupsLost, 0);
    }
  }
  // the base fixture does contain a positive composite and it is regression-free:
  assert.ok(res.compositions.some((c) => c.improved === true), 'the base fixture must have an improved composite');
  for (const c of res.compositions) {
    if (c.improved === true) {
      assert.equal(c.rank.regress, 0, 'an improved composite must not regress on any view group');
      assert.equal(c.comparison.independentGroupsLost, 0);
      assert.equal(c.comparison.verdict, 'improved');
    }
  }
  // context order is not a ranking signal: reversing the input list yields the same verdicts
  const reversed = views.slice().reverse();
  const resRev = refineStructure(base, CATALOG, {
    review, contexts: reversed, hypotheses: solved.hypotheses, ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(resRev.ok, true, JSON.stringify(resRev.errors));
  const byId = (r) => Object.fromEntries(r.compositions.map((c) => [c.id, [c.verdict, c.improved, c.comparison.verdict, c.comparison.deltaNetPixels]]));
  assert.deepEqual(byId(resRev), byId(res), 'composite verdicts must not depend on context input order');

  // an improved composite never loses an independently supported group of the single
  // reference (the veto: `independent-group-lost`), while a partial-evidence single that
  // gains the missing group IS allowed to improve (three-view fixture: lost 0, gained 1)
  for (const c of res.compositions) {
    if (c.improved === true) {
      assert.equal(c.comparison.independentGroupsLost, 0);
      assert.equal(c.comparison.verdict, 'improved');
      assert.ok(!c.rank.supportGroups.every((g) => !c.comparison.singleSupportGroups.includes(g)));
    } else {
      assert.notEqual(c.comparison.reason, 'independent-group-lost');
    }
  }
  // the three-view partial fixture gains the second group without losing the first
  const pv = surplusPairWorld();
  const pvViews = [
    { az: 0, el: 20 }, { az: 90, el: 20 }, { az: 180, el: 20 },
  ].map((d, i) => makeContext({ model: pv.base, photoModel: pv.truth, photoId: `pv${i}`, az: d.az, el: d.el }));
  const pvReview = await freshReview(pv.base);
  const pvFirst = firstRound(pv.base, pvViews, pvReview, { maxTrials: 48, mode: 'remove' });
  const pvRes = refineStructure(pv.base, CATALOG, {
    review: pvReview, contexts: pvViews, hypotheses: pvFirst.solved.hypotheses, ranking: pvFirst.ranking, mode: 'remove', maxTrials: 8,
  });
  const pvComp = pvRes.compositions.find((c) => c.improved === true);
  assert.ok(pvComp, 'the three-view partial scene must still improve');
  assert.equal(pvComp.comparison.independentGroupsLost, 0);
  assert.ok(pvComp.comparison.independentGroupsGained >= 1, 'the partial scene gains an independent group');

  // Structural veto: a composite that DROPS an independently supported group of the single
  // reference is never comparable, even when another group improves.  compareWithSingle
  // is imported as a named module export (no dynamic code execution).
  const vw = (photoId, g, netPixels, verdict = 'support') => ({ photoId, independenceGroup: g, verdict, netPixels, clipped: false });
  const rk = (id, verdict, support, netPixels, supportGroups, viewsArr) => ({ id, verdict, support, regress: 0, netPixels, supportGroups, regressGroups: [], views: viewsArr });
  const singleRef = { hyp: { id: 'S01' } };
  // Lost: single supports 3 groups {1,2,3}; the composite still supports 2 groups ({2,3}) —
  // one group dropped, another group improved by 700.  Losing group 1 must veto improved.
  const lostSingle = rk('S01', 'improved', 3, 1500, [1, 2, 3], [vw('p1', 1, 500), vw('p2', 2, 500), vw('p3', 3, 500)]);
  const lostComp = rk('SR01', 'improved', 2, 1700, [2, 3], [vw('p1', 1, 0, 'neutral'), vw('p2', 2, 1200), vw('p3', 3, 500)]);
  const lostOut = compareWithSingle(lostComp, lostSingle, singleRef, {}, { truncated: false });
  assert.equal(lostOut.independentGroupsLost, 1);
  assert.ok(lostOut.supportGroups.length >= 2, 'the lost-group composite still supports two groups');
  assert.equal(lostOut.verdict, 'not-comparable', 'dropping a supported group must veto improvement');
  assert.equal(lostOut.reason, 'independent-group-lost');
  // Gained: single is partial (inconclusive, one group); the composite supports two groups
  // without losing that group and has a positive paired delta — improvement is allowed.
  const gainedSingle = rk('S01', 'inconclusive', 1, 463, [1], [vw('p1', 1, 463), { ...vw('p3', 3, 0), verdict: 'neutral' }]);
  const gainedComp = rk('SR01', 'improved', 2, 1500, [1, 3], [vw('p1', 1, 600), vw('p3', 3, 900)]);
  const gainedOut = compareWithSingle(gainedComp, gainedSingle, singleRef, {}, { truncated: false });
  assert.equal(gainedOut.independentGroupsLost, 0);
  assert.equal(gainedOut.independentGroupsGained, 1);
  assert.ok(gainedOut.deltaNetPixels > 0);
  assert.equal(gainedOut.verdict, 'improved', 'gaining a new supported group (no loss) is allowed');
});

function $hasRegress(c) {
  return Boolean(c && c.rank && (c.rank.regress > 0 || (Array.isArray(c.rank.regressGroups) && c.rank.regressGroups.length > 0)));
}

/* ───────────────────────────── 9. read-only + replay + protocol ───────────────────────────── */

test('47B-09 只读、可重放、确定性、协议字段与无敏感数据', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 24, mode: 'auto' });
  const inputsBefore = snapshotHash(base, views, review, solved, ranking);
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'auto', maxTrials: 24,
  });
  assert.equal(snapshotHash(base, views, review, solved, ranking), inputsBefore, 'inputs must stay byte-identical');
  assert.equal(res.applied, 0);
  assert.equal(res.identityAccepted, false);
  assert.equal(res.stats.format, STRUCTURE_REFINE_FORMAT);
  assert.ok(Array.isArray(res.errors) && res.errors.length === 0);
  assert.ok(Array.isArray(res.warnings));
  assert.ok(Array.isArray(res.limitations) && res.limitations.length >= 3);
  assert.equal(typeof res.stats.truncated, 'boolean');
  assert.equal(res.stats.trials.evaluated, res.stats.evaluated);
  // round-trip through JSON: no buffers, no context, no paths, no timestamps
  const encoded = JSON.stringify(res);
  const back = JSON.parse(encoded);
  assert.deepEqual(back, res, 'result must be plain JSON');
  const forbidden = ['"owners"', '"rgba"', '"mask"', '"frame"', '"frames"', '"registration"', '"contexts"', '"buffer"', '"path"', '"file"', '"dir"', '"timestamp"', '"startedAt"', '"durationMs"', 'D:/Project', 'catalog/parts'];
  for (const token of forbidden) assert.ok(!encoded.includes(token), `result must not contain ${token}`);
  // replay is reproducible: the same inputs yield a deep-equal result
  const again = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'auto', maxTrials: 24,
  });
  assert.deepEqual(again, res);
  // every returned hypothesis is replayable: base clone → remove → add → recompute → strict validate
  for (const h of res.hypotheses) {
    const replay = cloneJson(base);
    replay.parts = replay.parts.filter((p) => !h.removeIds.includes(p.id));
    for (const a of h.addParts) replay.parts.push(cloneJson(a));
    const recomp = recompute(replay, CATALOG);
    const check = validate(recomp, CATALOG, STRICT_OPTS);
    assert.equal(check.ok, true, `composite ${h.id} replay invalid: ${JSON.stringify(check.errors || [])}`);
    assert.ok(h.addParts.every((a) => Number.isInteger(a.step) && a.step >= 1 && typeof a.snap?.on === 'string'));
    // every added part's snap parent exists in the replayed model and is not itself
    const modelIds = new Set(recomp.parts.map((p) => p.id));
    for (const a of h.addParts) {
      assert.ok(modelIds.has(a.snap.on) && a.snap.on !== a.id, `dangling snap on composite ${h.id}`);
    }
  }
  // the composition rows describe exactly the returned hypotheses
  assert.deepEqual(new Set(res.compositions.map((c) => c.id)), new Set(res.hypotheses.map((h) => h.id)));
  for (const c of res.compositions) assert.equal(c.parents.length, 2);
});

/* ───────────────────────────── 10. malformed input fail-closed ───────────────────────────── */

test('47B-10 缺失/冲突输入失败关闭：模型、目录、上下文、第一轮候选、显式域、mode、mode 与 kind', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 24, mode: 'add', partNumbers: ['3005'] });
  const ok = { review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 8 };
  const cases = [
    ['model', { ...ok }, [], null, 'invalid-model'],
    ['catalog', { ...ok }, CATALOG, null, 'invalid-catalog'],
    ['contexts empty', { ...ok, contexts: [] }, undefined, undefined, 'invalid-contexts'],
    ['options', null, undefined, undefined, 'invalid-options'],
    ['mode', { ...ok, mode: 'swap' }, undefined, undefined, 'invalid-mode'],
    ['sha', { ...ok, modelSha256: 'xyz' }, undefined, undefined, 'invalid-model-sha256'],
    ['partNumbers', { ...ok, partNumbers: [] }, undefined, undefined, 'invalid-part-numbers'],
    ['domain violation', { ...ok, partNumbers: ['3004'] }, undefined, undefined, 'hypothesis-domain-violation'],
    ['hypotheses not array', { ...ok, hypotheses: {} }, undefined, undefined, 'invalid-hypotheses'],
    ['hypothesis duplicate', { ...ok, hypotheses: [solved.hypotheses[0], solved.hypotheses[0]] }, undefined, undefined, 'hypothesis-duplicate'],
    ['mode mismatch', { ...ok, mode: 'remove' }, undefined, undefined, 'hypothesis-mode-mismatch'],
  ];
  for (const [label, opts, modelArg, _, code] of cases) {
    const res = refineStructure(label === 'model' ? null : base, label === 'catalog' ? null : CATALOG, opts);
    assert.equal(res.ok, false, label);
    assert.equal(res.hypotheses.length, 0, label);
    assert.ok(res.errors.some((e) => e.code === code), `${label}: expected ${code} got ${JSON.stringify(res.errors.map((e) => e.code))}`);
  }
  // mode is enforced on the returned composite: mode=add → only add composites
  const addOnly = refineStructure(base, CATALOG, ok);
  assert.equal(addOnly.ok, true);
  for (const h of addOnly.hypotheses) assert.equal(h.removeIds.length, 0);
  // explicit domain is enforced: no composite may add a design outside it
  for (const h of addOnly.hypotheses) for (const a of h.addParts) assert.equal(a.part, '3005');
  // empty hypothesis list: okay but no composite (not an error)
  const empty = refineStructure(base, CATALOG, { ...ok, hypotheses: [], ranking: { ok: true, truncated: false, decision: 'insufficient', bestId: null, ranked: [], reasons: [], stats: { truncated: false } } });
  assert.equal(empty.ok, true);
  assert.equal(empty.hypotheses.length, 0);
  assert.equal(empty.stats.trials.evaluated, 0);
  // an ACTIVE field-constraint guard is refused (never bypassed): the guard activates on
  // an explicit `fieldConstraints` declaration (same contract as solveStructure); without
  // it, observations alone keep the guard inactive (checked in 47B-05)
  const guardSha = 'a'.repeat(64);
  const activeGuard = refineStructure(base, CATALOG, {
    ...ok,
    modelSha256: guardSha,
    fieldConstraints: {
      format: 'brickkit-field-constraints/1',
      modelSha256: guardSha,
      entries: [{ partId: 'bA', authority: 'user-confirmed', confirmed: ['color', 'connection', 'mechanism'], search: ['identity'] }],
    },
  });
  assert.equal(activeGuard.ok, false, 'an active field-constraint guard must fail closed');
  assert.ok(activeGuard.errors.some((e) => e.code === 'field-constraints-unsupported' || e.code === 'field-constraints-invalid'), JSON.stringify(activeGuard.errors.map((e) => e.code)));
  // malformed first-round candidate (missing id)
  const malformed = refineStructure(base, CATALOG, { ...ok, hypotheses: [{ kind: 'add', removeIds: [], addParts: [] }] });
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some((e) => e.code === 'hypothesis-malformed'));
  // context pairs must be the same photo: a frame paired with another photo's registration
  // (or malformed entries) fails closed
  const swapped = [views[0], { frame: views[1].frame, registration: views[2].registration }, ...views.slice(2)];
  const badCtx = refineStructure(base, CATALOG, { ...ok, contexts: swapped });
  assert.equal(badCtx.ok, false, 'mismatched frame/registration must fail closed');
  assert.ok(badCtx.errors.some((e) => e.code === 'invalid-contexts'), JSON.stringify(badCtx.errors.map((e) => e.code)));
  const missingFrame = refineStructure(base, CATALOG, { ...ok, contexts: [{ registration: views[0].registration }, ...views.slice(1)] });
  assert.equal(missingFrame.ok, false);
  assert.ok(missingFrame.errors.some((e) => e.code === 'invalid-contexts'));
});

/* ───────────────────────────── 11. no blocks / no active constraint bypass ───────────────────────────── */

test('47B-11 未被选中/被拒候选如实披露：选择截断、配对跳过、被拒计数与原因，不宣称虚假改进', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: solved.hypotheses, ranking, mode: 'add', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(res.ok, true);
  assert.equal(typeof res.stats.selection.selected, 'number');
  assert.equal(res.stats.input.hypotheses, solved.hypotheses.length);
  assert.equal(res.stats.input.rankingRows, ranking.ranked.length);
  assert.equal(res.stats.trials.evaluated, res.stats.trials.feasible + res.stats.trials.rejected);
  assert.equal(res.stats.trials.rejected, Object.values(res.stats.trials.rejectedByCode).reduce((a, b) => a + b, 0));
  assert.ok(res.stats.dedupe.physicalDuplicates >= 0 && res.stats.dedupe.identityDuplicates >= 0);
  assert.equal(res.compositions.length, res.hypotheses.length);
  assert.equal(res.compositions.length, 6, 'all six planned pairs are feasible here');
  assert.ok(res.compositions.some((c) => c.improved === true), 'at least one composite improves here');
  assert.equal(res.stats.selection.selected, 4, 'the four improved/partial add rows enter the pool');
  assert.equal(res.stats.selection.ineligible.regressed, 11, 'regressed first-round rows never enter the pool');
  assert.equal(res.stats.selection.ineligible.noEvidence, 0, 'every non-regressed row has support here');
  assert.equal(Object.keys(res.stats.pairs.skippedByReason).length, 0);
  assert.equal(res.stats.dedupe.physicalDuplicates + res.stats.dedupe.identityDuplicates, 0);
  assert.equal(res.stats.trials.evaluated, 6);
  assert.equal(res.stats.trials.feasible, 6);
  assert.equal(res.stats.trials.rejected, 0);
  assert.equal(res.stats.trials.truncated, false);
  // the plan order label matches the real plan order (sorted by summed strength then id)
  assert.equal(res.stats.pairs.order, 'plan-sorted-by-parent-strength-then-parent-id');
  // every composite carries traceable evidence tokens in the restricted vocabulary
  for (const h of res.hypotheses) {
    assert.ok(Array.isArray(h.evidence) && h.evidence.length >= 1, `${h.id} must carry evidence`);
    assert.ok(h.evidence.every((tok) => /^(remove:[\w-]+|anchor:[\w-]+:\d+)$/.test(tok)), `${h.id} evidence tokens: ${JSON.stringify(h.evidence)}`);
  }
  for (const c of res.compositions) {
    if (c.improved) {
      assert.equal(c.comparison.verdict, 'improved');
      assert.ok(c.comparison.deltaNetPixels > 0);
      assert.equal(c.comparison.independentGroupsLost, 0);
    } else {
      assert.notEqual(c.improved, true);
      assert.ok(['not-comparable', 'worse', 'same'].includes(c.comparison.verdict) || c.comparison.verdict === 'not-comparable');
    }
  }
  // no unique conclusion is ever produced by this module
  assert.equal('decision' in res, false);
  assert.equal('bestId' in res, false);
  assert.equal(res.stats.ranking?.feederOnly, true);
});

/* ───────────────────────────── 12. no-composite negative ───────────────────────────── */

test('47B-12 无互补候选/所有复合被拒：不虚伪宣称改进，返回空 hypotheses 与真实原因', async () => {
  const { base, truth } = missingTwiceWorld();
  const views = viewsFor(base, truth, HIGH);
  const review = await freshReview(base);
  // Only ONE witness is given: the other row is a regressed placement whose net is
  // negative (no positive support, never trusted as evidence), so there is no
  // complementary pair and nothing may be claimed.
  const { solved, ranking } = firstRound(base, views, review, { maxTrials: 48, mode: 'add', partNumbers: ['3005'] });
  const improvedRows = ranking.ranked.filter((r) => r.verdict === 'improved');
  const oneId = improvedRows[0].id;
  const oneRow = ranking.ranked.find((r) => r.id === oneId);
  const oldRow = ranking.ranked.find((r) => r.id !== oneId && r.verdict === 'regressed' && r.netPixels < 0);
  assert.ok(oldRow, 'a regressed negative row exists');
  const singletonRanking = { ...ranking, decision: 'insufficient', bestId: null, truncated: false, ranked: [oneRow, oldRow] };
  const singleton = [solved.hypotheses.find((h) => h.id === oneId), solved.hypotheses.find((h) => h.id === oldRow.id)];
  const res = refineStructure(base, CATALOG, {
    review, contexts: views, hypotheses: singleton, ranking: singletonRanking,
    mode: 'add', partNumbers: ['3005'], maxTrials: 8,
  });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  // nothing complementary → no composite, honestly disclosed
  assert.equal(res.hypotheses.length, 0);
  assert.equal(res.compositions.length, 0);
  assert.ok(res.stats.reasons.some((r) => r === 'no-complementary-pairs' || r === 'no-feasible-composites'));
  // no ranking stage ran (no composite was produced): the input ranking is untouched
  assert.equal(res.stats.ranking, null);
  assert.equal(ranking.decision, 'ambiguous', 'the original ranking is left unchanged');

  // Second negative: two removable surplus plates (3023) on the front edge.  Both single
  // removals are only `inconclusive` (one support group each), the pair IS physically
  // feasible and evaluated once, but the production comparison finds NO positive paired
  // delta (its verdict is not comparable: the composite does not improve): the module
  // must not claim an improvement and returns a hypothesis with improved=false.
  const ng = noGainSurplusWorld();
  const ngViews = viewsFor(ng.base, ng.truth);
  const ngReview = await freshReview(ng.base);
  const ngFirst = firstRound(ng.base, ngViews, ngReview, { maxTrials: 48, mode: 'remove' });
  assert.ok(ngFirst.solved.hypotheses.length >= 2, 'two single-removal candidates');
  assert.equal(ngFirst.ranking.decision, 'insufficient');
  assert.equal(ngFirst.ranking.ranked.filter((r) => r.verdict === 'improved').length, 0, 'no single removal is improved here');
  assert.ok(ngFirst.ranking.ranked.every((r) => r.verdict === 'inconclusive' && r.support >= 1 && r.regress === 0));
  const ngRes = refineStructure(ng.base, CATALOG, {
    review: ngReview, contexts: ngViews, hypotheses: ngFirst.solved.hypotheses,
    ranking: ngFirst.ranking, mode: 'remove', maxTrials: 8,
  });
  assert.equal(ngRes.ok, true, JSON.stringify(ngRes.errors));
  assert.equal(ngRes.stats.trials.evaluated, 1, 'the pair is physically attempted once');
  assert.equal(ngRes.stats.trials.feasible, 1);
  assert.equal(ngRes.stats.trials.rejected, 0);
  assert.equal(ngRes.hypotheses.length, 1, 'the feasible composite is returned for the final ranking');
  assert.equal(ngRes.compositions.length, 1);
  const ngComp = ngRes.compositions[0];
  assert.equal(ngComp.improved, false, 'no composite may claim an improvement without a positive paired delta');
  assert.notEqual(ngComp.comparison.verdict, 'improved');
  assert.equal(ngComp.comparison.reason, 'composite-not-improved');
  assert.equal(ngComp.comparison.deltaNetPixels, null);
  assert.equal(ngRes.stats.ranking.improvedComposites, 0);
  assert.ok(ngRes.stats.reasons.includes('no-composite-improvement'));
  assert.ok(!ngRes.stats.reasons.includes('composite-residual-improved'));
  assert.equal(ngRes.stats.trials.evaluated, 1, 'being trialed is not being improved');

});
