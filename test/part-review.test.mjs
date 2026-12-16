/** Phase 34 Part C regression tests. Synthetic only; no out/ or network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { buildPartReview } from '../src/core/photos/part-review.js';
import { auditLocalEvidence } from '../src/core/local-evidence.js';

const sha = (id) => createHash('sha256').update(id).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
const photo = (id, kind, hash = sha(id)) => ({ id, kind, file: `${id}.jpg`, sha256: hash });
const photoset = (rows) => ({ format: 'brickbuild-photos', version: '0.2', photos: rows });
const part = (id, code, color, status, evidence = [], extra = {}) => ({
  id, part: code, color, status, evidence, at: [0, 0, 0], ...extra,
});
const modelOf = (parts, extra = {}) => ({ format: 'brickbuild', version: '0.2', parts, ...extra });
const catalogOf = (defs) => ({ format: 'brickbuild-catalog', parts: Object.fromEntries(defs.map((d) => [d.id, d])) });
const scanOf = (rows, ok = true, errors = []) => ({ ok, errors, warnings: [], stats: {}, photos: rows });
function scanRow(photoId, overrides = {}) {
  return {
    photoId,
    kind: overrides.kind ?? 'detail',
    status: overrides.status ?? 'isolated',
    rectNorm: Object.prototype.hasOwnProperty.call(overrides, 'rectNorm') ? overrides.rectNorm : [0.1, 0.1, 0.2, 0.2],
    colorCandidates: overrides.colorCandidates ?? [],
    candidates: overrides.candidates ?? [],
    reasons: overrides.reasons ?? [],
    identityAccepted: false,
  };
}
const cand = (id, score, extra = {}) => ({ part: id, score, ...extra });
function comparison(partId, photoId, verdict, options = {}) {
  const hash = options.hash ?? sha(`${partId}/${photoId}`);
  return {
    partId, photoId, verdict,
    rectNorm: [0.1, 0.1, 0.2, 0.2],
    expectedColor: { color: options.expectedColor ?? 4 },
    alternatives: options.alternatives ?? [],
    sha256: { declared: options.declared ?? hash, actual: options.actual ?? hash, verified: options.verified ?? true },
    abstainReasons: [],
    crossViewDisagreement: false,
    identityAccepted: false,
  };
}
const appearanceOf = (comparisons) => ({ ok: true, errors: [], warnings: [], stats: { perPart: {}, crossViewDisagreements: [] }, comparisons });
function review(input) {
  const audit = input.audit ?? auditLocalEvidence(input.model, input.photoSet, input.observations ?? null);
  return buildPartReview({ ...input, audit });
}
const partOf = (r, id) => r.parts.find((p) => p.partId === id);
const actionCodes = (r) => r.actions.map((a) => a.code);
const photoOf = (r, id) => r.photos.find((p) => p.photoId === id);

test('duplicate SHA dedups independent views; JSON-safe, deterministic, no mutation; counts explained', () => {
  const hash = sha('dup-shot');
  const model = modelOf([part('p', '3001', 4, 'inferred', ['D1', 'D2'])]);
  const photoSet = photoset([photo('D1', 'detail', hash), photo('D2', 'detail', hash)]);
  const scan = scanOf([
    scanRow('D1', { candidates: [cand('3002', 0.8)] }),
    scanRow('D2', { candidates: [cand('3003', 0.9)] }),
  ]);
  const catalog = catalogOf([
    { id: '3001', size: [2, 2], h: 3 }, { id: '3002', size: [2, 2], h: 3 }, { id: '3003', size: [2, 2], h: 3 },
  ]);
  const input = { model, photoSet, catalog, scan };
  const before = clone(input);
  deepFreeze(input);
  const a = review(input);
  const b = review(input);
  assert.deepEqual(a, b);
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
  assert.deepEqual(input, before);
  assert.equal(a.ok, true);
  assert.equal(a.stats.links, 2);
  assert.equal(a.stats.independentViews, 1);
  assert.equal(a.stats.duplicatePhotos, 1);
  const row = partOf(a, 'p');
  assert.deepEqual(row.linkedPhotoIds, ['D1', 'D2']);
  assert.equal(row.independentEvidence.length, 1);
  assert.equal(row.visibleEvidence.usableViewCount, 1);
  assert.equal(row.identityAccepted, false);
  assert.ok(actionCodes(a).includes('duplicate-photo-hash-manual'));
  assert.match(a.stats.definitions.unknownViews, /去重/);
});

test('isolated detail linked to multiple parts flags manual disambiguation and keeps all 5 candidates', () => {
  const model = modelOf([
    part('a', '3001', 0, 'inferred', ['GROUP']),
    part('b', '3001', 0, 'inferred', ['GROUP']),
  ]);
  const photoSet = photoset([photo('GROUP', 'detail')]);
  const candidates = ['3001', '3002', '3003', '3004', '3005'].map((id, i) => cand(id, 1 - i * 0.01, { rank: i + 1 }));
  const scan = scanOf([scanRow('GROUP', { candidates, reasons: ['tie-at-top=3001|3002|3003'] })]);
  const catalog = catalogOf(['3001', '3002', '3003', '3004', '3005'].map((id) => ({ id, size: [2, 2], h: 3, color: 0 })));
  const r = review({ model, photoSet, catalog, scan, maxTrials: 12 });
  const p = photoOf(r, 'GROUP');
  assert.equal(p.linkCount, 2);
  assert.equal(p.overbroad.flagged, true);
  assert.equal(p.visibleEvidence.candidateDetails.length, 5);
  assert.deepEqual(p.visibleEvidence.candidateParts, ['3001', '3002', '3003', '3004', '3005']);
  assert.equal(p.visibleEvidence.usableForIdentity, false);
  assert.ok(actionCodes(r).includes('overbroad-group-citation-manual'));
  for (const row of r.parts) {
    assert.equal(row.visibleEvidence.usableViewCount, 0);
    assert.ok(row.candidates.every((c) => c.class === 'geometric-only'));
  }
});

test('secondary visual hypothesis is retained and corroborated across independent views', () => {
  const model = modelOf([part('p', '3001', 4, 'inferred', ['V1', 'V2'])]);
  const photoSet = photoset([photo('V1', 'detail'), photo('V2', 'detail')]);
  const shared = ['3002', '3003', '3004', '3005', '3006'];
  const scan = scanOf(shared.map((id, i) => scanRow(id === '3002' ? 'V1' : 'V2')).length ? [
    scanRow('V1', { candidates: [...shared, '3007'].map((id, i) => cand(id, 0.9 - i * 0.05)) }),
    scanRow('V2', { candidates: shared.map((id, i) => cand(id, 0.9 - i * 0.05)) }),
  ] : []);
  const catalog = catalogOf(['3001', ...shared, '3007'].map((id) => ({ id, size: [2, 2], h: 3, kind: 'plate' })));
  const r = review({ model, photoSet, catalog, scan });
  assert.deepEqual(photoOf(r, 'V1').visibleEvidence.candidateParts, ['3002', '3003', '3004', '3005', '3006', '3007']);
  assert.equal(photoOf(r, 'V1').visibleEvidence.candidateDetails.length, 6);
  const secondary = partOf(r, 'p').candidates.find((c) => c.part === '3005');
  assert.ok(secondary, 'secondary hypothesis kept');
  assert.equal(secondary.class, 'visual-linked');
  assert.deepEqual(secondary.provenance[0].viewGroupIds.length, 2);
  assert.notEqual(secondary.part, partOf(r, 'p').part);
  assert.ok(r.requests.some((request) => request.candidates.includes('3005')));
});

test('module membership is not a lock; confirmed/user/protected locks suppress requests', () => {
  const model = modelOf([
    part('ordinary', '3001', 4, 'inferred', [], { module: 'right' }),
    part('userLock', '3001', 4, 'inferred', []),
    part('protected', '3001', 4, 'inferred', []),
    part('confirmed', '3001', 4, 'confirmed', []),
  ], {
    modules: [{ id: 'right' }],
    meta: { protectedPartIds: ['protected'] },
  });
  const observations = {
    format: 'brickbuild-observations',
    inventory: [],
    lockedFacts: [{ key: 'user-lock', authority: 'user-confirmed', partIds: ['userLock'] }],
  };
  const catalog = catalogOf([{ id: '3001', size: [2, 2], h: 3 }, { id: '3002', size: [2, 2], h: 3 }]);
  const r = review({ model, photoSet: photoset([]), catalog, scan: scanOf([]), observations });
  assert.ok(r.requests.some((request) => request.partId === 'ordinary' && request.candidates.includes('3002')));
  assert.equal(partOf(r, 'ordinary').effectiveLocked, false);
  assert.equal(partOf(r, 'userLock').locked, true);
  assert.equal(partOf(r, 'protected').protected, true);
  assert.equal(partOf(r, 'confirmed').confirmedLock, true);
  for (const id of ['userLock', 'protected', 'confirmed']) {
    assert.equal(r.requests.some((request) => request.partId === id), false);
  }
});

test('failed upstream reports emit no requests', () => {
  const model = modelOf([part('p', '3001', 4, 'inferred')]);
  const catalog = catalogOf([{ id: '3001', size: [2, 2], h: 3 }, { id: '3002', size: [2, 2], h: 3 }]);
  const scan = scanOf([], false, [{ code: 'detail-decode-failed', msg: 'x' }]);
  const r = review({ model, photoSet: photoset([]), catalog, scan });
  assert.equal(r.ok, false);
  assert.deepEqual(r.requests, []);
  assert.equal(r.stats.upstreamFailed, true);
  assert.ok(r.warnings.some((w) => w.code === 'upstream-failed-no-requests'));
});

test('unknown view count is per distinct view group, not per part', () => {
  const parts = Array.from({ length: 10 }, (_, i) => part(`p${i}`, '3001', 4, 'inferred', ['AMB']));
  const model = modelOf(parts);
  const photoSet = photoset([photo('AMB', 'detail'), photo('AMB2', 'detail', sha('AMB'))]);
  const scan = scanOf([scanRow('AMB', { status: 'ambiguous', reasons: ['multiple-components'] })]);
  const catalog = catalogOf([{ id: '3001', size: [1, 1], h: 1 }]);
  const r = review({ model, photoSet, catalog, scan });
  assert.equal(r.stats.independentViews, 1);
  assert.equal(r.stats.unknownViews, 1);
  assert.equal(r.stats.distinctViewCounts.unknownViewGroups, 1);
  assert.ok(r.stats.unknownViews < r.parts.length);
});

test('appearance requires photoSet SHA agreement; context photos get no credit', () => {
  const model = modelOf([
    part('app', '3001', 4, 'inferred', ['A1']),
    part('ctx', '3002', 4, 'inferred', ['C1']),
  ]);
  const photoSet = photoset([photo('A1', 'detail', sha('real-A1')), photo('C1', 'module', sha('C1'))]);
  const scan = scanOf([
    scanRow('A1', { candidates: [cand('9001', 0.7)] }),
    scanRow('C1', { status: 'context', rectNorm: null, reasons: ['context-only'] }),
  ]);
  const appearance = appearanceOf([
    comparison('app', 'A1', 'contradiction', {
      hash: sha('real-A1'),
      declared: sha('other'),
      alternatives: [{ color: 15, deltaE: 18, rank: 1 }],
    }),
  ]);
  const catalog = catalogOf([
    { id: '3001', size: [2, 2], h: 3, color: 4 },
    { id: '3002', size: [1, 1], h: 1, color: 4 },
    { id: '9001', size: [2, 2], h: 3, color: 15 },
  ]);
  const r = review({ model, photoSet, catalog, scan, appearance });
  assert.ok(r.warnings.some((w) => w.code === 'appearance-sha-photoset-mismatch'));
  assert.equal(partOf(r, 'app').candidates.some(
    (c) => c.provenance.some((p) => p.source === 'overlay-catalog'),
  ), false);
  assert.deepEqual(partOf(r, 'ctx').candidates, []);
  assert.equal(photoOf(r, 'C1').visibleEvidence.usableForIdentity, false);
  assert.ok(actionCodes(r).includes('ambiguous-or-context-manual-review'));
});

test('maxTrials bounds unique pairs and comparisonOnly candidates never corroborate', () => {
  const parts = Array.from({ length: 4 }, (_, i) => part(`h${i}`, '3001', 4, 'inferred'));
  const model = modelOf(parts);
  const catalog = catalogOf([
    { id: '3001', size: [2, 2], h: 3 },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `300${i + 2}`, size: [2, 2], h: 3 })),
  ]);
  const a = review({ model, photoSet: photoset([]), catalog, scan: scanOf([]), maxTrials: 3 });
  const b = review({ model, photoSet: photoset([]), catalog, scan: scanOf([]), maxTrials: 3 });
  assert.deepEqual(a, b);
  const pairs = a.requests.flatMap((r) => r.candidates.map((c) => `${r.partId}|${c}`));
  assert.equal(pairs.length, 3);
  assert.equal(new Set(pairs).size, 3);
  assert.equal(a.stats.uniqueTrials, 3);
  assert.equal(a.stats.trialBudgetExhausted, true);

  const single = modelOf([part('s', '3001', 4, 'inferred', ['D'])]);
  const pset = photoset([photo('D', 'detail')]);
  const scan = scanOf([scanRow('D', { candidates: [
    cand('3002', 0.9, { comparisonOnly: true, rank: 1200 }),
    cand('3003', 0.8, { comparisonOnly: false, rank: 2 }),
  ] })]);
  const s = review({ model: single, photoSet: pset, catalog, scan });
  assert.deepEqual(photoOf(s, 'D').visibleEvidence.comparisonOnlyParts, ['3002']);
  assert.deepEqual(photoOf(s, 'D').visibleEvidence.candidateParts, ['3003']);
  assert.equal(partOf(s, 's').candidates.some((c) => c.part === '3002'), false);
});

test('viable unmounted trial outranks alphabetical mounted abstain; fair budgets 1-2', () => {
  const model = modelOf([
    part('aaa', '3001', 4, 'inferred', [], { mount: 'frame' }),
    part('frame', '3001', 4, 'inferred'),
    part('zzz', '3001', 4, 'inferred', [], { snap: { on: 'frame' } }),
  ]);
  const defs = [
    { id: '3001', size: [2, 2], h: 3, kind: 'plate' },
    { id: 'zGood', size: [2, 2], h: 3, kind: 'plate' },
    ...Array.from({ length: 8 }, (_, i) => ({ id: `A${String(i).padStart(3, '0')}`, size: [2, 2], h: 3, kind: 'plate', wheel: true })),
  ];
  const catalog = catalogOf(defs);
  const input = { model, photoSet: photoset([]), catalog, scan: scanOf([]) };
  const one = review({ ...input, maxTrials: 1 });
  const two = review({ ...input, maxTrials: 2 });

  assert.deepEqual(one.requests.map((r) => r.partId), ['zzz'], 'mounted abc case must not starve viable z case');
  assert.ok(one.requests[0].candidates.includes('zGood'));
  assert.equal(one.requests[0].candidateDetails[0].geometrySupported, true);
  assert.equal(one.requests[0].candidateDetails[0].exactSamePose, true);
  assert.ok(two.requests.some((r) => r.partId === 'zzz'));
  assert.equal(two.requests.some((r) => r.partId === 'aaa'), false, 'known-abstain mount case stays manual');
  assert.ok(partOf(two, 'aaa').candidates.every((c) => c.provenance.length > 0));
  assert.ok(actionCodes(two).includes('unsupported-geometric-manual-review'));
});

test('multi-linked module/interior context is not an overbroad detail', () => {
  const model = modelOf([
    part('a', '3001', 4, 'inferred', ['CTX']),
    part('b', '3001', 4, 'inferred', ['CTX']),
  ]);
  const photoSet = photoset([photo('CTX', 'module')]);
  const scan = scanOf([scanRow('CTX', { kind: 'module', status: 'context', rectNorm: null, reasons: ['context-only'] })]);
  const catalog = catalogOf([{ id: '3001', size: [2, 2], h: 3 }]);
  const r = review({ model, photoSet, catalog, scan });
  const row = photoOf(r, 'CTX');
  assert.equal(row.linkCount, 2);
  assert.equal(row.overbroad.flagged, false);
  assert.equal(row.overbroad.threshold, 2);
  assert.equal(row.visibleEvidence.evidenceKind, 'context-view');
  assert.equal(r.stats.overbroadPhotos, 0);
  assert.equal(r.stats.overbroadThreshold, 2);
  assert.equal(actionCodes(r).includes('overbroad-group-citation-manual'), false);
  assert.ok(actionCodes(r).includes('ambiguous-or-context-manual-review'));
});

test('real catalog: ordinary interface beats alphabetical technic/chain same-size fillers', () => {
  const parts = {
    ...JSON.parse(readFileSync('catalog/parts.json', 'utf8')).parts,
    ...JSON.parse(readFileSync('catalog/parts-ldraw.json', 'utf8')).parts,
  };
  const catalog = { parts, colors: JSON.parse(readFileSync('catalog/colors.json', 'utf8')).colors };
  const model = modelOf([part('p', '85984', 0, 'inferred')]);
  const photoSet = photoset([]);
  const scan = scanOf([]);
  const r = review({ model, photoSet, catalog, scan, maxTrials: 12 });
  const ids = partOf(r, 'p').candidates.map((c) => c.part);
  assert.equal(ids[0], '3563', 'ordinary no-top-stud bottom-receiver match must rank first');
  assert.ok(ids.includes('3563'));
  for (const filler of ['24122', '273', '2736', '2780', '2854', '32002']) {
    assert.equal(ids.includes(filler), false, `unrelated interface filler ${filler} must not be geometry-only`);
  }
  assert.ok(r.requests.some((q) => q.candidates.includes('3563')));
  assert.equal(partOf(r, 'p').identityAccepted, false);
});
