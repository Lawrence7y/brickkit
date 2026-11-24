import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validate,
  partBoxes,
  partConnectors,
  snapPart,
  toLDraw,
  mergeCatalogParts,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { searchByDimensions, parseDimensionQuery } from '../src/core/dimension-search.js';
import { rotateIdMap, computeAttribution } from '../src/core/diff.js';
import { decomposeHeightMap } from '../src/ldraw/ldraw.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extFile = path.join(ROOT, 'catalog/parts-ldraw.json');
const ext = fs.existsSync(extFile) ? JSON.parse(fs.readFileSync(extFile, 'utf8')).parts : {};
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
const cat = { parts: mergeCatalogParts(ext, curated), colors, curated, ext };

test('Dimension Search & Connector Filters', () => {
  // 1. parseDimensionQuery
  const q2d = parseDimensionQuery('2x4');
  assert.equal(q2d.type, '2d');
  assert.equal(q2d.w, 2);
  assert.equal(q2d.l, 4);

  const q3d = parseDimensionQuery('1x2x5p');
  assert.equal(q3d.type, '3d');
  assert.equal(q3d.w, 1);
  assert.equal(q3d.l, 2);
  assert.equal(q3d.hRaw, 5);
  assert.equal(q3d.unit, 'p');

  const qH = parseDimensionQuery('h=3');
  assert.equal(qH.type, 'height');
  assert.equal(qH.hRaw, 3);

  // 2. searchByDimensions 2x4 and multi-token 2 4
  // 2026-11 P16 落盘后精选目录 198 → 214 件，2×4 占地的件由 10 增至 13：
  // 新增 18892（4×2）、47456（2×4）、93606（2×4）——尺寸确实都是 2×4，计数随目录增长而变。
  const resCurated2x4 = searchByDimensions(cat.curated, '2x4');
  assert.equal(resCurated2x4.length, 13, 'Curated catalog has 13 parts for 2x4');
  const resCurated2_4 = searchByDimensions(cat.curated, '2 4');
  assert.equal(resCurated2_4.length, 13, 'Curated 2 4 query should match 2x4 (13 parts)');

  const res2x4 = searchByDimensions(cat, '2x4');
  assert.ok(res2x4.length > 0);
  assert.ok(res2x4.some((p) => p.part === '3001')); // 2x4 brick
  const res2_4 = searchByDimensions(cat, '2 4');
  assert.equal(res2_4.length, res2x4.length, 'Multi-token 2 4 query must match 2x4 count');

  // 3. searchByDimensions connector filters
  const resClips = searchByDimensions(cat, '', { hasClips: true });
  assert.ok(resClips.length > 0);
  assert.ok(resClips.every((p) => {
    const d = cat.parts[p.part];
    return d.kind === 'clip' || (Array.isArray(d.clips) && d.clips.length > 0);
  }));

  const resSideStuds = searchByDimensions(cat, '', { hasSideStuds: true });
  assert.ok(resSideStuds.length > 0);
  assert.ok(resSideStuds.some((p) => p.part === '87087' || p.part === '4733' || p.part === '11211'));

  const resBalls = searchByDimensions(cat, '', { hasBalls: true });
  assert.ok(resBalls.length > 0);
  assert.ok(resBalls.some((p) => p.part === '14417' || p.part === '22890'));

  const resSockets = searchByDimensions(cat, '', { hasSockets: true });
  assert.ok(resSockets.length > 0);
  assert.ok(resSockets.some((p) => p.part === '14418'));

  const resHoles = searchByDimensions(cat, '', { hasHoles: true });
  assert.ok(resHoles.length > 0);
  assert.ok(resHoles.some((p) => p.part === '3700' || p.part === '3701'));
  // Axles and tyres must NOT match hasHoles
  assert.ok(!resHoles.some((p) => p.part === '3705' || p.part === '3706' || p.part === '11209'));

  const resPins = searchByDimensions(cat, '', { hasPins: true });
  assert.ok(resPins.length > 0);
  assert.ok(resPins.some((p) => p.part === '2780' || p.part === '3705'));
  // Plate with Hole (3176) must NOT match hasPins
  assert.ok(!resPins.some((p) => p.part === '3176'));
});

