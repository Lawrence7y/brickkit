import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORMAT, VERSION, mergeCatalogParts, needsExactBoxCheck, partBoxes, partsCollide, validate,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { posePartBoxes } from '../src/core/part-pose.js';
import { PHASE26_COLLISION_BOXES } from '../src/core/collision/phase26-geometry-data.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
const curated = readJSON('catalog/parts.json').parts;
const extended = readJSON('catalog/parts-ldraw.json').parts;
const catalog = {
  parts: mergeCatalogParts(extended, curated),
  colors: readJSON('catalog/colors.json').colors,
};
const bracketIds = ['4585', '42446', '28974a'];
const paneIds = [
  '2494', '2529', '3762', '3854', '4133', '6237', '7757', '30045', '30046',
  '30321', '38320', '42509', '51266', '57895', '60601', '60602', '65066', '3855a', '3855b',
];

function part(id, partId, at, step) {
  return { id, part: partId, color: 0, at, rot: 0, up: '+y', step, status: 'confirmed' };
}

function model(parts) {
  return {
    format: FORMAT,
    version: VERSION,
    meta: { name: 'phase26 geometry regression' },
    steps: [{ n: 1, title: 'base' }, { n: 2, title: 'details' }],
    parts,
    mechanisms: [],
  };
}

function bounds(boxes) {
  return boxes.reduce((out, box) => ({
    x0: Math.min(out.x0, box.x0), x1: Math.max(out.x1, box.x1),
    y0: Math.min(out.y0, box.y0), y1: Math.max(out.y1, box.y1),
    z0: Math.min(out.z0, box.z0), z1: Math.max(out.z1, box.z1),
  }), { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity });
}

test('Phase 26 overrides are tied to the official meshes and cover the 3+19 reported entries', () => {
  const mergedIds = Object.keys(mergeCatalogParts(extended, curated)).sort();
  assert.deepEqual(Object.keys(catalog.parts).sort(), mergedIds, '当前目录条目必须由真实合并输入决定');
  assert.deepEqual(Object.keys(readJSON('catalog/geom/index.json').parts).sort(), mergedIds, '几何索引必须覆盖合并目录 ID 集合');
  for (const id of [...bracketIds, ...paneIds]) assert.ok(catalog.parts[id], `Phase 26 覆盖件 ${id} 必须仍在目录中`);
  assert.equal(Object.keys(PHASE26_COLLISION_BOXES).length, 22);
  assert.deepEqual(Object.keys(PHASE26_COLLISION_BOXES).sort(), [...bracketIds, ...paneIds].sort());

  for (const id of bracketIds) {
    assert.equal(catalog.parts[id].kind, 'bracket');
    assert.equal(Number.isFinite(catalog.parts[id].vH), false);
    assert.equal(catalog.parts[id].dir, undefined);
  }
  for (const id of paneIds) assert.equal(catalog.parts[id].occupies, false, id);

  const geometryIndex = readJSON('catalog/geom/index.json').parts;
  for (const id of Object.keys(PHASE26_COLLISION_BOXES)) {
    const compressed = fs.readFileSync(path.join(ROOT, 'catalog/geom', `${id}.bin.gz`));
    const sha256 = crypto.createHash('sha256').update(compressed).digest('hex');
    assert.equal(sha256, geometryIndex[id].sha256, `${id} source mesh hash`);
    assert.equal(sha256, PHASE26_COLLISION_BOXES[id].sha256, `${id} generated cover hash`);
    assert.equal(PHASE26_COLLISION_BOXES[id].definition.source, extended[id].source, `${id} catalog source`);
    assert.equal(PHASE26_COLLISION_BOXES[id].definition.name, extended[id].name, `${id} catalog definition`);
    assert.ok(PHASE26_COLLISION_BOXES[id].boxes.length > 0, `${id} has a nonempty mesh cover`);
  }

  const throwing = [];
  for (const [id, def] of Object.entries(catalog.parts)) {
    try { partBoxes({ part: id, at: [0, 0, 0], rot: 0, up: '+y' }, def); }
    catch (error) { throwing.push({ id, message: error.message }); }
  }
  assert.deepEqual(throwing, [], 'all merged definitions must produce or intentionally omit boxes without throwing');
});

test('false-occupancy panes get exact checks only for source definitions; custom defs and explicit boxes win', () => {
  for (const id of paneIds) {
    const def = catalog.parts[id];
    assert.equal(needsExactBoxCheck(def), true);
    assert.ok(partBoxes({ part: id, at: [0, 0, 0], rot: 0, up: '+y' }, def).length > 0, id);
  }

  const unrelated = { kind: 'tile', occupies: false, size: [1, 1], h: 1 };
  assert.deepEqual(partBoxes({ part: 'custom-no-collision', at: [0, 0, 0] }, unrelated), []);
  assert.equal(needsExactBoxCheck(unrelated), true, 'routing through 3D leaves empty custom covers empty');

  const sameIdCustom = { kind: 'panel', size: [1, 1], h: 3, occupies: false };
  assert.deepEqual(partBoxes({ part: '2494', at: [0, 0, 0] }, sameIdCustom), []);

  const explicit = {
    ...catalog.parts['2494'],
    boxes: [[-0.5, 0.5, 0, 3, -0.5, 0.5]],
  };
  assert.equal(partBoxes({ part: '2494', at: [0, 0, 0] }, explicit).length, 1, 'explicit boxes take precedence over the generated 2494 cover');
});

