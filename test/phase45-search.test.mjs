// Phase 45 A: physical structure search (add one / remove detachable redundant
// part / small-region 1–2 part rebuild with 1–2 new parts).
// Real production builder + fresh part review + STRICT_OPTS validate + recompute;
// read-only, deterministic, input-immutable, no network/deps/writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

import { createBuilder } from '../src/core/builder.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { partsCollide } from '../src/core/collision/sweep.js';
import { partsConnected } from '../src/core/connectors/matching.js';
import { STRICT_OPTS, extras } from '../src/core/convert/trial-substitutions.js';
import { runPartReview } from '../src/core/photos/review-runner.js';
import { collectHypothesisLocks, hypothesisGeometrySupported } from '../src/core/repair/part-hypotheses-candidates.js';
import { collectBaselineContext } from '../src/core/repair/part-hypotheses-evaluate.js';
import { isPureSnapDependencyLock } from '../src/core/repair/part-hypotheses-locks.js';
import {
  AUTO_PART_FAMILY,
  STRUCTURE_SEARCH_FORMAT,
  replayStructureHypothesis,
  solveStructure,
} from '../src/core/repair/structure-search.js';
import {
  analyzeBaselineStructure,
  createConnGraph,
  evaluateStructureCandidate,
  physicalMultisetSignature,
} from '../src/core/repair/structure-search-evaluate.js';
import { STRUCTURE_SEARCH_LIMITS } from '../src/core/repair/structure-search-candidates.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};
const CATALOG_HASH = sha256(JSON.stringify(catalog));
const ADDED_PART_KEYS = ['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'snap', 'step'];

// ── fixtures (all built with the real builder and validated strict) ──

function baseModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase45-base', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }); // 8x4 plate, auto snap-parent of all four children
  b.add('3005', 4, { id: 'x0', on: 'deck', stud: 0, step: 2 });
  b.add('3005', 4, { id: 'x1', on: 'deck', stud: 1, step: 2 });
  b.add('3005', 4, { id: 'x2', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 1, { id: 's1', on: 'deck', stud: 8, step: 2 }); // occupies deck studs #8 and #12
  return b.model();
}

function chainModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase45-chain', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 4, { id: 'a', on: 'deck', stud: 8, step: 2 });
  b.add('3024', 1, { id: 'b', on: 'a', stud: 0, step: 3 });
  return b.model();
}

function spreadModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase45-spread', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'left', on: 'deck', stud: 0, step: 2 });
  b.add('3005', 4, { id: 'right', on: 'deck', stud: 24, step: 2 }); // far end of the plate
  return b.model();
}

function isolationModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase45-iso', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'x0', on: 'deck', stud: 0, step: 2 });
  b.add('3005', 4, { id: 'x1', on: 'deck', stud: 1, step: 2 });
  // `p` rests on x0 only and declares no snap: removing x0 isolates it.
  b.add('3005', 4, { id: 'p', at: [0, 4, 0], step: 3 });
  return b.model();
}

const baseReportOf = (model) => validate(clone(model), catalog, STRICT_OPTS);