test('Wedge Collision Boxes (Empty Cutout Exemption)', () => {
  // 41769 is Wedge plate 4x2 Right
  const def = cat.parts['41769'];
  assert.ok(def, '41769 should exist in catalog');
  assert.equal(def.kind, 'wedge');

  const pWedge = { id: 'w1', part: '41769', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const boxes = partBoxes(pWedge, def);

  // Wedge 4x2 should have broken-down sub-boxes, not one giant 4x2 bounding box
  assert.ok(boxes.length > 0);
  // Volume of boxes should be strictly less than full 2x4x1 plate volume (8)
  const fullVolume = 2 * 4 * 1;
  let totalVol = 0;
  for (const b of boxes) {
    const sx = b.x1 - b.x0;
    const sy = b.y1 - b.y0;
    const sz = b.z1 - b.z0;
    totalVol += sx * sy * sz;
  }
  assert.ok(totalVol < fullVolume - 0.1, `Wedge volume (${totalVol}) should be less than full bbox volume (${fullVolume})`);

  // Place a 1x1 plate in the empty cutout corner vs in the solid region
  const b = createBuilder({ catalog: cat });
  b.add('41769', 0, { at: [0, 0, 0], rot: 0, step: 1 });
  // Solid region: at [0, 0, 0] overlaps 41769 (wide base k=0 covers both columns) -> should fail tryAdd
  const overlap = b.tryAdd('3024', 0, { at: [0, 0, 0], step: 1 });
  assert.equal(overlap.ok, false);
  assert.equal(overlap.error, 'collision');

  // Empty cutout region: at [0, 0, 3] (i=0, k=3 tip cutout on right-hand wedge) must NOT collide
  const freeCorner = b.tryAdd('3024', 0, { at: [0, 0, 3], step: 1 });
  assert.equal(freeCorner.ok, true, 'Plate at cutout corner [0, 0, 3] should succeed');
  const validRes = b.validate();
  assert.ok(!validRes.errors.some((e) => e.code === 'overlap'), 'Validate must not report overlap at cutout corner');
});

test('Ball and Socket Connectors & Snapping', () => {
  const defBall = cat.parts['14417']; // Plate 1x2 with Towball / Ball joint
  const defSocket = cat.parts['14418']; // Plate 1x2 with Socket

  assert.ok(defBall, '14417 should exist');
  assert.ok(defSocket, '14418 should exist');

  const p1 = { id: 'p1', part: '14417', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const connBall = partConnectors(p1, defBall);
  const ballConn = connBall.studs.find((s) => s.kind === 'ball');
  assert.ok(ballConn, '14417 should have a ball connector in studs');

  const p2 = { id: 'p2', part: '14418', at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const connSocket = partConnectors(p2, defSocket);
  const socketConn = connSocket.receptors.find((r) => r.kind === 'socket');
  assert.ok(socketConn, '14418 should have a socket connector in receptors');

  // Snapping socket onto ball
  const ballIdx = connBall.studs.indexOf(ballConn);
  const socketIdx = connSocket.receptors.indexOf(socketConn);
  const snapped = snapPart(p1, defBall, ballIdx, { part: '14418' }, defSocket, socketIdx);
  assert.ok(snapped, 'snapPart should succeed for ball-to-socket');
  assert.ok(Array.isArray(snapped.at));

  // Builder integration
  const b = createBuilder({ catalog: cat });
  const b1 = b.add('14417', 0, { at: [0, 0, 0], step: 1 });
  const b2 = b.add('14418', 0, { on: b1.id, stud: ballIdx, receptor: socketIdx, step: 2 });
  assert.ok(b2);
  const res = b.validate();
  assert.equal(res.ok, true, `Validation failed: ${res.errors.join('; ')}`);
});

test('Builder tryAdd, autoSnap, and Introspection', () => {
  const b = createBuilder({ catalog: cat });
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 1 });

  // 1. getPart
  assert.equal(b.getPart(base.id).part, '3001');
  assert.equal(b.getPart('non-existent'), null);

  // 2. getFreeStuds
  const freeStuds = b.getFreeStuds(base.id);
  assert.equal(freeStuds.length, 8, '2x4 brick should have 8 free studs');

  // 3. getBounds
  const bounds = b.getBounds();
  assert.ok(bounds);
  assert.deepEqual(bounds.size, [4, 3, 2]);

  // 4. tryAdd collision
  const failRes = b.tryAdd('3001', 0, { at: [0, 0, 0], step: 1 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, 'collision');
  assert.equal(failRes.collidingWith, base.id);

  // 5. autoSnap: true (omitting stud)
  const autoAdd = b.add('3024', 4, { on: base.id, autoSnap: true, step: 2 });
  assert.ok(autoAdd);
  assert.equal(b.getFreeStuds(base.id).length, 7, '1 stud should now be occupied');

  // 6. findCandidates
  const cands = b.findCandidates('3024', { on: base.id, max: 5 });
  assert.ok(Array.isArray(cands));
  assert.ok(cands.length > 0);
});

test('Builder Bilateral Symmetry (mirror & symmetric parent snap)', () => {
  const b = createBuilder({ catalog: cat });
  const base = b.add('3001', 0, { at: [-2, 0, 0], step: 1 });

  // Add 41769 snapped onto base at stud 0
  const leftWedge = b.add('41769', 0, { on: base.id, stud: 0, step: 2 });
  assert.equal(leftWedge.part, '41769');

  // Mirror across centerX = 0
  const rightParts = b.mirror(leftWedge.id, { centerX: 0 });
  assert.equal(rightParts.length, 1);
  const rightWedge = rightParts[0];

  // Chiral pair should be swapped from 41769 to 41770
  assert.equal(rightWedge.part, '41770', '41769 should be swapped to 41770 chiral pair');
  // 41769 (rot=0) and 41770 (rot=0) are true X-axis mirrors of each other
  assert.equal(rightWedge.rot, 0, 'Chiral wing rotation should remain 0 after true X-mirror swap');
  // Should be snapped to symmetric parent stud (stud 6)
  assert.ok(rightWedge.snap, 'Mirrored part should have snap metadata');
  assert.equal(rightWedge.snap.on, base.id);
  assert.equal(rightWedge.snap.stud, 6);
  assert.equal(rightWedge.snap.receptor, 4);

  // Validate entire assembly
  const res = b.validate();
  assert.equal(res.ok, true, `Validation failed: ${res.errors.map(e => e.msg).join('; ')}`);

  // Test SNOT up mirroring (+x <-> -x)
  const b2 = createBuilder({ catalog: cat });
  const snotPart = b2.add('3024', 0, { at: [-2, 1, 0], up: '-x', step: 1 });
  const mirroredSnot = b2.mirror(snotPart.id, { centerX: 0 })[0];
  assert.equal(mirroredSnot.up, '+x', 'up: -x should mirror to +x');
  assert.equal(mirroredSnot.at[0], 2, 'X coordinate should be mirrored');
});

test('Mechanism restAngle Validation, Clearance & LDraw Export', () => {
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'RestAngle Test' },
    steps: [{ n: 1 }, { n: 2 }],
    modules: [{ id: 'base', label: '底' }],
    parts: [
      { id: 'p1', color: 4, step: 1, module: 'base', part: '48336', at: [0, 0, 0], rot: 0, up: '+y' },
      { id: 'p2', color: 4, step: 2, module: 'base', part: '63868', at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0 },
    ],
    mechanisms: [
      {
        id: 'm1',
        type: 'hinge',
        parts: ['p2'],
        pivot: [1, 1, 1.5],
        axis: [1, 0, 0],
        range: [-30, 30],
        restAngle: 15,
        evidence: ['e1'],
      },
    ],
  };

  // 1. Validation with valid restAngle
  const resValid = validate(model, cat);
  assert.equal(resValid.ok, true, `Expected valid, got errors: ${resValid.errors.map(e => e.msg).join('; ')}`);

  // 2. Out of range restAngle should fail validation
  const modelBad = JSON.parse(JSON.stringify(model));
  modelBad.mechanisms[0].restAngle = 60; // outside [-30, 30]
  const resBad = validate(modelBad, cat);
  assert.equal(resBad.ok, false);
  assert.ok(resBad.errors.some((e) => e.code === 'mech-rest-angle'));

  // 3. LDraw export includes transformed pose
  const ldraw = toLDraw(model, cat);
  assert.ok(ldraw.includes('63868.dat'));
});

