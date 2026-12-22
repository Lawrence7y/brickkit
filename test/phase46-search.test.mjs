// Phase 46 A: extended physical structure search.
// Deterministic tests for the selective `extended:true` solver path:
//   - evidence-selected catalogue design domain (real recall outside the old 24)
//   - hard explicit domain boundary & provably exhaustive small explicit domains
//   - budget 0 / small budgets / truncation disclosure
//   - locks, collisions, pair-scope & truncation honesty
//   - rebuild recall, physical dedupe, no-op prefilter, mode/group/rotation quota
//   - independent strict replay + deterministic repeats + input immutability
// The default (non-extended) solver path is exercised and must stay unchanged.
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
import { collectHypothesisLocks } from '../src/core/repair/part-hypotheses-candidates.js';
import {
  AUTO_PART_FAMILY,
  replayStructureHypothesis,
  solveStructure,
} from '../src/core/repair/structure-search.js';
import {
  createConnGraph,
  physicalMultisetSignature,
} from '../src/core/repair/structure-search-evaluate.js';
import { describeCatalogDef } from '../src/core/repair/structure-search-extended-domain.js';
import { STRUCTURE_SEARCH_LIMITS } from '../src/core/repair/structure-search-candidates.js';
import {
  summarizeSolverStats,
  validateStageEnvelope,
} from '../src/core/repair/review-structure.js';

const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};
const CATALOG_HASH = sha256(JSON.stringify(catalog));
const CATALOG_PART_COUNT = Object.keys(catalog.parts).length;
const ADDED_PART_KEYS = ['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'snap', 'step'];
const FORBIDDEN_KEYS = [
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot',
  'context', 'contexts', 'frame', 'frames', 'registration', 'tmp', 'temp',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs',
];

// ── fixtures (all built with the real builder and strict-validated) ──

function deckWithLeftBrick() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-3795-base', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 }); // 8x4 plate, right 6x4 region free
  b.add('3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 }); // occupies x0-1, z0-1
  return b.model();
}

function truthWith3795() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-3795-truth', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3003', 5, { id: 'left', on: 'deck', stud: 0, step: 2 });
  b.add('3795', 1, { id: 't0', on: 'deck', stud: 20, step: 2 }); // Plate 2 x 6 (outside legacy 24)
  return b.model();
}

function baseModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-base', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3005', 4, { id: 'x0', on: 'deck', stud: 0, step: 2 });
  b.add('3005', 4, { id: 'x1', on: 'deck', stud: 1, step: 2 });
  b.add('3005', 4, { id: 'x2', on: 'deck', stud: 2, step: 2 });
  b.add('3004', 1, { id: 's1', on: 'deck', stud: 8, step: 2 });
  return b.model();
}

function smallRebuildModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-small-rebuild', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  b.add('3004', 1, { id: 's1', on: 'deck', stud: 8, step: 2 });
  return b.model();
}

function emptyDeckModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-empty-deck', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  return b.model();
}

function crowdedDeckModel() {
  const b = createBuilder({ catalog, meta: { name: 'phase46-crowded-deck', front: '+z' } });
  b.add('3035', 1, { id: 'deck', at: [0, 0, 0], step: 1 });
  // 28 of 32 studs occupied by 1x1 bricks; only studs 16, 17, 20, 21 are free
  for (let st = 0; st < 32; st += 1) {
    if ([16, 17, 20, 21].includes(st)) continue;
    b.add('3005', 4, { id: `b${st}`, on: 'deck', stud: st, step: 2 });
  }
  return b.model();
}

