import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mergeCatalogParts, partConnectors, partCenter, snapPart, partsConnected, recompute } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const parent = { id: 'rail', part: '48336', color: 15, at: [-2, 19, 1] };
const pd = catalog.parts[parent.part], cd = catalog.parts['63868'];
const bar = partConnectors(parent, pd).studs.find(s => s.kind === 'bar');
const child = { id: 'clip', part: '63868', color: 0, rot: 180, up: '+z' };
const receptor = partConnectors({ ...child, at: [0, 0, 0] }, cd).receptors.find(r => r.kind === 'clip').index;

test('snap 沿实测杆段半格落位，保持另外两轴精确重合', () => {
  const center = snapPart(parent, pd, bar.index, child, cd, receptor);
  for (const along of [-0.5, 0.5]) {
    const placed = snapPart(parent, pd, bar.index, child, cd, receptor, { along });
    const a = partCenter(placed, cd), b = partCenter(center, cd);
    assert.ok(Math.abs(a[0] - b[0] - along) < 1e-9);
    assert.equal(a[1], b[1]); assert.equal(a[2], b[2]);
    assert.ok(partsConnected(parent, pd, placed, cd));
  }
});

test('沿杆偏移不能超出实测 span，也不能用于普通凸点', () => {
  assert.throws(() => snapPart(parent, pd, bar.index, child, cd, receptor, { along: bar.span + 0.01 }), /杆段|span/);
  assert.throws(() => snapPart(parent, pd, bar.index, child, cd, receptor, { along: NaN }), /有限/);
  assert.throws(() => snapPart(parent, pd, 0, { id: 'plate', part: '3024' }, catalog.parts['3024'], 0, { along: 0.1 }), /杆|夹/);
});

test('builder 保存 along 约束，重算不丢失半格杆位', () => {
  const b = createBuilder({ catalog });
  const rail = b.add('48336', 15, { id: 'rail', at: parent.at, step: 1 });
  const placed = b.add('63868', 0, { id: 'clip', on: rail.id, stud: bar.index, receptor, up: '+z', rot: 180, along: -0.5, step: 2 });
  assert.equal(placed.snap.along, -0.5);
  const model = b.model(), expected = structuredClone(model.parts.map(p => p.at));
  recompute(model, catalog);
  assert.deepEqual(model.parts.map(p => p.at), expected);
  b.assert();
});