test('Diff Part Attribution & rotateIdMap', () => {
  // 1. rotateIdMap
  const idMap = new Uint16Array([
    1, 2,
    3, 4,
  ]);
  const rot90 = rotateIdMap(idMap, 2, 2, 90);
  assert.equal(rot90.w, 2);
  assert.equal(rot90.h, 2);
  // (x=0,y=0) becomes (x=1,y=0) -> 3
  // (x=1,y=0) becomes (x=1,y=1) -> 1
  // (x=0,y=1) becomes (x=0,y=0) -> 4
  // (x=1,y=1) becomes (x=0,y=1) -> 2
  assert.deepEqual(Array.from(rot90.idMap), [3, 1, 4, 2]);

  // 2. computeAttribution
  const pair = {
    A: { mask: new Uint8Array([1, 0, 1, 0]), classes: new Uint8Array([1, 0, 2, 0]), w: 2, h: 2 },
    B: { mask: new Uint8Array([1, 1, 0, 0]), classes: new Uint8Array([3, 1, 0, 0]), w: 2, h: 2 },
    W: 2,
    H: 2,
    ca: { x: 0.5, y: 0.5 },
    cb: { x: 0.5, y: 0.5 },
    scale: 1,
  };
  const idInfo = {
    idMap: new Uint16Array([1, 2, 0, 0]),
    w: 2,
    h: 2,
    partIds: ['p1', 'p2'],
  };

  const attr = computeAttribution(pair, idInfo, 0);
  assert.ok(attr);
  assert.ok(Array.isArray(attr.excessParts));
  assert.ok(Array.isArray(attr.colorMismatchParts));
  assert.ok(Array.isArray(attr.missingAdjacentParts));

  // Excess: B has 1 at index 1 (x=1, y=0) where A has 0. Render part index is 2 -> 'p2'
  assert.ok(attr.excessParts.some((p) => p.part === 'p2'));

  // ColorMismatch: B has 1 at index 0 (x=0, y=0) with class 3, while A has class 1. Render part is 1 -> 'p1'
  assert.ok(attr.colorMismatchParts.some((p) => p.part === 'p1'));
});

