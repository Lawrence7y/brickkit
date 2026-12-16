/**
 * Phase 39 (Task A): field-deltas inspector tests.
 *
 * Real merged catalog + real snapPart/partConnectors geometry.  No out/ dependency,
 * no private data, no network, no implementation edits.  Each test checks a specific
 * contract requirement: implicit/explicit snap normalization, shared boundary and
 * internal rematching, orientation/side studs/underside, stationary non-member endpoint
 * changes, identity-only swaps, invariance under rigid multi-member motion, and compact
 * structured errors for malformed candidates (never thrown, never silently ignored).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  mergeCatalogParts,
  partConnectors,
  partBoxes,
  snapPart,
  validate,
} from '../src/core/core.js';
import { connectorPairMatches } from '../src/core/connectors/matching.js';
import {
  createFieldDeltaInspector,
} from '../src/core/repair/field-deltas.js';
import {
  boxesSignature,
  connectorsSignature,
  poseOf,
  resolveMatchingSnapPairs,
  transformRigidGroup,
} from '../src/core/repair/group-geometry.js';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const defs = mergeCatalogParts(readJson('../catalog/parts-ldraw.json').parts, readJson('../catalog/parts.json').parts);
const catalog = { parts: defs, colors: readJson('../catalog/colors.json').colors };

const clone = (v) => JSON.parse(JSON.stringify(v));
const J = (v) => JSON.stringify(v);

const expectOk = (res) => {
  assert.equal(res.ok, true, `expected ok:true, got errors=${J(res.errors)}`);
  assert.deepEqual(res.errors, []);
};
const assertDeltas = (res, expected) => {
  expectOk(res);
  const expectedList = Object.keys(expected).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((partId) => ({ partId, fields: [...expected[partId]].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) }));
  assert.deepEqual(res.deltas, expectedList);
};
const assertError = (res, code, partId = null) => {
  assert.equal(res.ok, false, `expected ok:false for ${code}, got ${J(res)}`);
  assert.deepEqual(res.deltas, []);
  assert.ok(Array.isArray(res.errors) && res.errors.length > 0, 'errors must be a non-empty array');
  const hit = res.errors.find((e) => e.code === code && (partId === null || e.partId === partId));
  assert.ok(hit, `expected error code=${code} partId=${partId ?? '*'}, got ${J(res.errors)}`);
  for (const e of res.errors) {
    assert.equal(typeof e.code, 'string');
    assert.equal(typeof e.msg, 'string');
    if (e.partId !== undefined) assert.equal(typeof e.partId, 'string');
  }
};

/** Raw matching stud/receptor index sets between two real posed parts (no implementation helpers). */
const pairKeys = (pa, da, pb, db) => {
  const ca = partConnectors(pa, da);
  const cb = partConnectors(pb, db);
  const out = new Set();
  for (const s of ca.studs) for (const r of cb.receptors) if (connectorPairMatches(s, r)) out.add(`A-S${s.index}>B-R${r.index}`);
  for (const s of cb.studs) for (const r of ca.receptors) if (connectorPairMatches(s, r)) out.add(`B-S${s.index}>A-R${r.index}`);
  return [...out].sort();
};

function deepFreeze(v) {
  if (!v || typeof v !== 'object' || Object.isFrozen(v)) return v;
  Object.freeze(v);
  for (const k of Object.keys(v)) deepFreeze(v[k]);
  return v;
}

/* ------------------------------------------------------------------ */
/* Real fixtures                                                       */
/* ------------------------------------------------------------------ */

/** 8x8 stationary base + slope marker + two 2x2 legs + 2x4 span + offset 1x1 tip. */
function makeJointModel(studShift = 0) {
  const base = {
    id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0,
    step: 1, status: 'confirmed',
  };
  const marker = {
    ...snapPart(base, defs['41539'], 0, { id: 'marker', part: '3039', color: 5, rot: 0, up: '+y' }, defs['3039'], 0),
    step: 2,
  };
  marker.snap = { on: 'base', stud: 0, receptor: 0 };
  const legL = {
    ...snapPart(base, defs['41539'], 18 + studShift, { id: 'legL', part: '3022', color: 4, rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
  };
  legL.snap = { on: 'base', stud: 18 + studShift, receptor: 0 };
  const legR = {
    ...snapPart(base, defs['41539'], 34 + studShift, { id: 'legR', part: '3022', color: 2, rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
  };
  legR.snap = { on: 'base', stud: 34 + studShift, receptor: 0 };
  const span = {
    ...snapPart(legL, defs['3022'], 0, { id: 'span', part: '3020', color: 14, rot: 0, up: '+y' }, defs['3020'], 0),
    step: 3,
  };
  span.snap = { on: 'legL', stud: 0, receptor: 0 };
  const tip = {
    ...snapPart(span, defs['3020'], 5, { id: 'tip', part: '3024', color: 15, rot: 0, up: '+y' }, defs['3024'], 0),
    step: 4,
  };
  tip.snap = { on: 'span', stud: 5, receptor: 0 };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-a-joint' },
    parts: [base, marker, legL, legR, span, tip],
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'legs+marker' }, { n: 3, title: 'span' }, { n: 4, title: 'tip' }],
  };
}

/** base 8x8 + 2x2 leg + 2x4 span + 1x1 tip; tip snap implicit or explicit. */
function makeChainModel(implicitTip) {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const leg = {
    ...snapPart(base, defs['41539'], 18, { id: 'leg', part: '3022', color: 4, rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
  };
  leg.snap = { on: 'base', stud: 18, receptor: 0 };
  const span = {
    ...snapPart(leg, defs['3022'], 0, { id: 'span', part: '3020', color: 14, rot: 0, up: '+y' }, defs['3020'], 0),
    step: 3,
  };
  span.snap = { on: 'leg', stud: 0, receptor: 0 };
  const tip = {
    ...snapPart(span, defs['3020'], 5, { id: 'tip', part: '3024', color: 15, rot: 0, up: '+y' }, defs['3024'], 0),
    step: 4,
  };
  tip.snap = implicitTip ? { on: 'span' } : { on: 'span', stud: 5, receptor: 0 };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-a-chain' },
    parts: [base, leg, span, tip],
    steps: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }],
  };
}