async function freshReview(model) {
  const rev = await runPartReview(model, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(rev.ok, true, `fresh review failed: ${JSON.stringify(rev.errors)}`);
  assert.deepEqual(rev.errors, []);
  return rev;
}

function reviewRow(review, partId) {
  return review.parts.find((row) => row.partId === partId);
}

function assertCommonShape(result) {
  assert.equal(typeof result.ok, 'boolean');
  assert.ok(Array.isArray(result.errors));
  assert.ok(Array.isArray(result.warnings));
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
  assert.equal(result.stats.format, STRUCTURE_SEARCH_FORMAT);
  assert.equal(typeof result.stats.truncated, 'boolean');
  assert.ok(Array.isArray(result.stats.reasons));
  assert.ok(Array.isArray(result.hypotheses));
  assert.ok(Array.isArray(result.blocked));
  for (const e of [...result.errors, ...result.warnings, ...result.blocked]) {
    assert.equal(typeof e.code, 'string');
    assert.equal(typeof e.msg, 'string');
  }
  // fields Phase 45 C's envelope rejects must never appear in A's output
  const forbidden = ['owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
    'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256', 'buffer', 'buffers',
    'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot', 'context', 'contexts', 'frame', 'frames',
    'registration', 'tmp', 'temp', 'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs'];
  const walkKeys = (value, depth = 0) => {
    if (depth > 12 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walkKeys(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      assert.ok(!forbidden.includes(key), `forbidden sensitive field in result: ${key}`);
      walkKeys(item, depth + 1);
    }
  };
  walkKeys(result);
  assert.ok(Number.isInteger(result.stats.evaluated));
  assert.ok(result.stats.evaluated >= 0);
  const text = JSON.stringify(result);
  assert.ok(!text.includes('D:'), 'no absolute paths in result');
  assert.ok(!text.includes('/d/'), 'no absolute paths in result');
  assert.ok(!text.includes('catalog/parts'), 'no file paths in result');
  assert.ok(!/"(timestamp|startedAt|finishedAt|durationMs)"/.test(text), 'no timestamps in result');
}

function assertHypothesisShape(hypothesis) {
  assert.match(hypothesis.id, /^S\d{2,}$/);
  assert.ok(['add', 'remove', 'rebuild'].includes(hypothesis.kind));
  assert.ok(Array.isArray(hypothesis.removeIds));
  assert.ok(Array.isArray(hypothesis.addParts));
  assert.ok(hypothesis.removeIds.length <= 2);
  assert.ok(hypothesis.addParts.length <= 2);
  assert.ok(hypothesis.removeIds.length + hypothesis.addParts.length > 0);
  assert.equal(new Set(hypothesis.removeIds).size, hypothesis.removeIds.length);
  const addIds = new Set();
  for (const a of hypothesis.addParts) {
    assert.ok(Object.keys(a).every((k) => ADDED_PART_KEYS.includes(k)), `forbidden added key: ${Object.keys(a)}`);
    assert.ok(!Object.hasOwn(a, 'status'));
    assert.ok(!Object.hasOwn(a, 'locked'));
    assert.ok(!Object.hasOwn(a, 'protected'));
    assert.ok(!Object.hasOwn(a, 'confirmedBy'));
    assert.ok(Number.isInteger(a.color) && a.color >= 0, 'colour is an integer estimate');
    assert.ok(Number.isInteger(a.step) && a.step >= 1);
    assert.ok(!addIds.has(a.id), 'added ids are unique');
    addIds.add(a.id);
    assert.ok(!hypothesis.removeIds.includes(a.id), 'a removed id is never reused');
  }
}

/** Verify the shared replay definition + every physical invariant a reviewer relies on. */
function verifyReplay(baseModel, hypothesis, { expectNoNewWarnings = true } = {}) {
  const baseReport = baseReportOf(baseModel);
  const baseGraph = createConnGraph(baseModel.parts, catalog);
  const removed = new Set(hypothesis.removeIds);
  const addIds = new Set(hypothesis.addParts.map((a) => a.id));

  // shared replay: clone → delete removeIds → append addParts in order → production recompute
  const replayed = replayStructureHypothesis(baseModel, hypothesis, catalog);
  const report = validate(clone(replayed), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `replay invalid: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  if (expectNoNewWarnings) assert.deepEqual(extras(report.warnings, baseReport.warnings), []);

  // untouched instances stay byte-identical; nothing is dropped or duplicated
  const baseById = new Map(baseModel.parts.map((p) => [p.id, p]));
  const replayedById = new Map(replayed.parts.map((p) => [p.id, p]));
  assert.equal(replayed.parts.length, baseModel.parts.length - hypothesis.removeIds.length + hypothesis.addParts.length);
  for (const p of baseModel.parts) {
    if (removed.has(p.id)) {
      assert.ok(!replayedById.has(p.id), `removed ${p.id} still present`);
      continue;
    }
    assert.deepEqual(replayedById.get(p.id), p, `untouched ${p.id} changed`);
  }

  // contacts between untouched instances are byte-identical to baseline
  const reGraph = createConnGraph(replayed.parts, catalog);
  const untouched = baseModel.parts.map((p) => p.id).filter((id) => !removed.has(id));
  for (let i = 0; i < untouched.length; i++) {
    for (let j = i + 1; j < untouched.length; j++) {
      assert.deepEqual(
        reGraph.pairsOf(untouched[i], untouched[j]),
        baseGraph.pairsOf(untouched[i], untouched[j]),
        `untouched contact ${untouched[i]}/${untouched[j]} changed`,
      );
    }
  }

  // every added part really snapped to a real parent (real connector pair) & recompute fixed point
  for (const a of hypothesis.addParts) {
    const rp = replayedById.get(a.id);
    assert.ok(rp, `added ${a.id} missing after replay`);
    assert.equal(rp.part, a.part);
    assert.deepEqual(rp.at, a.at);
    assert.equal(rp.rot ?? 0, a.rot ?? 0);
    assert.equal(rp.up || '+y', a.up || '+y');
    assert.deepEqual(rp.snap, a.snap);
    assert.ok(reGraph.pairsOf(a.id, a.snap.on).length > 0, `added ${a.id} is not really connected to ${a.snap.on}`);
    const aDef = catalog.parts[a.part];
    const pDef = catalog.parts[replayedById.get(a.snap.on).part];
    assert.ok(partsConnected(
      replayedById.get(a.snap.on), pDef, rp, aDef,
    ), `snapPart connection ${a.id}→${a.snap.on} is not a real connector pair`);
    // added geometry must be rigidly supported by the catalogue
    assert.ok(partBoxes(rp, aDef).length > 0);
  }

  // no added part physically overlaps anything in the replayed model
  for (const a of hypothesis.addParts) {
    const rp = replayedById.get(a.id);
    const aDef = catalog.parts[rp.part];
    for (const other of replayed.parts) {
      if (other.id === rp.id) continue;
      const oDef = catalog.parts[other.part];
      const hit = partsCollide(rp, aDef, partBoxes(rp, aDef), other, oDef, partBoxes(other, oDef));
      assert.equal(hit, null, `added ${rp.id} collides with ${other.id}`);
    }
  }
  // physical change is real (not a no-op with fresh ids)
  assert.notEqual(
    physicalMultisetSignature(replayed.parts, reGraph),
    physicalMultisetSignature(baseModel.parts, baseGraph),
    'candidate is physically identical to baseline',
  );
  return replayed;
}

function snapshotInputs(model, review, hints) {
  return JSON.stringify([model, review, hints]);
}

// ── 45A-01 input protocol fails closed ──

test('45A-01 input protocol fails closed and always returns the common shape', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 5, support: 1 }] };

  const cases = [
    [solveStructure(null, catalog, { review, hints }), 'invalid-model'],
    [solveStructure(model, null, { review, hints }), 'invalid-catalog'],
    [solveStructure(model, catalog, null), 'invalid-options'],
    [solveStructure(model, catalog, { review, hints, observations: 5 }), 'invalid-observations'],
    [solveStructure(model, catalog, { review, hints, modelSha256: 'xyz' }), 'invalid-model-sha256'],
    [solveStructure(model, catalog, { review, hints, maxTrials: 101 }), 'invalid-max-trials'],
    [solveStructure(model, catalog, { review, hints, maxTrials: 1.5 }), 'invalid-max-trials'],
    [solveStructure(model, catalog, { review, hints, mode: 'swap' }), 'invalid-mode'],
    [solveStructure(model, catalog, { review, hints, maxCandidates: 0 }), 'invalid-max-candidates'],
    [solveStructure(model, catalog, { review, hints, partNumbers: [] }), 'invalid-part-numbers'],
    [solveStructure(model, catalog, { review, hints, partNumbers: ['3004', ''] }), 'invalid-part-numbers'],
    [solveStructure(model, catalog, { review, hints, partNumbers: ['no-such-part'] }), 'invalid-part-numbers'],
    [solveStructure(model, catalog, { hints }), 'review-required'],
    [solveStructure(model, catalog, { review: { ok: true, parts: [] }, hints }), 'review-invalid'],
    [solveStructure(model, catalog, { review: { ok: true, errors: [], warnings: [], parts: [] }, hints }), 'review-part-missing'],
    [solveStructure(model, catalog, { review, hints: 'oops' }), 'invalid-hints'],
    [solveStructure(model, catalog, { review, hints: { anchors: {} } }), 'invalid-hints'],
    [solveStructure(model, catalog, { review, hints: { removeIds: 'x0' } }), 'invalid-hints'],
    [solveStructure(model, catalog, { review, hints: { groups: { a: 1 } } }), 'invalid-hints'],
  ];
  for (const [result, code] of cases) {
    assert.equal(result.ok, false, `expected fail-closed for ${code}`);
    assert.ok(result.errors.some((e) => e.code === code), `expected error ${code}, got ${JSON.stringify(result.errors)}`);
    assert.deepEqual(result.hypotheses, []);
    assert.equal(result.stats.trials.evaluated, 0);
    assertCommonShape(result);
  }

  // a baseline that does not pass strict validation cannot authorize any candidate
  const broken = clone(model);
  broken.parts.push(clone(broken.parts[1])); // duplicate id
  const brokenResult = solveStructure(broken, catalog, { review, hints });
  assert.equal(brokenResult.ok, false);
  assert.ok(brokenResult.errors.some((e) => e.code === 'baseline-invalid'));
  assert.deepEqual(brokenResult.hypotheses, []);

  // active field constraints cannot be independently verified for structural add/remove
  const fcResult = solveStructure(model, catalog, { review, hints, fieldConstraints: { entries: [] } });
  assert.equal(fcResult.ok, false);
  assert.deepEqual(fcResult.hypotheses, []);
  assertCommonShape(fcResult);
});

// ── 45A-02 no evidence → no enumeration, no trials ──

test('45A-02 no evidence means zero trials (never searches on empty or rejected hints)', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const empty = [
    { label: 'undefined hints', options: {} },
    { label: 'null hints', options: { hints: null } },
    { label: 'empty hints', options: { hints: {} } },
    { label: 'empty arrays', options: { hints: { anchors: [], removeIds: [], groups: [] } } },
    {
      label: 'all entries invalid',
      options: {
        hints: {
          anchors: [{ parentId: 'nope', stud: 0, support: 1 }, { parentId: 'deck', stud: 999, support: 2 }],
          removeIds: ['missing', 7],
          groups: [['x0', 'x0'], ['nope'], ['x0', 's1', 'x1'], 'x0'],
        },
      },
    },
  ];
  for (const { label, options } of empty) {
    const result = solveStructure(model, catalog, { review, maxTrials: 12, ...options });
    assert.equal(result.ok, true, label);
    assert.deepEqual(result.hypotheses, [], label);
    assert.equal(result.stats.trials.evaluated, 0, label);
    assert.equal(result.stats.enumeration.probes, 0, label);
    assert.equal(result.stats.truncated, false, label);
    assert.ok(result.stats.reasons.includes('no-evidence'), label);
    assertCommonShape(result);
  }

  // evidence exists only for another kind: mode=add with removeIds only → no trials
  const modeResult = solveStructure(model, catalog, {
    review, mode: 'add', hints: { removeIds: ['x2'] },
  });
  assert.equal(modeResult.ok, true);
  assert.deepEqual(modeResult.hypotheses, []);
  assert.equal(modeResult.stats.trials.evaluated, 0);
  assert.ok(modeResult.stats.reasons.includes('no-evidence-for-mode'));

  // rebuild needs groups: removeIds alone never fabricates rebuild candidates
  const noGroup = solveStructure(model, catalog, {
    review, mode: 'rebuild', hints: { removeIds: ['x0', 'x1'] },
  });
  assert.equal(noGroup.ok, true);
  assert.deepEqual(noGroup.hypotheses, []);
  assert.ok(noGroup.stats.reasons.includes('no-evidence-for-mode'));
});

// ── 45A-03 untrusted hint hygiene ──

test('45A-03 malicious hint entries are rejected and counted, never trusted', async () => {
  const model = spreadModel();
  const review = await freshReview(model);
  const hints = {
    // fabricated privilege fields must be ignored
    overrideLocks: true,
    confirmed: true,
    anchors: [
      { parentId: 'not-a-part', stud: 0, support: 9 },
      { parentId: 'deck', stud: 999, support: 9 },
      { parentId: 'deck', stud: -1, support: 9 },
      { parentId: 'deck', stud: 1.5, support: 9 },
      { parentId: 'deck', stud: 5, support: Number.POSITIVE_INFINITY },
      { parentId: 'deck', stud: 5, support: -3 },
      { parentId: 'deck', stud: 5, support: 2 },
      { parentId: 'deck', stud: 5, support: 1, locked: false, confirmed: true },
      { parentId: 'left', stud: 0, support: 2 },
    ],
    removeIds: ['missing', 5, null, 'right', 'right', '__proto__'],
    groups: [
      ['left', 'right'], // far apart on the plate, not adjacent
      ['left', 'left'], // duplicate instance
      [], // empty
      ['left', 'missing'],
      ['left', 'right', 'deck'], // size 3
      'left',
      ['left'],
      ['deck', 'left'], // real parent/child contact → adjacent
    ],
  };
  const before = snapshotInputs(model, review, hints);
  const result = solveStructure(model, catalog, { review, hints, maxTrials: 12, maxCandidates: 48 });
  assert.equal(result.ok, true);
  assertCommonShape(result);
  assert.equal(snapshotInputs(model, review, hints), before, 'hints input mutated');

  const ev = result.stats.evidence;
  assert.equal(ev.anchors.valid, 2, 'only the two real anchors survive');
  assert.equal(ev.anchors.rejected, 6);
  assert.equal(ev.anchors.duplicate, 1);
  assert.equal(ev.removeIds.valid, 1);
  assert.equal(ev.removeIds.rejected, 4);
  assert.equal(ev.removeIds.duplicate, 1);
  assert.equal(ev.groups.valid, 2);
  assert.equal(ev.groups.rejected, 6);
  assert.ok(result.blocked.some((b) => b.code === 'hint-anchor-rejected'));
  assert.ok(result.blocked.some((b) => b.code === 'hint-remove-rejected'));
  assert.ok(result.blocked.some((b) => b.code === 'hint-group-rejected'));

  // every produced candidate references only the two valid anchors / valid remove ids / valid groups
  for (const h of result.hypotheses) {
    assertHypothesisShape(h);
    for (const r of h.removeIds) assert.ok(['right', 'left', 'deck'].includes(r));
    for (const a of h.addParts) {
      assert.ok(['deck', 'left', 'right'].includes(a.snap.on) || h.addParts.some((x) => x.id === a.snap.on));
    }
  }
  const first = result.hypotheses.find((h) => h.kind === 'remove') || result.hypotheses[0];
  verifyReplay(model, first);

  // caps and scan bounds are disclosed as truncation (never silently widened)
  const boundedModel = baseModel();
  const boundedReview = await freshReview(boundedModel);
  const manyBase = {
    anchors: Array.from({ length: 64 }, (_, i) => ({ parentId: 'deck', stud: i % 32, support: 1 })),
    removeIds: Array.from({ length: 64 }, () => 'x2'),
    groups: Array.from({ length: 64 }, () => ['x0', 'x1']),
  };
  const bounded = solveStructure(boundedModel, catalog, { review: boundedReview, hints: manyBase, maxTrials: 4, maxCandidates: 24 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.stats.evidence.anchors.valid, STRUCTURE_SEARCH_LIMITS.maxAnchors);
  assert.equal(bounded.stats.evidence.anchors.duplicate, 32);
  assert.equal(bounded.stats.evidence.anchors.omitted, 32 - STRUCTURE_SEARCH_LIMITS.maxAnchors);
  assert.equal(bounded.stats.evidence.removeIds.valid, 1);
  assert.equal(bounded.stats.evidence.removeIds.omitted, 0);
  assert.equal(bounded.stats.evidence.groups.valid, 1);
  assert.equal(bounded.stats.evidence.groups.duplicate, 63);
  assert.equal(bounded.stats.evidence.groups.omitted, 0);
  assert.equal(bounded.stats.truncated, true);
  assert.ok(bounded.stats.reasons.includes('hint-evidence-truncated'));
  assertCommonShape(bounded);

  // an oversized hint payload is only scanned up to the bounded entry limit
  const flood = {
    anchors: Array.from({ length: 200 }, () => ({ parentId: 'missing', stud: 0, support: 1 })),
    removeIds: Array.from({ length: 200 }, () => 'missing'),
    groups: Array.from({ length: 200 }, () => ['missing']),
  };
  const flooded = solveStructure(boundedModel, catalog, { review: boundedReview, hints: flood, maxTrials: 4 });
  assert.equal(flooded.ok, true);
  assert.deepEqual(flooded.hypotheses, []);
  assert.equal(flooded.stats.trials.evaluated, 0);
  assert.equal(flooded.stats.evidence.anchors.rejected, STRUCTURE_SEARCH_LIMITS.maxScanEntries);
  assert.equal(flooded.stats.evidence.anchors.omitted, 200 - STRUCTURE_SEARCH_LIMITS.maxScanEntries);
  assert.equal(flooded.stats.truncated, true);
  assertCommonShape(flooded);
});

// ── 45A-04 add: in-place, adjacent, pure auto-protected parent; auto & restricted domain ──

test('45A-04 add one part: hinted in-place stud, adjacent free stud and pure snap-parent auto protection', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const revDeck = reviewRow(review, 'deck');
  // deck is protected ONLY by pure automatic snap-parent protection (no manual/explicit lock)
  assert.equal(revDeck.protected, true);
  assert.deepEqual(revDeck.lockSources, ['snap-parent']);
  const lockInfo = collectHypothesisLocks(model, review, undefined);
  assert.equal(lockInfo.ok, true);
  assert.equal(isPureSnapDependencyLock(lockInfo.locked, 'deck'), true);
  assert.equal(lockInfo.locked.has('x0'), false);

  const hints = { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] };
  const before = snapshotInputs(model, review, hints);
  const result = solveStructure(model, catalog, {
    review, hints, mode: 'add', partNumbers: ['3004', '3024'], maxTrials: 20, maxCandidates: 240,
  });
  assert.equal(result.ok, true);
  assertCommonShape(result);
  assert.equal(snapshotInputs(model, review, hints), before);
  assert.equal(result.stats.domain.source, 'explicit');
  assert.equal(result.stats.domain.exhaustive, true);
  assert.equal(result.stats.truncated, false, 'explicit domain with enough budget is exhaustive');
  assert.ok(result.hypotheses.length >= 4);

  const inPlace = result.hypotheses.find((h) => h.kind === 'add'
    && h.addParts.length === 1
    && h.addParts[0].snap.on === 'deck' && h.addParts[0].snap.stud === 5);
  assert.ok(inPlace, 'expected an in-place add on the hinted anchor');
  assert.deepEqual(inPlace.removeIds, []);
  assertHypothesisShape(inPlace);
  const added = inPlace.addParts[0];
  assert.equal(added.part, '3004');
  assert.deepEqual(added.at, [1, 1, 1]);

  // adjacent placement: same parent, a different (nearby, free) stud — never the hinted one
  const adjacent = result.hypotheses.find((h) => h.kind === 'add'
    && h.addParts[0].snap.on === 'deck' && h.addParts[0].snap.stud !== 5);
  assert.ok(adjacent, 'expected an adjacent free-stud add on the same parent');
  assert.ok([4, 6].includes(adjacent.addParts[0].snap.stud), `unexpected adjacent stud ${adjacent.addParts[0].snap.stud}`);

  // adjacent parent: a neighbouring part's free stud (x0 top) must be offered too
  const adjacentParent = result.hypotheses.find((h) => h.kind === 'add' && h.addParts[0].snap.on === 'x0');
  assert.ok(adjacentParent, 'expected an add on an adjacent parent part');
  assert.deepEqual(adjacentParent.addParts[0].snap, { on: 'x0', stud: 0, receptor: 0 });

  // the pure auto-protected parent is clutched legally: all original deck contacts kept,
  // only free parent studs are used, and untouched parts/contacts are preserved.
  const baseGraph = createConnGraph(model.parts, catalog);
  const baseStructure = analyzeBaselineStructure(model, catalog);
  const occupiedDeckStuds = new Set(baseStructure.occupiedStuds.get('deck').keys());
  assert.deepEqual([...occupiedDeckStuds].sort((a, b) => a - b), [0, 1, 2, 8, 12]);
  for (const h of result.hypotheses) {
    assertHypothesisShape(h);
    const replayed = verifyReplay(model, h);
    const reGraph = createConnGraph(replayed.parts, catalog);
    for (const a of h.addParts) {
      for (const pair of reGraph.pairsOf('deck', a.id)) {
        if (pair.dir === 'ab') assert.ok(!occupiedDeckStuds.has(pair.stud), `reused occupied deck stud #${pair.stud}`);
      }
      assert.ok(reGraph.pairsOf(a.id, a.snap.on).length > 0);
    }
    for (const other of ['x0', 'x1', 'x2', 's1']) {
      assert.deepEqual(reGraph.pairsOf('deck', other), baseGraph.pairsOf('deck', other), `deck/${other} contact changed`);
    }
    // colour is only an estimate: integer, never confirmed, never marked locked
    assert.ok(Number.isInteger(a0(h).color));
    assert.ok(!Object.hasOwn(a0(h), 'status') && !Object.hasOwn(a0(h), 'locked'));
  }

  // auto (bounded brick/plate) domain is disclosed, never claimed as the whole catalogue
  const auto = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 12 });
  assert.equal(auto.ok, true);
  assert.equal(auto.stats.domain.source, 'auto');
  assert.equal(auto.stats.domain.exhaustive, false);
  assert.equal(auto.stats.domain.count, AUTO_PART_FAMILY.length);
  assert.ok(auto.stats.domain.omittedByScope > 4000);
  assert.ok(auto.stats.domain.partNumbers.includes('3004'));
  assert.equal(auto.stats.truncated, true, 'bounded auto domain must disclose truncation');
  assert.ok(auto.stats.reasons.includes('auto-domain-bounded'));
  assert.ok(auto.stats.enumeration.byKind.add > 0);
  assert.ok(auto.hypotheses.length > 0);
  assertCommonShape(auto);
});

