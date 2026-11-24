import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  mergeCatalogParts,
  loadCatalogOverrides,
  convertLduBoxesToCoreGrid,
  needsExactBoxCheck,
  partsCollide,
  partBoxes,
  barClipMatches,
  connectorPairMatches,
  connectorInterfaceEnvelope,
  partConnectors,
  boxesCollide,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { executeCollisionFixtureCase } from '../src/core/assets-v1/collision-fixtures.js';

const curatedParts = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const extParts = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;

test('Suite 1: Asset Overrides Runtime Merge (F01)', async (t) => {
  await t.test('mergeCatalogParts automatically loads overrides and populates 4740 44-boxes', () => {
    const merged = mergeCatalogParts(extParts, curatedParts);
    assert.ok(merged['4740'], '4740 must exist in merged catalog');
    assert.equal(merged['4740'].boxes?.length, 44, '4740 must have 44 collision boxes');
    assert.equal(merged['4740'].needsExactBoxCheck, true, '4740 needsExactBoxCheck must be true');
    assert.equal(needsExactBoxCheck(merged['4740']), true, 'needsExactBoxCheck(4740) must return true');

    // Verify converted box coordinate bounds (centered around [0, 0] for x/z, y in plates)
    for (const b of merged['4740'].boxes) {
      assert.ok(b[0] >= -1.01 && b[1] <= 1.01, `x coordinates within [-1, 1], got ${b[0]}, ${b[1]}`);
      assert.ok(b[2] >= -0.01 && b[3] <= 2.01, `y coordinates within [0, 2] plates, got ${b[2]}, ${b[3]}`);
      assert.ok(b[4] >= -1.01 && b[5] <= 1.01, `z coordinates within [-1, 1], got ${b[4]}, ${b[5]}`);
    }
  });

  await t.test('overrides for irregular parts are loaded and set needsExactBoxCheck', () => {
    const merged = mergeCatalogParts(extParts, curatedParts);
    const targetIds = ['48336', '63868', '60478', '99780', '99781', '3307', '3659'];
    for (const id of targetIds) {
      assert.ok(merged[id], `part ${id} must exist in catalog`);
      assert.ok(Array.isArray(merged[id].boxes) && merged[id].boxes.length > 0, `part ${id} must have boxes`);
      assert.equal(needsExactBoxCheck(merged[id]), true, `needsExactBoxCheck(${id}) must return true`);
    }
  });

  await t.test('createBuilder automatically applies overrides if given raw unmerged catalog', () => {
    const rawCatalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
    // Ensure 4740 initially has no boxes in raw parts.json
    assert.equal(rawCatalog.parts['4740']?.boxes, undefined);

    const b = createBuilder({ catalog: rawCatalog, meta: { name: 'raw-builder-test' } });
    assert.ok(b, 'builder created successfully');
    assert.equal(rawCatalog.parts['4740']?.boxes?.length, 44, 'rawCatalog 4740 now has 44 boxes');
    assert.equal(rawCatalog.parts['4740']?.needsExactBoxCheck, true);
  });
});

test('Suite 2: Localized Connector Collision Exemption (F02)', async (t) => {
  const defPin = {
    name: 'Technic Pin',
    size: [1, 1],
    h: 3,
    kind: 'pin',
    pins: [[0, 0, 0, 'y']],
  };
  const defHole = {
    name: 'Technic Beam with Hole',
    size: [1, 1],
    h: 3,
    kind: 'hole',
    holes: [[0, 0, 0, 'y']],
  };

  const a = { id: 'p_pin', part: 'defPin', at: [0, 0, 0] };
  const b = { id: 'p_hole', part: 'defHole', at: [0, 0, 0] };

  await t.test('positive: pin inside hole connector interface is exempt from collision', () => {
    // Overlapping boxes within the pin envelope around [0.5, 0, 0.5]
    const boxesA = [{ x0: 0.1, x1: 0.9, y0: 0, y1: 1.0, z0: 0.1, z1: 0.9 }];
    const boxesB = [{ x0: 0.1, x1: 0.9, y0: 0, y1: 1.0, z0: 0.1, z1: 0.9 }];

    const collision = partsCollide(a, defPin, boxesA, b, defHole, boxesB);
    assert.equal(collision, null, 'connector interface overlap must be exempt');
  });

  await t.test('negative: colliding body away from connector interface is NOT exempt', () => {
    // Both parts connected at (0, 0, 0), but also have colliding body boxes at (5, 5, 5)
    const boxesA = [
      { x0: 0.1, x1: 0.9, y0: 0, y1: 1.0, z0: 0.1, z1: 0.9 },
      { x0: 5.0, x1: 6.0, y0: 5.0, y1: 6.0, z0: 5.0, z1: 6.0 },
    ];
    const boxesB = [
      { x0: 0.1, x1: 0.9, y0: 0, y1: 1.0, z0: 0.1, z1: 0.9 },
      { x0: 5.0, x1: 6.0, y0: 5.0, y1: 6.0, z0: 5.0, z1: 6.0 },
    ];

    const collision = partsCollide(a, defPin, boxesA, b, defHole, boxesB);
    assert.ok(collision !== null, 'distant body collision must NOT be exempted by pin connection');
    assert.deepEqual(collision, [5, 5, 5], 'collision point must be reported at [5, 5, 5]');
  });

  await t.test('connectorInterfaceEnvelope generates expected envelopes for pin, rim, clip', () => {
    const pinEnv = connectorInterfaceEnvelope({ kind: 'pin', pos: [1, 2, 3], axis: 'y' }, defPin);
    assert.ok(pinEnv.x0 < 1 && pinEnv.x1 > 1);
    assert.ok(pinEnv.y0 < 2 && pinEnv.y1 > 2);
    assert.ok(pinEnv.z0 < 3 && pinEnv.z1 > 3);

    const rimEnv = connectorInterfaceEnvelope({ kind: 'rim', pos: [0, 0, 0], axis: 'z' }, { outer: 2.0 });
    assert.ok(rimEnv.x1 - rimEnv.x0 > 1.0);
    assert.ok(rimEnv.z1 - rimEnv.z0 >= 1.0);
  });
});