/** base 8x8 + 1x1 side-stud brick + 1x1 plate on its side stud. */
function makeSideModel() {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const snot = {
    ...snapPart(base, defs['41539'], 18, { id: 'snot', part: '4070', color: 4, rot: 0, up: '+y' }, defs['4070'], 0),
    step: 2,
  };
  snot.snap = { on: 'base', stud: 18, receptor: 0 };
  const child = {
    ...snapPart(snot, defs['4070'], 1, { id: 'child', part: '3024', color: 15, rot: 0, up: '+z' }, defs['3024'], 0),
    step: 3,
  };
  child.snap = { on: 'snot', stud: 1, receptor: 0 };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-a-side' },
    parts: [base, snot, child],
    steps: [{ n: 1 }, { n: 2 }, { n: 3 }],
  };
}

/** base 8x8 + 2x2 plate attached by studs up into the base underside (under:true). */
function makeUnderModel() {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const u1 = {
    ...snapPart(base, defs['41539'], 0, { id: 'u1', part: '3022', color: 4, rot: 0, up: '+y' }, defs['3022'], 0, { under: true }),
    step: 2,
  };
  u1.snap = { on: 'base', stud: 0, receptor: 0, under: true };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-a-under' },
    parts: [base, u1],
    steps: [{ n: 1 }, { n: 2 }],
  };
}

/** Minimal stationary support (no snap record) + one attached 2x2 leg. */
function makeSupportModel() {
  const base = { id: 'base', part: '41539', color: 71, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const leg = {
    ...snapPart(base, defs['41539'], 18, { id: 'leg', part: '3022', color: 4, rot: 0, up: '+y' }, defs['3022'], 0),
    step: 2,
  };
  leg.snap = { on: 'base', stud: 18, receptor: 0 };
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'phase39-a-support' },
    parts: [base, leg],
    steps: [{ n: 1 }, { n: 2 }],
  };
}

const byIdOf = (model) => new Map(model.parts.map((p) => [p.id, p]));

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

test('interface is exact, real fixture geometry is non-vacuous and baseline is accepted', () => {
  for (const id of ['41539', '3022', '3020', '3024', '3039', '4070', '271']) {
    assert.ok(defs[id], `catalog must contain ${id}`);
  }
  const model = makeJointModel();
  const report = validate(model, catalog);
  assert.equal(report.ok, true, J(report.errors));
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);

  // Non-vacuous real connectors and real geometry.
  const byId = byIdOf(model);
  const baseConn = partConnectors(byId.get('base'), defs['41539']);
  const legConn = partConnectors(byId.get('legL'), defs['3022']);
  assert.equal(baseConn.studs.length, 64);
  assert.ok(baseConn.receptors.length >= 64);
  assert.ok(legConn.receptors.length >= 4);
  const baseLegPairs = pairKeys(byId.get('base'), defs['41539'], byId.get('legL'), defs['3022']);
  assert.ok(baseLegPairs.length >= 4, 'legL must really sit on several base studs');
  const legSpanPairs = pairKeys(byId.get('legL'), defs['3022'], byId.get('span'), defs['3020']);
  assert.ok(legSpanPairs.length >= 1, 'span must really clutch to legL studs');
  const spanTipPairs = pairKeys(byId.get('span'), defs['3020'], byId.get('tip'), defs['3024']);
  assert.ok(spanTipPairs.length >= 1, 'tip must really clutch to span');

  const inspector = createFieldDeltaInspector(model, catalog);
  assert.deepEqual(Object.keys(inspector).sort(), ['inspect']);
  assert.equal(typeof inspector.inspect, 'function');
  const empty = inspector.inspect([]);
  assert.deepEqual(empty, { ok: true, errors: [], deltas: [] });
  const noChange = inspector.inspect(model.parts.map((p) => ({ partId: p.id, after: poseOf(p) })));
  assert.deepEqual(noChange, { ok: true, errors: [], deltas: [] });
});