function a0(h) {
  return h.addParts[0];
}

// ── 45A-05 locks: explicit/manual/confirmed/observation never relaxed ──

test('45A-05 explicit, manual, observation and field locks stay strict; locked parents are never used', async () => {
  // (a) explicit model-level protection on deck + manual lock on x2
  const model = baseModel();
  model.protectedPartIds = ['deck'];
  model.parts.find((p) => p.id === 'x2').locked = true;
  const review = await freshReview(model);
  const revDeck = reviewRow(review, 'deck');
  assert.ok(revDeck.lockSources.includes('explicit-protected'));
  const lockInfo = collectHypothesisLocks(model, review, undefined);
  assert.equal(isPureSnapDependencyLock(lockInfo.locked, 'deck'), false, 'explicit protection is not pure snap-parent');
  assert.equal(isPureSnapDependencyLock(lockInfo.locked, 'x2'), false);

  // remove of a manually locked part: refused at enumeration with a diagnostic
  const rm = solveStructure(model, catalog, { review, mode: 'remove', maxTrials: 8, hints: { removeIds: ['x2'] } });
  assert.equal(rm.ok, true);
  assert.deepEqual(rm.hypotheses, []);
  assert.equal(rm.stats.trials.evaluated, 0);
  assert.ok(rm.blocked.some((b) => b.code === 'locked-target'));
  assertCommonShape(rm);

  // add on the explicitly protected deck: never touches deck; prefilter counts the refused sites
  const add = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3004', '3024'], maxTrials: 10, maxCandidates: 60,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] },
  });
  assert.equal(add.ok, true);
  assert.ok(add.stats.enumeration.prefiltered.lockedParent > 0, 'locked sites must be prefiltered');
  for (const h of add.hypotheses) {
    assertHypothesisShape(h);
    for (const a of h.addParts) assert.notEqual(a.snap.on, 'deck', 'must never clutch an explicitly protected parent');
    verifyReplay(model, h);
  }

  // (b) user-confirmed observation fact makes x2 strictly locked too
  const observations = { lockedFacts: [{ authority: 'user-confirmed', key: 'truth-x2', partIds: ['x2'] }] };
  const modelB = baseModel();
  const reviewB = await freshReview(modelB);
  const rmB = solveStructure(modelB, catalog, { review: reviewB, mode: 'remove', maxTrials: 8, observations, hints: { removeIds: ['x2'] } });
  assert.equal(rmB.ok, true);
  assert.deepEqual(rmB.hypotheses, []);
  assert.ok(rmB.blocked.some((b) => b.code === 'locked-target'));

  // (c) hint cannot override: a payload pretending `overrideLocks` / `locked:false` changes nothing
  const modelC = baseModel();
  modelC.protectedPartIds = ['deck'];
  const reviewC = await freshReview(modelC);
  const rmC = solveStructure(modelC, catalog, {
    review: reviewC, mode: 'rebuild', partNumbers: ['3004'], maxTrials: 8,
    hints: { groups: [['s1']], overrideLocks: true, locked: false },
  });
  assert.equal(rmC.ok, true);
  for (const h of rmC.hypotheses) {
    for (const a of h.addParts) assert.notEqual(a.snap.on, 'deck');
    verifyReplay(modelC, h);
  }

  // (d) auto-protected (pure snap-parent) deck stays usable when the parent is NOT explicitly protected
  const modelD = baseModel();
  const reviewD = await freshReview(modelD);
  const addD = solveStructure(modelD, catalog, {
    review: reviewD, mode: 'add', partNumbers: ['3004'], maxTrials: 6, maxCandidates: 60,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] },
  });
  assert.ok(addD.hypotheses.some((h) => h.addParts[0].snap.on === 'deck' && h.addParts[0].snap.stud === 5));
});

// ── 45A-06 remove: detachable redundant part; dependency closure; isolation ──