test('Builder and validate reject duplicate panes but accept separated panes', () => {
  const one = createBuilder({ catalog, meta: { name: 'one pane' } });
  one.add('2494', 0, { at: [0, 0, 0], step: 1, id: 'pane-a' });
  assert.equal(one.validate().ok, true, 'one pane is a valid placement');
  assert.throws(
    () => one.add('2494', 0, { at: [0, 0, 0], step: 1, id: 'pane-b' }),
    /3D 穿模/,
  );

  const duplicated = validate(model([
    part('pane-a', '2494', [0, 0, 0], 1),
    part('pane-b', '2494', [0, 0, 0], 2),
  ]), catalog);
  assert.ok(duplicated.errors.some((item) => item.code === 'overlap'));

  const adjacent = createBuilder({ catalog, meta: { name: 'adjacent panes', allowScattered: true } });
  adjacent.add('2494', 0, { at: [0, 0, 0], step: 1, id: 'left-pane' });
  adjacent.add('2494', 0, { at: [4, 0, 0], step: 2, id: 'right-pane' });
  assert.ok(!adjacent.validate().errors.some((item) => item.code === 'overlap'));
});

test('60601 and 4608 do not collide at the documented embedded test pose', () => {
  const frame = part('frame', '4608', [0, 0, 0], 1);
  const pane = part('pane', '60601', [1, 6, 0], 2);
  assert.equal(
    partsCollide(frame, catalog.parts['4608'], partBoxes(frame, catalog.parts['4608']), pane, catalog.parts['60601'], partBoxes(pane, catalog.parts['60601'])),
    null,
    'mesh-derived pane boxes do not intersect the existing 4608 boxes at this pose',
  );

  const builder = createBuilder({ catalog, meta: { name: 'embedded window' } });
  builder.add('4608', 0, { at: frame.at, step: 1, id: frame.id });
  assert.doesNotThrow(() => builder.add('60601', 0, { at: pane.at, step: 2, id: pane.id }));
  const report = validate(model([frame, pane]), catalog);
  assert.ok(!report.errors.some((item) => item.code === 'overlap'));
});

test('bracket collision covers use the official mesh without inventing connector or height fields', () => {
  const bracket = catalog.parts['42446'];
  assert.equal(Number.isFinite(bracket.vH), false);
  assert.equal(bracket.dir, undefined);
  assert.deepEqual(bracket.sideStuds, extended['42446'].sideStuds);
  assert.deepEqual(bracket.antistudCells, extended['42446'].antistudCells);

  const bracketPose = { part: '42446', at: [0, 0, 0], rot: 0, up: '+y' };
  const bracketBoxes = partBoxes(bracketPose, bracket);
  assert.ok(bounds(bracketBoxes).z1 > 1.3, 'the .dat mesh shows the arm protruding beyond the 1-stud base');
  const intrudingPlate = { part: '3023', at: [0, 0, 1], rot: 0, up: '+y' };
  assert.ok(partsCollide(bracketPose, bracket, bracketBoxes, intrudingPlate, catalog.parts['3023'], partBoxes(intrudingPlate, catalog.parts['3023'])));
});

test('mesh collision covers transform with rotation and all six mounting directions', () => {
  const def = catalog.parts['60601'];
  for (const up of ['+y', '-y', '+z', '-z', '+x', '-x']) {
    const boxes = partBoxes({ part: '60601', at: [0, 0, 0], rot: 90, up }, def);
    assert.ok(boxes.length > 0, up);
    for (const box of boxes) {
      assert.ok(box.x0 < box.x1 && box.y0 < box.y1 && box.z0 < box.z1, `${up} positive box dimensions`);
      assert.ok(Object.values(box).every(Number.isFinite), `${up} finite bounds`);
    }
  }
});

test('posed minifig boxes use posePartBoxes output instead of the pre-pose standing cover', () => {
  const def = catalog.parts['73200'];
  const pose = 'seated-v1';
  const p = { part: '73200', at: [0, 0, 0], rot: 0, up: '+y', pose };
  const seatedBoxes = posePartBoxes(def.boxes, pose, '73200', def.ldrawOrigin[1]);
  const expected = partBoxes(
    { part: '73200', at: p.at, rot: p.rot, up: p.up },
    { ...def, boxes: seatedBoxes },
  );
  const actual = partBoxes(p, def);

  assert.notDeepEqual(seatedBoxes, def.boxes, 'the seated geometry differs from the standing source boxes');
  assert.deepEqual(actual, expected, 'partBoxes must consume the transformed pose boxes');
});