test('baseline snapshot is read-only: frozen inputs work, external mutation and input mutation do not affect results', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const tip = byId.get('tip');
  const span = byId.get('span');
  const moved = snapPart(span, defs['3020'], 4, { part: '3024', rot: 0, up: '+y' }, defs['3024'], 0);
  const after = { part: '3024', at: [...moved.at], rot: 0, up: '+y', snot: 0, snap: { on: 'span', stud: 4, receptor: 0 } };
  const changes = [{ partId: 'tip', after }];
  const changesCopy = clone(changes);

  const frozenModel = deepFreeze(clone(model));
  const inspectorFrozen = createFieldDeltaInspector(frozenModel, catalog);
  const first = inspectorFrozen.inspect(changes);
  assertDeltas(first, { span: ['connection'], tip: ['connection', 'position'] });
  assert.deepEqual(changes, changesCopy, 'inspect must not mutate caller changes');

  // External mutations after inspector creation must not poison the frozen baseline cache.
  const mutable = clone(model);
  const inspector = createFieldDeltaInspector(mutable, catalog);
  const before = inspector.inspect(changes);
  mutable.parts.find((p) => p.id === 'tip').at[0] = 999;
  mutable.parts.find((p) => p.id === 'span').snap.stud = 0;
  mutable.parts.splice(0, 1);
  const afterMutation = inspector.inspect(changes);
  assert.deepEqual(afterMutation, before);
  assert.deepEqual(inspector.inspect([]), { ok: true, errors: [], deltas: [] });
  assert.ok(tip && tip.at);
});

test('unchanged neighbors stay silent; a moved part flags connection without relying on equal contact counts', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const span = byId.get('span');
  const tip = byId.get('tip');

  // Move tip from span stud 5 to span stud 4 (one part change; span is the stationary old/new neighbor).
  const moved = snapPart(span, defs['3020'], 4, { part: '3024', rot: 0, up: '+y' }, defs['3024'], 0);
  const after = {
    part: '3024', at: [...moved.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'span', stud: 4, receptor: 0 },
  };
  const inspector = createFieldDeltaInspector(model, catalog);
  const res = inspector.inspect([{ partId: 'tip', after }]);
  assertDeltas(res, { span: ['connection'], tip: ['connection', 'position'] });

  // Real connector pair count is identical before and after (one pair), yet endpoints differ.
  const beforePairs = pairKeys(span, defs['3020'], tip, defs['3024']);
  const afterPairs = pairKeys(span, defs['3020'], after, defs['3024']);
  assert.ok(beforePairs.length >= 1);
  assert.equal(afterPairs.length, beforePairs.length, 'same contact count is deliberately preserved');
  assert.notDeepEqual(afterPairs, beforePairs, 'the actual endpoints moved');
  // Unchanged neighbors are absent from deltas.
  for (const untouched of ['base', 'marker', 'legL', 'legR']) {
    assert.equal(res.deltas.some((d) => d.partId === untouched), false, `${untouched} must not be reported`);
  }
});

test('single part identity swap with same-geometry design id pair reports identity only', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const legL = byId.get('legL');

  // Prove the two catalogue ids really have identical boxes and connector signatures at this pose.
  const alt = { ...legL, part: '271' };
  assert.equal(boxesSignature(partBoxes(legL, defs['3022'])), boxesSignature(partBoxes(alt, defs['271'])));
  assert.equal(
    connectorsSignature(partConnectors(legL, defs['3022'])),
    connectorsSignature(partConnectors(alt, defs['271']))
  );
  const after = {
    part: '271', at: [...legL.at], rot: legL.rot, up: legL.up, snot: legL.snot, snap: legL.snap,
  };
  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([{ partId: 'legL', after }]), { legL: ['identity'] });
});

test('rigid multi-member translation keeps internal interfaces invariant and flags only boundary changes', () => {
  const model = makeJointModel(0);
  const shifted = makeJointModel(1);
  const byId = byIdOf(model);
  const byIdShifted = byIdOf(shifted);
  const members = ['legL', 'legR', 'span', 'tip'];

  // Spread-on-original candidate objects (include metadata verbatim) are accepted.
  const changes = members.map((id) => ({ partId: id, after: clone(byIdShifted.get(id)) }));

  // Real geometry: internal endpoints are unchanged by the joint shift.
  const internalBefore = {
    'legL-span': pairKeys(byId.get('legL'), defs['3022'], byId.get('span'), defs['3020']),
    'span-tip': pairKeys(byId.get('span'), defs['3020'], byId.get('tip'), defs['3024']),
  };
  const internalAfter = {
    'legL-span': pairKeys(byIdShifted.get('legL'), defs['3022'], byIdShifted.get('span'), defs['3020']),
    'span-tip': pairKeys(byIdShifted.get('span'), defs['3020'], byIdShifted.get('tip'), defs['3024']),
  };
  assert.ok(internalBefore['legL-span'].length > 0);
  assert.deepEqual(internalAfter, internalBefore);

  // Stationary base has the same total contact count, but different endpoint indices.
  const basePairsBefore = pairKeys(byId.get('base'), defs['41539'], byId.get('legL'), defs['3022'])
    .length + pairKeys(byId.get('base'), defs['41539'], byId.get('legR'), defs['3022']).length;
  const basePairsAfter = pairKeys(byIdShifted.get('base'), defs['41539'], byIdShifted.get('legL'), defs['3022'])
    .length + pairKeys(byIdShifted.get('base'), defs['41539'], byIdShifted.get('legR'), defs['3022']).length;
  assert.equal(basePairsAfter, basePairsBefore);
  assert.ok(basePairsBefore > 0);

  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect(changes), {
    base: ['connection'],
    legL: ['connection', 'position'],
    legR: ['connection', 'position'],
    span: ['position'],
    tip: ['position'],
  });
});

