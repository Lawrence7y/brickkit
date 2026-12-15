import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connectorPairMatches, partConnectors, mergeCatalogParts, partsConnected } from '../src/core/core.js';
import { connectorFamilyCompatibility } from '../src/core/connectors/compatibility.js';
import { transformConnectors } from '../src/core/geom/angled-subassembly.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8'));
const catalog = { parts: mergeCatalogParts(ext.parts, curated.parts) };

const pair = (partNo, kind, axis = 'x') => ({ partNo, kind, axis, pos: [0, 0, 0], span: 1, dir: '+z' });

test('44301/44302 作为互补单指和双指轮廓；双向配对保持有效', () => {
  assert.equal(connectorFamilyCompatibility(pair('44302', 'bar'), pair('44301', 'clip')).state, 'compatible');
  assert.equal(connectorPairMatches(pair('44302', 'bar'), pair('44301', 'clip')), true);
  assert.equal(connectorPairMatches(pair('44301', 'bar'), pair('44302', 'clip')), true);
  const a = { id: 'a', part: '44301', at: [0, 0, 0] }, b = { id: 'b', part: '44302', at: [0, 0, 0] };
  const ca = partConnectors(a, catalog.parts[a.part]), cb = partConnectors(b, catalog.parts[b.part]);
  assert.ok(ca.studs.every((c) => !Object.hasOwn(c, 'partNo')));
  assert.ok(cb.studs.every((c) => !Object.hasOwn(c, 'partNo')));
  assert.equal(cb.studs.some((s) => ca.receptors.some((r) => connectorPairMatches(s, r))), true);
  assert.equal(partsConnected(a, catalog.parts[a.part], b, catalog.parts[b.part]), true);
  assert.equal(partsConnected(b, catalog.parts[b.part], a, catalog.parts[a.part]), true);
});

test('4081b 与 44302 只有抽象同轴信息时保留未知，不宣称已证实配对', () => {
  assert.equal(connectorFamilyCompatibility(pair('44302', 'bar'), pair('4081b', 'clip')).state, 'unknown');
  assert.equal(connectorPairMatches(pair('44302', 'bar'), pair('4081b', 'clip')), false);
  const a = { id: 'a', part: '44302', at: [0, 0, 0] }, b = { id: 'b', part: '4081b', at: [0, 0, 1] };
  assert.equal(partsConnected(a, catalog.parts[a.part], b, catalog.parts[b.part]), false);
});

test('±45° 静态 restAngle 复制 connector 后仍保留隐藏归属，JSON 形状不泄漏 partNo', () => {
  for (const restAngle of [-45, 45]) {
    const a = { id: 'bar', part: '44302', at: [0, 0, 0] }, b = { id: 'clip', part: '44301', at: [0, 0, 0] };
    const spec = { type: 'subassembly', restAngle, pivot: [0.5, 1, 1.5], axis: [1, 0, 0] };
    const ca = transformConnectors(partConnectors(a, catalog.parts[a.part]), spec);
    const cb = transformConnectors(partConnectors(b, catalog.parts[b.part]), spec);
    const bar = ca.studs.find((c) => c.kind === 'bar'), clip = cb.receptors.find((c) => c.kind === 'clip');
    assert.equal(connectorPairMatches(bar, clip), true);
    assert.equal(JSON.stringify(bar).includes('partNo'), false);
    assert.equal(Object.keys(bar).includes('partNo'), false);
  }
});

test('常见未分类杆夹仍走既有几何规则；错误轴线和未知字段被保守处理', () => {
  assert.equal(connectorPairMatches(pair('ordinary-bar', 'bar'), pair('ordinary-clip', 'clip')), true);
  assert.equal(connectorPairMatches(pair('ordinary-bar', 'bar', 'x'), pair('ordinary-clip', 'clip', 'z')), false);
  assert.equal(connectorFamilyCompatibility({ kind: 'bar' }, { kind: 'clip' }).state, 'unknown');
});

test('普通杆夹、SNOT 与空缺证据不会变成棘轮接口证明', () => {
  assert.equal(connectorFamilyCompatibility(pair('44302', 'bar'), pair('3023', 'clip')).state, 'unknown');
  assert.equal(connectorPairMatches(pair('4733', 'side'), pair('44302', 'bar')), false);
});