function strictCheck(model) {
  const report = validate(clone(model), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `fixture not strict-valid: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
}

async function freshReview(model) {
  const rev = await runPartReview(model, { photos: [] }, { dir: '.', catalog, maxTrials: 0 });
  assert.equal(rev.ok, true, `fresh review failed: ${JSON.stringify(rev.errors)}`);
  assert.deepEqual(rev.errors, []);
  return rev;
}

// ── shared assertions ──

function assertSensitiveHygiene(result) {
  const walkKeys = (value, depth = 0) => {
    if (depth > 14 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walkKeys(item, depth + 1); return; }
    for (const [key, item] of Object.entries(value)) {
      assert.ok(!FORBIDDEN_KEYS.includes(key), `forbidden sensitive field in result: ${key}`);
      walkKeys(item, depth + 1);
    }
  };
  walkKeys(result);
  const text = JSON.stringify(result);
  assert.ok(!text.includes('D:'), 'no absolute drive paths in result');
  assert.ok(!text.includes('/d/'), 'no absolute paths in result');
  assert.ok(!text.includes('catalog/parts'), 'no file paths in result');
  assert.ok(!/"(timestamp|startedAt|finishedAt|durationMs)"/.test(text), 'no timestamps in result');
}

function assertAddedPartShape(a) {
  assert.ok(Object.keys(a).every((k) => ADDED_PART_KEYS.includes(k)), `forbidden added key: ${Object.keys(a)}`);
  assert.ok(!Object.hasOwn(a, 'status'));
  assert.ok(!Object.hasOwn(a, 'locked'));
  assert.ok(!Object.hasOwn(a, 'protected'));
  assert.ok(!Object.hasOwn(a, 'confirmedBy'));
  assert.ok(Number.isInteger(a.color) && a.color >= 0);
  assert.ok(Number.isInteger(a.step) && a.step >= 1);
}

function assertHypothesisShape(h) {
  assert.match(h.id, /^S\d{2,}$/);
  assert.ok(['add', 'remove', 'rebuild'].includes(h.kind));
  assert.ok(Array.isArray(h.removeIds));
  assert.ok(Array.isArray(h.addParts));
  assert.ok(h.removeIds.length <= 2);
  assert.ok(h.addParts.length <= 2);
  assert.ok(h.removeIds.length + h.addParts.length > 0);
  assert.equal(new Set(h.removeIds).size, h.removeIds.length);
  const addIds = new Set();
  for (const a of h.addParts) {
    assertAddedPartShape(a);
    assert.ok(!addIds.has(a.id), 'added ids unique');
    addIds.add(a.id);
    assert.ok(!h.removeIds.includes(a.id), 'removed id not reused');
  }
  const text = JSON.stringify(h);
  assert.ok(!/"status":"confirmed"/.test(text));
  assert.ok(!/confirmedBy/.test(text));
}

function assertCommonShape(result, { maxTrials = 24 } = {}) {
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
  assertSensitiveHygiene(result);
  // Keep review-structure's summary loss at zero (32 top-level stats keys,
  // 16 direct fields per nested summary object).
  assert.ok(Object.keys(result.stats).length <= 32, 'stats top-level key budget');
  for (const [key, value] of Object.entries(result.stats)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      assert.ok(Object.keys(value).length <= 16, `stats.${key} has >16 direct keys`);
    }
  }
  const stats = result.stats;
  assert.ok(Number.isInteger(stats.evaluated) && stats.evaluated >= 0);
  if (stats.trials && typeof stats.trials === 'object') {
    const t = stats.trials;
    for (const key of ['budget', 'evaluated', 'feasible', 'rejected', 'remaining']) {
      assert.ok(Number.isInteger(t[key]) && t[key] >= 0, `trials.${key} int`);
    }
    if (result.ok) {
      assert.equal(t.budget, maxTrials);
      assert.ok(t.evaluated <= maxTrials, 'evaluated within budget');
      assert.equal(stats.evaluated, t.evaluated);
      assert.equal(t.feasible, result.hypotheses.length);
      assert.equal(t.evaluated, t.feasible + t.rejected);
      if (stats.enumeration && Number.isInteger(stats.enumeration.kept)) {
        assert.equal(t.remaining, Math.max(0, stats.enumeration.kept - t.evaluated));
      }
      assert.equal(t.truncated, t.remaining > 0);
    }
  }
  if (stats.domain && typeof stats.domain === 'object') {
    const d = stats.domain;
    assert.ok(Array.isArray(d.partNumbers));
    assert.equal(d.count, d.partNumbers.length);
    assert.ok(Number.isInteger(d.omittedByScope) && d.omittedByScope >= 0);
    assert.ok(Number.isInteger(d.omittedByCap) && d.omittedByCap >= 0);
    assert.equal(typeof d.exhaustive, 'boolean');
    assert.equal(typeof d.used, 'boolean');
    if (d.used === false) {
      assert.equal(d.omittedByScope, 0);
      assert.equal(d.omittedByCap, 0);
      for (const [key, value] of Object.entries(d)) {
        if (/^omittedBy/.test(key) && Number.isInteger(value)) assert.equal(value, 0, `unused domain ${key}`);
      }
    }
    if (d.source === 'auto' && d.used === true) {
      assert.equal(d.exhaustive, false, 'automatic domain is never claimed exhaustive');
      assert.equal(d.omittedByScope, d.catalogPartCount - d.count);
      if (Number.isInteger(d.omittedByRank)) {
        const sum = (d.omittedByUnsupported || 0) + (d.omittedBySize || 0)
          + (d.omittedByInterface || 0) + (d.omittedByRank || 0) + (d.omittedByCap || 0);
        assert.equal(sum, d.omittedByScope, 'extended auto-domain omission buckets must sum exactly');
      }
    }
  }
  result.hypotheses.forEach((h, i) => {
    assertHypothesisShape(h);
    assert.equal(h.id, `S${String(i + 1).padStart(2, '0')}`, 'hypothesis ids contiguous');
  });
}

function assertExtendedShape(result, opts = {}) {
  assertCommonShape(result, opts);
  const ext = result.stats.extended;
  assert.ok(ext && typeof ext === 'object', 'stats.extended present');
  assert.equal(ext.enabled, true);
  assert.equal(ext.version, 1);
  assert.ok(Number.isInteger(ext.registeredContexts) && ext.registeredContexts >= 0);
  assert.ok(Number.isInteger(ext.domainCount) && ext.domainCount >= 0);
  assert.equal(typeof ext.domainExhaustive, 'boolean');
  assert.equal(ext.domainCount, result.stats.domain ? result.stats.domain.count : 0);
  assert.equal(ext.domainExhaustive, result.stats.domain ? result.stats.domain.exhaustive : false);
  if (result.ok) {
    assert.ok(ext.domain && typeof ext.domain === 'object');
    assert.ok(ext.enumeration && typeof ext.enumeration === 'object');
    assert.ok(ext.trials && typeof ext.trials === 'object');
    assert.ok(ext.metrics && typeof ext.metrics === 'object');
  }
  assert.ok(ext.scope && typeof ext.scope === 'object');
  assert.ok(Object.keys(ext).length <= 16, 'stats.extended direct keys <=16');
  const en = result.stats.enumeration;
  if (result.ok && en && en.capOmission) {
    const co = en.capOmission;
    assert.equal(typeof co.capReached, 'boolean');
    assert.equal(typeof co.confirmedOmitted, 'boolean');
    assert.equal(typeof co.unknown, 'boolean');
    assert.ok(Number.isInteger(co.omittedLowerBound) && co.omittedLowerBound >= 0);
    assert.ok(Number.isInteger(co.confirmationProbes) && co.confirmationProbes >= 0);
    assert.equal(typeof co.confirmationExhausted, 'boolean');
    assert.ok(en.kept <= en.cap, 'kept must never exceed the enumeration cap');
    assert.equal(co.capReached, en.kept >= en.cap, 'capReached must mirror kept >= cap');
    assert.equal(co.confirmedOmitted, co.omittedLowerBound > 0, 'confirmed lower bound is validated, never a probe count');
    assert.ok(!(co.confirmedOmitted && co.unknown), 'an unconfirmed omission cannot also claim a proven omission');
    assert.ok(!(co.confirmedOmitted && co.confirmationExhausted), 'confirmed omission excludes exhaustion');
    const prefSum = Object.values(en.prefiltered || {})
      .reduce((sum, value) => sum + (Number.isInteger(value) ? value : 0), 0);
    assert.ok(Number.isInteger(en.attemptRejects) && en.attemptRejects >= 0, 'attempt-level prefilter rejects are counted');
    assert.ok(Number.isInteger(en.siteRejects) && en.siteRejects >= 0, 'site-level prefilter rejects are counted separately');
    assert.equal(en.attemptRejects + en.siteRejects, prefSum,
      'prefiltered counters = attempt-level rejects + site-level rejects');
    assert.equal(en.generated, en.kept + en.attemptRejects + en.deduped + (co.confirmedOmitted ? co.omittedLowerBound : 0),
      'enumeration accounting must be conserved (kept + attemptRejects + deduped + confirmed extra = generated)');
    const probeBudgetHit = result.stats.reasons.includes('enumeration-probe-budget');
    assert.equal(en.probes, en.generated + (probeBudgetHit ? 1 : 0),
      'probe accounting must be conserved (probes = generated + optional over-budget probe)');
    if (co.confirmedOmitted || co.unknown) {
      assert.equal(en.truncated, true, 'cap omission (confirmed or unknown) must be flagged as truncation');
    }
  }
}

// ── independent replay ──

function verifyReplay(baseModel, hypothesis, { expectNoNewWarnings = true } = {}) {
  const baseReport = validate(clone(baseModel), catalog, STRICT_OPTS);
  assert.equal(baseReport.ok, true);
  const baseGraph = createConnGraph(baseModel.parts, catalog);
  const removed = new Set(hypothesis.removeIds);

  // shared replay definition: clone -> delete removeIds -> append addParts -> recompute
  const replayed = replayStructureHypothesis(baseModel, hypothesis, catalog);
  const report = validate(clone(replayed), catalog, STRICT_OPTS);
  assert.equal(report.ok, true, `independent replay invalid: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  if (expectNoNewWarnings) assert.deepEqual(extras(report.warnings, baseReport.warnings), []);

  // untouched instances stay byte-identical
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

  const reGraph = createConnGraph(replayed.parts, catalog);
  for (const a of hypothesis.addParts) {
    const rp = replayedById.get(a.id);
    assert.ok(rp, `added ${a.id} missing after replay`);
    assert.equal(rp.part, a.part);
    assert.deepEqual(rp.at, a.at);
    assert.equal(rp.rot ?? 0, a.rot ?? 0);
    assert.equal(rp.up || '+y', a.up || '+y');
    assert.deepEqual(rp.snap, a.snap);
    assert.ok(reGraph.pairsOf(a.id, a.snap.on).length > 0, `added ${a.id} not really connected to ${a.snap.on}`);
    const aDef = catalog.parts[a.part];
    const pDef = catalog.parts[replayedById.get(a.snap.on).part];
    assert.ok(partsConnected(replayedById.get(a.snap.on), pDef, rp, aDef));
    assert.ok(partBoxes(rp, aDef).length > 0);
    // real production recompute left the added part's placed geometry at a fixed point
    assert.deepEqual(replayedById.get(a.id), rp);
  }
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
  assert.notEqual(
    physicalMultisetSignature(replayed.parts, reGraph),
    physicalMultisetSignature(baseModel.parts, baseGraph),
    'candidate is physically identical to baseline',
  );
  return replayed;
}

/* ───────────────────────── tests ───────────────────────── */

// 46A-01 opt-in gating & default-path compatibility
test('46A-01 extended is opt-in only; default path output is unchanged and new options fail closed', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] };
  const baseOpts = { review, hints, mode: 'add', partNumbers: ['3004'], maxTrials: 6 };

  const legacy = solveStructure(model, catalog, baseOpts);
  const legacyExplicitFalse = solveStructure(model, catalog, { ...baseOpts, extended: false });
  assert.equal(legacy.ok, true);
  assert.equal(legacyExplicitFalse.ok, true);
  assert.deepEqual(clone(legacyExplicitFalse), clone(legacy), 'extended:false must be byte-identical to default');
  assert.equal(Object.hasOwn(legacy.stats, 'extended'), false, 'default result has no extended stats');
  assert.equal(legacy.stats.domain.source, 'explicit');
  assert.equal(legacy.stats.domain.family, null);
  assertCommonShape(legacy, { maxTrials: 6 });

  // invalid extended flag / contexts outside extended fail closed with common shape
  for (const [opts, code] of [
    [{ ...baseOpts, extended: 'yes' }, 'invalid-extended'],
    [{ ...baseOpts, extended: 1 }, 'invalid-extended'],
    [{ ...baseOpts, contexts: [] }, 'contexts-require-extended'],
  ]) {
    const res = solveStructure(model, catalog, opts);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === code), `expected ${code}, got ${JSON.stringify(res.errors)}`);
    assert.deepEqual(res.hypotheses, []);
    assertCommonShape(res, { maxTrials: 6 });
  }
  for (const badContexts of ['x', [{}], [{ frame: {} }], [5]]) {
    const res = solveStructure(model, catalog, { ...baseOpts, extended: true, contexts: badContexts });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === 'invalid-contexts'));
    assert.deepEqual(res.hypotheses, []);
    assertExtendedShape(res, { maxTrials: 6 });
  }

  // valid extended with registered-context count disclosed (contents never echoed)
  const contexts = [{ frame: {}, registration: {} }, { frame: {}, registration: {} }];
  const before = JSON.stringify([model, review, hints, contexts]);
  const ext = solveStructure(model, catalog, { ...baseOpts, extended: true, contexts });
  assert.equal(ext.ok, true);
  assertExtendedShape(ext, { maxTrials: 6 });
  assert.equal(ext.stats.extended.registeredContexts, 2);
  assert.equal(JSON.stringify([model, review, hints, contexts]), before, 'inputs/contexts immutable');
  assert.equal(sha256(JSON.stringify(catalog)), CATALOG_HASH);

  // active field constraints can never be verified for structural add/remove → fail closed
  const digest = 'a'.repeat(64);
  const activeFieldConstraints = {
    format: 'brickkit-field-constraints/1',
    modelSha256: digest,
    entries: [{
      partId: 's1', authority: 'user-confirmed',
      confirmed: ['color', 'connection', 'mechanism'], search: ['identity'],
    }],
  };
  const fc = solveStructure(model, catalog, {
    ...baseOpts, extended: true, modelSha256: digest, fieldConstraints: activeFieldConstraints,
  });
  assert.equal(fc.ok, false);
  assert.ok(fc.errors.some((e) => e.code === 'field-constraints-unsupported'));
  assert.deepEqual(fc.hypotheses, []);
  assertExtendedShape(fc, { maxTrials: 6 });
});

