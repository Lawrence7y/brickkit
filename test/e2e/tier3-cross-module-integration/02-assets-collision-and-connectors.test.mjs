// test/e2e/tier3-cross-module-integration/02-assets-collision-and-connectors.test.mjs
// Tier 3 Cross-Module E2E Integration:
//   - T3-3: assets-v1/overrides runtime loading & rejection -> nested connector exemption vs outside penetration
//   - T3-4: pin cavity depth & clip opening checks -> snapPart locking -> toLDrawWithPose MPD subfile emission

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../helpers/cli.mjs';
import { cleanupAllTempDirs, createMinimalModel, makeTempDir } from '../helpers/fixtures.mjs';
import {
  loadDefinition,
  applyOverrides,
  toCoreCatalog,
  expandConnectorGroups,
  OVERRIDE_SPEC_V2,
} from '../../../src/core/assets-v1/index.js';
import {
  validate,
  partBoxes,
  partsCollide,
  partConnectors,
  connectorPairMatches,
  partsConnected,
  snapPart,
  toLDraw,
} from '../../../src/core/core.js';
import { toLDrawWithPose } from '../../../src/ldraw/derived-export.mjs';

const ASSETS_DIR = path.join(REPO_ROOT, 'catalog/assets-v1');
const OVERRIDES_DIR = path.join(ASSETS_DIR, 'overrides');
const catalog = toCoreCatalog(REPO_ROOT);

after(() => {
  cleanupAllTempDirs();
});

test('T3-3: assets-v1 overrides runtime loading integrates with multi-box partsCollide & validate exemptions', () => {
  // 1) Runtime load with and without overridesDir for bracket 99780
  const base99780 = loadDefinition(ASSETS_DIR, '99780');
  const overridden99780 = loadDefinition(ASSETS_DIR, '99780', { overridesDir: OVERRIDES_DIR });
  assert.ok(overridden99780.collision?.boxes?.length >= 2, 'Override must supply multi-box geometry for 99780');
  assert.notEqual(overridden99780.contentHash, base99780.contentHash, 'Applying v2 override must invalidate contentHash');
  assert.ok(expandConnectorGroups(overridden99780).length > 0, 'Expanded connector groups must remain intact');

  // Invalid override rejection (partId mismatch & missing units)
  const rejRes = applyOverrides(base99780, [
    { spec: OVERRIDE_SPEC_V2, partId: 'other-part', fields: { collision: { units: 'ldu', boxes: [] } } },
    { spec: OVERRIDE_SPEC_V2, partId: '99780', fields: { collision: { boxes: [[0, 20, 0, 8, 0, 20]] } } },
  ]);
  assert.equal(rejRes.rejected.length, 2, 'Malformed or mismatched overrides must be explicitly rejected');

  // 2) Nested bar-in-clip connector inside envelope exempts localized overlap
  const barDef = catalog.parts['48336'];
  const clipDef = catalog.parts['63868'];
  const pBar = { id: 'bar1', part: '48336', color: 15, at: [-2, 19, 1], rot: 0, up: '+y', step: 1 };
  const pClip = { id: 'clip1', part: '63868', color: 0, at: [-2, 13.75, 2.1], rot: 180, up: '+z', snot: 0, step: 2, mount: 'bar1' };

  assert.equal(partsConnected(pBar, barDef, pClip, clipDef), true);
  assert.equal(
    partsCollide(pBar, barDef, partBoxes(pBar, barDef), pClip, clipDef, partBoxes(pClip, clipDef)),
    null,
    'Nested connector interface envelope must exempt mated bar+clip contact'
  );

  // 3) Solid part intersecting outside nested connector envelope triggers collision + validate error
  const intruder = { id: 'solid1', part: '3004', color: 4, at: [-2, 17, 1], rot: 0, up: '+y', step: 3 };
  const collideAt = partsCollide(
    pBar, barDef, partBoxes(pBar, barDef),
    intruder, catalog.parts['3004'], partBoxes(intruder, catalog.parts['3004'])
  );
  assert.ok(Array.isArray(collideAt), 'Non-connector penetration outside envelope must report collision coordinate');

  const invalidModel = createMinimalModel({ parts: [pBar, intruder] });
  const vRes = validate(invalidModel, catalog);
  assert.equal(vRes.ok, false);
  assert.ok(vRes.errors.some((e) => e.code === 'overlap'), 'validate must emit overlap error for outside collision');
});