test('Suite 3: Pin Depth & Clip Opening Direction Obstruction (F03)', async (t) => {
  await t.test('barClipMatches checks clip.dir mouth opening direction', () => {
    const clip = { kind: 'clip', pos: [0, 0, 0], axis: 'x', dir: '+z' };

    // Normal insertion from clip mouth (+z direction)
    const barNormal = { kind: 'bar', pos: [0, 0, 0.02], axis: 'x', span: 0.5 };
    assert.equal(barClipMatches(barNormal, clip), true, 'bar in front of clip mouth connects');

    // Bar at exact center
    const barCenter = { kind: 'bar', pos: [0, 0, 0], axis: 'x', span: 0.5 };
    assert.equal(barClipMatches(barCenter, clip), true, 'bar at clip center connects');

    // Reverse insertion: bar behind clip back wall (negative z)
    const barReverse = { kind: 'bar', pos: [0, 0, -0.3], axis: 'x', span: 0.5 };
    assert.equal(barClipMatches(barReverse, clip), false, 'bar behind clip mouth must be rejected');
  });

  await t.test('connectorPairMatches checks pin length vs cavity depth', () => {
    const hole = { kind: 'hole', pos: [0, 0, 0], axis: 'y', depth: 1.0 };

    // Normal 1-stud pin into 1-stud hole
    const pin1 = { kind: 'pin', pos: [0, 0, 0], axis: 'y', len: 1.0 };
    assert.equal(connectorPairMatches(pin1, hole), true, '1-stud pin in 1-stud hole fits');

    // Half-length pin
    const pinHalf = { kind: 'pin', pos: [0, 0, 0], axis: 'y', len: 0.5 };
    assert.equal(connectorPairMatches(pinHalf, hole), true, 'short pin in deep hole fits');

    // Over-penetrating 2-stud pin in shallow 1-stud hole
    const pinLong = { kind: 'pin', pos: [0, 0, 0], axis: 'y', len: 2.0 };
    assert.equal(connectorPairMatches(pinLong, hole), false, 'over-penetrating pin must be rejected');
  });
});

test('Suite 4: Irregular Part Multi-Boxes & Fixtures (F04)', async (t) => {
  const merged = mergeCatalogParts(extParts, curatedParts);

  await t.test('bracket 99780 vertical flange collision', () => {
    const bracket = { id: 'brk', part: '99780', at: [0, 0, 0] };
    const bracketDef = merged['99780'];
    const brkBoxes = partBoxes(bracket, bracketDef);

    // 1x1 plate clear of the vertical flange
    const tileClear = { id: 't_clear', part: '3024', at: [0, 0, 2] };
    const tileDef = merged['3024'];
    const clearBoxes = partBoxes(tileClear, tileDef);
    assert.equal(boxesCollide(brkBoxes, clearBoxes), null, 'clear part must not collide with bracket');

    // 1x1 plate colliding with vertical flange
    const tileColliding = { id: 't_hit', part: '3024', at: [0.5, 1, 0.6] };
    const hitBoxes = partBoxes(tileColliding, tileDef);
    assert.ok(boxesCollide(brkBoxes, hitBoxes) !== null, 'part penetrating bracket vertical flange must collide');
  });

  await t.test('arch 3307 tunnel clearance vs pier collision', () => {
    const arch = { id: 'arc', part: '3307', at: [0, 0, 0] };
    const archDef = merged['3307'];
    const archBoxes = partBoxes(arch, archDef);

    // 1x1 plate placed inside the arch tunnel
    const tileUnder = { id: 't_under', part: '3024', at: [2.5, 0, 0] };
    const tileDef = merged['3024'];
    const underBoxes = partBoxes(tileUnder, tileDef);
    assert.equal(boxesCollide(archBoxes, underBoxes), null, 'part under arch tunnel must not collide');

    // 1x1 plate colliding with arch left pier
    const tilePier = { id: 't_pier', part: '3024', at: [0, 0, 0] };
    const pierBoxes = partBoxes(tilePier, tileDef);
    assert.ok(boxesCollide(archBoxes, pierBoxes) !== null, 'part inside arch pier must collide');
  });

  await t.test('collision fixtures run and pass via executeCollisionFixtureCase', () => {
    const fixtureFiles = ['4740.json', '48336.json', '99780.json', '3307.json'];
    for (const ff of fixtureFiles) {
      const filePath = path.join('catalog/assets-v1/fixtures-collision', ff);
      if (!fs.existsSync(filePath)) continue;
      const fixtureCases = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      for (const cs of fixtureCases) {
        const res = executeCollisionFixtureCase(cs, {
          parts: merged,
          effectiveCollisionOf: (partId) => {
            const def = merged[partId];
            return {
              boxesLdu: def?.boxes ? def.boxes.map((b) => [
                Math.round((b[0] + def.size[0] / 2) * 20),
                Math.round((b[1] + def.size[0] / 2) * 20),
                Math.round(b[2] * 8),
                Math.round(b[3] * 8),
                Math.round((b[4] + def.size[1] / 2) * 20),
                Math.round((b[5] + def.size[1] / 2) * 20),
              ]) : [],
              size: def?.size || [1, 1],
            };
          },
        });
        assert.equal(res.matched, true, `Fixture case ${cs.caseId} failed: ${JSON.stringify(res.warnings)}`);
      }
    }
  });
});