// 46A-02 automatic extended domain recalls a real design outside the old 24
test('46A-02 extended auto domain recalls a real 2x6 plate (3795) outside the legacy 24, with truthful bounded disclosure', async () => {
  const model = deckWithLeftBrick();
  strictCheck(model);
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };

  // legacy: automatic domain is the fixed 24-member family → 3795 is never a design
  const legacy = solveStructure(model, catalog, { review, hints, mode: 'add', maxTrials: 24 });
  assert.equal(legacy.ok, true);
  assertCommonShape(legacy, { maxTrials: 24 });
  assert.equal(legacy.stats.domain.source, 'auto');
  assert.equal(legacy.stats.domain.count, AUTO_PART_FAMILY.length);
  assert.equal(legacy.stats.domain.partNumbers.includes('3795'), false);
  assert.equal(legacy.hypotheses.some((h) => h.addParts.some((a) => a.part === '3795')), false);

  // extended: evidence-selected catalogue domain includes 3795 (no part-number hint)
  const contexts = [{ frame: {}, registration: {} }];
  const before = JSON.stringify([model, review, hints, contexts]);
  const ext = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 24, extended: true, contexts,
  });
  assert.equal(ext.ok, true);
  assertExtendedShape(ext, { maxTrials: 24 });
  assert.equal(ext.stats.domain.source, 'auto');
  assert.equal(ext.stats.domain.used, true);
  assert.equal(ext.stats.domain.exhaustive, false, 'automatic domain never claims exhaustiveness');
  assert.ok(ext.stats.domain.count > AUTO_PART_FAMILY.length, 'extended domain is not just the old 24');
  assert.ok(ext.stats.domain.count <= 48);
  assert.equal(ext.stats.domain.catalogPartCount, CATALOG_PART_COUNT);
  assert.equal(ext.stats.domain.omittedByScope, CATALOG_PART_COUNT - ext.stats.domain.count);
  assert.ok(ext.stats.domain.supportedGeometryCount > ext.stats.domain.count);
  assert.ok(ext.stats.domain.omittedByUnsupported > 0);
  assert.ok(ext.stats.domain.omittedByRank > 0);
  assert.equal(
    ext.stats.domain.omittedByUnsupported + ext.stats.domain.omittedBySize
      + ext.stats.domain.omittedByInterface + ext.stats.domain.omittedByRank,
    ext.stats.domain.omittedByScope,
    'every omitted catalogue part is accounted for in exactly one bucket',
  );
  assert.equal(ext.stats.extended.domain.explicit, false);
  assert.ok(ext.stats.extended.domain.outsideLegacyFamily > 0, 'domain covers real designs outside the legacy family');
  assert.equal(ext.stats.domain.partNumbers.includes('3795'), true);
  assert.equal(ext.stats.domain.partNumbers.includes('3004'), true);
  // representative sizes/shapes: every selected design comes from its own kind×footprint bucket
  assert.ok(ext.stats.extended.domain.buckets > ext.stats.extended.domain.bucketsUsed);
  assert.ok(ext.stats.extended.domain.bucketsUsed >= 48);
  for (const design of ['3004', '3024', '3022', '3032', '3795']) {
    assert.ok(ext.stats.domain.partNumbers.includes(design), `expected representative design ${design}`);
  }
  assert.equal(ext.stats.extended.registeredContexts, 1);
  assert.equal(ext.stats.reasons.includes('auto-domain-bounded'), true);
  assert.equal(ext.stats.truncated, true, 'non-exhaustive automatic domain is honestly truncated');

  // truth hypothesis really enters the feasible candidate set
  const truth = ext.hypotheses.find((h) => h.kind === 'add'
    && h.addParts.length === 1 && h.addParts[0].part === '3795');
  assert.ok(truth, '3795 must be recalled in feasible hypotheses');
  assertAddedPartShape(truth.addParts[0]);
  // expected pose comes from the real builder fixture (independent truth model)
  const truthModel = truthWith3795();
  strictCheck(truthModel);
  const expectedPart = truthModel.parts.find((p) => p.id === 't0');
  assert.equal(truth.addParts[0].part, expectedPart.part);
  assert.deepEqual(truth.addParts[0].at, expectedPart.at);
  assert.equal(truth.addParts[0].rot ?? 0, expectedPart.rot ?? 0);
  assert.equal(truth.addParts[0].up || '+y', expectedPart.up || '+y');
  assert.deepEqual(truth.addParts[0].snap, expectedPart.snap);
  const replayedTruth = verifyReplay(model, truth);
  const truthReplayed = replayStructureHypothesis(model, {
    removeIds: [], addParts: [clone(expectedPart)],
  }, catalog);
  assert.equal(
    physicalMultisetSignature(replayedTruth.parts, createConnGraph(replayedTruth.parts, catalog)),
    physicalMultisetSignature(truthReplayed.parts, createConnGraph(truthReplayed.parts, catalog)),
    'independent replay is physically identical to the truth design',
  );

  // deterministic repeat & input immutability
  const extSecond = solveStructure(model, catalog, {
    review, hints, mode: 'add', maxTrials: 24, extended: true, contexts,
  });
  assert.deepEqual(clone(extSecond), clone(ext), 'extended auto search must be byte-reproducible');
  assert.equal(JSON.stringify([model, review, hints, contexts]), before);
  assert.equal(sha256(JSON.stringify(catalog)), CATALOG_HASH);
});