test('LDraw Open-Cavity HeightMap Decomposition (Hollow Parts like 22889)', () => {
  // Simulate a 3x3 hollow square ring where center (1,1) is null (open)
  const top = new Map();
  const bottom = new Map();
  for (let i = 0; i < 3; i++) {
    for (let k = 0; k < 3; k++) {
      if (i === 1 && k === 1) {
        top.set(`${i},${k}`, null);
        bottom.set(`${i},${k}`, null);
      } else {
        top.set(`${i},${k}`, 3);
        bottom.set(`${i},${k}`, 0);
      }
    }
  }
  const hm = { top, bottom };
  const res = decomposeHeightMap(hm, [3, 3], 3);
  assert.ok(res.boxes.length > 0, 'Should decompose into boxes rather than empty');
  assert.equal(res.openCells, 1, 'Should detect 1 open cell in heightmap');
  assert.equal(res.boxes.length, 4, 'Should decompose into 4 perimeter boxes surrounding cavity');

  // Verify that center (0, 0) is strictly NOT covered by any box
  let centerCovered = false;
  for (const b of res.boxes) {
    if (0 >= b[0] && 0 <= b[1] && 0 >= b[4] && 0 <= b[5]) {
      centerCovered = true;
      break;
    }
  }
  assert.equal(centerCovered, false, 'Open center cavity must not be bridged/covered by any bounding box');
});