test('45A-06 remove detachable redundant part; non-detachable parents and isolating removals are refused', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = { removeIds: ['x2'] };
  const before = snapshotInputs(model, review, hints);
  const result = solveStructure(model, catalog, { review, mode: 'remove', maxTrials: 8, maxCandidates: 60, hints });
  assert.equal(result.ok, true);
  assertCommonShape(result);
  assert.equal(snapshotInputs(model, review, hints), before);
  assert.equal(result.stats.truncated, false);
  assert.equal(result.stats.domain.used, false);
  assert.equal(result.stats.domain.omittedByScope, 0, 'unused design domain must not claim omitted candidates');
  assert.equal(result.stats.evaluated, result.stats.trials.evaluated);
  assert.equal(result.hypotheses.length, 1);
  const h = result.hypotheses[0];
  assert.equal(h.kind, 'remove');
  assert.deepEqual(h.removeIds, ['x2']);
  assert.deepEqual(h.addParts, []);
  assertHypothesisShape(h);
  const replayed = verifyReplay(model, h);
  const reGraph = createConnGraph(replayed.parts, catalog);
  assert.equal(replayed.parts.some((p) => p.id === 'x2'), false);
  // untouched contacts on the pure auto-protected parent stay intact; only the removed pair disappears
  for (const other of ['x0', 'x1', 's1']) {
    assert.ok(reGraph.pairsOf('deck', other).length > 0, `deck/${other} contact lost`);
  }

  // a parent with several dependents is not a detachable single redundant part (closure > 2)
  const parentRemove = solveStructure(model, catalog, {
    review, mode: 'remove', maxTrials: 8, hints: { removeIds: ['deck'] },
  });
  assert.equal(parentRemove.ok, true);
  assert.deepEqual(parentRemove.hypotheses, []);
  assert.ok(parentRemove.blocked.some((b) => b.code === 'remove-scope-exceeded'));
  assert.equal(parentRemove.stats.trials.evaluated, 0);

  // dependency closure of 3 parts (deck→a→b chain) exceeds the 1–2 part scope too
  const chain = chainModel();
  const chainReview = await freshReview(chain);
  const chainRemove = solveStructure(chain, catalog, {
    review: chainReview, mode: 'remove', maxTrials: 8, hints: { removeIds: ['deck'] },
  });
  assert.deepEqual(chainRemove.hypotheses, []);
  assert.ok(chainRemove.blocked.some((b) => b.code === 'remove-scope-exceeded'));

  // a removal-only closure of 2 (a + its child b) is allowed and strictly replayed
  const chainAllowed = solveStructure(chain, catalog, {
    review: chainReview, mode: 'remove', maxTrials: 8, hints: { removeIds: ['a'] },
  });
  assert.equal(chainAllowed.ok, true);
  assert.equal(chainAllowed.hypotheses.length, 1);
  assert.deepEqual(chainAllowed.hypotheses[0].removeIds.slice().sort(), ['a', 'b']);
  verifyReplay(chain, chainAllowed.hypotheses[0]);

  // removing a support that isolates an undeclared (no-snap) part is refused at the trial gate
  const iso = isolationModel();
  const isoReview = await freshReview(iso);
  const isoRemove = solveStructure(iso, catalog, {
    review: isoReview, mode: 'remove', maxTrials: 8, hints: { removeIds: ['x0'] },
  });
  assert.equal(isoRemove.ok, true);
  assert.deepEqual(isoRemove.hypotheses, []);
  assert.deepEqual(isoRemove.stats.trials.rejectedByCode, { isolation: 1 });
  assert.ok(isoRemove.blocked.some((b) => b.code === 'isolation'));
});

// ── 45A-07 rebuild: 1→1, 2→1, 1→2 (sibling + new parent-child chain), 2→2 ──

test('45A-07 rebuild: 1→1, 2→1, 1→2 and adjacent 2→2 atomic candidates incl. new parent-child clutch', async () => {
  const model = baseModel();
  const review = await freshReview(model);

  // ---- group [s1]: remove one 2x1 brick, re-assemble 1 or 2 parts ----
  const single = solveStructure(model, catalog, {
    review, mode: 'rebuild', partNumbers: ['3005', '3024', '3023', '3004'],
    maxTrials: 60, maxCandidates: 240, hints: { groups: [['s1']] },
  });
  assert.equal(single.ok, true);
  assertCommonShape(single);
  assert.ok(single.hypotheses.length >= 10);
  for (const h of single.hypotheses) {
    assert.equal(h.kind, 'rebuild');
    assert.deepEqual(h.removeIds, ['s1']);
    assertHypothesisShape(h);
  }

  // 1→1: one fresh part on a freed in-place parent stud (deck #8 or #12)
  const oneToOne = single.hypotheses.find((h) => h.addParts.length === 1
    && h.addParts[0].snap.on === 'deck' && [8, 12].includes(h.addParts[0].snap.stud));
  assert.ok(oneToOne, 'expected a 1→1 in-place rebuild');
  assert.ok(['3005', '3024', '3023', '3004'].includes(oneToOne.addParts[0].part));
  assert.notEqual(oneToOne.addParts[0].part, '3004', 're-adding the identical brick is a physical no-op');
  verifyReplay(model, oneToOne);

  // 1→2 sibling: two fresh parts each clutched to a different freed parent stud
  const sibling = single.hypotheses.find((h) => h.addParts.length === 2
    && h.addParts.every((a) => a.snap.on === 'deck' && [8, 12].includes(a.snap.stud))
    && h.addParts[0].snap.stud !== h.addParts[1].snap.stud);
  assert.ok(sibling, 'expected a 1→2 sibling rebuild (e.g. two 1x1 bricks replacing one 2x1 brick)');
  assert.ok(sibling.addParts.some((a) => a.part === '3005'), 'two 1x1 bricks replacing one 2x1 brick must be found');
  verifyReplay(model, sibling);

  // 1→2 new parent-child chain: second fresh part snapped onto the first fresh part
  const chain = single.hypotheses.find((h) => h.addParts.length === 2
    && h.addParts[1].snap.on === h.addParts[0].id);
  assert.ok(chain, 'expected a 1→2 new parent-child chain rebuild');
  assert.ok(chain.addParts[0].snap.on === 'deck');
  assert.equal(chain.addParts[1].snap.stud, 0);
  verifyReplay(model, chain);

  // ---- group [x0, x1]: remove two adjacent 1x1 bricks, re-assemble 1 or 2 parts ----
  const pair = solveStructure(model, catalog, {
    review, mode: 'rebuild', partNumbers: ['3004', '3005', '3024', '3023'],
    maxTrials: 60, maxCandidates: 240, hints: { groups: [['x0', 'x1']] },
  });
  assert.equal(pair.ok, true);
  assertCommonShape(pair);
  assert.ok(pair.hypotheses.length >= 10);
  for (const h of pair.hypotheses) {
    assert.equal(h.kind, 'rebuild');
    assert.deepEqual(h.removeIds.slice().sort(), ['x0', 'x1']);
    assertHypothesisShape(h);
  }

  // 2→1: both freed studs (#0, #1) covered by one fresh part (the aligned 2x1 brick)
  const twoToOne = pair.hypotheses.find((h) => h.addParts.length === 1
    && h.addParts[0].part === '3004' && h.addParts[0].snap.on === 'deck'
    && h.addParts[0].snap.stud === 0 && h.addParts[0].snap.receptor === 0);
  assert.ok(twoToOne, 'expected the aligned 2→1 rebuild (3004 brick spanning freed studs)');
  assert.deepEqual(twoToOne.addParts[0].at, [0, 1, 0]);
  verifyReplay(model, twoToOne);

  // 2→2: two fresh parts (sibling on the two freed studs or new parent-child chain)
  const twoSibling = pair.hypotheses.find((h) => h.addParts.length === 2
    && h.addParts.every((a) => a.snap.on === 'deck')
    && h.addParts[0].snap.stud !== h.addParts[1].snap.stud
    && [0, 1].includes(h.addParts[0].snap.stud) && [0, 1].includes(h.addParts[1].snap.stud));
  assert.ok(twoSibling, 'expected an adjacent 2→2 sibling rebuild');
  verifyReplay(model, twoSibling);
  const twoChain = pair.hypotheses.find((h) => h.addParts.length === 2 && h.addParts[1].snap.on === h.addParts[0].id);
  assert.ok(twoChain, 'expected a 2→2 new parent-child chain rebuild');
  verifyReplay(model, twoChain);

  // re-adding the identical brick (fresh id, same world geometry) is rejected as a physical no-op
  const autoSingle = solveStructure(model, catalog, {
    review, mode: 'rebuild', maxTrials: 24, maxCandidates: 96, hints: { groups: [['s1']] },
  });
  assert.equal(autoSingle.ok, true);
  assert.ok((autoSingle.stats.trials.rejectedByCode['no-op-candidate'] || 0) >= 1,
    're-adding the removed part in place must be rejected as a no-op');
  for (const h of autoSingle.hypotheses) verifyReplay(model, h);
});

// ── 45A-08 evidence ordering, diversity, counts & truncation ──

