import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes } from '../src/core/core.js';
import { multidirExplodeOffsets } from '../src/viewer/assembly-offsets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const PLATE = 0.4;

function buildObjs(model) {
  const ys = [...new Set((model.parts || []).map((p) => Math.round((p.at?.[1] || 0) * 10) / 10))].sort((a, b) => a - b);
  return (model.parts || []).map((p) => ({
    p,
    layerRank: ys.indexOf(Math.round((p.at?.[1] || 0) * 10) / 10),
  }));
}

function countExplodedOverlaps(model, offsets) {
  const boxes = (model.parts || []).map((p) => {
    let bs = null;
    try { bs = partBoxes(p, CAT.parts[p.part]); } catch { try { bs = partBoxes({ ...p, pose: undefined }, CAT.parts[p.part]); } catch { bs = null; } }
    const x0 = bs?.length ? Math.min(...bs.map((q) => q.x0)) : (p.at?.[0] || 0) - 0.4;
    const x1 = bs?.length ? Math.max(...bs.map((q) => q.x1)) : (p.at?.[0] || 0) + 0.4;
    const y0 = bs?.length ? Math.min(...bs.map((q) => q.y0 * PLATE)) : (p.at?.[1] || 0) * PLATE - 0.2;
    const y1 = bs?.length ? Math.max(...bs.map((q) => q.y1 * PLATE)) : (p.at?.[1] || 0) * PLATE + 0.2;
    const z0 = bs?.length ? Math.min(...bs.map((q) => q.z0)) : (p.at?.[2] || 0) - 0.4;
    const z1 = bs?.length ? Math.max(...bs.map((q) => q.z1)) : (p.at?.[2] || 0) + 0.4;
    const off = offsets.get(p.id) || [0, 0, 0];
    return { id: p.id, x0: x0 + off[0], x1: x1 + off[0], y0: y0 + off[1], y1: y1 + off[1], z0: z0 + off[2], z1: z1 + off[2] };
  });
  let overlaps = 0;
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      if (Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 1e-3 &&
          Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 1e-3 &&
          Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0) > 1e-3) {
        overlaps++;
      }
    }
  }
  return overlaps;
}

test('explicit-at stacked models (no snap.on) explode cleanly across all layers with zero overlaps', () => {
  const model = {
    format: 'brickbuild',
    version: '0.3',
    parts: [
      { id: 'base_l', part: '3020', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'base_r', part: '3020', color: 0, at: [4, 0, 0], rot: 0, step: 1 },
      { id: 'mid_bridge', part: '3001', color: 14, at: [2, 1, 0], rot: 0, step: 2 },
      { id: 'wing_l', part: '3020', color: 4, at: [0, 4, 0], rot: 0, step: 3 },
      { id: 'wing_r', part: '3020', color: 1, at: [4, 4, 0], rot: 0, step: 3 },
      { id: 'top_cap', part: '3001', color: 15, at: [2, 5, 0], rot: 0, step: 4 },
    ],
  };
  const objs = buildObjs(model);
  const off = multidirExplodeOffsets(model, CAT, objs, 0.55, { x: 4, y: 1, z: 1 });
  // Non-base parts must all lift strictly above Y=0
  for (const id of ['mid_bridge', 'wing_l', 'wing_r', 'top_cap']) {
    assert.ok(off.get(id)[1] > 0.5, `${id} should lift in Y, got ${JSON.stringify(off.get(id))}`);
  }
  // Monotonic vertical layering
  assert.ok(off.get('top_cap')[1] > off.get('wing_l')[1], 'top_cap must sit above wings');
  assert.ok(off.get('wing_l')[1] > off.get('mid_bridge')[1], 'wings must sit above mid_bridge');
  assert.equal(countExplodedOverlaps(model, off), 0, 'exploded parts must have zero 3D AABB overlaps');
});

test('mixed snap.on pillars + explicit-at core stay level at matching elevations and zero overlap', () => {
  const model = {
    format: 'brickbuild',
    version: '0.3',
    parts: [
      { id: 'b0', part: '3031', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
      // Center column placed via explicit `at` (no snap.on)
      { id: 'c1', part: '3941', color: 4, at: [1, 1, 1], rot: 0, step: 2 },
      { id: 'c2', part: '3941', color: 4, at: [1, 4, 1], rot: 0, step: 3 },
      { id: 'c3', part: '3941', color: 4, at: [1, 7, 1], rot: 0, step: 4 },
      // Side pillar placed via snap.on chain
      { id: 'p1', part: '3062b', color: 29, at: [0, 1, 0], rot: 0, step: 2, snap: { on: 'b0', stud: 0 } },
      { id: 'p2', part: '3062b', color: 29, at: [0, 4, 0], rot: 0, step: 3, snap: { on: 'p1', stud: 0 } },
      { id: 'p3', part: '3062b', color: 29, at: [0, 7, 0], rot: 0, step: 4, snap: { on: 'p2', stud: 0 } },
      // Top cap placed via explicit `at`
      { id: 'cap', part: '3031', color: 15, at: [0, 10, 0], rot: 0, step: 5 },
    ],
  };
  const objs = buildObjs(model);
  const off = multidirExplodeOffsets(model, CAT, objs, 0.55, { x: 2, y: 2, z: 2 });
  // Every center core brick must lift (not stuck at Y=0) and stay close to same-elevation pillar
  for (const [coreId, pilId] of [['c1', 'p1'], ['c2', 'p2'], ['c3', 'p3']]) {
    assert.ok(off.get(coreId)[1] > 0.4, `${coreId} must not be stuck at Y=0`);
    assert.ok(
      Math.abs(off.get(coreId)[1] - off.get(pilId)[1]) < 0.6,
      `${coreId} (${off.get(coreId)[1].toFixed(2)}) and ${pilId} (${off.get(pilId)[1].toFixed(2)}) should stay level`,
    );
  }
  assert.ok(off.get('cap')[1] > off.get('c3')[1], 'cap must lift above top bricks');
  assert.equal(countExplodedOverlaps(model, off), 0);
});

test('examples/cottage, examples/mecha, and examples/60239 explode cleanly with zero overlaps and deterministic output', () => {
  for (const rel of ['examples/cottage.brick.json', 'examples/mecha.brick.json', 'examples/60239.brick.json']) {
    const model = readJSON(rel);
    const objs = buildObjs(model);
    const off1 = multidirExplodeOffsets(model, CAT, objs, 0.55, { x: 0, y: 0, z: 0 });
    const off2 = multidirExplodeOffsets(model, CAT, objs, 0.55, { x: 0, y: 0, z: 0 });
    assert.equal(countExplodedOverlaps(model, off1), 0, `${rel} must have 0 exploded overlaps`);
    for (const p of model.parts) {
      assert.deepEqual(off1.get(p.id), off2.get(p.id), `${rel} ${p.id} must be deterministic`);
    }
    const nonBaseParts = objs.filter((o) => o.layerRank > 0 && !(o.p.snap?.under));
    const lifted = nonBaseParts.filter((o) => Math.abs(off1.get(o.p.id)[1]) > 1e-4).length;
    assert.ok(lifted / Math.max(1, nonBaseParts.length) >= 0.9, `${rel}: expected >=90% non-base parts lifted, got ${lifted}/${nonBaseParts.length}`);
  }
});