// 46A-03 explicit domain hard boundary & provably exhaustive small explicit domains
test('46A-03 explicit partNumbers stays a hard boundary; small explicit domains are exhaustive without fake truncation', async () => {
  const model = deckWithLeftBrick();
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };

  // explicit ['3004']: 3795 must never appear; every candidate is 3004 only
  const explicit = solveStructure(model, catalog, {
    review, hints, mode: 'add', partNumbers: ['3004'], maxTrials: 24, maxCandidates: 120, extended: true,
  });
  assert.equal(explicit.ok, true);
  assertExtendedShape(explicit, { maxTrials: 24 });
  assert.equal(explicit.stats.domain.source, 'explicit');
  assert.deepEqual(explicit.stats.domain.partNumbers, ['3004']);
  assert.equal(explicit.stats.domain.count, 1);
  assert.equal(explicit.stats.domain.exhaustive, true);
  assert.equal(explicit.stats.domain.omittedByScope, 0);
  assert.equal(explicit.stats.domain.omittedByCap, 0);
  assert.equal(explicit.stats.domain.omittedByUnknown, 0);
  assert.equal(explicit.stats.domain.omittedByUnsupported, 0);
  assert.equal(explicit.stats.domain.omittedByDropped, 0);
  assert.equal(explicit.stats.truncated, false, 'small explicit domain with enough budget is exhaustive');
  assert.deepEqual(explicit.stats.reasons, []);
  assert.equal(explicit.stats.enumeration.truncated, false);
  assert.equal(explicit.stats.enumeration.pose.truncated, false);
  assert.equal(explicit.stats.trials.remaining, 0);
  assert.equal(explicit.stats.trials.evaluated, explicit.stats.trials.feasible);
  assert.equal(explicit.stats.trials.feasible, explicit.hypotheses.length);
  assert.ok(explicit.hypotheses.length > 0);
  for (const h of explicit.hypotheses) {
    assert.equal(h.kind, 'add');
    assert.equal(h.addParts[0].part, '3004', 'explicit domain is a hard boundary');
    verifyReplay(model, h);
  }
  assert.equal(explicit.stats.extended.domain.explicit, true);
  assert.equal(explicit.stats.extended.domain.skipped, false);
  assert.equal(explicit.stats.extended.domain.exhaustive, true);

  // explicit small rebuild domain is also provably exhaustive (pair scope below limit)
  const rebuildModel = smallRebuildModel();
  strictCheck(rebuildModel);
  const rebuildReview = await freshReview(rebuildModel);
  const rebuildExplicit = solveStructure(rebuildModel, catalog, {
    review: rebuildReview, mode: 'rebuild', partNumbers: ['3024'], maxTrials: 100, maxCandidates: 240,
    hints: { groups: [['s1']] }, extended: true,
  });
  assert.equal(rebuildExplicit.ok, true);
  assertExtendedShape(rebuildExplicit, { maxTrials: 100 });
  assert.equal(rebuildExplicit.stats.domain.source, 'explicit');
  assert.equal(rebuildExplicit.stats.domain.exhaustive, true);
  assert.equal(rebuildExplicit.stats.extended.enumeration.pairScope.omitted, 0);
  assert.equal(rebuildExplicit.stats.truncated, false, 'small explicit rebuild domain must not fake truncation');
  assert.deepEqual(rebuildExplicit.stats.reasons, []);
  assert.equal(rebuildExplicit.stats.trials.remaining, 0);
  assert.ok(rebuildExplicit.hypotheses.length > 0);
  for (const h of rebuildExplicit.hypotheses) {
    assert.equal(h.kind, 'rebuild');
    assert.ok(h.addParts.every((a) => a.part === '3024'));
    verifyReplay(rebuildModel, h);
  }

  // unknown / unsupported explicit part numbers are dropped and never leave exhaustive:true
  let unsupported = null;
  for (const id of Object.keys(catalog.parts)) {
    const desc = describeCatalogDef(catalog.parts[id]);
    if (desc && !desc.supported) { unsupported = id; break; }
  }
  assert.ok(unsupported, 'catalogue must contain a non-rigid part for this control');
  const dropped = solveStructure(model, catalog, {
    review, hints, mode: 'add', partNumbers: ['3004', 'no-such-part-xyz', unsupported],
    maxTrials: 24, maxCandidates: 120, extended: true,
  });
  assert.equal(dropped.ok, true);
  assertExtendedShape(dropped, { maxTrials: 24 });
  assert.deepEqual(dropped.stats.domain.partNumbers, ['3004']);
  assert.equal(dropped.stats.domain.exhaustive, false);
  assert.equal(dropped.stats.domain.omittedByUnknown, 1);
  assert.equal(dropped.stats.domain.omittedByUnsupported, 1);
  assert.equal(dropped.stats.domain.omittedByDropped, 2);
  assert.equal(dropped.stats.truncated, true);
  assert.ok(dropped.stats.reasons.includes('part-number-unknown'));
  assert.ok(dropped.stats.reasons.includes('part-number-unsupported'));
  assert.ok(dropped.blocked.some((b) => b.code === 'part-number-unknown'));
  assert.ok(dropped.blocked.some((b) => b.code === 'part-number-unsupported'));
  for (const h of dropped.hypotheses) {
    assert.equal(h.addParts[0].part, '3004');
    verifyReplay(model, h);
  }

  // clean explicit exhaustive add (3024 single placement per site) — no truncation at all
  const clean = emptyDeckModel();
  strictCheck(clean);
  const cleanReview = await freshReview(clean);
  const cleanAdd = solveStructure(clean, catalog, {
    review: cleanReview, mode: 'add', partNumbers: ['3024'], maxTrials: 30, maxCandidates: 240,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] }, extended: true,
  });
  assert.equal(cleanAdd.ok, true);
  assertExtendedShape(cleanAdd, { maxTrials: 30 });
  assert.equal(cleanAdd.stats.domain.exhaustive, true);
  assert.equal(cleanAdd.stats.truncated, false);
  assert.deepEqual(cleanAdd.stats.reasons, []);
  assert.equal(cleanAdd.stats.trials.evaluated, cleanAdd.stats.trials.feasible);
  assert.ok(cleanAdd.stats.trials.evaluated > 0);

  // default maxTrials stays 24 in extended mode
  const defaultBudget = solveStructure(clean, catalog, {
    review: cleanReview, mode: 'add', partNumbers: ['3024'],
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] }, extended: true,
  });
  assert.equal(defaultBudget.ok, true);
  assertExtendedShape(defaultBudget, { maxTrials: 24 });
  assert.equal(defaultBudget.stats.trials.budget, 24);
});

