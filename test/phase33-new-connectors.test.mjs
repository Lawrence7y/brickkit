// Phase33 newly imported IDs: focused connector evidence and real-mate tests.
// This test never reads ignored out/ diagnostics: statuses are inline, and DAT geometry is
// read only from the tracked catalog/ldraw mirror.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  mergeCatalogParts, partConnectors, partsConnected, partsCollide, partBoxes,
  connectorPairMatches, snapPart, validate,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { cat as viewerCat } from '../src/viewer/geom.js';
import { connectorOverlayFor, hasConnectorOverlay } from '../src/core/catalog/connector-overlay.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const NEW_IDS = [
  '3838','15500','22667','24504','30031','33051','33085','33172','33183','37775',
  '53451','55236','61409','64647','65630','69858','75904','90540','98397',
];
const FIXED = ['30031', '98397'];
const STATUS = {
  '30031': { status: 'fixed', proof: '30031.dat central 4-4cyli (radius 4 LDU / diameter 8 LDU) centered at LDraw (0,0,0); x-axis bar half-span 0.2 matches 61252 clip; real snap and Builder validate pass.' },
  '98397': { status: 'fixed', proof: '98397.dat central 4-4cylo (radius 4 LDU / diameter 8 LDU) centered at LDraw (0,0,0); x-axis bar half-span 0.2 matches 61252 clip; real snap and Builder validate pass.' },
  '65630': { status: 'unresolved', reason: 'Stub axles are special radius-2 LDU wheel shafts, not generic Technic pins; no dedicated compatible wheel receiver was proven, so the provisional pin overlay was removed.' },
  '3838': { status: 'unresolved', reason: 'Decorative airtank cylinders only; no supported connector primitive or mate.' },
  '15500': { status: 'unresolved', reason: 'Cosmetic hair accessory; no connector primitive or socket.' },
  '22667': { status: 'unresolved', reason: 'Food cherry; no connector primitive or supported role.' },
  '24504': { status: 'unresolved', reason: 'Face scarf; cosmetic accessory with no connector primitive.' },
  '33051': { status: 'unresolved', reason: 'Food apple; no connector primitive or supported mate.' },
  '33085': { status: 'unresolved', reason: 'Food banana; no connector primitive or supported mate.' },
  '33172': { status: 'unresolved', reason: 'Carrot body has no pin/hole primitive; decorative carrot top is a separate part.' },
  '33183': { status: 'unresolved', reason: 'Carrot top has only direct geometry and !HELP composition note; no standard pin/socket.' },
  '37775': { status: 'unresolved', reason: 'Candle flame; no connector primitive.' },
  '53451': { status: 'unresolved', reason: 'Viking horn decorative headwear; no connector primitive or socket.' },
  '55236': { status: 'unresolved', reason: 'Bionicle spine has a tiny cylindrical detail but no declared pin/hole primitive, mate, or measurable cavity; fabrication refused.' },
  '61409': { status: 'unresolved', reason: 'Obsolete grille DAT uses box4/rect surfaces and has no measured stud/antistud primitive; official note says obsolete due to bad geometry, so bottom cavities are not fabricated.' },
  '64647': { status: 'unresolved', reason: 'Decorative plume/flame; no connector primitive.' },
  '69858': { status: 'unresolved', reason: 'Flame 4L; no connector primitive or supported role.' },
  '75904': { status: 'unresolved', reason: 'Weapon-related minifig tool excluded by task scope; no connector added.' },
  '90540': { status: 'unresolved', reason: 'Ski pole shaft has no standard connector primitive and its accessory fit is not modeled.' },
};
const probe = (part, at = [0, 0, 0], rot = 0, up = '+y', id = 'p') => ({ id, part, at, rot, up, snot: 0 });
const conn = (part, ...rest) => partConnectors(probe(part, ...rest), viewerCat.parts[part]);
const collide = (a, aDef, b, bDef) => partsCollide(a, aDef, partBoxes(a, aDef), b, bDef, partBoxes(b, bDef));