test('rigid multi-member rotation flags orientation for all members while internal interfaces remain unchanged', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const members = ['legL', 'legR', 'span', 'tip'];
  const base = byId.get('base');
  const baseDef = defs['41539'];
  const baseConn = partConnectors(base, baseDef);

  const placed = transformRigidGroup({
    members: members.map((id) => ({
      p: byId.get(id),
      def: defs[byId.get(id).part],
      conn: partConnectors(byId.get(id), defs[byId.get(id).part]),
    })),
    parent: base,
    parentDef: baseDef,
    parentConn: baseConn,
    studIndex: 18,
    anchorId: 'legL',
    anchorReceptor: 0,
    rotDeg: 90,
    under: false,
  });
  assert.ok(Array.isArray(placed) && placed.length === 4, 'real rigid rotation must resolve');
  const placedById = new Map(placed.map((p) => [p.id, p]));
  assert.notEqual(placedById.get('legL').rot, byId.get('legL').rot);

  const changes = [];
  for (const id of members) {
    const orig = byId.get(id);
    const cand = placedById.get(id);
    const def = defs[cand.part];
    const sig = boxesSignature(partBoxes(cand, def));
    let snapRec;
    if (orig.snap.on === 'base') {
      const matches = resolveMatchingSnapPairs(cand, def, sig, base, baseDef, { under: false });
      assert.ok(matches.length > 0, `rotated ${id} must still snap to the base`);
      const chosen = matches.find((m) => m.receptor === orig.snap.receptor) || matches[0];
      snapRec = { on: 'base', stud: chosen.stud, receptor: chosen.receptor };
    } else {
      snapRec = { on: orig.snap.on, stud: orig.snap.stud, receptor: orig.snap.receptor };
    }
    changes.push({
      partId: id,
      after: {
        part: cand.part, at: [...cand.at], rot: cand.rot, up: cand.up,
        snot: cand.snot ?? 0, snap: snapRec,
      },
    });
  }

  // Internal clutch index pairs are still identical under the real rotated geometry.
  const spanTipBefore = pairKeys(byId.get('span'), defs['3020'], byId.get('tip'), defs['3024']);
  const spanTipAfter = pairKeys(placedById.get('span'), defs['3020'], placedById.get('tip'), defs['3024']);
  assert.ok(spanTipBefore.length > 0);
  assert.deepEqual(spanTipAfter, spanTipBefore);
  const legSpanBefore = pairKeys(byId.get('legL'), defs['3022'], byId.get('span'), defs['3020']);
  const legSpanAfter = pairKeys(placedById.get('legL'), defs['3022'], placedById.get('span'), defs['3020']);
  assert.ok(legSpanBefore.length > 0);
  assert.deepEqual(legSpanAfter, legSpanBefore);

  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect(changes), {
    base: ['connection'],
    legL: ['connection', 'orientation', 'position'],
    legR: ['connection', 'orientation', 'position'],
    span: ['orientation', 'position'],
    tip: ['orientation', 'position'],
  });
});

test('rotation and side studs: SNOT brick rotates on the same support stud, child follows without connection delta', () => {
  const model = makeSideModel();
  const report = validate(model, catalog);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  const byId = byIdOf(model);
  const base = byId.get('base');
  const snot = byId.get('snot');
  const child = byId.get('child');

  // Real side stud exists and the child really clutches on it.
  const snotConn = partConnectors(snot, defs['4070']);
  assert.equal(snotConn.studs.filter((s) => s.kind === 'side').length, 1);
  const sideIndex = snotConn.studs.find((s) => s.kind === 'side').index;
  const sidePairsBefore = pairKeys(snot, defs['4070'], child, defs['3024']);
  assert.ok(sidePairsBefore.length > 0);
  const basePairsBefore = pairKeys(base, defs['41539'], snot, defs['4070']);
  assert.ok(basePairsBefore.length > 0);

  const snot90 = { ...snot, rot: 90 };
  const child90 = snapPart(snot90, defs['4070'], sideIndex, { part: '3024', rot: 0, up: '+x' }, defs['3024'], 0);
  const afterSnot = {
    part: '4070', at: [...snot.at], rot: 90, up: '+y', snot: snot.snot,
    snap: { on: 'base', stud: 18, receptor: 0, rot: 90, up: '+y' },
  };
  const afterChild = {
    part: '3024', at: [...child90.at], rot: child90.rot, up: child90.up, snot: child90.snot,
    snap: { on: 'snot', stud: sideIndex, receptor: 0, rot: child90.rot, up: child90.up },
  };

  // Real geometry confirms the same internal stud/receptor index pair remains engaged.
  const sidePairsAfter = pairKeys(afterSnot, defs['4070'], afterChild, defs['3024']);
  assert.deepEqual(sidePairsAfter, sidePairsBefore);
  assert.deepEqual(pairKeys(base, defs['41539'], afterSnot, defs['4070']), basePairsBefore);
  assert.notEqual(afterChild.up, child.up, 'side child physically rotates with the brick');

  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([
    { partId: 'snot', after: afterSnot },
    { partId: 'child', after: afterChild },
  ]), {
    child: ['orientation', 'position'],
    snot: ['orientation'],
  });
});

