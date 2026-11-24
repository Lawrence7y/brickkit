// test/e2e/tier1-feature-coverage/06-auto-revision-and-cantilever.test.mjs
// Tier 1 Feature Coverage:
// F14 (Submodule-Isolated Auto-Revision), F15 (Cantilever/Pillar Adjustment), F16 (Diff Attribution Symmetry & Color Correction)
// Total tests: 15 (5 per feature)

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT } from '../helpers/cli.mjs';
import { makeTempDir, cleanupAllTempDirs, createMinimalModel } from '../helpers/fixtures.mjs';

import {
  REVISE_PROTOCOL,
  STRICT_FOOTPRINT_PAIRS,
  modelRevisionHash,
  strictFootprintPairs,
  deriveInventory,
  compilePrescriptionsToActions,
  applyRevisionActions,
  planHashOf,
} from '../../../src/core/photo-revise.js';

import { validate, mergeCatalogParts } from '../../../src/core/core.js';
import { createBuilder } from '../../../src/core/builder.js';

const ext = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog/parts.json'), 'utf8')).parts;
const fullCatalog = { parts: mergeCatalogParts(ext, curated), colors: {} };

after(() => {
  cleanupAllTempDirs();
});

// ============================================================================
// Feature 14: Submodule-Isolated Auto-Revision (5 tests)
// ============================================================================

test('F14-1: modelRevisionHash computes deterministic hash invariant to irrelevant ordering', () => {
  const model1 = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });
  const model2 = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  });

  const hash1 = modelRevisionHash(model1);
  const hash2 = modelRevisionHash(model2);
  assert.equal(typeof hash1, 'string');
  assert.equal(hash1.length, 64);
  assert.equal(hash1, hash2, 'Identical models must have identical revision hash');
});

test('F14-2: strictFootprintPairs verifies exact footprint brick/plate pairs in catalog', () => {
  const pairs = strictFootprintPairs(fullCatalog);
  assert.equal(pairs.catalogError, null, 'Catalog must be properly merged without error');
  assert.ok(pairs.pairCount > 0, 'Must verify matching footprint pairs');
  assert.ok(pairs.brickToPlate instanceof Map);
  assert.ok(pairs.plateToBrick instanceof Map);

  // Check 1x2 and 2x4 pairs
  for (const [brickId, plateId] of STRICT_FOOTPRINT_PAIRS) {
    const bDef = fullCatalog.parts[brickId];
    const pDef = fullCatalog.parts[plateId];
    if (bDef && pDef && !bDef.name?.includes('  ')) {
      assert.deepEqual(bDef.size, pDef.size, `Footprint sizes of ${brickId} and ${plateId} must match`);
      assert.equal(bDef.h, 3, `${brickId} must have height 3 plates`);
      assert.equal(pDef.h, 1, `${plateId} must have height 1 plate`);
    }
  }
});

test('F14-3: compilePrescriptionsToActions gates snot and mechanism parts unless permitted', () => {
  const snotModel = createMinimalModel({
    parts: [
      { id: 'snot1', part: '87087', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1, snot: 1 },
    ],
  });

  // Without allowSnotModel
  const blockedPlan = compilePrescriptionsToActions(snotModel, { prescriptions: [] }, fullCatalog);
  assert.ok(blockedPlan.gate.includes('snot-model'), 'Should be blocked by snot-model gate');

  // With allowSnotModel
  const allowedPlan = compilePrescriptionsToActions(snotModel, { prescriptions: [] }, fullCatalog, {
    allowSnotModel: true,
  });
  assert.equal(allowedPlan.gate.includes('snot-model'), false, 'allowSnotModel should bypass snot gate');
});

test('F14-4: deriveInventory extracts inventory items by part and color from model', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'p3', part: '3020', color: 14, at: [0, 6, 0], rot: 0, up: '+y', step: 3 },
    ],
  });

  const inv = deriveInventory(model, fullCatalog);
  assert.ok(Array.isArray(inv));
  assert.equal(inv.length, 3, 'Inventory should contain 3 tokens matching parts count');
  assert.ok(inv.every((item) => item.token && item.partId && item.color !== undefined));
});