// 46A-04 budget 0 and small trial budget are honest and bounded
test('46A-04 extended zero budget and small budget disclose truncation without bypassing checks', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 2 }],
    removeIds: ['x2'],
    groups: [['s1']],
  };

  // auto domain, maxTrials=0: enumerate within cap, no trial, honest zero-budget truncation
  const zero = solveStructure(model, catalog, { review, hints, mode: 'auto', maxTrials: 0, extended: true });
  assert.equal(zero.ok, true);
  assertExtendedShape(zero, { maxTrials: 0 });
  assert.deepEqual(zero.hypotheses, []);
  assert.equal(zero.stats.evaluated, 0);
  assert.equal(zero.stats.trials.evaluated, 0);
  assert.equal(zero.stats.trials.budget, 0);
  assert.equal(zero.stats.trials.truncated, true);
  assert.ok(zero.stats.enumeration.kept > 0);
  assert.ok(zero.stats.enumeration.kept <= 16);
  assert.equal(zero.stats.trials.remaining, zero.stats.enumeration.kept);
  assert.equal(zero.stats.truncated, true);
  assert.ok(zero.stats.reasons.includes('trial-budget-zero'));
  assert.ok(zero.warnings.some((w) => w.code === 'trial-budget-zero'));
  assert.ok(zero.blocked.some((b) => b.code === 'trial-budget-zero'));
  assert.equal(zero.stats.extended.metrics.trialsEvaluated, 0);
  assert.equal(zero.stats.domain.used, true);
  assert.equal(zero.stats.domain.exhaustive, false);

  // explicit domain, maxTrials=0: domain itself is exhaustive but trial budget is still honestly zero
  const zeroExplicit = solveStructure(model, catalog, {
    review, hints, mode: 'add', partNumbers: ['3004'], maxTrials: 0, maxCandidates: 24, extended: true,
  });
  assert.equal(zeroExplicit.ok, true);
  assertExtendedShape(zeroExplicit, { maxTrials: 0 });
  assert.deepEqual(zeroExplicit.hypotheses, []);
  assert.equal(zeroExplicit.stats.domain.exhaustive, true);
  assert.equal(zeroExplicit.stats.trials.evaluated, 0);
  assert.ok(zeroExplicit.stats.trials.remaining > 0);
  assert.ok(zeroExplicit.stats.reasons.includes('trial-budget-zero'));
  assert.equal(zeroExplicit.stats.truncated, true, 'zero trial budget is still real truncation');

  // small budget: evaluates exactly maxTrials, counts remaining candidates, relaxes nothing
  const small = solveStructure(model, catalog, {
    review, hints, mode: 'auto', maxTrials: 2, maxCandidates: 48, extended: true,
  });
  assert.equal(small.ok, true);
  assertExtendedShape(small, { maxTrials: 2 });
  assert.equal(small.stats.trials.evaluated, 2);
  assert.equal(small.stats.trials.budget, 2);
  assert.ok(small.stats.trials.feasible <= 2);
  assert.equal(small.hypotheses.length, small.stats.trials.feasible);
  assert.equal(small.stats.trials.remaining, small.stats.enumeration.kept - 2);
  assert.ok(small.stats.trials.remaining > 0);
  assert.equal(small.stats.trials.truncated, true);
  assert.equal(small.stats.truncated, true);
  assert.ok(small.stats.reasons.includes('trial-budget-exhausted'));
  const blockedSmall = small.blocked.find((b) => b.code === 'candidate-trial-budget-exhausted');
  assert.ok(blockedSmall);
  assert.equal(blockedSmall.omitted, small.stats.trials.remaining);
  for (const h of small.hypotheses) verifyReplay(model, h);

  // small explicit budget: domain exhaustive, trial budget small → honest trial truncation
  const smallExplicit = solveStructure(model, catalog, {
    review, hints, mode: 'add', partNumbers: ['3004'], maxTrials: 2, maxCandidates: 120, extended: true,
  });
  assert.equal(smallExplicit.ok, true);
  assertExtendedShape(smallExplicit, { maxTrials: 2 });
  assert.equal(smallExplicit.stats.domain.exhaustive, true);
  assert.equal(smallExplicit.stats.trials.evaluated, 2);
  assert.ok(smallExplicit.stats.trials.remaining > 0);
  assert.ok(smallExplicit.stats.reasons.includes('trial-budget-exhausted'));
  assert.equal(smallExplicit.stats.truncated, true);
});

// 46A-05 locks, collisions and all truncation forms are strict & structurally disclosed
test('46A-05 extended never relaxes locks/collisions and discloses candidate, pose, pair and budget truncation', async () => {
  // locks: explicitly protected deck + manually locked x2
  const lockedModel = baseModel();
  lockedModel.protectedPartIds = ['deck'];
  lockedModel.parts.find((p) => p.id === 'x2').locked = true;
  const lockedReview = await freshReview(lockedModel);
  const lockInfo = collectHypothesisLocks(lockedModel, lockedReview, undefined);
  assert.equal(lockInfo.ok, true);

  const add = solveStructure(lockedModel, catalog, {
    review: lockedReview, mode: 'add', partNumbers: ['3004'], maxTrials: 10, maxCandidates: 60,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] }, extended: true,
  });
  assert.equal(add.ok, true);
  assertExtendedShape(add, { maxTrials: 10 });
  assert.ok(add.stats.enumeration.prefiltered.lockedParent > 0, 'locked sites must be counted in prefilter');
  assert.ok(add.hypotheses.length > 0);
  for (const h of add.hypotheses) {
    for (const a of h.addParts) assert.notEqual(a.snap.on, 'deck', 'must never clutch an explicitly protected parent');
    verifyReplay(lockedModel, h);
  }

  const remove = solveStructure(lockedModel, catalog, {
    review: lockedReview, mode: 'remove', maxTrials: 8, hints: { removeIds: ['x2'] }, extended: true,
  });
  assert.equal(remove.ok, true);
  assertExtendedShape(remove, { maxTrials: 8 });
  assert.deepEqual(remove.hypotheses, []);
  assert.ok(remove.blocked.some((b) => b.code === 'locked-target'));
  assert.equal(remove.stats.trials.evaluated, 0);
  assert.equal(remove.stats.domain.used, false);
  assert.equal(remove.stats.domain.omittedByScope, 0, 'unused auto domain must not claim omission');
  assert.equal(remove.stats.truncated, false, 'real lock protection is not a truncation');

  // user-confirmed observation fact locks a part for extended mode too
  const unlockedModel = baseModel();
  const unlockedReview = await freshReview(unlockedModel);
  const obsRemove = solveStructure(unlockedModel, catalog, {
    review: unlockedReview, mode: 'remove', maxTrials: 8, hints: { removeIds: ['x2'] }, extended: true,
    observations: { lockedFacts: [{ authority: 'user-confirmed', key: 'truth-x2', partIds: ['x2'] }] },
  });
  assert.equal(obsRemove.ok, true);
  assertExtendedShape(obsRemove, { maxTrials: 8 });
  assert.deepEqual(obsRemove.hypotheses, []);
  assert.ok(obsRemove.blocked.some((b) => b.code === 'locked-target'));

  // collisions: automatic extended add on a populated deck prefilter-rejects colliding placements
  const model = baseModel();
  const review = await freshReview(model);
  const autoAdd = solveStructure(model, catalog, {
    review, mode: 'add', maxTrials: 24, maxCandidates: 96,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 3 }] }, extended: true,
  });
  assert.equal(autoAdd.ok, true);
  assertExtendedShape(autoAdd, { maxTrials: 24 });
  assert.ok(autoAdd.stats.enumeration.prefiltered.collision > 0, 'collision prefilter must be exercised');
  assert.equal(
    autoAdd.stats.extended.enumeration.prefilter.collision,
    autoAdd.stats.enumeration.prefiltered.collision,
    'extended prefilter metrics mirror the honest enumeration counter',
  );
  assert.equal(autoAdd.stats.enumeration.truncated, true);
  assert.equal(autoAdd.stats.truncated, true);
  assert.ok(autoAdd.stats.reasons.includes('auto-domain-bounded'));
  assert.ok(autoAdd.stats.reasons.some((r) => (
    r === 'enumeration-cap' || r === 'trial-budget-exhausted' || r === 'pose-enumeration-truncated'
  )));
  assert.ok(autoAdd.blocked.some((b) => b.code === 'candidate-enumeration-truncated' || b.code === 'pose-enumeration-truncated'));
  const pose = autoAdd.stats.enumeration.pose;
  assert.equal(pose.truncated, true);
  assert.ok(pose.omittedDistinctLowerBound > 0, 'omitted distinct poses have a structural lower bound');
  assert.equal(autoAdd.stats.enumeration.scope.companionDesigns, 'evidence-ranked-pairs-per-design');
  for (const h of autoAdd.hypotheses) verifyReplay(model, h);

  // pair-scope truncation is disclosed for automatic rebuild across two groups
  const autoRebuild = solveStructure(model, catalog, {
    review, mode: 'rebuild', maxTrials: 24, maxCandidates: 96,
    hints: {
      anchors: [{ parentId: 'deck', stud: 5, support: 3 }],
      removeIds: ['x2'],
      groups: [['s1'], ['x0', 'x1']],
    },
    extended: true,
  });
  assert.equal(autoRebuild.ok, true);
  assertExtendedShape(autoRebuild, { maxTrials: 24 });
  const pairScope = autoRebuild.stats.extended.enumeration.pairScope;
  assert.ok(pairScope.considered > pairScope.kept);
  assert.ok(pairScope.kept <= pairScope.limit);
  assert.equal(pairScope.omitted, pairScope.considered - pairScope.kept);
  assert.ok(pairScope.omitted > 0);
  assert.ok(autoRebuild.stats.reasons.includes('extended-pair-scope-bounded'));
  const pairBlocked = autoRebuild.blocked.find((b) => b.code === 'extended-pair-scope-bounded');
  assert.ok(pairBlocked);
  assert.equal(pairBlocked.omitted, pairScope.omitted);
  assert.equal(autoRebuild.stats.truncated, true);
  // fairness: all rebuild modes and both groups get evaluated trials within the same 24 budget
  const coverage = autoRebuild.stats.extended.trials.evaluatedCoverage;
  assert.equal(Object.keys(coverage.modes).length, 6, 'all six rebuild modes get trial quota');
  assert.ok(Object.values(coverage.modes).every((n) => n >= 1));
  assert.ok(coverage.distinctGroups >= 2, 'both hint groups get trial quota');
  assert.ok(coverage.distinctRotations >= 1);
  for (const h of autoRebuild.hypotheses) verifyReplay(model, h);
});