test('underside under:true attachments compare base receptor endpoints and normalize optional fields', () => {
  const model = makeUnderModel();
  const report = validate(model, catalog);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  const byId = byIdOf(model);
  const base = byId.get('base');
  const u1 = byId.get('u1');

  // Real underside geometry: child boxes sit below y=0 while its studs face up into base receptors.
  const uBoxes = partBoxes(u1, defs['3022']);
  assert.ok(uBoxes.length > 0 && uBoxes.every((b) => b.y1 <= 1e-9));
  const baseReceptors = partConnectors(base, defs['41539']).receptors;
  const underPairBefore = pairKeys(base, defs['41539'], u1, defs['3022']).filter((k) => k.startsWith('B-S'));
  assert.ok(underPairBefore.length > 0, 'under:true real connector pairs must exist');
  assert.ok(baseReceptors[0].dir === '+y');

  const under2 = snapPart(base, defs['41539'], 1, { part: '3022', rot: 0, up: '+y' }, defs['3022'], 0, { under: true });
  const after = {
    part: '3022', at: [...under2.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 1, receptor: 0, under: true },
  };
  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([{ partId: 'u1', after }]), {
    base: ['connection'],
    u1: ['connection', 'position'],
  });

  // Normalization: adding explicit rot/up equal to the real pose is not a delta.
  const normalized = {
    part: '3022', at: [...u1.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 0, receptor: 0, under: true, rot: 0, up: '+y' },
  };
  assertDeltas(inspector.inspect([{ partId: 'u1', after: normalized }]), {});

  // A different under-false declaration is a declared anchor change (connection only; same physical pose).
  const declaredFlip = {
    part: '3022', at: [...u1.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 0, receptor: 0, under: false },
  };
  assertDeltas(inspector.inspect([{ partId: 'u1', after: declaredFlip }]), { u1: ['connection'] });

  // Implicit under:true snap (no indices) normalizes to the same explicit anchor without deltas.
  const implicitModel = makeUnderModel();
  implicitModel.parts.find((p) => p.id === 'u1').snap = { on: 'base', under: true };
  const implicitInspector = createFieldDeltaInspector(implicitModel, catalog);
  assertDeltas(implicitInspector.inspect([{ partId: 'u1', after: normalized }]), {});
  assertDeltas(implicitInspector.inspect([{
    partId: 'u1',
    after: {
      part: '3022', at: [...u1.at], rot: 0, up: '+y', snot: 0,
      snap: { on: 'base', stud: 0, receptor: 0, under: true },
    },
  }]), {});
});

test('position covers at, rootAt and snot layer with core numeric epsilon', () => {
  // rootAt layer compared with core distStuds epsilon; omitting snot means zero layer.
  const model = makeSupportModel();
  const base = model.parts.find((p) => p.id === 'base');
  base.rootAt = [0, 0, 0];
  const inspector = createFieldDeltaInspector(model, catalog);
  const pose = (extra) => ({ part: '41539', at: [0, 0, 0], rot: 0, up: '+y', snot: 0, rootAt: [0, 0, 0], ...extra });
  assertDeltas(inspector.inspect([{ partId: 'base', after: pose({}) }]), {});
  assertDeltas(inspector.inspect([{ partId: 'base', after: pose({ rootAt: [1, 0, 0] }) }]), { base: ['position'] });
  assertDeltas(inspector.inspect([{ partId: 'base', after: pose({ rootAt: [0.00001, 0, 0] }) }]), {});
  assertDeltas(inspector.inspect([{ partId: 'base', after: pose({ rootAt: [0.001, 0, 0] }) }]), { base: ['position'] });
  const withoutSnot = pose({});
  delete withoutSnot.snot;
  assertDeltas(inspector.inspect([{ partId: 'base', after: withoutSnot }]), {});

  // snot layer offset moves the real geometry and is reported as position.
  const chain = makeChainModel(false);
  const tip = chain.parts.find((p) => p.id === 'tip');
  const chainInspector = createFieldDeltaInspector(chain, catalog);
  const shifted = poseOf(tip);
  shifted.snot = 1;
  assertDeltas(chainInspector.inspect([{ partId: 'tip', after: shifted }]), {
    span: ['connection'],
    tip: ['connection', 'position'],
  });
});