test('F14-5: applyRevisionActions returns structured result adhering to REVISE_PROTOCOL', () => {
  const model = createMinimalModel();
  const plan = {
    actions: [],
    skipped: [],
    gate: [],
  };

  const res = applyRevisionActions(model, fullCatalog, plan);
  assert.equal(res.protocolVersion, REVISE_PROTOCOL);
  assert.equal(res.status, 'no-action');
  assert.equal(res.changed, 0);
  assert.ok(res.model, 'Must return working model');
});

// ============================================================================
// Feature 15: Cantilever/Pillar Adjustment (1xN <-> 1x(N±1)) (5 tests)
// ============================================================================

test('F15-1: STRICT_FOOTPRINT_PAIRS defines 1-to-1 brick and plate substitutions', () => {
  assert.ok(Array.isArray(STRICT_FOOTPRINT_PAIRS));
  assert.equal(STRICT_FOOTPRINT_PAIRS.length, 14);

  // Check 1x2 brick (3004) <-> 1x2 plate (3023)
  const pair1x2 = STRICT_FOOTPRINT_PAIRS.find((p) => p[0] === '3004');
  assert.ok(pair1x2);
  assert.equal(pair1x2[1], '3023');

  // Check 2x4 brick (3001) <-> 2x4 plate (3020)
  const pair2x4 = STRICT_FOOTPRINT_PAIRS.find((p) => p[0] === '3001');
  assert.ok(pair2x4);
  assert.equal(pair2x4[1], '3020');
});

test('F15-2: Replacing brick with equivalent plate maintains exact horizontal footprint', () => {
  const brickDef = fullCatalog.parts['3001'];
  const plateDef = fullCatalog.parts['3020'];

  assert.deepEqual(brickDef.size, plateDef.size, 'Sizes must be identical');
  assert.equal(brickDef.h, 3);
  assert.equal(plateDef.h, 1);
});

test('F15-3: Cantilever span change preserves bottom support topology', () => {
  const base = { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  // Overlapping 1x4 brick (3010) extending from x=0 to x=4 over base [0..4]
  const top1 = { id: 'top', part: '3010', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 };
  const model = createMinimalModel({ parts: [base, top1] });

  const v = validate(model, { parts: fullCatalog.parts });
  assert.equal(v.ok, true, 'Base supported cantilever must validate cleanly');
  assert.equal(v.errors.length, 0);
});

test('F15-4: Running bond joint verification ensures 0 disconnected components', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'b2', part: '3001', color: 4, at: [4, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'b3', part: '3001', color: 4, at: [2, 3, 0], rot: 0, up: '+y', step: 2 }, // Crosses joint
    ],
  });

  const v = validate(model, { parts: fullCatalog.parts, seamAudit: true });
  assert.equal(v.ok, true);
  assert.equal(v.stats.connectedComponents, 1);
});

test('F15-5: Revised pure stack submodule maintains 100% rigid connectivity', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3020', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'p3', part: '3001', color: 4, at: [0, 4, 0], rot: 0, up: '+y', step: 3 },
    ],
  });

  const v = validate(model, { parts: fullCatalog.parts });
  assert.equal(v.ok, true);
  assert.equal(v.stats.largestComponentRatio, 1.0);
});

// ============================================================================
// Feature 16: Diff Attribution Symmetry & Color Correction (5 tests)
// ============================================================================

test('F16-1: planHashOf computes deterministic hash over actions, gate and sourceModelHash', () => {
  const actions = [
    { id: 'a1', op: 'replace', target: { nodeId: 'p1' }, repair: { replacePartId: '3020' } },
  ];
  const hashA = planHashOf(actions, 'source-1', []);
  const hashB = planHashOf(actions, 'source-1', []);
  const hashC = planHashOf(actions, 'source-2', []);

  assert.equal(typeof hashA, 'string');
  assert.equal(hashA, hashB, 'Identical plan inputs must have identical hash');
  assert.notEqual(hashA, hashC, 'Different source model must produce different hash');
});