// 46A-06 rebuild recall, fairness, dedupe, no-merge, rotation quota & efficiency vs legacy
test('46A-06 extended rebuild keeps recall, allocates mode/group/rotation quota and removes invalid attempts', async () => {
  const model = baseModel();
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 3 }, { parentId: 'x0', stud: 0, support: 1 }],
    removeIds: ['x2'],
    groups: [['s1'], ['x0', 'x1']],
  };
  const common = { review, hints, mode: 'rebuild', partNumbers: ['3005', '3004'], maxTrials: 24, maxCandidates: 96 };

  const legacy = solveStructure(model, catalog, common);
  const ext = solveStructure(model, catalog, { ...common, extended: true });
  assert.equal(legacy.ok, true);
  assert.equal(ext.ok, true);
  assertExtendedShape(ext, { maxTrials: 24 });
  assert.equal(legacy.stats.trials.evaluated, 24);
  assert.equal(ext.stats.trials.evaluated, 24, 'same input & trial cap → same budget respect');
  assert.equal(legacy.stats.trials.budget, 24);
  assert.equal(ext.stats.trials.budget, 24);
  const modeOf = (h) => {
    if (h.kind !== 'rebuild') return h.kind;
    const chain = h.addParts.length === 2 && h.addParts[1].snap.on === h.addParts[0].id;
    return `${h.removeIds.length}->${h.addParts.length}:${h.addParts.length <= 1 ? 'single' : (chain ? 'chain' : 'sibling')}`;
  };
  const extModes = new Set(ext.hypotheses.map(modeOf));
  for (const mode of ['1->1:single', '1->2:chain', '1->2:sibling', '2->1:single', '2->2:chain', '2->2:sibling']) {
    assert.ok(extModes.has(mode), `extended rebuild must recall mode ${mode}`);
  }
  const legacyModes = new Set(legacy.hypotheses.map(modeOf));
  assert.ok(legacyModes.has('1->2:chain'));
  const coverage = ext.stats.extended.trials.evaluatedCoverage;
  assert.equal(Object.keys(coverage.modes).length, 6);
  assert.ok(coverage.distinctGroups >= 2);
  assert.ok(coverage.distinctDesigns >= 2);
  assert.ok(ext.stats.extended.metrics.modesEvaluated === 6);
  assert.ok(ext.stats.extended.metrics.groupsEvaluated >= 2);
  assert.ok(ext.stats.extended.metrics.rotationsEvaluated >= 1);
  for (const h of ext.hypotheses) verifyReplay(model, h);
  // a chain and a sibling truth-shaped rebuild on the adjacent pair are independently replayed
  const chainHit = ext.hypotheses.find((h) => modeOf(h) === '1->2:chain');
  const siblingHit = ext.hypotheses.find((h) => modeOf(h) === '2->2:sibling');
  assert.ok(chainHit && siblingHit);
  verifyReplay(model, chainHit);
  verifyReplay(model, siblingHit);

  // efficiency: the provably no-op re-add is prefiltered instead of consuming a trial
  const small = smallRebuildModel();
  strictCheck(small);
  const smallReview = await freshReview(small);
  const effCommon = {
    review: smallReview, mode: 'rebuild', partNumbers: ['3004'], maxTrials: 4, maxCandidates: 96,
    hints: { groups: [['s1']] },
  };
  const effLegacy = solveStructure(small, catalog, effCommon);
  const effExt = solveStructure(small, catalog, { ...effCommon, extended: true });
  assert.equal(effLegacy.ok, true);
  assert.equal(effExt.ok, true);
  assertExtendedShape(effExt, { maxTrials: 4 });
  assert.equal(effLegacy.stats.trials.evaluated, 4);
  assert.equal(effExt.stats.trials.evaluated, 4);
  assert.ok((effLegacy.stats.trials.rejectedByCode['no-op-candidate'] || 0) >= 1,
    'legacy spends a strict trial on the physical no-op');
  assert.equal(effExt.stats.trials.rejectedByCode['no-op-candidate'] || 0, 0,
    'extended removes the provable no-op before the strict trial budget');
  assert.ok(effExt.stats.enumeration.prefiltered.noOp >= 1);
  assert.ok(effExt.stats.extended.metrics.noOpPrefiltered >= 1);
  assert.ok(effExt.stats.trials.feasible > effLegacy.stats.trials.feasible,
    'same 4-trial budget yields more feasible candidates after no-op prefilter');
  assert.equal(effExt.stats.truncated, true, 'trial budget still truncated honestly');
  assert.ok(effExt.stats.reasons.includes('trial-budget-exhausted'));

  // deterministic physical dedupe across two anchors (duplicate worlds collapsed)
  const dedupeModel = baseModel();
  const dedupeReview = await freshReview(dedupeModel);
  const dedupeOpts = {
    review: dedupeReview, mode: 'add', partNumbers: ['3024'], maxTrials: 20, maxCandidates: 120,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }, { parentId: 'deck', stud: 6, support: 2 }] },
    extended: true,
  };
  const dedupeA = solveStructure(dedupeModel, catalog, dedupeOpts);
  const dedupeB = solveStructure(dedupeModel, catalog, dedupeOpts);
  assert.equal(dedupeA.ok, true);
  assertExtendedShape(dedupeA, { maxTrials: 20 });
  assert.deepEqual(clone(dedupeB), clone(dedupeA));
  assert.ok(dedupeA.stats.enumeration.deduped > 0, 'physical duplicates must be collapsed');
  assert.ok(dedupeA.stats.enumeration.generated > dedupeA.stats.enumeration.kept);
  assert.equal(dedupeA.stats.extended.metrics.physicalDuplicatesRemoved, dedupeA.stats.enumeration.deduped);
  const worldKeys = new Set();
  for (const h of dedupeA.hypotheses) {
    const a = h.addParts[0];
    const k = `${a.part}|${a.at.join(',')}|${a.rot ?? 0}|${a.up || '+y'}`;
    assert.ok(!worldKeys.has(k), 'duplicate physical hypothesis in extended result');
    worldKeys.add(k);
    verifyReplay(dedupeModel, h);
  }

  // different part numbers with identical outer geometry are NOT merged
  const aliasOpts = {
    review: dedupeReview, mode: 'add', partNumbers: ['3024', '6141'], maxTrials: 20, maxCandidates: 120,
    hints: { anchors: [{ parentId: 'deck', stud: 5, support: 2 }] }, extended: true,
  };
  const alias = solveStructure(dedupeModel, catalog, aliasOpts);
  assert.equal(alias.ok, true);
  assertExtendedShape(alias, { maxTrials: 20 });
  const aliasParts = new Set(alias.hypotheses.flatMap((h) => h.addParts.map((a) => a.part)));
  assert.ok(aliasParts.has('3024') && aliasParts.has('6141'),
    'part-number-distinct designs must both survive physical dedupe (no outer-box alias merge)');
  assert.equal(alias.stats.enumeration.deduped, 0);
  for (const partNo of ['3024', '6141']) {
    const h = alias.hypotheses.find((x) => x.addParts[0].part === partNo);
    assert.ok(h, `expected a hypothesis for ${partNo}`);
    verifyReplay(dedupeModel, h);
  }

  // rotation quota: a 1x2 brick on a fixed anchor gets both x-long and z-long orientations at budget 4
  const rotModel = deckWithLeftBrick();
  const rotReview = await freshReview(rotModel);
  const rot = solveStructure(rotModel, catalog, {
    review: rotReview, mode: 'add', partNumbers: ['3004'], maxTrials: 4, maxCandidates: 120,
    hints: { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] }, extended: true,
  });
  assert.equal(rot.ok, true);
  assertExtendedShape(rot, { maxTrials: 4 });
  assert.equal(rot.stats.trials.evaluated, 4);
  const rotations = new Set(rot.hypotheses.map((h) => h.addParts[0].rot ?? 0));
  assert.deepEqual([...rotations].sort((a, b) => a - b), [0, 90], 'rotation quota covers both brick orientations');
  assert.ok(rot.stats.extended.metrics.rotationsEvaluated >= 2);
  for (const h of rot.hypotheses) verifyReplay(rotModel, h);
});