test('T3-4: Pin depth & clip opening checks + snapPart + toLDrawWithPose MPD pose subfile export', () => {
  makeTempDir('t3-pose-export-');

  // 1) Pin depth & clip orientation boundary contract
  const pin = { kind: 'pin', axis: 'z', pos: [0, 1.5, 0], len: 1.0 };
  const holeDeep = { kind: 'hole', axis: 'z', pos: [0, 1.5, 0], depth: 1.0 };
  const holeShallow = { kind: 'hole', axis: 'z', pos: [0, 1.5, 0], depth: 0.4 };
  assert.equal(connectorPairMatches(pin, holeDeep), true);
  assert.equal(connectorPairMatches(pin, holeShallow), false, 'Pin deeper than cavity depth must be rejected');

  const bar = { kind: 'bar', axis: 'x', pos: [0.4, 2, 0], span: 0.5 };
  const clipFront = { kind: 'clip', axis: 'x', pos: [0, 2, 0], dir: '+x' };
  const clipBack = { kind: 'clip', axis: 'x', pos: [0, 2, 0], dir: '-x' };
  assert.equal(connectorPairMatches(bar, clipFront), true, 'Clip opening facing bar must mate');
  assert.equal(connectorPairMatches(bar, clipBack), false, 'Clip opening facing away from bar must reject');

  // 2) snapPart exact attachment onto stacked brick
  const base = { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const snappedTop = {
    id: 'p2',
    ...snapPart(base, catalog.parts['3001'], 0, { part: '3024', color: 14, rot: 0, step: 2 }, catalog.parts['3024'], 0),
  };
  assert.equal(
    partsConnected(base, catalog.parts['3001'], snappedTop, catalog.parts['3024']),
    true,
    'snapPart placement must establish real stud-to-antistud connection'
  );
  assert.equal(
    partsCollide(base, catalog.parts['3001'], partBoxes(base, catalog.parts['3001']),
      snappedTop, catalog.parts['3024'], partBoxes(snappedTop, catalog.parts['3024'])),
    null
  );

  // 3) toLDrawWithPose exports inline MPD subfiles for posed minifig assembly (73200 + 76382)
  const posedModel = {
    meta: { name: 't3-posed-minifig', front: '+z' },
    parts: [
      { id: 'base', part: '3022', color: 71, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'legs', part: '73200', pose: 'seated-v1', color: 1, at: [0, 1, 0], rot: 0, up: '+y', step: 2 },
      { id: 'torso', part: '76382', pose: 'arms-forward-v1', color: 4, at: [0, 4.5, 0], rot: 0, up: '+y', step: 3 },
    ],
  };

  const exp = toLDrawWithPose(posedModel, catalog, { root: REPO_ROOT, toLDraw });
  assert.equal(exp.ok, true, `toLDrawWithPose failed: ${JSON.stringify(exp)}`);
  assert.equal(exp.format, 'mpd', 'Posed assembly must emit multi-part MPD');
  assert.ok(exp.poseSubfiles.some((s) => s.name.includes('73200-seated-v1')), 'Must inline 73200-seated-v1 subfile');
  assert.ok(exp.poseSubfiles.some((s) => s.name.includes('76382-arms-forward-v1')), 'Must inline 76382-arms-forward-v1 subfile');
  assert.ok(exp.poseSubfiles.every((s) => /^[0-9a-f]{64}$/.test(s.sha256)), 'Every pose subfile must record SHA-256');
  assert.match(exp.text, /0\s+FILE\s+.*73200-seated-v1/);
  assert.match(exp.text, /0\s+FILE\s+.*76382-arms-forward-v1/);
  assert.ok(partConnectors(posedModel.parts[1], catalog.parts['73200']).studs.length > 0);
  assert.ok(partConnectors(posedModel.parts[2], catalog.parts['76382']).receptors.length > 0);
});
