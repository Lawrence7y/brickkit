import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';

import { parseFieldConstraints, buildFieldAudit } from '../src/core/repair/field-constraints.js';

const FORMAT = 'brickkit-field-constraints/1';

function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function sidecar(model, entries, digest = digestOf(model)) {
  return { format: FORMAT, modelSha256: digest, entries };
}

function entry(partId, confirmed = [], search = []) {
  return { partId, authority: 'user-confirmed', confirmed, search };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function baseModel() {
  return {
    parts: [
      { id: 'base', part: '3001', at: [0, 0, 0] },
      { id: 'legL', part: '3002', at: [0, 1, 0], snap: { on: 'base' } },
      { id: 'armR', part: '3003', at: [2, 0, 0] },
    ],
  };
}

function auditRow(audit, partId) {
  const row = audit.parts.find((part) => part.partId === partId);
  assert.ok(row, `audit row ${partId}`);
  return row;
}

function lockCodes(row) {
  return row.legacyLocks.map((issue) => issue.code);
}

test('B01 exports exactly the two standalone APIs and has no worker imports', async () => {
  const mod = await import('../src/core/repair/field-constraints.js');
  assert.deepEqual(Object.keys(mod).sort(), ['buildFieldAudit', 'parseFieldConstraints']);
  const source = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/core/repair/field-constraints.js', import.meta.url), 'utf8'));
  assert.equal(/\bfrom\s+['"]/.test(source), false);
  assert.equal(/\bfield-(deltas|guard)\b/.test(source), false);
});

test('B02 strict validation: exact keys, authority, fields, duplicates, stale digest', () => {
  const model = baseModel();
  const digest = digestOf(model);
  const ok = parseFieldConstraints(model, sidecar(model, [entry('legL', ['identity', 'color'], ['position', 'connection'])]), digest);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.entries, [entry('legL', ['identity', 'color'], ['position', 'connection'])]);

  const cases = [
    [{ ...sidecar(model, []), extra: 1 }, ['sidecar-keys-invalid']],
    [{ ...sidecar(model, []), format: 'wrong' }, ['format-invalid']],
    [{ ...sidecar(model, []), modelSha256: digest.toUpperCase() }, ['digest-format-invalid']],
    [sidecar(model, [], '0'.repeat(64)), ['digest-mismatch']],
    [{ format: FORMAT, modelSha256: digest, entries: [entry('legL'), { partId: 'armR', authoritative: 'user-confirmed', confirmed: [], search: [] }] }, ['entry-keys-invalid']],
    [sidecar(model, [entry('legL')].map((row) => ({ ...row, authority: 'system' }))), ['authority-invalid']],
    [sidecar(model, [entry('legL', ['identity', 'identity'], [])]), ['field-duplicate']],
    [sidecar(model, [entry('legL', ['identity'], ['identity'])]), ['field-overlap']],
    [sidecar(model, [entry('legL', [], ['color'])]), ['search-field-unsupported']],
    [sidecar(model, [entry('legL', ['material'], [])]), ['field-value-invalid']],
    [sidecar(model, [entry('legL'), entry('legL')]), ['part-id-duplicate']],
    [sidecar(model, [entry('unknown', [], [])]), ['part-id-invalid']],
    [sidecar(model, [entry('../../secret', [], [])]), ['part-id-invalid']],
  ];
  for (const [input, codes] of cases) {
    const parsed = parseFieldConstraints(model, input, digest);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.entries, []);
    for (const code of codes) assert.ok(parsed.errors.some((issue) => issue.code === code), code);
  }
  for (const invalid of [null, undefined, [], 'x']) {
    const parsed = parseFieldConstraints(model, invalid, digest);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.entries.length, 0);
  }
  const badDigest = parseFieldConstraints(model, sidecar(model, []), null);
  assert.equal(badDigest.ok, false);
  assert.ok(badDigest.errors.some((issue) => issue.code === 'model-digest-invalid'));
});