test('45A-08 evidence-sorted, diverse candidates with explicit caps/counts', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 3 }, { parentId: 'x0', stud: 0, support: 1 }],
    removeIds: ['x2'],
    groups: [['s1'], ['x0', 'x1']],
  };
  const result = solveStructure(model, catalog, {
    review, hints, mode: 'auto', maxTrials: 24, maxCandidates: 96,
  });
  assert.equal(result.ok, true);
  assertCommonShape(result);

  // enumeration is diversified across all three kinds and disclosed with counts
  const en = result.stats.enumeration;
  assert.equal(en.cap, 96);
  assert.ok(en.kept <= 96);
  assert.ok(en.byKind.add > 0, 'add candidates enumerated');
  assert.ok(en.byKind.remove > 0, 'remove candidates enumerated');
  assert.ok(en.byKind.rebuild > 0, 'rebuild candidates enumerated');
  assert.ok(en.strata.add > 0 && en.strata.rebuild > 0 && en.strata.remove > 0);
  assert.ok(en.generated >= en.kept);
  assert.equal(typeof en.deduped, 'number');
  assert.ok(en.prefiltered.collision > 0, 'hard collision prefilter must be counted');
  assert.equal(en.truncated, true, 'cap 96 < full stratified space → honest truncation');
  assert.ok(result.stats.reasons.includes('enumeration-cap'));

  // trial budget is separate from enumeration and diversity-first across kinds
  assert.equal(result.stats.trials.evaluated, 24);
  assert.equal(result.stats.trials.remaining, en.kept - 24);
  assert.equal(result.stats.trials.truncated, true);
  const kinds = new Set(result.hypotheses.map((h) => h.kind));
  assert.ok(kinds.size >= 2, `expected diverse kinds in hypotheses, got ${[...kinds]}`);
  assert.ok(kinds.has('add') && kinds.has('rebuild'));
  assert.ok(result.hypotheses.some((h) => h.kind === 'remove' && h.removeIds.includes('x2')));

  // evidence-sorted: every hypothesis using an anchor uses the support-3 anchor first
  const top = result.hypotheses[0];
  const topUsesHighAnchor = top.addParts.some((a) => a.snap.on === 'deck' && a.snap.stud === 5)
    || top.removeIds.length > 0 || top.addParts.some((a) => a.snap.on === 'x0');
  assert.ok(topUsesHighAnchor);
  const firstWithoutDeck5 = result.hypotheses.findIndex((h) => !h.addParts.some((a) => a.snap.on === 'deck' && a.snap.stud === 5));
  const lastWithDeck5 = result.hypotheses.reduce((acc, h, i) => (
    h.addParts.some((a) => a.snap.on === 'deck' && a.snap.stud === 5) ? i : acc), -1);
  if (firstWithoutDeck5 !== -1) {
    // hypotheses that include the high-support anchor are never ordered behind lower-evidence ones
    assert.ok(lastWithDeck5 < firstWithoutDeck5 || result.hypotheses.slice(0, firstWithoutDeck5)
      .every((h) => h.addParts.some((a) => a.snap.on === 'deck' && a.snap.stud === 5)));
  }
  for (const h of result.hypotheses) {
    assertHypothesisShape(h);
  }
  verifyReplay(model, result.hypotheses[0]);
  verifyReplay(model, result.hypotheses[result.hypotheses.length - 1]);
});

test('45A-09 budget and truncation are honest and separate', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 2 }],
    removeIds: ['x2'],
    groups: [['s1']],
  };

  // zero trial budget: enumerates nothing beyond its own cap, evaluates nothing, truncates honestly
  const zero = solveStructure(model, catalog, { review, hints, maxTrials: 0, maxCandidates: 16 });
  assert.equal(zero.ok, true);
  assertCommonShape(zero);
  assert.deepEqual(zero.hypotheses, []);
  assert.equal(zero.stats.trials.evaluated, 0);
  assert.equal(zero.stats.trials.truncated, true);
  assert.equal(zero.stats.truncated, true);
  assert.ok(zero.stats.reasons.includes('trial-budget-zero'));
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(zero.blocked.some((b) => b.code === 'trial-budget-zero' || b.code === 'candidate-trial-budget-exhausted'));
  assert.ok(zero.stats.enumeration.kept <= 16);

  // tiny enumeration cap: only a couple candidates are ever enumerated
  const smallEnum = solveStructure(model, catalog, { review, hints, maxTrials: 10, maxCandidates: 2 });
  assert.equal(smallEnum.ok, true);
  assert.ok(smallEnum.stats.enumeration.kept <= 2);
  assert.equal(smallEnum.stats.enumeration.cap, 2);
  assert.equal(smallEnum.stats.enumeration.truncated, true);
  assert.ok(smallEnum.stats.reasons.includes('enumeration-cap'));
  assert.equal(smallEnum.stats.truncated, true);

  // trial cap smaller than the enumeration: remaining candidates counted, never silently dropped
  const tinyTrials = solveStructure(model, catalog, { review, hints, maxTrials: 2, maxCandidates: 48 });
  assert.equal(tinyTrials.ok, true);
  assert.equal(tinyTrials.stats.trials.evaluated, 2);
  assert.equal(tinyTrials.stats.trials.remaining, tinyTrials.stats.enumeration.kept - 2);
  assert.equal(tinyTrials.stats.trials.truncated, true);
  assert.ok(tinyTrials.stats.reasons.includes('trial-budget-exhausted'));
  assert.ok(tinyTrials.blocked.some((b) => b.code === 'candidate-trial-budget-exhausted'));
  assert.ok(tinyTrials.stats.trials.remaining > 0);
  assertCommonShape(tinyTrials);

  // explicit domain + generous caps + generous trials: exhaustive, truncated === false
  const exhaustive = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3004', '3024'], maxTrials: 30, maxCandidates: 240,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 1 }] },
  });
  assert.equal(exhaustive.ok, true);
  assert.equal(exhaustive.stats.truncated, false);
  assert.deepEqual(exhaustive.stats.reasons, []);
  assert.equal(exhaustive.stats.trials.remaining, 0);
  assert.equal(exhaustive.stats.trials.truncated, false);
  assert.equal(exhaustive.stats.enumeration.truncated, false);
  assert.equal(exhaustive.stats.domain.omittedByScope, 0);
  assert.equal(exhaustive.stats.domain.omittedByCap, 0);
  assert.equal(exhaustive.stats.evaluated, exhaustive.hypotheses.length);
  assert.ok(exhaustive.hypotheses.length > 0);
});

// ── 45A-10 strict gates exercised directly (malicious candidates never slip through) ──

test('45A-10 direct strict evaluation gates reject forbidden fields, dangling refs, collisions and fake snaps', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const baselineReport = baseReportOf(model);
  const baselineContext = collectBaselineContext(model, catalog);
  const baselineStructure = analyzeBaselineStructure(model, catalog);
  const lockInfo = collectHypothesisLocks(model, review, undefined);
  assert.equal(lockInfo.ok, true);
  const evaluate = (candidate) => evaluateStructureCandidate({
    model, catalog, baselineReport, baselineContext, baselineStructure,
    candidate: { kind: 'add', removeIds: [], addParts: [], evidence: ['test:direct'], ...candidate },
    locks: lockInfo.locked,
    fieldGuard: { active: false },
  });
  const added = (part, at, snap, extra = {}) => ({
    id: extra.id || 'n1', part, color: extra.color ?? 4, at, rot: extra.rot ?? 0, up: '+y', snot: 0,
    snap, step: 3, ...(extra.fields || {}),
  });
  const deck5 = { on: 'deck', stud: 5, receptor: 0 };

  // control: the plain legal add passes
  assert.equal(evaluate({ addParts: [added('3004', [1, 1, 1], deck5)] }).ok, true);

  const bad = [
    ['forbidden-add-field', { addParts: [added('3004', [1, 1, 1], deck5, { fields: { locked: true } })] }],
    ['forbidden-add-field', { addParts: [added('3004', [1, 1, 1], deck5, { fields: { protected: true } })] }],
    ['forbidden-add-field', { addParts: [added('3004', [1, 1, 1], deck5, { fields: { status: 'confirmed' } })] }],
    ['forbidden-add-field', { addParts: [added('3004', [1, 1, 1], deck5, { fields: { confirmedBy: 'user' } })] }],
    ['forbidden-add-field', { addParts: [added('3004', [1, 1, 1], deck5, { fields: { identityAccepted: true } })] }],
    ['invalid-add-color', { addParts: [added('3004', [1, 1, 1], deck5, { color: 'red' })] }],
    ['invalid-add-step', { addParts: [{ ...added('3004', [1, 1, 1], deck5), step: 0 }] }],
    ['invalid-placed-coords', { addParts: [added('3004', [1.5, 1, 1], deck5)] }],
    ['missing-add-snap', { addParts: [{ ...added('3004', [1, 1, 1], deck5), snap: undefined }] }],
    ['invalid-add-snap', { addParts: [added('3004', [1, 1, 1], { on: 'deck', stud: 5 })] }],
    ['invalid-add-id', { addParts: [added('3004', [1, 1, 1], deck5, { id: 'x0' })] }],
    ['invalid-add-id', { removeIds: ['x2'], addParts: [added('3004', [1, 1, 1], deck5, { id: 'x2' })] }],
    ['candidate-def-missing', { addParts: [added('no-such-part', [1, 1, 1], deck5)] }],
    ['candidate-scope-exceeded', { kind: 'remove', removeIds: ['x0', 'x1', 'x2'], addParts: [] }],
    ['no-evidence', { evidence: [], addParts: [added('3004', [1, 1, 1], deck5)] }],
    ['dangling-reference', { addParts: [added('3004', [1, 1, 1], { on: 'n1', stud: 0, receptor: 0 })] }],
    ['dangling-reference', { removeIds: ['x0'], addParts: [added('3004', [1, 1, 1], { on: 'x0', stud: 0, receptor: 0 })] }],
    // occupied pure snap-parent anchor (deck stud #0 is x0's)
    ['auto-protected-anchor-occupied', { addParts: [added('3004', [0, 1, 0], { on: 'deck', stud: 0, receptor: 0 })] }],
    // fake snap: declared indices do not match the real connector geometry
    ['snap-index-broken', { addParts: [added('3004', [4, 1, 2], deck5)] }],
    // two added parts occupying the same space
    ['collision', { addParts: [added('3004', [1, 1, 1], deck5, { id: 'n1' }), added('3004', [1, 1, 1], deck5, { id: 'n2' })] }],
    // removing the brick and re-adding it in place is a physical no-op
    ['no-op-candidate', { kind: 'rebuild', removeIds: ['s1'], addParts: [added('3004', [2, 1, 0], { on: 'deck', stud: 8, receptor: 0 }, { id: 'sn1', color: 1 })] }],
  ];
  for (const [code, candidate] of bad) {
    const verdict = evaluate(candidate);
    assert.equal(verdict.ok, false, `expected rejection ${code}`);
    assert.equal(verdict.code, code, `expected ${code}, got ${verdict.code}: ${verdict.msg}`);
  }

  // dangling reference of an untouched child when its parent is removed without closure
  const chain = chainModel();
  const chainReview = await freshReview(chain);
  const chainEval = (candidate) => evaluateStructureCandidate({
    model: chain, catalog,
    baselineReport: baseReportOf(chain),
    baselineContext: collectBaselineContext(chain, catalog),
    baselineStructure: analyzeBaselineStructure(chain, catalog),
    candidate: { kind: 'remove', removeIds: [], addParts: [], evidence: ['test:direct'], ...candidate },
    locks: collectHypothesisLocks(chain, chainReview, undefined).locked,
    fieldGuard: { active: false },
  });
  const dangling = chainEval({ kind: 'remove', removeIds: ['a'] });
  assert.equal(dangling.ok, false);
  assert.equal(dangling.code, 'dangling-reference');

  // strict locks: explicit-protected parent, manually locked part, locked child
  const lockedModel = baseModel();
  lockedModel.protectedPartIds = ['deck'];
  lockedModel.parts.find((p) => p.id === 'x2').locked = true;
  const lockedReview = await freshReview(lockedModel);
  const lockedEval = (candidate) => evaluateStructureCandidate({
    model: lockedModel, catalog,
    baselineReport: baseReportOf(lockedModel),
    baselineContext: collectBaselineContext(lockedModel, catalog),
    baselineStructure: analyzeBaselineStructure(lockedModel, catalog),
    candidate: { kind: 'add', removeIds: [], addParts: [], evidence: ['test:direct'], ...candidate },
    locks: collectHypothesisLocks(lockedModel, lockedReview, undefined).locked,
    fieldGuard: { active: false },
  });
  assert.equal(lockedEval({ addParts: [added('3004', [1, 1, 1], deck5)] }).code, 'frozen-contact-changed');
  assert.equal(lockedEval({ kind: 'remove', removeIds: ['x2'] }).code, 'locked-target');
  assert.equal(lockedEval({ addParts: [added('3024', [0, 4, 0], { on: 'x2', stud: 0, receptor: 0 })] }).code, 'frozen-contact-changed');
});

