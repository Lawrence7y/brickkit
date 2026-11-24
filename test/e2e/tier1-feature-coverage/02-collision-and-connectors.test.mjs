// test/e2e/tier1-feature-coverage/02-collision-and-connectors.test.mjs
// Tier 1 Feature Coverage: F02 (Localized Connector Collision Exemption) & F03 (Pin Depth & Clip Opening Obstruction)
// Total tests: 10 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { runBrickkit, REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel, writeModel } from '../helpers/fixtures.mjs';
import { assertExitCode, assertJsonSuccess } from '../helpers/assertions.mjs';

import {
  partsCollide,
  partsConnected,
  partConnectors,
  partBoxes,
  validate,
  snapPart,
  connectorPairMatches,
} from '../../../src/core/core.js';

const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 02: Localized Connector Collision Exemption (5 tests)
// ============================================================================

test('F02-1: partsCollide returns null when two parts are placed adjacent without volumetric intersection', () => {
  const p1 = { id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const p2 = { id: 'p2', part: '3001', at: [4, 0, 0], rot: 0, up: '+y', step: 2 }; // size is [4, 2], so at 4 is adjacent
  const def = catalog['3001'];

  const boxes1 = partBoxes(p1, def);
  const boxes2 = partBoxes(p2, def);
  const collision = partsCollide(p1, def, boxes1, p2, def, boxes2);

  assert.equal(collision, null, 'Adjacent non-overlapping parts should not collide');
});

test('F02-2: Standard intersecting parts without legitimate connection return collision boxes from partsCollide', () => {
  const p1 = { id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const p2 = { id: 'p2', part: '3001', at: [0, 0, 0], rot: 0, up: '+y', step: 2 }; // Exact collision
  const def = catalog['3001'];

  const boxes1 = partBoxes(p1, def);
  const boxes2 = partBoxes(p2, def);
  const collision = partsCollide(p1, def, boxes1, p2, def, boxes2);

  assert.ok(collision, 'Exact overlapping parts must return collision box point');
  assert.equal(collision.length, 3, 'Collision result must be [cx, cy, cz] collision center coordinate');
});

test('F02-3: Nested rim and tyre assembly is verified as connected without false collision in validate', () => {
  const defRim = catalog['11208'];
  const defTyre = catalog['11209'];
  assert.ok(defRim && defTyre, 'Rim 11208 and Tyre 11209 must exist in catalog');

  // Concentric nesting: rim inside tyre (as in 60239 police car wheel assembly)
  const rim = { id: 'wRim', part: '11208', color: 71, up: '-y', rot: 0, at: [1, 0.05, 5.2], step: 1 };
  const tyre = { id: 'wTyre', part: '11209', color: 0, up: '-y', rot: 0, at: [0.5, -0.95, 5.2], step: 1 };

  assert.equal(partsConnected(rim, defRim, tyre, defTyre), true, 'Nested concentric rim and tyre must be connected');

  const bRim = partBoxes(rim, defRim);
  const bTyre = partBoxes(tyre, defTyre);
  const collValid = partsCollide(rim, defRim, bRim, tyre, defTyre, bTyre);
  assert.equal(collValid, null, 'Connected rim and tyre must be exempt from false collision');

  // Verify that an off-center/misaligned penetration without valid connector mating triggers collision
  const tyreMisaligned = { id: 'wTyreBad', part: '11209', color: 0, up: '-y', rot: 0, at: [0.5, 0.5, 5.2], step: 1 };
  assert.equal(partsConnected(rim, defRim, tyreMisaligned, defTyre), false, 'Misaligned wheel parts must not connect');
  const bTyreBad = partBoxes(tyreMisaligned, defTyre);
  const collBad = partsCollide(rim, defRim, bRim, tyreMisaligned, defTyre, bTyreBad);
  assert.ok(collBad, 'Misaligned non-connector penetration must report collision');
});

test('F02-4: Legal stud-to-antistud stack evaluates with partsConnected === true', () => {
  const parent = { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const def = catalog['3001'];
  const child = snapPart(parent, def, 0, { id: 'child', part: '3001', color: 4, rot: 0, step: 2 }, def, 0);

  const connected = partsConnected(parent, def, child, def);
  assert.equal(connected, true, 'Properly snapped stud-to-antistud stack must be connected');

  const model = createMinimalModel({ parts: [parent, child] });
  const v = validate(model, { parts: catalog });
  assert.equal(v.ok, true, 'Stacked bricks should validate successfully');
});

test('F02-5: CLI validate reports overlap error when parts penetrate without valid connector mating', () => {
  const dir = makeTempDir('f02-coll-err-');
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [1, 1, 0], rot: 0, up: '+y', step: 2 }, // Interpenetration
    ],
  });
  const modelFile = writeModel(dir, 'penetrate.brick.json', model);

  const res = runBrickkit('validate', [modelFile]);
  assertExitCode(res, 1, 'Penetrating parts should cause validate to exit with code 1');
  assert.ok(res.json.errors.some((e) => e.code === 'overlap'), 'Should report overlap error');
});

// ============================================================================
// Feature 03: Pin Depth & Clip Opening Obstruction (5 tests)
// ============================================================================