test('B03 inputs stay immutable and declarations are canonical', () => {
  const model = baseModel();
  const raw = sidecar(model, [entry('legL', ['orientation', 'identity'], ['connection', 'position'])]);
  const modelBefore = clone(model);
  const rawBefore = clone(raw);
  deepFreeze(model);
  deepFreeze(raw);
  const parsed = parseFieldConstraints(model, raw, digestOf(modelBefore));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.entries, [entry('legL', ['identity', 'orientation'], ['position', 'connection'])]);
  assert.deepEqual(model, modelBefore);
  assert.deepEqual(raw, rawBefore);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.warnings[0].code, 'provenance-notice');
});

test('B04 empty entries provide audit only and do not hold unlisted fields', () => {
  const model = baseModel();
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  assert.equal(parsed.ok, true);
  const audit = buildFieldAudit(model, parsed);
  assert.equal(audit.format, 'brickkit-field-audit/1');
  assert.equal(audit.stats.parts, 3);
  assert.equal(audit.stats.listed, 0);
  assert.deepEqual(audit.parts.map((part) => part.partId), ['armR', 'base', 'legL']);
  for (const part of audit.parts) {
    assert.equal(part.listed, false);
    assert.deepEqual(part.confirmed, []);
    assert.deepEqual(part.search, []);
    assert.deepEqual(part.held, []);
  }
});

test('B05 confirmed, allowed and held fields are distinct for listed instances', () => {
  const model = baseModel();
  const parsed = parseFieldConstraints(model, sidecar(model, [
    entry('legL', ['identity', 'color', 'orientation'], ['position', 'connection']),
  ]), digestOf(model));
  const row = auditRow(buildFieldAudit(model, parsed), 'legL');
  assert.equal(row.listed, true);
  assert.deepEqual(row.confirmed, ['identity', 'color', 'orientation']);
  assert.deepEqual(row.search, ['position', 'connection']);
  assert.deepEqual(row.held, ['mechanism']);
  assert.equal(auditRow(buildFieldAudit(model, parsed), 'base').listed, false);
});

test('B06 manual, confirmed and inputLocked provenance stay separate', () => {
  const model = baseModel();
  model.parts[0].status = 'confirmed';
  model.parts[1].locked = true;
  parsedFor(model);
  const locations = {
    parts: [
      { partId: 'base', inputLocked: true, inputStatus: 'confirmed' },
      { partId: 'armR', inputLocked: true },
    ],
  };
  const audit = buildFieldAudit(model, parsedFor(model), { locations });
  const base = auditRow(audit, 'base');
  const leg = auditRow(audit, 'legL');
  const arm = auditRow(audit, 'armR');
  assert.ok(lockCodes(base).includes('lock-confirmed'));
  assert.equal(lockCodes(base).filter((code) => code === 'lock-confirmed').length, 2);
  assert.deepEqual(base.evidence.structure.snapChildren, ['legL']);
  assert.equal(base.legacyLocks.some((issue) => issue.code === 'lock-explicit'), false);
  assert.deepEqual(lockCodes(leg), ['lock-explicit']);
  assert.deepEqual(lockCodes(arm), ['lock-explicit']);
  assert.equal(audit.stats.confirmedLocked, 1);
  assert.equal(audit.stats.manualLocked, 2);

  function parsedFor(target) {
    return parseFieldConstraints(target, sidecar(target, []), digestOf(target));
  }
});