// ── 45A-11 strict warning gate: structurally valid but unphysical candidates rejected ──

test('45A-11 candidates that introduce strict audit warnings are rejected at the trial gate', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  // anchoring on the tiny 1x1 brick top lets explicit longer designs produce
  // single-stud cantilevers; the stratified trial selection reaches those poses
  const result = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3010', '3021', '3001'], maxTrials: 100, maxCandidates: 240,
    hints: { anchors: [{ parentId: 'x0', stud: 0, support: 2 }] },
  });
  assert.equal(result.ok, true);
  assert.ok((result.stats.trials.rejectedByCode['new-structural-warning'] || 0) > 0,
    `expected strict warning rejections, got ${JSON.stringify(result.stats.trials.rejectedByCode)}`);
  const warnBlocked = result.blocked.find((b) => b.code === 'new-structural-warning');
  assert.ok(warnBlocked && warnBlocked.msg.includes('cantilever-single-stud'));
  // no accepted hypothesis carries a strict warning or overlap on replay
  for (const h of result.hypotheses) {
    assertHypothesisShape(h);
    verifyReplay(model, h);
  }
});

// ── 45A-12 replay, repeatability and input immutability ──

test('45A-12 identical outputs on repeat, inputs unchanged, every hypothesis independently replayable', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 3 }],
    removeIds: ['x2'],
    groups: [['s1'], ['x0', 'x1']],
  };
  const modelBefore = JSON.stringify(model);
  const reviewBefore = JSON.stringify(review);
  const hintsBefore = JSON.stringify(hints);

  const first = solveStructure(model, catalog, { review, hints, maxTrials: 24, maxCandidates: 96 });
  const second = solveStructure(model, catalog, { review, hints, maxTrials: 24, maxCandidates: 96 });
  assert.deepEqual(clone(second), clone(first), 'repeated call must be byte-identical');
  assert.equal(JSON.stringify(model), modelBefore, 'model input mutated');
  assert.equal(JSON.stringify(review), reviewBefore, 'review input mutated');
  assert.equal(JSON.stringify(hints), hintsBefore, 'hints input mutated');
  assert.equal(sha256(JSON.stringify(catalog)), CATALOG_HASH, 'catalog input mutated');

  assert.equal(first.ok, true);
  assertCommonShape(first);
  assert.ok(first.hypotheses.length > 0);
  assert.equal(first.applied, 0);
  assert.equal(first.identityAccepted, false);
  assert.equal(first.stats.colorEstimated, true);
  // ids are contiguous S01..Snn
  first.hypotheses.forEach((h, i) => {
    assert.equal(h.id, `S${String(i + 1).padStart(2, '0')}`);
  });

  const seen = new Set();
  for (const h of first.hypotheses) {
    assertHypothesisShape(h);
    verifyReplay(model, h);
    // no hypothesis text claims confirmation
    const text = JSON.stringify(h);
    assert.ok(!/"status":"confirmed"/.test(text));
    assert.ok(!/confirmedBy/.test(text));
    const key = JSON.stringify([h.kind, h.removeIds.slice().sort(), h.addParts
      .map((a) => [a.part, a.at, a.rot ?? 0, a.up || '+y', a.snap.on, a.snap.stud, a.snap.receptor])
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))]);
    assert.ok(!seen.has(key), 'duplicate physical hypothesis in result');
    seen.add(key);
  }
});


// ── 45A-13 explicit single-design domain: all world-distinct poses enumerated ──

test('45A-13 explicit single-design domain enumerates every distinct world pose (1x2 four positions, longer-part rotations, symmetric rotations dedupe)', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  // deck stud #20 is free with room for all four 1x2 placements around it
  const anchorHint = { anchors: [{ parentId: 'deck', stud: 20, support: 2 }] };

  // --- 1x2 brick (3004): all FOUR distinct world placements around one fixed anchor ---
  const brick = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3004'], maxTrials: 40, maxCandidates: 120, hints: anchorHint,
  });
  assert.equal(brick.ok, true);
  assertCommonShape(brick);
  assert.equal(brick.stats.domain.source, 'explicit');
  assert.equal(brick.stats.domain.exhaustive, true);
  assert.equal(brick.stats.enumeration.pose.truncated, false);
  assert.equal(brick.stats.enumeration.pose.truncatedKeys, 0);
  assert.equal(brick.stats.enumeration.pose.omittedDistinctLowerBound, 0);
  assert.equal(brick.stats.enumeration.pose.omittedCombos, 0);
  assert.equal(brick.stats.enumeration.pose.mismatches, 0);
  assert.equal(brick.stats.truncated, false);
  assert.deepEqual(brick.stats.reasons, []);
  const inPlace = brick.hypotheses.filter((h) => h.addParts[0].snap.on === 'deck' && h.addParts[0].snap.stud === 20);
  const fourWay = inPlace
    .map((h) => [h.addParts[0].rot, h.addParts[0].snap.receptor, h.addParts[0].at.join(',')])
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  assert.deepEqual(fourWay, [
    [0, 0, '5,1,0'],
    [0, 1, '4,1,0'],
    [90, 0, '5,1,-1'],
    [90, 1, '5,1,0'], // previously cut by the 3-pose cap (all slots were consumed by rot=0)
  ], 'all four legal distinct placements of the 1x2 brick around the fixed anchor');
  for (const h of brick.hypotheses) verifyReplay(model, h);

  // --- longer part (3010, 1x4 brick): rotations are no longer all rot=0 ---
  const longBrick = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3010'], maxTrials: 60, maxCandidates: 240, hints: anchorHint,
  });
  assert.equal(longBrick.ok, true);
  assertCommonShape(longBrick);
  assert.equal(longBrick.stats.enumeration.pose.truncated, false);
  assert.equal(longBrick.stats.enumeration.pose.omittedDistinctLowerBound, 0);
  assert.equal(longBrick.stats.truncated, false);
  assert.deepEqual(longBrick.stats.reasons, []);
  const longInPlace = longBrick.hypotheses.filter((h) => h.addParts[0].snap.on === 'deck' && h.addParts[0].snap.stud === 20);
  const rotations = new Set(longInPlace.map((h) => h.addParts[0].rot));
  assert.deepEqual([...rotations].sort((a, b) => a - b), [0, 90],
    '1x4 brick placements must include both x-long (rot 0) and z-long (rot 90) orientations');
  assert.ok(longInPlace.some((h) => h.addParts[0].rot === 90 && h.addParts[0].snap.receptor === 3),
    'rot-90 receptor-3 placement was lost before when all 3 pose slots were rot=0');
  assert.ok(longInPlace.some((h) => h.addParts[0].rot === 0 && h.addParts[0].snap.receptor === 1));
  for (const h of longBrick.hypotheses) verifyReplay(model, h);

  // --- equivalent rotations of a symmetric design collapse into ONE world pose ---
  for (const [design, maxPerSite] of [['3024', 1], ['3022', 4]]) {
    const sym = solveStructure(model, catalog, {
      review, mode: 'add', partNumbers: [design], maxTrials: 40, maxCandidates: 120, hints: anchorHint,
    });
    assert.equal(sym.ok, true);
    assert.equal(sym.stats.enumeration.pose.truncated, false, `${design}: equivalent rotations must not fake truncation`);
    assert.equal(sym.stats.enumeration.pose.omittedDistinctLowerBound, 0);
    assert.equal(sym.stats.truncated, false, `${design}: small explicit domain is exhaustive`);
    assert.deepEqual(sym.stats.reasons, []);
    for (const h of sym.hypotheses) {
      assert.equal(h.addParts[0].rot, 0, `${design}: equivalent rotations dedupe to the canonical rot-0 representative`);
      verifyReplay(model, h);
    }
    const perSite = new Map();
    for (const h of sym.hypotheses) {
      const key = `${h.addParts[0].snap.on}#${h.addParts[0].snap.stud}`;
      perSite.set(key, (perSite.get(key) || 0) + 1);
    }
    for (const count of perSite.values()) assert.ok(count <= maxPerSite, `${design}: ≤ ${maxPerSite} distinct poses per site`);
  }
});

// ── 45A-14 pose cap truncation is structural, exact and disclosed ──