test('implicit and explicit snap normalization avoids false deltas but detects real anchor moves', () => {
  // baseline implicit {on} -> after explicit indices describing the same physical pair.
  let model = makeChainModel(true);
  assert.deepEqual(validate(model, catalog).errors, []);
  let byId = byIdOf(model);
  let tip = byId.get('tip');
  let span = byId.get('span');
  let inspector = createFieldDeltaInspector(model, catalog);
  const sameExplicit = {
    part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'span', stud: 5, receptor: 0 },
  };
  assertDeltas(inspector.inspect([{ partId: 'tip', after: sameExplicit }]), {});
  // Adding equal optional snap fields (under:false / rot / up / along:0) is still no change.
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: {
      part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0,
      snap: { on: 'span', stud: 5, receptor: 0, under: false, rot: 0, up: '+y', along: 0 },
    },
  }]), {});

  // Negative control: same implicit record but the part is physically moved to another span stud.
  const movedRaw = snapPart(span, defs['3020'], 4, { part: '3024', rot: 0, up: '+y' }, defs['3024'], 0);
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: { part: '3024', at: [...movedRaw.at], rot: 0, up: '+y', snot: 0, snap: { on: 'span' } },
  }]), { span: ['connection'], tip: ['connection', 'position'] });

  // baseline explicit -> after implicit {on} for the same physical pose.
  model = makeChainModel(false);
  byId = byIdOf(model);
  tip = byId.get('tip');
  inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: { part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0, snap: { on: 'span' } },
  }]), {});
  // Normalization also holds when optional declared orientation fields are added.
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: {
      part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0,
      snap: { on: 'span', stud: 5, receptor: 0, rot: 0, up: '+y' },
    },
  }]), {});

  // Dropping the declaration entirely is a declared-anchor change (connection only).
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: { part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0 },
  }]), { tip: ['connection'] });

  // Declared snap orientation that differs from physical orientation is an orientation change.
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: {
      part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0,
      snap: { on: 'span', stud: 5, receptor: 0, rot: 90 },
    },
  }]), { tip: ['orientation'] });

  // Adding a snap declaration on a part that physically already sits at that pair is a connection change.
  model = makeChainModel(false);
  delete model.parts.find((p) => p.id === 'tip').snap;
  byId = byIdOf(model);
  tip = byId.get('tip');
  inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([{
    partId: 'tip',
    after: {
      part: '3024', at: [...tip.at], rot: 0, up: '+y', snot: 0,
      snap: { on: 'span', stud: 5, receptor: 0 },
    },
  }]), { tip: ['connection'] });
});

test('stationary support with no snap record gets connection-only delta at the opposite endpoint (lock use case)', () => {
  const model = makeSupportModel();
  assert.deepEqual(validate(model, catalog).errors, []);
  const byId = byIdOf(model);
  const base = byId.get('base');
  const leg = byId.get('leg');
  assert.equal(Object.hasOwn(base, 'snap'), false, 'stationary support must have no snap record');

  const moved = snapPart(base, defs['41539'], 19, { id: 'leg', part: '3022', rot: 0, up: '+y' }, defs['3022'], 0);
  const after = {
    part: '3022', at: [...moved.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 19, receptor: 0 },
  };
  const inspector = createFieldDeltaInspector(model, catalog);
  const res = inspector.inspect([{ partId: 'leg', after }]);
  assertDeltas(res, { base: ['connection'], leg: ['connection', 'position'] });
  const baseDelta = res.deltas.find((d) => d.partId === 'base');
  assert.deepEqual(baseDelta.fields, ['connection'], 'a stationary support only changes connection, never pose fields');

  // Sanity: the base itself is not a listed change and the new endpoint pair is physically real.
  assert.ok(pairKeys(base, defs['41539'], after, defs['3022']).length > 0);
  assert.equal(pairKeys(base, defs['41539'], leg, defs['3022']).length, pairKeys(base, defs['41539'], after, defs['3022']).length);
});

test('color is only compared when explicit, and never inferred from metadata propagation', () => {
  const model = makeChainModel(false);
  const byId = byIdOf(model);
  const tip = byId.get('tip');

  // Pose-only after (no color) does not change color.
  const inspector = createFieldDeltaInspector(model, catalog);
  assertDeltas(inspector.inspect([{ partId: 'tip', after: poseOf(tip) }]), {});

  // Spread-on-original with the same color does not change color.
  assertDeltas(inspector.inspect([{ partId: 'tip', after: clone(tip) }]), {});

  // Explicit color difference is detected.
  const recolored = { ...clone(tip), color: 99 };
  assertDeltas(inspector.inspect([{ partId: 'tip', after: recolored }]), { tip: ['color'] });
});

test('mechanism and metadata edits are refused while harmless identical metadata is accepted', () => {
  const model = makeChainModel(false);
  const byId = byIdOf(model);
  const tip = byId.get('tip');
  const inspector = createFieldDeltaInspector(model, catalog);

  // Identical metadata carried on an otherwise unchanged pose is fine.
  assertDeltas(inspector.inspect([{ partId: 'tip', after: clone(tip) }]), {});

  const cases = [
    ['metadata-edit', { ...clone(tip), status: 'inferred' }],
    ['metadata-edit', { ...clone(tip), step: 9 }],
    ['mechanism-edit', { ...clone(tip), pose: 'seated-v1' }],
    ['mechanism-edit', { ...clone(tip), connectorFrame: 'ldraw' }],
    ['mechanism-edit', { ...clone(tip), mechanisms: [] }],
  ];
  for (const [code, after] of cases) {
    assertError(inspector.inspect([{ partId: 'tip', after }]), code, 'tip');
  }
});