test('B07 model and observation user facts remain independent lockedFacts sources', () => {
  const model = baseModel();
  model.meta = {
    lockedFacts: [
      { authority: 'user-confirmed', key: 'model-fact', partIds: ['base'], groupIds: ['module:tower'] },
      { authority: 'system', partIds: ['legL'] },
    ],
  };
  model.modules = [{ id: 'tower', parts: ['legL', 'armR'] }];
  const observations = {
    lockedFacts: [
      { authority: 'user-confirmed', key: 'obs-fact', partIds: ['legL'], groupId: 'tower' },
    ],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed, { observations });
  const base = auditRow(audit, 'base');
  const leg = auditRow(audit, 'legL');
  const arm = auditRow(audit, 'armR');
  assert.ok(lockCodes(base).includes('lock-facts'));
  assert.deepEqual(base.evidence.userFacts.modelParts, 1);
  assert.deepEqual(leg.evidence.userFacts.observationParts, 1);
  assert.equal(leg.legacyLocks.some((issue) => issue.code === 'lock-facts-group'), true);
  assert.equal(arm.legacyLocks.some((issue) => issue.code === 'lock-facts-group'), true);
  assert.equal(arm.evidence.userFacts.observationGroups, 1);
  assert.equal(auditRow(audit, 'armR').legacyLocks.some((issue) => issue.code === 'lock-facts'), false);
  assert.equal(audit.stats.userFactLocked, 2);
  assert.equal(audit.stats.groupLocked, 2);
});

test('B08 snap parent dependency is structural, not a manual lock', () => {
  const model = baseModel();
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed);
  const base = auditRow(audit, 'base');
  const leg = auditRow(audit, 'legL');
  assert.deepEqual(base.evidence.structure.snapChildren, ['legL']);
  assert.deepEqual(leg.evidence.structure.snapParents, ['base']);
  assert.deepEqual(lockCodes(base), ['lock-dependency']);
  assert.deepEqual(lockCodes(leg), []);
  assert.equal(base.evidence.structure.origin.manualLock, false);
  assert.equal(leg.evidence.structure.origin.snapDependency, true);
});

test('B09 structural, photo and rank evidence are separated and never grant permission', () => {
  const model = baseModel();
  model.mechanisms = [{ id: 'hinge', parts: ['armR'] }];
  model.groundSupports = [{ part: 'base' }];
  const parsed = parseFieldConstraints(model, sidecar(model, [entry('legL', ['identity'], ['position'])]), digestOf(model));
  const digest = 'a'.repeat(64);
  const observations = {
    parts: [{
      partId: 'legL',
      status: 'single-view',
      colorVerdict: 'mismatch',
      independentViews: 1,
      observations: [{
        photoId: 'photo-a', sha256: digest, usable: true,
        observedHex: '#ff0000', deltaE: 20, sampleRectNorm: [0, 0, 1, 1],
      }],
      evidence: { mismatchGroups: 1, consistentGroups: 0, conflictGroups: 0, unknownGroups: 0 },
    }],
  };
  const review = {
    parts: [{
      partId: 'legL',
      linkedPhotoIds: ['photo-a'],
      visibleEvidence: { status: 'isolated', photoIds: ['photo-a'], independentViewCount: 1, usableViewCount: 1 },
      independentEvidence: [{ photoId: 'photo-a', colorCandidates: [{ color: 4 }] }],
      candidates: [{ part: '3009', score: 0.4, provenance: [{ source: 'visual-linked' }] }],
    }],
  };
  const audit = buildFieldAudit(model, parsed, { observations, review, locations: observations });
  const leg = auditRow(audit, 'legL');
  const arm = auditRow(audit, 'armR');
  const base = auditRow(audit, 'base');
  assert.deepEqual(leg.search, ['position']);
  assert.equal(leg.evidence.photo.observations, 1);
  assert.equal(leg.evidence.photo.usableObservations, 1);
  assert.deepEqual(leg.evidence.photo.photoIds, ['photo-a']);
  assert.equal(leg.evidence.color.verdict, 'mismatch');
  assert.deepEqual(leg.evidence.color.observedHex, ['#FF0000']);
  assert.equal(leg.evidence.rank.candidateCount, 1);
  assert.deepEqual(leg.evidence.rank.sources, ['visual-linked']);
  assert.ok(leg.evidence.notes.some((note) => note.includes('不证明身份或运动')));
  assert.ok(arm.legacyLocks.some((issue) => issue.code === 'mechanism'));
  assert.deepEqual(base.evidence.structure.supportSources, ['groundSupports']);
  assert.equal(base.evidence.structure.origin.supportDeclaration, true);
  assert.equal(audit.stats.partsWithPhoto, 1);
  assert.equal(audit.stats.partsWithColor, 1);
  assert.equal(audit.stats.partsWithRank, 1);
});