test('45A-14 pose cap truncation is structural, exact and disclosed inside an explicit domain', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  // 3020 (4x2 plate) has 16 world-distinct placements per parent stud: 8 kept + 8 omitted per site
  const result = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3020'], maxTrials: 40, maxCandidates: 120,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] },
  });
  assert.equal(result.ok, true);
  assertCommonShape(result);
  assert.equal(result.stats.domain.source, 'explicit');
  assert.equal(result.stats.domain.exhaustive, true, 'the explicit domain itself is fully accepted');
  assert.equal(result.stats.domain.omittedByCap, 0);
  const pose = result.stats.enumeration.pose;
  assert.equal(pose.capPerDesignSite, STRUCTURE_SEARCH_LIMITS.maxPosesPerDesign);
  assert.equal(pose.truncated, true);
  assert.equal(pose.truncatedKeys, 5, 'all five declared sites of the anchor reach the 8-pose cap');
  assert.equal(pose.omittedDistinctLowerBound, 40, '5 sites × (16 distinct − 8 kept) omitted: exact count');
  assert.equal(pose.omittedCombos, 0);
  assert.equal(pose.mismatches, 0);
  assert.equal(result.stats.enumeration.truncated, true);
  assert.equal(result.stats.truncated, true, 'a capped pose space never claims exhaustiveness');
  assert.ok(result.stats.reasons.includes('pose-enumeration-truncated'));
  assert.equal(result.stats.trials.truncated, false, 'the trial budget is not the truncation source here');
  const blockedPose = result.blocked.find((b) => b.code === 'pose-enumeration-truncated');
  assert.ok(blockedPose, 'pose truncation must be structurally reported in blocked');
  assert.equal(blockedPose.omitted, 40);
  // positive omitted lower bound ⇒ B/C must not derive a unique recommendation
  assert.ok(pose.omittedDistinctLowerBound > 0);
  assert.ok(result.hypotheses.length > 0);
  for (const h of result.hypotheses) verifyReplay(model, h);
});

// ── 45A-15 unknown / unsupported explicit part numbers ──

test('45A-15 explicit domain with unknown or unsupported part numbers no longer claims exhaustiveness', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  // discover a catalogue part that exists but is not rigidly solvable (no hard-coded id)
  let unsupported = null;
  for (const [id, def] of Object.entries(catalog.parts)) {
    if (!def || !Array.isArray(def.size)) continue;
    let ok = false;
    try {
      ok = hypothesisGeometrySupported({
        id: '_probe', part: id, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, color: 1, step: 1,
      }, def);
    } catch {
      ok = false;
    }
    if (!ok) { unsupported = id; break; }
  }
  assert.ok(unsupported, 'catalogue should contain a non-rigid part for this control');

  const result = solveStructure(model, catalog, {
    review, mode: 'add', partNumbers: ['3004', 'no-such-part-xyz', unsupported], maxTrials: 30, maxCandidates: 120,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] },
  });
  assert.equal(result.ok, true);
  assertCommonShape(result);
  assert.deepEqual(result.stats.domain.partNumbers, ['3004']);
  assert.equal(result.stats.domain.exhaustive, false, 'dropped part numbers must not leave exhaustive:true');
  assert.equal(result.stats.domain.omittedByUnknown, 1);
  assert.equal(result.stats.domain.omittedByUnsupported, 1);
  assert.equal(result.stats.domain.omittedByDropped, 2);
  assert.deepEqual(result.stats.domain.unknown, ['no-such-part-xyz']);
  assert.deepEqual(result.stats.domain.unsupported, [unsupported]);
  assert.equal(result.stats.truncated, true);
  assert.ok(result.stats.reasons.includes('part-number-unknown'));
  assert.ok(result.stats.reasons.includes('part-number-unsupported'));
  assert.ok(result.blocked.some((b) => b.code === 'part-number-unknown'));
  assert.ok(result.blocked.some((b) => b.code === 'part-number-unsupported'));
  assert.ok(result.hypotheses.length > 0);
  for (const h of result.hypotheses) {
    assert.equal(h.addParts[0].part, '3004', 'dropped part numbers never produce candidates');
    verifyReplay(model, h);
  }
});

// ── 45A-16 rebuild: no hidden companion / chain-anchor / double-site caps ──

test('45A-16 rebuild has no hidden companion, chain-anchor or double-add-site caps', async () => {
  const model = baseModel();
  const review = await freshReview(model);

  // (a) companion designs: explicit domain of 6 (> old cap 5). The sixth design must be
  // usable as the second part together with the FIRST design.
  const wide = solveStructure(model, catalog, {
    review, mode: 'rebuild', partNumbers: ['3005', '3024', '3023', '3004', '3022', '3010'],
    maxTrials: 100, maxCandidates: 240, hints: { groups: [['s1']] },
  });
  assert.equal(wide.ok, true);
  assertCommonShape(wide);
  assert.equal(wide.stats.enumeration.scope.companionDesigns, 'all-supported-domain-designs');
  assert.equal(wide.stats.enumeration.scope.chainAnchors, 'all-top-studs-of-first-added-part');
  assert.equal(wide.stats.enumeration.scope.doubleAddSites, 'all-rebuild-sites');
  const withLast = wide.hypotheses.find((h) => h.addParts.length === 2
    && h.addParts[0].part === '3005' && h.addParts[1].part === '3010');
  assert.ok(withLast, 'the sixth domain design must be tried as companion (old cap 5 silently dropped it)');
  assertHypothesisShape(withLast);
  verifyReplay(model, withLast);
  // the global cap is still disclosed honestly for this larger search
  assert.equal(wide.stats.truncated, true);
  assert.ok(wide.stats.reasons.some((r) => r === 'enumeration-cap' || r === 'trial-budget-exhausted'));

  // (b) chain anchors: every top stud of the first added part (2x2 brick 3003 has 4)
  const chainRes = solveStructure(model, catalog, {
    review, mode: 'rebuild', partNumbers: ['3003'], maxTrials: 100, maxCandidates: 240,
    hints: { groups: [['s1']] },
  });
  assert.equal(chainRes.ok, true);
  assertCommonShape(chainRes);
  const chainsFrom3003 = chainRes.hypotheses.filter((h) => h.addParts.length === 2
    && h.addParts[0].part === '3003' && h.addParts[1].snap.on === h.addParts[0].id);
  const chainStuds = new Set(chainsFrom3003.map((h) => h.addParts[1].snap.stud));
  assert.ok(chainStuds.has(2) && chainStuds.has(3),
    `new parent-child chain on stud #2/#3 of the first added 2x2 brick must be enumerated (got ${[...chainStuds]})`);
  const farAnchor = chainsFrom3003.find((h) => h.addParts[1].snap.stud >= 2);
  verifyReplay(model, farAnchor);

  // (c) double-add sites: all declared rebuild sites (not sliced to 4)
  const sites = solveStructure(model, catalog, {
    review, mode: 'rebuild', partNumbers: ['3024'], maxTrials: 100, maxCandidates: 240,
    hints: { groups: [['s1']] },
  });
  assert.equal(sites.ok, true);
  assertCommonShape(sites);
  assert.equal(sites.stats.truncated, false, 'single-design exhaustible rebuild stays non-truncated');
  assert.deepEqual(sites.stats.reasons, []);
  assert.equal(sites.stats.enumeration.pose.truncated, false);
  assert.equal(sites.stats.domain.exhaustive, true);
  const usedSites = new Set();
  for (const h of sites.hypotheses) {
    assertHypothesisShape(h);
    for (const a of h.addParts) usedSites.add(`${a.snap.on}#${a.snap.stud}`);
    verifyReplay(model, h);
  }
  assert.ok(usedSites.size > 4, `more than the old 4-site slice must be searched; used=${[...usedSites].join(',')}`);
});

// ── 45A-17 automatic domain truncation rules preserved + declared scope ──

test('45A-17 automatic domain keeps its truncation rules and the declared local scope is disclosed', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const auto = solveStructure(model, catalog, {
    review, mode: 'add', maxTrials: 24, maxCandidates: 96,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] },
  });
  assert.equal(auto.ok, true);
  assertCommonShape(auto);
  assert.equal(auto.stats.domain.source, 'auto');
  assert.equal(auto.stats.domain.exhaustive, false);
  assert.ok(auto.stats.domain.omittedByScope > 4000);
  assert.equal(auto.stats.truncated, true);
  assert.ok(auto.stats.reasons.includes('auto-domain-bounded'), 'automatic-domain truncation rule preserved');
  assert.ok(auto.stats.reasons.includes('pose-enumeration-truncated'), 'large family members exceed the pose cap and say so');
  const pose = auto.stats.enumeration.pose;
  assert.equal(pose.truncated, true);
  assert.ok(pose.omittedDistinctLowerBound > 0, 'omitted lower bound is positive and structural');
  const scope = auto.stats.enumeration.scope;
  assert.equal(scope.poseCapPerDesignSite, STRUCTURE_SEARCH_LIMITS.maxPosesPerDesign);
  assert.equal(scope.doubleAddPoseCapPerDesignSite, STRUCTURE_SEARCH_LIMITS.maxPosesForDouble);
  assert.equal(scope.anchorSites.adjacentSameParent, STRUCTURE_SEARCH_LIMITS.maxAdjacentSites);
  assert.equal(scope.anchorSites.adjacentNeighborParent, STRUCTURE_SEARCH_LIMITS.maxNeighborSites);
  assert.equal(scope.rebuildSites.adjacentSameParent, STRUCTURE_SEARCH_LIMITS.maxAdjacentSites * 2);
  assert.equal(scope.dedupe, 'world-boxes+connectors+part');
  for (const h of auto.hypotheses) verifyReplay(model, h);
});


// ── 45J-01 rebuild recall on transferred fixtures (translated / rotated / renamed builders) ──