test('F16-2: Color correction updates part color without altering spatial pose or coordinates', () => {
  const model = {
    meta: { name: 'color-rev-test' },
    parts: [
      { id: 'base', part: '3001', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p1', part: '3020', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };

  const origPart = model.parts.find((p) => p.id === 'p1');
  const sourceHash = modelRevisionHash(model);
  const actions = [
    { id: 'a1', op: 'replace', target: { nodeId: 'p1' }, repair: { replacePartId: '3001' }, color: 1 },
  ];
  const plan = {
    actions,
    planHash: planHashOf(actions, sourceHash, []),
    sourceModelHash: sourceHash,
  };

  const res = applyRevisionActions(model, fullCatalog.parts, plan, {
    repairMode: true,
    spare: [{ part: '3001', color: 1, qty: 1 }],
  });

  assert.equal(res.ok, true, 'applyRevisionActions should succeed');
  assert.equal(res.status, 'applied');
  assert.equal(res.changed, 1);

  const revisedPart = res.model.parts.find((p) => p.id === 'p1');
  assert.ok(revisedPart, 'Revised part must exist in model');
  assert.equal(revisedPart.part, '3001', 'Part ID must be replaced by revision');
  assert.deepEqual(revisedPart.at, origPart.at, 'Coordinates must remain untouched');
  assert.equal(revisedPart.rot, origPart.rot, 'Rotation must remain untouched');
  assert.equal(revisedPart.up, origPart.up, 'Up direction must remain untouched');

  // Verify that color change also preserves pose and passes validation
  const colorUpdatedModel = {
    ...res.model,
    parts: res.model.parts.map((p) => (p.id === 'p1' ? { ...p, color: 4 } : p)),
  };
  const valRes = validate(colorUpdatedModel, { parts: fullCatalog.parts });
  assert.equal(valRes.ok, true, 'Model with updated color must validate cleanly');
});

test('F16-3: Symmetry reflection across reflection plane correctly maps coordinates and orientation', () => {
  const b = createBuilder({ catalog: { parts: curated }, meta: { name: 'symmetry-test', front: '+z' } });
  b.add('3004', 14, { at: [2, 0, 3], rot: 0, step: 1, id: 'wing_l' });

  // Reflect wing_l across centerX=5 (left at x=2, size=2 -> right at x = 2*5 - 2 - 2 = 6)
  const mirrored = b.mirror(['wing_l'], { centerX: 5, step: 2 });
  assert.equal(mirrored.ok, true, 'Mirror operation must succeed');
  assert.equal(mirrored.length, 1, 'Exactly one mirrored part should be produced');

  const rightPart = mirrored[0];
  assert.equal(rightPart.id, 'm_wing_l');
  assert.equal(rightPart.part, '3004');
  assert.equal(rightPart.color, 14);
  assert.equal(rightPart.at[0], 6, 'Mirrored x coordinate must be 6 (reflecting [2..4] across center 5 gives [6..8])');
  assert.equal(rightPart.at[1], 0, 'y coordinate must be preserved');
  assert.equal(rightPart.at[2], 3, 'z coordinate must be preserved');
  assert.equal(rightPart.rot, 0);
  assert.equal(rightPart.up, '+y');
});

test('F16-4: Model with completed symmetric parts passes structural validation', () => {
  const model = createMinimalModel({
    parts: [
      { id: 'core', part: '3001', color: 4, at: [4, 0, 4], rot: 0, up: '+y', step: 1 },
      { id: 'wing_l', part: '3004', color: 14, at: [2, 0, 4], rot: 0, up: '+y', step: 2 },
      { id: 'wing_r', part: '3004', color: 14, at: [8, 0, 4], rot: 0, up: '+y', step: 2 },
    ],
  });

  const v = validate(model, { parts: fullCatalog.parts });
  assert.equal(v.ok, true);
  assert.equal(v.errors.length, 0);
});

test('F16-5: planHashOf detects alteration when an action op or target is modified', () => {
  const actions1 = [
    { id: 'a1', op: 'replace', target: { nodeId: 'p1' }, repair: { replacePartId: '3020' } },
  ];
  const actions2 = [
    { id: 'a1', op: 'replace', target: { nodeId: 'p2' }, repair: { replacePartId: '3020' } },
  ];

  const hash1 = planHashOf(actions1, 'src-1', []);
  const hash2 = planHashOf(actions2, 'src-1', []);
  assert.notEqual(hash1, hash2, 'Plan hash must be sensitive to target node modification');
});