test('B10 audit never echoes arbitrary paths, notes or raw ids', () => {
  const model = baseModel();
  model.parts[0].lockReason = 'D:/private/secret note';
  const parsed = parseFieldConstraints(model, sidecar(model, [entry('legL')]), digestOf(model));
  const review = {
    parts: [{
      partId: 'legL',
      linkedPhotoIds: ['../secret/path'],
      candidates: [{ part: '../bad', provenance: [{ source: 'D:/private/note' }] }],
    }],
  };
  const audit = buildFieldAudit(model, parsed, { review });
  const auditText = JSON.stringify(audit);
  assert.equal(auditText.includes('D:/private/secret'), false);
  assert.equal(auditText.includes('../secret/path'), false);
  assert.equal(auditText.includes('../bad'), false);
  const leg = auditRow(audit, 'legL');
  assert.deepEqual(leg.evidence.photo.photoIds, []);
  assert.equal(leg.evidence.rank.candidateCount, 1);
  assert.deepEqual(leg.evidence.rank.sources, ['other']);
});

test('B11 branch locks cover every snap ancestor and not the root above the lock', () => {
  const model = {
    parts: [
      { id: 'base', part: '3001', at: [0, 0, 0] },
      { id: 'mid', part: '3002', at: [0, 1, 0], snap: { on: 'base' } },
      { id: 'tip', part: '3003', at: [0, 2, 0], snap: { on: 'mid' } },
    ],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const observations = {
    lockedFacts: [{ authority: 'user-confirmed', key: 'branch-fact', groupIds: ['branch:mid'] }],
  };
  const factsAudit = buildFieldAudit(model, parsed, { observations });
  for (const id of ['base', 'mid', 'tip']) {
    const row = auditRow(factsAudit, id);
    assert.deepEqual(row.evidence.structure.groups.includes('branch:mid'), id === 'mid' || id === 'tip');
    assert.equal(row.evidence.structure.origin.groupLock, id === 'mid' || id === 'tip');
    assert.equal(row.legacyLocks.some((issue) => issue.code === 'lock-facts-group'), id === 'mid' || id === 'tip');
    assert.equal(row.evidence.userFacts.observationGroups, id === 'mid' || id === 'tip' ? 1 : 0);
  }
  assert.equal(factsAudit.stats.groupLocked, 2);

  const explicitModel = { ...model, lockedGroupIds: ['branch:mid'] };
  const explicitParsed = parseFieldConstraints(explicitModel, sidecar(explicitModel, []), digestOf(explicitModel));
  const explicitAudit = buildFieldAudit(explicitModel, explicitParsed);
  assert.deepEqual(lockCodes(auditRow(explicitAudit, 'base')), ['lock-dependency']);
  assert.ok(lockCodes(auditRow(explicitAudit, 'mid')).includes('lock-explicit-group'));
  assert.ok(lockCodes(auditRow(explicitAudit, 'tip')).includes('lock-explicit-group'));
});

test('B12 module/subassembly declaration locks use canonical groups and nested members', () => {
  const model = {
    parts: [
      { id: 'p1', part: '3001', at: [0, 0, 0], module: 'g' },
      { id: 'p2', part: '3002', at: [1, 0, 0], module: 'child' },
      { id: 'p3', part: '3003', at: [2, 0, 0] },
      { id: 'p4', part: '3004', at: [3, 0, 0], module: 'shared' },
      { id: 'p5', part: '3005', at: [4, 0, 0] },
      { id: 'p6', part: '3006', at: [5, 0, 0], module: 'shared' },
    ],
    modules: [
      { id: 'g', locked: true, parts: ['p1'] },
      { id: 'child', parent: 'g', parts: ['p2'] },
      { id: 'shared', locked: true },
    ],
    subassemblies: [
      { id: 'declared', locked: true, parts: ['p3'] },
      { id: 'shared', parts: ['p5'] },
    ],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed);
  assert.equal(audit.stats.groupLocked, 5);
  for (const id of ['p1', 'p2', 'p3', 'p4', 'p6']) {
    assert.equal(auditRow(audit, id).evidence.structure.origin.groupLock, true, id);
  }
  assert.equal(auditRow(audit, 'p5').evidence.structure.origin.groupLock, false);
  assert.equal(auditRow(audit, 'p6').evidence.structure.origin.groupLock, true);
  assert.ok(auditRow(audit, 'p1').legacyLocks.some((issue) => issue.code === 'lock-explicit-group' && issue.msg.includes('模块声明')));
  assert.ok(auditRow(audit, 'p3').legacyLocks.some((issue) => issue.code === 'lock-explicit-group' && issue.msg.includes('子组件声明')));
  assert.deepEqual(auditRow(audit, 'p4').evidence.structure.snapParents, []);
  assert.equal(auditRow(audit, 'p5').evidence.structure.origin.manualLock, false);
});

test('B13 repeated group facts within one source are counted once per member', () => {
  const model = {
    parts: [
      { id: 'm1', part: '3001', at: [0, 0, 0], module: 'g' },
      { id: 'm2', part: '3002', at: [1, 0, 0], module: 'g' },
    ],
    modules: [{ id: 'g', parts: ['m1', 'm2'] }],
    meta: {
      lockedFacts: [{ authority: 'user-confirmed', key: 'model', partIds: ['m1', 'm1'], groupIds: ['module:g', 'module:g'] }],
    },
  };
  const observations = {
    lockedFacts: [{ authority: 'user-confirmed', key: 'obs', partIds: ['m1'], groupIds: ['module:g', 'module:g'] }],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed, { observations });
  for (const id of ['m1', 'm2']) {
    const row = auditRow(audit, id);
    assert.deepEqual(row.evidence.userFacts.modelGroups, 1);
    assert.deepEqual(row.evidence.userFacts.observationGroups, 1);
    assert.equal(row.legacyLocks.filter((issue) => issue.code === 'lock-facts-group').length, 1);
  }
  assert.deepEqual(auditRow(audit, 'm1').evidence.userFacts.modelParts, 1);
  assert.deepEqual(auditRow(audit, 'm1').evidence.userFacts.observationParts, 1);
  assert.deepEqual(auditRow(audit, 'm2').evidence.userFacts.modelParts, 0);
});

test('B13b group fact counts ignore explicit locks and overlapping aliases but keep distinct facts', () => {
  const model = {
    parts: [
      { id: 'm1', part: '3001', at: [0, 0, 0], module: 'g' },
      { id: 'm2', part: '3002', at: [1, 0, 0], module: 'g' },
    ],
    modules: [{ id: 'g', parts: ['m1', 'm2'], locked: true }],
    lockedGroupIds: ['module:g'],
    meta: {
      lockedFacts: [{ authority: 'user-confirmed', key: 'm', groupIds: ['module:g'] }],
    },
  };
  const observations = {
    lockedFacts: [
      { authority: 'user-confirmed', key: 'o1', groupIds: ['module:g', 'g'] },
      { authority: 'user-confirmed', key: 'o2', groupIds: ['module:g'] },
    ],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed, { observations });
  for (const id of ['m1', 'm2']) {
    const row = auditRow(audit, id);
    assert.deepEqual(row.evidence.userFacts.modelGroups, 1);
    assert.deepEqual(row.evidence.userFacts.observationGroups, 2);
    assert.equal(row.legacyLocks.filter((issue) => issue.code === 'lock-facts-group').length, 1);
    assert.equal(row.legacyLocks.filter((issue) => issue.code === 'lock-explicit-group').length, 2);
    assert.equal(row.evidence.structure.origin.groupLock, true);
  }
  assert.equal(audit.stats.groupLocked, 2);

  const oneSourceModel = clone(model);
  delete oneSourceModel.meta;
  const oneSourceParsed = parseFieldConstraints(oneSourceModel, sidecar(oneSourceModel, []), digestOf(oneSourceModel));
  const oneSource = buildFieldAudit(oneSourceModel, oneSourceParsed, { observations });
  for (const id of ['m1', 'm2']) {
    const row = auditRow(oneSource, id);
    assert.deepEqual(row.evidence.userFacts.modelGroups, 0);
    assert.deepEqual(row.evidence.userFacts.observationGroups, 2);
    assert.equal(row.legacyLocks.filter((issue) => issue.code === 'lock-explicit-group').length, 2);
    assert.equal(row.legacyLocks.filter((issue) => issue.code === 'lock-facts-group').length, 1);
  }
});

test('B14 usable projection ids are separated from links and reference-only detail', () => {
  const model = {
    parts: [
      { id: 'p1', part: '3001', at: [0, 0, 0] },
      { id: 'p2', part: '3002', at: [1, 0, 0] },
      { id: 'p3', part: '3003', at: [2, 0, 0] },
      { id: 'p4', part: '3004', at: [3, 0, 0] },
    ],
  };
  const locations = {
    parts: [
      {
        partId: 'p1',
        observations: [
          { photoId: 'obs1', sha256: 'a'.repeat(64), usable: true },
          { photoId: 'obs2', sha256: 'b'.repeat(64), usable: false },
        ],
      },
      { partId: 'p2', observations: [{ photoId: 'obs3', usable: false }] },
    ],
  };
  const review = {
    parts: [
      { partId: 'p3', linkedPhotoIds: ['link3'], visibleEvidence: { photoIds: [] }, independentEvidence: [] },
      {
        partId: 'p4',
        linkedPhotoIds: [],
        visibleEvidence: { photoIds: [] },
        independentEvidence: [{ photoId: 'detail4', usableForIdentity: true, comparisonOnlyParts: ['3009'] }],
      },
    ],
  };
  const parsed = parseFieldConstraints(model, sidecar(model, []), digestOf(model));
  const audit = buildFieldAudit(model, parsed, { locations, review });
  assert.equal(audit.stats.parts, 4);
  assert.equal(audit.stats.partsWithPhoto, 4);
  assert.equal(audit.stats.partsWithUsableObservations, 1);
  assert.equal(audit.stats.partsWithLinkedPhotoIds, 1);
  assert.equal(audit.stats.partsWithIndependentDetail, 1);
  assert.equal(audit.stats.partsWithComparisonOnly, 1);
  const p1 = auditRow(audit, 'p1').evidence.photo;
  assert.deepEqual(p1.usableObservationPhotoIds, ['obs1']);
  assert.deepEqual(p1.blockedObservationPhotoIds, ['obs2']);
  assert.deepEqual(p1.photoIds, ['obs1', 'obs2']);
  const p3 = auditRow(audit, 'p3').evidence.photo;
  assert.deepEqual(p3.sources, ['review.linkedPhotoIds']);
  assert.deepEqual(p3.photoIds, ['link3']);
  assert.equal(p3.usableObservations, 0);
  const p4 = auditRow(audit, 'p4').evidence.photo;
  assert.deepEqual(p4.sources, ['review.independentEvidence.usable']);
  assert.deepEqual(p4.usableIndependentEvidencePhotoIds, ['detail4']);
  assert.deepEqual(auditRow(audit, 'p4').evidence.rank.sources, []);
  assert.ok(auditRow(audit, 'p3').evidence.notes.some((note) => note.includes('不构成可用投影观测')));
});