test('malformed candidate inputs return compact structured errors and never throw', () => {
  const model = makeChainModel(false);
  const inspector = createFieldDeltaInspector(model, catalog);
  const byId = byIdOf(model);
  const tip = byId.get('tip');
  const baseAfter = poseOf(tip);

  const cases = [
    ['invalid-change-list', 'not-an-array', undefined],
    ['invalid-change-entry', [null], undefined],
    ['invalid-change-entry', [42], undefined],
    ['invalid-part-id', [{ after: baseAfter }], undefined],
    ['unknown-part-id', [{ partId: 'ghost', after: baseAfter }], 'ghost'],
    ['duplicate-change', [{ partId: 'tip', after: baseAfter }, { partId: 'tip', after: baseAfter }], 'tip'],
    ['invalid-after', [{ partId: 'tip' }], 'tip'],
    ['invalid-after', [{ partId: 'tip', after: [] }], 'tip'],
    ['forged-part-id', [{ partId: 'tip', after: { ...baseAfter, id: 'span' } }], 'tip'],
    ['invalid-after-part', [{ partId: 'tip', after: { at: [0, 0, 0], rot: 0, up: '+y' } }], 'tip'],
    ['unknown-definition', [{ partId: 'tip', after: { ...baseAfter, part: 'NO_SUCH_PART' } }], 'tip'],
    ['invalid-after-geometry', [{ partId: 'tip', after: { part: '3024', rot: 0, up: '+y' } }], 'tip'],
    ['invalid-after-geometry', [{ partId: 'tip', after: { ...baseAfter, at: [0, 'x', 0] } }], 'tip'],
    ['invalid-after-geometry', [{ partId: 'tip', after: { ...baseAfter, rootAt: [0, 0] } }], 'tip'],
    ['invalid-after-geometry', [{ partId: 'tip', after: { ...baseAfter, snot: 'x' } }], 'tip'],
    ['invalid-orientation', [{ partId: 'tip', after: { ...baseAfter, rot: 45 } }], 'tip'],
    ['invalid-orientation', [{ partId: 'tip', after: { ...baseAfter, up: '+w' } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: 'span' } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5 } } }], 'tip'],
    ['invalid-snap-index', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: '5', receptor: 0 } } }], 'tip'],
    ['invalid-snap-index', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: -1 } } }], 'tip'],
    ['invalid-snap-index', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 999, receptor: 0 } } }], 'tip'],
    ['invalid-snap-index', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 999 } } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 0, extra: 1 } } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 0, under: 'yes' } } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 0, rot: 45 } } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 0, up: '+w' } } }], 'tip'],
    ['invalid-snap', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'span', stud: 5, receptor: 0, along: 'x' } } }], 'tip'],
    ['invalid-snap-self', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'tip', stud: 0, receptor: 0 } } }], 'tip'],
    ['invalid-snap-on', [{ partId: 'tip', after: { ...baseAfter, snap: { on: 'ghost', stud: 0, receptor: 0 } } }], 'tip'],
    ['metadata-edit', [{ partId: 'tip', after: { ...clone(tip), step: 9 } }], 'tip'],
  ];

  for (const [code, changes, partId] of cases) {
    let res;
    assert.doesNotThrow(() => { res = inspector.inspect(changes); });
    assertError(res, code, partId ?? null);
    // Repeated calls are deterministic and errors are sorted.
    assert.deepEqual(inspector.inspect(changes), res);
    for (let i = 1; i < res.errors.length; i += 1) {
      const a = `${res.errors[i - 1].partId || ''}\u0000${res.errors[i - 1].code}\u0000${res.errors[i - 1].msg}`;
      const b = `${res.errors[i].partId || ''}\u0000${res.errors[i].code}\u0000${res.errors[i].msg}`;
      assert.ok(a <= b, 'errors must be deterministically sorted');
    }
  }
});

test('invalid baseline models fail closed with structured errors and never throw', () => {
  const chain = makeChainModel(false);
  const base = chain.parts.find((p) => p.id === 'base');
  const tip = chain.parts.find((p) => p.id === 'tip');

  const leg = chain.parts.find((p) => p.id === 'leg');
  const span = chain.parts.find((p) => p.id === 'span');
  const cases = [
    ['baseline-model-invalid', null, [], null],
    ['baseline-model-invalid', { parts: 'nope' }, [], null],
    ['baseline-duplicate-part-id', { parts: [base, { ...tip, id: 'base' }] }, [], 'base'],
    ['baseline-invalid-part-id', { parts: [base, { ...tip, id: ' ' }] }, [], null],
    ['baseline-pose-invalid', { parts: [base, { ...tip, at: [0] }] }, [], 'tip'],
    ['baseline-pose-invalid', { parts: [base, { ...tip, rot: 33 }] }, [], 'tip'],
    ['baseline-definition-missing', { parts: [base, { ...tip, part: 'NO_SUCH_PART' }] }, [{ partId: 'tip', after: poseOf(tip) }], 'tip'],
    ['baseline-snap-index', { parts: [base, leg, span, { ...tip, snap: { on: 'span', stud: 999, receptor: 0 } }] }, [{ partId: 'tip', after: poseOf(tip) }], 'tip'],
    ['baseline-snap-invalid', { parts: [base, leg, span, { ...tip, snap: { on: 'span', stud: 5, receptor: 0, rot: 90 } }] }, [{ partId: 'tip', after: poseOf(tip) }], 'tip'],
    ['baseline-snap-unresolvable', {
      parts: [base, leg, span, { ...tip, at: [0, 5, 0], snap: { on: 'span' } }],
    }, [{ partId: 'tip', after: { part: '3024', at: [0, 5, 0], rot: 0, up: '+y', snap: { on: 'span' } } }], 'tip'],
  ];

  for (const [code, model, changes, partId] of cases) {
    const inspector = createFieldDeltaInspector(model, catalog);
    let res;
    assert.doesNotThrow(() => { res = inspector.inspect(changes); });
    assertError(res, code, partId);
    assert.deepEqual(inspector.inspect(changes), res);
  }
});