// 46A-07 full independent replay, determinism, uniqueness & immutability over an extended auto run
test('46A-07 every extended auto hypothesis independently replays; outputs remain deterministic and input-immutable', async () => {
  const model = baseModel();
  strictCheck(model);
  const review = await freshReview(model);
  const hints = {
    anchors: [{ parentId: 'deck', stud: 5, support: 3 }],
    removeIds: ['x2'],
    groups: [['s1'], ['x0', 'x1']],
  };
  const opts = { review, hints, mode: 'auto', maxTrials: 24, maxCandidates: 96, extended: true };
  const before = JSON.stringify([model, review, hints]);
  const first = solveStructure(model, catalog, opts);
  const second = solveStructure(model, catalog, opts);
  assert.equal(first.ok, true);
  assertExtendedShape(first, { maxTrials: 24 });
  assert.deepEqual(clone(second), clone(first), 'extended search must be byte-reproducible');
  assert.equal(JSON.stringify([model, review, hints]), before, 'inputs must not be mutated');
  assert.equal(sha256(JSON.stringify(catalog)), CATALOG_HASH, 'catalog must not be mutated');
  assert.equal(first.stats.colorEstimated, true);
  assert.ok(first.hypotheses.length > 0);
  const kinds = new Set(first.hypotheses.map((h) => h.kind));
  assert.ok(kinds.has('add') && kinds.has('rebuild') && kinds.has('remove'),
    'auto extended mode keeps all three kinds in its feasible set');

  const seenSignatures = new Set();
  for (const h of first.hypotheses) {
    assertHypothesisShape(h);
    verifyReplay(model, h);
    // exact action-signature uniqueness (kind + removal set + added world pose/part/snap)
    const sig = JSON.stringify([
      h.kind,
      h.removeIds.slice().sort(),
      h.addParts.map((a) => [a.part, a.at, a.rot ?? 0, a.up || '+y', a.snap.on, a.snap.stud, a.snap.receptor])
        .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))),
    ]);
    assert.ok(!seenSignatures.has(sig), 'two hypotheses describe the same physical change');
    seenSignatures.add(sig);
    for (const a of h.addParts) {
      assert.ok(Number.isInteger(a.color) && a.color >= 0);
      assert.ok(!Object.hasOwn(a, 'status') && !Object.hasOwn(a, 'locked'));
    }
  }
  // trade-off disclosure: metrics state real values, never hidden / never faked
  const m = first.stats.extended.metrics;
  assert.equal(m.legacyAutoFamilyCount, AUTO_PART_FAMILY.length);
  assert.equal(m.extendedDomainCount, first.stats.domain.count);
  assert.equal(m.keptCandidates, first.stats.enumeration.kept);
  assert.equal(m.trialsEvaluated, first.stats.trials.evaluated);
  assert.equal(m.feasibleHypotheses, first.hypotheses.length);
  assert.equal(m.physicalDuplicatesRemoved, first.stats.enumeration.deduped);
  assert.ok(m.generatedAttempts >= m.keptCandidates);
});

// 46A-08 exact-cap enumeration (N-1 / N / N+1): no fake truncation, confirmed lower bound, conserved fields
test('46A-08 exact-cap enumeration at N-1/N/N+1 is not falsely truncated and never uses probes as omitted', async () => {
  const model = emptyDeckModel();
  strictCheck(model);
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const common = {
    review, hints, mode: 'add', partNumbers: ['3024'], maxTrials: 24, extended: true,
  };
  const base = { ...common, maxCandidates: 100 };
  const full = solveStructure(model, catalog, base);
  assert.equal(full.ok, true);
  assertExtendedShape(full, { maxTrials: 24 });
  assert.equal(full.stats.enumeration.kept, 3, 'the real local candidate space has exactly 3 candidates');
  assert.equal(full.stats.trials.feasible, 3);
  assert.equal(full.stats.trials.evaluated, 3);
  assert.equal(full.stats.trials.remaining, 0);
  assert.equal(full.stats.truncated, false);
  assert.equal(full.stats.enumeration.truncated, false);
  assert.deepEqual(full.stats.reasons, []);
  assert.deepEqual(full.stats.enumeration.capOmission, {
    capReached: false, confirmedOmitted: false, omittedLowerBound: 0,
    unknown: false, confirmationProbes: 0, confirmationExhausted: false,
  });
  assert.equal(full.stats.enumeration.probes, 3);
  assert.equal(full.stats.enumeration.generated, 3);

  // N+1: cap above the real space is not reached and nothing is truncated
  const plusOne = solveStructure(model, catalog, { ...common, maxCandidates: 4 });
  assert.equal(plusOne.ok, true);
  assertExtendedShape(plusOne, { maxTrials: 24 });
  assert.equal(plusOne.stats.enumeration.cap, 4);
  assert.equal(plusOne.stats.enumeration.kept, 3);
  assert.equal(plusOne.stats.trials.feasible, 3);
  assert.equal(plusOne.stats.truncated, false);
  assert.deepEqual(plusOne.stats.reasons, []);
  assert.equal(plusOne.stats.enumeration.capOmission.capReached, false);
  assert.deepEqual(clone(plusOne.hypotheses), clone(full.hypotheses));

  // exactly N: cap is reached AND confirmed exhausted → NOT truncated, no cap omission reason
  const exact = solveStructure(model, catalog, { ...common, maxCandidates: 3 });
  assert.equal(exact.ok, true);
  assertExtendedShape(exact, { maxTrials: 24 });
  assert.equal(exact.stats.enumeration.cap, 3);
  assert.equal(exact.stats.enumeration.kept, 3);
  assert.equal(exact.stats.trials.evaluated, 3);
  assert.equal(exact.stats.trials.feasible, 3);
  assert.equal(exact.stats.trials.remaining, 0);
  assert.equal(exact.stats.enumeration.truncated, false, 'exactly N must not be reported as cap-truncated');
  assert.equal(exact.stats.truncated, false);
  assert.deepEqual(exact.stats.reasons, []);
  assert.deepEqual(exact.stats.enumeration.capOmission, {
    capReached: true, confirmedOmitted: false, omittedLowerBound: 0,
    unknown: false, confirmationProbes: 0, confirmationExhausted: true,
  });
  assert.equal(exact.stats.enumeration.probes, 3);
  assert.equal(exact.stats.enumeration.generated, 3);
  assert.equal(exact.blocked.some((b) => b.code === 'candidate-enumeration-truncated'), false);
  assert.deepEqual(clone(exact.hypotheses), clone(full.hypotheses), 'exact N keeps the same candidates and order');

  // N-1: cap is reached with ONE proven extra non-retained legal candidate (lower bound = 1, not probes)
  const minusOne = solveStructure(model, catalog, { ...common, maxCandidates: 2 });
  assert.equal(minusOne.ok, true);
  assertExtendedShape(minusOne, { maxTrials: 24 });
  assert.equal(minusOne.stats.enumeration.cap, 2);
  assert.equal(minusOne.stats.enumeration.kept, 2);
  assert.equal(minusOne.stats.trials.evaluated, 2);
  assert.equal(minusOne.stats.trials.feasible, 2);
  assert.equal(minusOne.stats.trials.remaining, 0);
  assert.equal(minusOne.stats.enumeration.truncated, true);
  assert.equal(minusOne.stats.truncated, true);
  assert.deepEqual(minusOne.stats.reasons, ['enumeration-cap']);
  assert.deepEqual(minusOne.stats.enumeration.capOmission, {
    capReached: true, confirmedOmitted: true, omittedLowerBound: 1,
    unknown: false, confirmationProbes: 1, confirmationExhausted: false,
  });
  assert.equal(minusOne.stats.enumeration.probes, 3);
  assert.equal(minusOne.stats.enumeration.generated, 3);
  assert.equal(minusOne.stats.enumeration.generated,
    minusOne.stats.enumeration.kept + minusOne.stats.enumeration.attemptRejects
      + minusOne.stats.enumeration.deduped + 1,
    'confirmed extra candidate is accounted for; probes are not used as omitted');
  const capBlock = minusOne.blocked.find((b) => b.code === 'candidate-enumeration-truncated');
  assert.ok(capBlock, 'confirmed cap omission must be structurally reported');
  assert.equal(capBlock.omitted, 1, 'omitted is the proven lower bound, never the probe count (3)');
  assert.notEqual(capBlock.omitted, minusOne.stats.enumeration.probes);
  assert.equal(Object.hasOwn(capBlock, 'unknown'), false);
  assert.deepEqual(clone(minusOne.hypotheses), clone(full.hypotheses.slice(0, 2)),
    'cap confirmation must not change retained candidates or their order');
  for (const h of minusOne.hypotheses) verifyReplay(model, h);
});