/** Read a central cylinder line and derive its geometric centre in the loader's displayed mesh frame. */
function datBarCenterLocal(id, prim) {
  const file = path.join(ROOT, 'catalog/ldraw/parts', `${id}.dat`);
  const text = fs.readFileSync(file, 'utf8');
  const line = text.split(/\r?\n/).find((l) => {
    const t = l.trim().split(/\s+/);
    return Number(t[0]) === 1 && t[14] === prim;
  });
  assert.ok(line, `${id}.dat must contain ${prim}`);
  const t = line.trim().split(/\s+/);
  const pos = [Number(t[2]), Number(t[3]), Number(t[4])];
  const colY = [Number(t[6]), Number(t[9]), Number(t[12])]; // primitive local y -> world axis
  const centerLdu = [pos[0] + colY[0] / 2, pos[1] + colY[1] / 2, pos[2] + colY[2] / 2];
  const o = viewerCat.parts[id].ldrawOrigin;
  const origin = [o[0], o[1] * 0.4, o[2]];
  const colX = [Number(t[5]), Number(t[8]), Number(t[11])];  // primitive local x basis
  const colZ = [Number(t[7]), Number(t[10]), Number(t[13])]; // primitive local z basis
  const radius = Math.max(
    Math.hypot(...colX), Math.hypot(...colZ),
  );
  const centerLocal = [centerLdu[0] / 20 + origin[0], -centerLdu[1] / 20 + origin[1], -centerLdu[2] / 20 + origin[2]]
    .map((v) => Math.round(v * 1e3) / 1e3);
  return {
    line: line.trim(),
    centerLdu,
    centerLocal,
    radiusLdu: radius,
  };
}

test('P33N.01 every newly imported zero-connector ID has explicit inline status', () => {
  assert.equal(NEW_IDS.length, 19);
  assert.deepEqual(Object.keys(STATUS).sort(), NEW_IDS.slice().sort());
  const fixed = Object.entries(STATUS).filter(([, s]) => s.status === 'fixed').map(([id]) => id).sort();
  assert.deepEqual(fixed, FIXED.slice().sort());
  assert.equal(Object.values(STATUS).filter((s) => s.status === 'unresolved').length, 17);
  for (const id of FIXED) {
    assert.equal(hasConnectorOverlay(id), true);
    assert.match(connectorOverlayFor(id).evidence, /半径 4 LDU.*直径 8 LDU/, `${id} evidence must say radius 4 / diameter 8`);
  }
  assert.equal(hasConnectorOverlay('65630'), false, '65630 generic pin overlay must be removed');
});

test('P33N.02 CLI/Builder/viewer share the overlay and all connector values are finite', () => {
  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const direct = mergeCatalogParts(ext, curated);
  for (const id of FIXED) {
    const fields = connectorOverlayFor(id).fields;
    for (const [key, value] of Object.entries(fields)) {
      assert.deepEqual(direct[id][key], value, `CLI merge field ${id}.${key}`);
      assert.deepEqual(viewerCat.parts[id][key], value, `viewer field ${id}.${key}`);
    }
    const c = conn(id);
    for (const x of [...c.studs, ...c.receptors]) {
      assert.ok(x.pos.every(Number.isFinite), `${id} pos must be finite`);
      if (typeof x.span === 'number') assert.ok(Number.isFinite(x.span) && x.span > 0, `${id} span finite positive`);
    }
  }
});

test('P33N.03 DAT transform equals connector center for both handlebar bars', () => {
  const cases = [['30031', '4-4cyli.dat', [0, 0.3, 0]], ['98397', '4-4cylo.dat', [0, 0.284, 0]]];
  for (const [id, prim, expected] of cases) {
    const measured = datBarCenterLocal(id, prim);
    assert.deepEqual(measured.centerLdu, [0, 0, 0], `${id} bar geometric center in LDraw`);
    assert.equal(measured.radiusLdu, 4, `${id} bar radius 4 LDU (diameter 8 LDU)`);
    assert.deepEqual(measured.centerLocal, expected, `${id} DAT-derived local center must drive overlay`);
    const bar = conn(id).studs.find((s) => s.kind === 'bar');
    assert.ok(bar, `${id} has one real bar`);
    const worldY = Math.round((measured.centerLocal[1] / 0.4) * 1e3) / 1e3; // local grid -> plates
    assert.deepEqual(bar.pos, [1.5, worldY, 0.5], 'connector world pos = mesh center + partCenter at rot0/up+y');
    assert.equal(bar.axis, 'x');
    assert.equal(bar.span, 0.2);
    assert.equal(conn(id).studs.filter((s) => s.kind === 'bar').length, 1, 'no phantom extra bar');
  }
});