test('plausible but physically impossible proposals return deltas (not structural errors)', () => {
  const model = makeSupportModel();
  const inspector = createFieldDeltaInspector(model, catalog);
  const byId = byIdOf(model);
  const base = byId.get('base');
  const leg = byId.get('leg');

  // Moved far away but keeps an in-range declared anchor: physically impossible, structurally valid.
  const far = {
    part: '3022', at: [40, 1, 40], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 18, receptor: 0 },
  };
  assertDeltas(inspector.inspect([{ partId: 'leg', after: far }]), {
    base: ['connection'],
    leg: ['connection', 'position'],
  });

  // Same pose, explicit declared anchor changed to another in-range pair: declared change only.
  const declaredOther = {
    part: '3022', at: [...leg.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'base', stud: 0, receptor: 0 },
  };
  const res = inspector.inspect([{ partId: 'leg', after: declaredOther }]);
  expectOk(res);
  assert.deepEqual(res.deltas, [{ partId: 'leg', fields: ['connection'] }]);
  assert.ok(pairKeys(base, defs['41539'], leg, defs['3022']).length > 0);
});

test('caller-supplied boundaryPairs and other claims are ignored (never trusted)', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const span = byId.get('span');
  const moved = snapPart(span, defs['3020'], 4, { part: '3024', rot: 0, up: '+y' }, defs['3024'], 0);
  const after = {
    part: '3024', at: [...moved.at], rot: 0, up: '+y', snot: 0,
    snap: { on: 'span', stud: 4, receptor: 0 },
  };
  const inspector = createFieldDeltaInspector(model, catalog);
  const plain = inspector.inspect([{ partId: 'tip', after }]);
  const claimed = inspector.inspect([{
    partId: 'tip',
    after,
    boundaryPairs: [{ memberId: 'tip', outsideId: 'span', before: [], after: [] }],
    ok: true,
    deltas: [],
    fieldChecks: { examined: 0, blocked: 0 },
  }]);
  assert.deepEqual(claimed, plain);
  assertDeltas(claimed, { span: ['connection'], tip: ['connection', 'position'] });

  // Smuggling a non-geometric claim inside after is refused as a metadata edit.
  const smuggled = inspector.inspect([{
    partId: 'tip',
    after: { ...after, boundaryPairs: [] },
  }]);
  assertError(smuggled, 'metadata-edit', 'tip');
});

test('deterministic sorted output and repeated queue inspection are stable', () => {
  const model = makeJointModel();
  const byId = byIdOf(model);
  const inspector = createFieldDeltaInspector(model, catalog);
  const span = byId.get('span');
  const tip = byId.get('tip');
  const legL = byId.get('legL');

  const movedTip = snapPart(span, defs['3020'], 4, { part: '3024', rot: 0, up: '+y' }, defs['3024'], 0);
  const queue = [
    [{ partId: 'tip', after: { part: '3024', at: [...movedTip.at], rot: 0, up: '+y', snot: 0, snap: { on: 'span', stud: 4, receptor: 0 } } }],
    [{ partId: 'legL', after: { part: '271', at: [...legL.at], rot: 0, up: '+y', snot: 0, snap: legL.snap } }],
    [],
    [{ partId: 'ghost', after: poseOf(tip) }],
  ];
  const baselineModel = clone(model);
  const first = queue.map((changes) => inspector.inspect(changes));
  const second = queue.map((changes) => inspector.inspect(changes));
  assert.deepEqual(second, first);
  assert.deepEqual(model, baselineModel, 'inspector must not modify the model');
  assertDeltas(first[0], { span: ['connection'], tip: ['connection', 'position'] });
  assertDeltas(first[1], { legL: ['identity'] });
  assert.deepEqual(first[2], { ok: true, errors: [], deltas: [] });
  assert.equal(first[3].ok, false);
  for (const res of first) {
    for (let i = 1; i < res.deltas.length; i += 1) {
      assert.ok(res.deltas[i - 1].partId < res.deltas[i].partId, 'deltas sorted by partId');
    }
    for (const d of res.deltas) {
      assert.deepEqual(d.fields, [...d.fields].sort(), 'fields sorted');
      assert.ok(d.fields.length > 0, 'deltas never carry empty field lists');
    }
  }
});