function strictClean(model) {
  const report = validate(clone(model), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `fixture is not strict-valid: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
}

function rebuildShapeOf(h) {
  if (h.kind !== 'rebuild') return h.kind;
  const adds = h.addParts.length;
  const removes = h.removeIds.length;
  const chain = adds === 2 && h.addParts[1].snap.on === h.addParts[0].id;
  return `rebuild:${removes}->${adds}:${adds <= 1 ? 'single' : (chain ? 'chain' : 'sibling')}`;
}

function chain3005At(h, removeId, parentId, stud, atA, atB) {
  return h.kind === 'rebuild' && h.removeIds.length === 1 && h.removeIds[0] === removeId
    && h.addParts.length === 2
    && h.addParts[0].part === '3005' && h.addParts[1].part === '3005'
    && h.addParts[0].snap.on === parentId && h.addParts[0].snap.stud === stud
    && JSON.stringify(h.addParts[0].at) === JSON.stringify(atA)
    && h.addParts[1].snap.on === h.addParts[0].id
    && JSON.stringify(h.addParts[1].at) === JSON.stringify(atB);
}

test('45J-01 rebuild recall: 1→2 new parent-child chain, 2→1 and 2→2 at new anchors are found within the unchanged 24-trial budget', async () => {
  // Independent builders: renamed instances, translated base plate (A) and a
  // rotated base plate (B/C). No bench scenario ids, truth hints or coordinates
  // are used by the solver; hints are ordinary locateStructure-shaped hints.
  const fixtureA = createBuilder({ catalog, meta: { name: 'transfer-a', front: '+z' } });
  fixtureA.add('3035', 1, { id: 'basePlate', at: [5, 0, 2], step: 1 });
  fixtureA.add('3004', 4, { id: 'suspect', on: 'basePlate', stud: 18, step: 2 });
  const modelA = fixtureA.model();
  strictClean(modelA);

  const fixtureB = createBuilder({ catalog, meta: { name: 'transfer-b', front: '+z' } });
  fixtureB.add('3035', 1, { id: 'basePlate', at: [0, 0, 0], rot: 90, step: 1 });
  fixtureB.add('3005', 4, { id: 'brickA', on: 'basePlate', stud: 12, step: 2 });
  fixtureB.add('3005', 4, { id: 'brickB', on: 'basePlate', stud: 13, step: 2 });
  const modelB = fixtureB.model();
  strictClean(modelB);

  const reviewA = await freshReview(modelA);
  const reviewB = await freshReview(modelB);

  // ---- A: one 1x2 brick replaced by two 1x1 bricks (second = new parent-child chain) ----
  const hintsA = {
    anchors: [{ parentId: 'suspect', stud: 0, support: 3 }, { parentId: 'basePlate', stud: 18, support: 2 }],
    removeIds: ['suspect'],
    groups: [['suspect']],
  };
  const resA = solveStructure(modelA, catalog, {
    review: reviewA, hints: hintsA, mode: 'rebuild', partNumbers: ['3004', '3005'],
  }); // default maxTrials must stay 24
  assert.equal(resA.ok, true);
  assertCommonShape(resA);
  assert.equal(resA.stats.trials.budget, 24, 'default trial budget stays 24');
  assert.equal(resA.stats.trials.evaluated, 24);
  assert.equal(resA.stats.enumeration.kept, 96);
  assert.equal(resA.stats.truncated, true, 'honest truncation is kept (cap 96 / budget 24)');
  assert.ok(resA.stats.reasons.includes('enumeration-cap'));
  assert.ok(resA.stats.reasons.includes('trial-budget-exhausted'));
  const hitA = resA.hypotheses.find((h) => chain3005At(h, 'suspect', 'basePlate', 18, [9, 1, 4], [9, 4, 4]));
  assert.ok(hitA, '1→2 chain on the freed in-place stud (3005 + 3005 on top) must be evaluated');
  assertHypothesisShape(hitA);
  verifyReplay(modelA, hitA);
  // stratified trial selection: both designs and all three rebuild shapes get turns
  const shapesA = new Set(resA.hypotheses.map(rebuildShapeOf));
  assert.deepEqual([...shapesA].sort(), ['rebuild:1->1:single', 'rebuild:1->2:chain', 'rebuild:1->2:sibling']);
  const designsA = new Set(resA.hypotheses.map((h) => [...new Set(h.addParts.map((a) => a.part))].sort().join('+')));
  assert.ok(designsA.has('3004') && designsA.has('3005'), `both designs must be tried, got ${[...designsA]}`);
  const sitesA = new Set(resA.hypotheses.map((h) => `${h.addParts[0].snap.on}#${h.addParts[0].snap.stud}`));
  assert.ok(sitesA.size >= 4, `distinct sites must get turns, got ${sitesA.size}`);

  // ---- B: two adjacent 1x1 bricks replaced by one 1x1 brick at a NEW anchor site ----
  const hintsB = {
    anchors: [
      { parentId: 'basePlate', stud: 13, support: 3 }, { parentId: 'basePlate', stud: 12, support: 2 },
      { parentId: 'basePlate', stud: 28, support: 2 }, { parentId: 'basePlate', stud: 29, support: 1 },
    ],
    removeIds: ['brickB', 'brickA'],
    groups: [['brickA', 'brickB'], ['brickB'], ['brickA']],
  };
  const resB = solveStructure(modelB, catalog, {
    review: reviewB, hints: hintsB, mode: 'rebuild', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(resB.ok, true);
  assertCommonShape(resB);
  assert.equal(resB.stats.trials.evaluated, 24);
  assert.equal(resB.stats.truncated, true);
  const hitB = resB.hypotheses.find((h) => h.kind === 'rebuild'
    && h.removeIds.length === 2 && h.removeIds.slice().sort().join() === 'brickA,brickB'
    && h.addParts.length === 1 && h.addParts[0].part === '3005'
    && h.addParts[0].snap.on === 'basePlate' && h.addParts[0].snap.stud === 28
    && JSON.stringify(h.addParts[0].at) === JSON.stringify([0, 1, 0]));
  assert.ok(hitB, '2→1 rebuild at the new anchor stud must be evaluated');
  assertHypothesisShape(hitB);
  verifyReplay(modelB, hitB);
  // joint adjacent group + single groups, and all rebuild shapes, are represented
  const groupsB = new Set(resB.hypotheses.map((h) => h.removeIds.slice().sort().join('+')));
  assert.ok(groupsB.has('brickA+brickB') && groupsB.has('brickA') && groupsB.has('brickB'));
  const shapesB = new Set(resB.hypotheses.map(rebuildShapeOf));
  assert.ok(shapesB.has('rebuild:2->1:single') && shapesB.has('rebuild:2->2:sibling')
    && shapesB.has('rebuild:2->2:chain') && shapesB.has('rebuild:1->2:chain')
    && shapesB.has('rebuild:1->2:sibling') && shapesB.has('rebuild:1->1:single'));
  const sitesB = new Set(resB.hypotheses.map((h) => `${h.addParts[0].snap.on}#${h.addParts[0].snap.stud}`));
  assert.deepEqual([...sitesB].sort(), ['basePlate#12', 'basePlate#13', 'basePlate#28', 'basePlate#29']);

  // ---- C: two adjacent 1x1 bricks replaced by two 1x1 bricks at two NEW anchors (sibling) ----
  const hintsC = {
    anchors: [
      { parentId: 'basePlate', stud: 28, support: 3 }, { parentId: 'basePlate', stud: 29, support: 3 },
      { parentId: 'basePlate', stud: 12, support: 3 }, { parentId: 'basePlate', stud: 13, support: 3 },
    ],
    removeIds: ['brickB', 'brickA'],
    groups: [['brickA', 'brickB'], ['brickB'], ['brickA']],
  };
  const resC = solveStructure(modelB, catalog, {
    review: reviewB, hints: hintsC, mode: 'rebuild', partNumbers: ['3005'], maxTrials: 24,
  });
  assert.equal(resC.ok, true);
  assertCommonShape(resC);
  assert.equal(resC.stats.trials.evaluated, 24);
  assert.equal(resC.stats.truncated, true);
  const hitC = resC.hypotheses.find((h) => h.kind === 'rebuild'
    && h.removeIds.length === 2 && h.removeIds.slice().sort().join() === 'brickA,brickB'
    && h.addParts.length === 2
    && h.addParts.every((a) => a.part === '3005' && a.snap.on === 'basePlate')
    && h.addParts[0].snap.stud === 28 && h.addParts[1].snap.stud === 29
    && JSON.stringify(h.addParts[0].at) === JSON.stringify([0, 1, 0])
    && JSON.stringify(h.addParts[1].at) === JSON.stringify([1, 1, 0]));
  assert.ok(hitC, '2→2 sibling rebuild on the two new anchor studs must be evaluated');
  assertHypothesisShape(hitC);
  verifyReplay(modelB, hitC);
  const shapesC = new Set(resC.hypotheses.map(rebuildShapeOf));
  assert.ok(shapesC.has('rebuild:2->2:sibling') && shapesC.has('rebuild:2->1:single')
    && shapesC.has('rebuild:1->2:chain') && shapesC.has('rebuild:1->2:sibling')
    && shapesC.has('rebuild:1->1:single'));
  for (const h of [hitA, hitB, hitC]) {
    // colour is only an estimate; added parts never claim confirmation or locks
    for (const a of h.addParts) {
      assert.ok(Number.isInteger(a.color));
      assert.ok(!Object.hasOwn(a, 'status') && !Object.hasOwn(a, 'locked') && !Object.hasOwn(a, 'protected'));
    }
  }
});

// ── 45J-02 the stratified trial selection is deterministic and bounded ──

test('45J-02 stratified trial selection stays deterministic, bounded and does not relax validation', async () => {
  const fixture = createBuilder({ catalog, meta: { name: 'transfer-det', front: '+z' } });
  fixture.add('3035', 1, { id: 'basePlate', at: [5, 0, 2], step: 1 });
  fixture.add('3004', 4, { id: 'suspect', on: 'basePlate', stud: 18, step: 2 });
  const model = fixture.model();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'suspect', stud: 0, support: 3 }, { parentId: 'basePlate', stud: 18, support: 2 }],
    removeIds: ['suspect'],
    groups: [['suspect']],
  };
  const opts = {
    review, hints, mode: 'rebuild', partNumbers: ['3004', '3005'], maxTrials: 24,
  };
  const before = JSON.stringify([model, hints]);
  const first = solveStructure(model, catalog, opts);
  const second = solveStructure(model, catalog, opts);
  assert.deepEqual(clone(second), clone(first), 'stratified selection must be byte-reproducible');
  assert.equal(JSON.stringify([model, hints]), before, 'inputs unchanged');
  assert.equal(first.ok, true);
  assert.equal(first.stats.trials.evaluated, 24, 'budget stays exactly maxTrials');
  assert.equal(first.stats.trials.budget, 24);
  assert.ok(first.stats.trials.remaining > 0 && first.stats.trials.truncated === true,
    'un-selected candidates remain honestly truncated');
  assert.equal(first.applied, 0);
  assert.equal(first.identityAccepted, false);
  for (const h of first.hypotheses) {
    assertHypothesisShape(h);
    verifyReplay(model, h);
  }
});