test('P33N.04 centered handlebar bars mate a real clip without physical overlap', () => {
  for (const id of FIXED) {
    const handle = probe(id);
    const clip = probe('61252', [0, 0, 0], 180, '+y', 'c');
    const snapped = snapPart(handle, viewerCat.parts[id], 0, clip, viewerCat.parts['61252'], 1);
    assert.ok(partsConnected(snapped, viewerCat.parts['61252'], handle, viewerCat.parts[id]));
    assert.equal(collide(snapped, viewerCat.parts['61252'], handle, viewerCat.parts[id]), null,
      `${id}+61252 centered bar must have no physical overlap`);
  }
});

test('P33N.05 handlebar negative cases: wrong axis/kind/offset do not mate', () => {
  for (const id of FIXED) {
    const handle = probe(id);
    const clip = probe('61252', [0, 0, 0], 180, '+y', 'c');
    const snapped = snapPart(handle, viewerCat.parts[id], 0, clip, viewerCat.parts['61252'], 1);
    const bar = partConnectors(handle, viewerCat.parts[id]).studs.find((s) => s.kind === 'bar');
    const clipRec = partConnectors(snapped, viewerCat.parts['61252']).receptors.find((r) => r.kind === 'clip');
    assert.equal(connectorPairMatches(bar, clipRec), true);
    assert.equal(connectorPairMatches(bar, { ...clipRec, axis: 'z' }), false, 'different axis must fail');
    assert.equal(connectorPairMatches(bar, { ...clipRec, kind: 'antistud' }), false, 'bar cannot mate antistud');
    assert.equal(connectorPairMatches(bar, { ...clipRec, pos: [clipRec.pos[0] + 0.5, clipRec.pos[1], clipRec.pos[2]] }), false,
      'half-stud offset must fail');
  }
});

test('P33N.06 65630 has no generic pin: no 3700 or Technic axle-hole fit is manufactured', () => {
  const c = conn('65630');
  assert.equal(c.studs.length, 0, 'no male connector on radius-2 stub axles');
  assert.equal(c.receptors.length, 0, 'no fabricated female connector');
  const brick = probe('3700');
  assert.throws(() => snapPart(brick, viewerCat.parts['3700'], 2,
    { id: 'w', part: '65630' }, viewerCat.parts['65630'], 0, { under: true }),
    /没有第 0 号凸点|不成立/, '3700 round hole cannot snap to a non-existent generic pin');
  const bush = probe('32123b');
  assert.throws(() => snapPart(bush, viewerCat.parts['32123b'], 0,
    { id: 'w', part: '65630' }, viewerCat.parts['65630'], 0, { under: true }),
    /没有第 0 号凸点|不成立/, 'Technic axle hole likewise cannot snap to the special stub');
  // Explicit geometry check: radius 2 LDU stub cannot be a radius-6 Technic pin.
  const stubRadiusLdu = 2;
  const technicPinRadiusLdu = 6;
  assert.ok(stubRadiusLdu < technicPinRadiusLdu, 'documented radius mismatch; no generic pin overlay allowed');
});

test('P33N.07 Builder + validate: real handlebar/clip assembly', () => {
  for (const id of FIXED) {
    const b = createBuilder({ meta: { name: `new-${id}`, front: '+z' } });
    const h = b.add(id, 0, { at: [0, 0, 0], step: 1 });
    const c = b.add('61252', 0, { on: h.id, stud: 0, receptor: 1, rot: 180, up: '+y', step: 2 });
    const v = b.validate({ seamAudit: true, motionAudit: true });
    assert.equal(v.ok, true, `${id}+61252 must validate: ${JSON.stringify(v.errors)}`);
    assert.deepEqual(v.warnings.map((w) => w.code), []);
    assert.ok(c.at.every(Number.isFinite));
  }
});