// 46A-09 hard probe budget: confirmation stays bounded, unknown vs confirmed lower bound, summary compatibility
test('46A-09 hard probe budget keeps conservative unknown truncation and integrates with review-structure validators', async () => {
  const model = crowdedDeckModel();
  strictCheck(model);
  const review = await freshReview(model);
  const hints = { anchors: [{ parentId: 'deck', stud: 16, support: 3 }] };
  const common = { review, hints, mode: 'add', maxTrials: 24, extended: true };

  // A: probe budget exhausted before any retained candidate (cap not reached, unknown; no omitted count)
  const preCap = solveStructure(model, catalog, { ...common, partNumbers: ['3020'], maxCandidates: 1 });
  assert.equal(preCap.ok, true);
  assertExtendedShape(preCap, { maxTrials: 24 });
  assert.equal(preCap.stats.enumeration.kept, 0);
  assert.equal(preCap.stats.trials.evaluated, 0);
  assert.equal(preCap.stats.trials.feasible, 0);
  assert.deepEqual(preCap.hypotheses, []);
  assert.ok(preCap.stats.reasons.includes('enumeration-probe-budget'));
  assert.ok(preCap.stats.reasons.includes('pose-enumeration-truncated'));
  assert.equal(preCap.stats.truncated, true);
  assert.equal(preCap.stats.enumeration.truncated, true);
  assert.equal(preCap.stats.enumeration.probes, preCap.stats.enumeration.probeLimit + 1);
  assert.equal(preCap.stats.enumeration.generated, preCap.stats.enumeration.probeLimit);
  assert.deepEqual(preCap.stats.enumeration.capOmission, {
    capReached: false, confirmedOmitted: false, omittedLowerBound: 0,
    unknown: true, confirmationProbes: 0, confirmationExhausted: false,
  });
  const preCapBlock = preCap.blocked.find((b) => b.code === 'candidate-enumeration-truncated');
  assert.ok(preCapBlock);
  assert.equal(preCapBlock.unknown, true);
  assert.equal(Object.hasOwn(preCapBlock, 'omitted'), false, 'unknown omission must not claim a numeric omitted');
  const preCapPoseBlock = preCap.blocked.find((b) => b.code === 'pose-enumeration-truncated');
  assert.ok(preCapPoseBlock);
  assert.ok(preCapPoseBlock.omitted > 0, 'real pose omission is still disclosed');
  assert.equal(preCap.stats.extended.enumeration.capOmission.unknown, true);

  // B: cap reached, then confirmation spends the remaining hard probe budget without proving exhaustion
  const capUnknown = solveStructure(model, catalog, {
    ...common, partNumbers: ['3004', '3020'], maxCandidates: 1,
  });
  assert.equal(capUnknown.ok, true);
  assertExtendedShape(capUnknown, { maxTrials: 24 });
  assert.equal(capUnknown.stats.enumeration.kept, 1);
  assert.equal(capUnknown.stats.trials.evaluated, 1);
  assert.equal(capUnknown.stats.trials.feasible, 1);
  assert.ok(capUnknown.stats.reasons.includes('enumeration-cap'));
  assert.ok(capUnknown.stats.reasons.includes('enumeration-probe-budget'));
  assert.equal(capUnknown.stats.truncated, true);
  assert.equal(capUnknown.stats.enumeration.truncated, true);
  assert.equal(capUnknown.stats.enumeration.probes, capUnknown.stats.enumeration.probeLimit + 1);
  assert.equal(capUnknown.stats.enumeration.generated, capUnknown.stats.enumeration.probeLimit);
  const co = capUnknown.stats.enumeration.capOmission;
  assert.equal(co.capReached, true);
  assert.equal(co.confirmedOmitted, false);
  assert.equal(co.omittedLowerBound, 0, 'unknown omission has no numeric lower bound');
  assert.equal(co.unknown, true);
  assert.ok(co.confirmationProbes > 0 && co.confirmationProbes <= capUnknown.stats.enumeration.probeLimit);
  assert.equal(co.confirmationExhausted, false);
  const capUnknownBlock = capUnknown.blocked.find((b) => b.code === 'candidate-enumeration-truncated');
  assert.ok(capUnknownBlock);
  assert.equal(capUnknownBlock.unknown, true);
  assert.equal(Object.hasOwn(capUnknownBlock, 'omitted'), false);
  for (const h of capUnknown.hypotheses) verifyReplay(model, h);

  // C: validateStageEnvelope / summarizeSolverStats compatibility on exact-cap and probe-budget cases
  const empty = emptyDeckModel();
  strictCheck(empty);
  const emptyReview = await freshReview(empty);
  const emptyHints = { anchors: [{ parentId: 'deck', stud: 20, support: 3 }] };
  const emptyCommon = {
    review: emptyReview, hints: emptyHints, mode: 'add', partNumbers: ['3024'], maxTrials: 24, extended: true,
  };
  const exactN = solveStructure(empty, catalog, { ...emptyCommon, maxCandidates: 3 });
  const lessN = solveStructure(empty, catalog, { ...emptyCommon, maxCandidates: 2 });
  const cases = [
    ['exact N (cap 3, exhaustive)', exactN, false],
    ['N-1 confirmed cap omission', lessN, true],
    ['probe budget before cap (unknown)', preCap, true],
    ['cap + confirmation probe budget (unknown)', capUnknown, true],
  ];
  for (const [label, result, expectedTruncated] of cases) {
    assert.equal(result.ok, true, label);
    const env = validateStageEnvelope(result, 'solver', {});
    assert.equal(env.ok, true, `${label}: envelope ok`);
    assert.equal(env.protocolOk, true, `${label}: envelope protocol`);
    assert.equal(env.truncated, expectedTruncated, `${label}: envelope truncation scan`);
    const summary = summarizeSolverStats(result.stats, {
      maxTrials: 24,
      hypothesisCount: result.hypotheses.length,
    });
    assert.equal(summary.ok, true, `${label}: summary ok ${JSON.stringify(summary.errors)}`);
    assert.equal(summary.summary.truncated, expectedTruncated, `${label}: summary truncated flag`);
    assert.equal(summary.summary.evaluated, result.stats.trials.evaluated, label);
    assert.equal(summary.summary.feasible, result.hypotheses.length, label);
  }
  const exactSummary = summarizeSolverStats(exactN.stats, { maxTrials: 24, hypothesisCount: exactN.hypotheses.length });
  assert.equal(exactSummary.summary.domain.exhaustive, true, 'explicit domain is legitimately exhaustive');
  assert.equal(exactSummary.summary.truncated, false, 'exactly N is not falsely truncated by the summary');
  const unknownSummary = summarizeSolverStats(capUnknown.stats, {
    maxTrials: 24, hypothesisCount: capUnknown.hypotheses.length,
  });
  assert.equal(unknownSummary.summary.truncated, true, 'unknown probe-limit truncation stays conservative');
});