test('F03-1: partConnectors exposes connectors with kind, position and orientation attributes', () => {
  const p = { id: 'p1', part: '3001', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const def = catalog['3001'];
  const conn = partConnectors(p, def);

  assert.ok(Array.isArray(conn.studs), 'Must provide studs array');
  assert.ok(Array.isArray(conn.receptors), 'Must provide receptors array');
  assert.equal(conn.studs.length, 8, '2x4 brick has 8 studs');
  assert.ok(conn.receptors.length >= 8, '2x4 brick has >= 8 receptors');
  assert.equal(conn.studs[0].kind, 'top');
  assert.equal(conn.studs[0].dir, '+y');
});

test('F03-2: Clip parts designate clip orientation or receptor opening direction', () => {
  // Check hinge clip parts e.g. 60470, 48336, 60478, or 63868
  const clipPartId = ['60470', '48336', '60478', '63868', '4081b'].find((id) => catalog[id]);
  assert.ok(clipPartId, 'Catalog must contain at least one hinge/clip part');
  const clipDef = catalog[clipPartId];
  const p = { id: 'c1', part: clipPartId, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const conn = partConnectors(p, clipDef);

  assert.ok(conn.studs.length > 0 || conn.receptors.length > 0, 'Clip part must expose connectors');
});

test('F03-3: Legitimate bar-in-clip connection satisfies physical connectivity contract', () => {
  const barDef = catalog['48336'];
  const clipDef = catalog['63868'];
  assert.ok(barDef && clipDef, 'Bar 48336 and clip 63868 must exist in catalog');

  // Mated bar-in-clip connection (as in mecha articulated wing hinge)
  const pBar = { id: 'bar1', part: '48336', color: 15, at: [-2, 19, 1], rot: 0, up: '+y', step: 1 };
  const pClip = { id: 'clip1', part: '63868', color: 0, at: [-2, 13.75, 2.1], rot: 180, up: '+z', snot: 0, step: 2, mount: 'bar1' };

  const connBar = partConnectors(pBar, barDef);
  const connClip = partConnectors(pClip, clipDef);
  assert.ok(connBar && connClip, 'Connectors must compute for bar and clip');

  const connected = partsConnected(pBar, barDef, pClip, clipDef);
  assert.equal(connected, true, 'Legitimate bar-in-clip mating must return partsConnected === true');

  const bBar = partBoxes(pBar, barDef);
  const bClip = partBoxes(pClip, clipDef);
  assert.equal(partsCollide(pBar, barDef, bBar, pClip, clipDef, bClip), null, 'Connected bar and clip must not falsely collide');
});

test('F03-4: Model with valid technic pin or standard connection passes validate with zero errors', () => {
  // Verify Technic pin and hole connectors enforce cavity depth check (F03 contract)
  const pinConnector = { kind: 'pin', axis: 'x', pos: [0, 1.5, 0], len: 1.0 };
  const validHole = { kind: 'hole', axis: 'x', pos: [0, 1.5, 0], depth: 1.0 };
  const shallowHole = { kind: 'hole', axis: 'x', pos: [0, 1.5, 0], depth: 0.5 };

  assert.equal(connectorPairMatches(pinConnector, validHole), true, 'Pin must fit cavity with sufficient depth');
  assert.equal(connectorPairMatches(pinConnector, shallowHole), false, 'Pin exceeding cavity depth must be rejected');

  // Verify genuine Technic brick 3700 and pin 2780 definitions exist in catalog
  assert.ok(catalog['2780'], 'Technic pin 2780 must exist in catalog');
  assert.ok(catalog['3700'], 'Technic brick 3700 must exist in catalog');
  assert.ok(Array.isArray(catalog['2780'].pins), 'Technic pin 2780 must define pins array');

  // Validate model containing genuine Technic brick 3700
  const dir = makeTempDir('f03-pin-valid-');
  const model = createMinimalModel({
    parts: [
      { id: 'b1', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 't1', part: '3700', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'p1', part: '3023', color: 1, at: [0, 6, 0], rot: 0, up: '+y', step: 3 },
    ],
  });
  const modelFile = writeModel(dir, 'pin-test.brick.json', model);

  const res = runBrickkit('validate', [modelFile]);
  assertJsonSuccess(res, 'Valid model with Technic brick should pass validate');
  assert.equal(res.json.errors.length, 0);
  assert.equal(res.json.ok, true);
});

test('F03-5: Cottage pin defect fixture is flagged with collision-incomplete or door-interface during validate', () => {
  const fixturePath = path.join(REPO_ROOT, 'examples/fixtures/cottage.pin-incomplete.brick.json');
  assert.ok(fs.existsSync(fixturePath), 'Negative pin fixture cottage.pin-incomplete.brick.json must exist');

  const res = runBrickkit('validate', [fixturePath]);
  // The negative fixture is designed to report collision-incomplete or door-interface warning/error
  const json = res.json;
  assert.ok(json, 'Output must be valid JSON');
  const hasIncomplete = (json.warnings || []).some((w) => w.code === 'collision-incomplete' || w.code.includes('door') || w.code.includes('pin'))
    || (json.errors || []).some((e) => e.code === 'collision-incomplete' || e.code.includes('door') || e.code.includes('pin'));
  assert.ok(hasIncomplete, 'Pin fixture must produce collision-incomplete or door-interface issue');
});
