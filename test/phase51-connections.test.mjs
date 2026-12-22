// Phase 51 B: global connection evidence — real connector graph, strict physical
// pipeline and compact, deterministic disclosure. Self-contained fixtures built
// from the real merged catalog; no out/ dependency, no truth/holdout, no skips.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, snapPart } from '../src/core/core.js';
import { recompute } from '../src/core/assembly/mounts.js';
import { evaluateGlobalConnections, GLOBAL_CONNECTIONS_FORMAT } from '../src/core/repair/global-connection-evidence.js';

const read = (p) => JSON.parse(fs.readFileSync(new URL(p, import.meta.url), 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('../catalog/parts-ldraw.json').parts, read('../catalog/parts.json').parts),
  colors: read('../catalog/colors.json').colors,
};
const def = (id) => catalog.parts[id];
const clone = (v) => JSON.parse(JSON.stringify(v));

const mkModel = (parts, name = 'phase51b-fixture') => ({
  format: 'brickbuild',
  version: '0.2',
  meta: { name },
  parts,
  steps: parts.map((p, i) => ({ n: i + 1, title: `s${i + 1}` })),
});

/** Place a child onto a parent stud with a real snap declaration. */
function studOn(parent, stud, childPart, childId, childColor = 4) {
  const placed = snapPart(parent, def(parent.part), stud,
    { id: childId, part: childPart, color: childColor, step: 2, status: 'inferred' }, def(childPart), 0);
  placed.rootAt = [...placed.at];
  placed.snap = { on: parent.id, stud, receptor: 0 };
  return placed;
}

/** Place an axle/bore child under a technic parent (under=true axial fit). */
function axialUnder(parent, holeIndex, childPart, childId) {
  const placed = snapPart(parent, def(parent.part), holeIndex,
    { id: childId, part: childPart, color: 14, step: 2, status: 'inferred' }, def(childPart), 0, { under: true });
  placed.rootAt = [...placed.at];
  placed.snap = { on: parent.id, stud: holeIndex, receptor: 0, under: true };
  return placed;
}

const EDGE = (a, b, kind) => ({ a, b, kind, count: kind === 'rigid' ? 2 : 1 });

// ───────────────────────────────────────────── tests

test('P51B.01 多组件：两个独立扣合栈得到两个连通分量，各自内部为刚性扣合', () => {
  const a = { id: 'a', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const a2 = studOn(a, 0, '3004', 'a2', 1);
  const b = { id: 'b', part: '3001', color: 2, at: [10, 0, 0], step: 1, status: 'confirmed' };
  const b2 = studOn(b, 0, '3004', 'b2', 2);
  const r = evaluateGlobalConnections(mkModel([a, a2, b, b2]), catalog, []);

  assert.equal(r.ok, true);
  assert.equal(r.format, GLOBAL_CONNECTIONS_FORMAT);
  assert.deepEqual(r.baseline.connectedComponents, [['a', 'a2'], ['b', 'b2']]);
  assert.ok(r.baseline.connectionEdges.some((e) => e.a === 'a' && e.b === 'a2' && e.kind === 'rigid'));
  assert.ok(r.baseline.connectionEdges.some((e) => e.a === 'b' && e.b === 'b2' && e.kind === 'rigid'));
  assert.equal(r.baseline.physicalValid, true);
  assert.deepEqual(r.baseline.reasons, []);
  assert.equal(r.hypotheses, r.candidates, 'shell alias');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

test('P51B.02 局部错连：把件从父件挪到另一件后，连接图的边随之改变', () => {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const plateA = studOn(base, 0, '3004', 'plateA');
  const plateB = studOn(base, 4, '3004', 'plateB', 14);
  const baseline = mkModel([base, plateA, plateB]);

  // 候选：plateB 改扣到 plateA 顶上（拓扑从 base-plateB 变为 plateA-plateB）
  const moved = snapPart(plateA, def('3004'), 0,
    { id: 'plateB', part: '3004', color: 14, step: 2, status: 'inferred' }, def('3004'), 0);
  moved.rootAt = [...moved.at];
  moved.snap = { on: 'plateA', stud: 0, receptor: 0 };
  const candidate = mkModel([base, plateA, moved]);

  const r = evaluateGlobalConnections(baseline, catalog, [candidate]);
  const baseEdge = (c) => c.connectionEdges.filter((e) => e.a === 'base' && e.b === 'plateB');
  const chainEdge = (c) => c.connectionEdges.filter((e) => e.a === 'plateA' && e.b === 'plateB');

  assert.equal(baseEdge(r.baseline).length, 1, '基线：plateB 直接扣在 base');
  assert.equal(chainEdge(r.baseline).length, 0);
  assert.equal(baseEdge(r.candidates[0]).length, 0, '候选：plateB 不再扣在 base');
  assert.equal(chainEdge(r.candidates[0]).length, 1, '候选：plateB 改扣在 plateA');
  assert.equal(r.candidates[0].physicalValid, true, '两者都是真实合法扣合');
  assert.deepEqual(r.baseline.connectedComponents, [['base', 'plateA', 'plateB']]);
  assert.deepEqual(r.candidates[0].connectedComponents, [['base', 'plateA', 'plateB']]);
});

test('P51B.03 合法科技轴孔：十字轴穿半轴衬记为 axial 边，不计刚性 snap，物理合法', () => {
  const bush = { id: 'bush', part: '32123b', color: 14, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const axle = axialUnder(bush, 0, '4519', 'axle');
  const r = evaluateGlobalConnections(mkModel([bush, axle]), catalog, []);

  assert.equal(r.baseline.physicalValid, true, '合法嵌套不应报物理失败');
  assert.deepEqual(r.baseline.connectionEdges, [{ a: 'axle', b: 'bush', kind: 'axial', count: 1 }]);
  assert.equal(r.baseline.snapContactCount, 0, '轴/孔配合不是刚性凸点扣合');
  assert.deepEqual(r.baseline.connectedComponents, [['axle', 'bush']]);
  assert.deepEqual(r.baseline.reasons, []);
  assert.deepEqual(r.baseline.unsupportedContacts, []);
});

test('P51B.04 悬空：无任何连接器的单件被披露为 floating-part，但仍非物理失败', () => {
  const solo = { id: 'solo', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const r = evaluateGlobalConnections(mkModel([solo]), catalog, []);
  assert.deepEqual(r.baseline.connectedComponents, [['solo']]);
  assert.deepEqual(r.baseline.connectionEdges, []);
  assert.ok(r.baseline.reasons.includes('floating-part'));
  assert.equal(r.baseline.physicalValid, true, '单件本身不是物理失败，只是未连接');
});

test('P51B.05 穿模：重叠的两件被披露为 physicalValid:false 且不得降级为低分成功', () => {
  const o1 = { id: 'o1', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const o2 = { id: 'o2', part: '3001', color: 2, at: [2, 0, 0], step: 1 }; // 3001 x 跨度 4，重叠 2 格
  const r = evaluateGlobalConnections(mkModel([o1, o2]), catalog, []);

  assert.equal(r.baseline.physicalValid, false);
  assert.ok(r.baseline.reasons.includes('interpenetration'));
  assert.ok(r.baseline.unsupportedContacts.some((c) => c.a === 'o1' && c.b === 'o2' && c.kind === 'penetration'));
  assert.deepEqual(r.baseline.connectionEdges, [], '穿模不得被当成扣合边');
});

test('P51B.06 单纯 AABB 接触：面贴近邻不是扣合，落入 unsupportedContacts 而非 connectionEdges', () => {
  // 3001 size=[4,2]：x=0..4 与 x=4..8 正好在 x=4 面贴，无凸点/底孔关系
  const t1 = { id: 't1', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const t2 = { id: 't2', part: '3001', color: 2, at: [4, 0, 0], step: 1 };
  const r = evaluateGlobalConnections(mkModel([t1, t2]), catalog, []);

  assert.deepEqual(r.baseline.connectionEdges, [], 'AABB 接触绝不计为扣合');
  assert.ok(r.baseline.unsupportedContacts.some((c) => c.a === 't1' && c.b === 't2' && c.kind === 'face-touch'));
  assert.ok(r.baseline.reasons.includes('face-touch'));
  assert.deepEqual(r.baseline.connectedComponents, [['t1'], ['t2']], '面贴不连通');
});

test('P51B.07 重复实例：重复 id 被拒绝且不可伪装成合法扣合', () => {
  const d = { id: 'dup', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const r = evaluateGlobalConnections(mkModel([d, clone(d)]), catalog, []);
  assert.equal(r.baseline.physicalValid, false);
  assert.ok(r.baseline.reasons.includes('duplicate-instance-id'));
  assert.deepEqual(r.baseline.connectionEdges, []);
});

test('P51B.08 假设路径：changes 只在克隆上重放，输入不变，候选带 changes 与紧凑图', () => {
  const base = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const top = studOn(base, 0, '3004', 'top');
  const baseline = mkModel([base, top]);
  const inputSnapshot = JSON.stringify(baseline);
  const catalogSnapshot = JSON.stringify(catalog);

  // 面贴错误：把 top 挪到 x=4（脱离 base 的凸点，纯 AABB 接触/悬空）
  const hypothesis = {
    id: 'hyp-face-touch',
    changes: [{ partId: 'top', after: { at: [4, 3, 0], snap: { on: 'base', stud: 0, receptor: 0 } } }],
  };
  const r = evaluateGlobalConnections(baseline, catalog, [hypothesis]);

  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].id, 'hyp-face-touch');
  assert.deepEqual(r.candidates[0].changes, hypothesis.changes);
  assert.equal(JSON.stringify(baseline), inputSnapshot, 'model 输入不可变');
  assert.equal(JSON.stringify(catalog), catalogSnapshot, 'catalog 输入不可变');

  // recompute 会把 snap 指定的扣合复位——但该姿态确实与 base 扣不上，故为物理/扣合失败
  assert.equal(r.candidates[0].physicalValid, false);
  assert.ok(r.candidates[0].reasons.some((x) => x === 'new-structural-error' || x === 'recompute-drift' || x === 'floating-part'));
});

test('P51B.09 物理失败候选不得转成低分成功：穿模候选明确披露', () => {
  const good = { id: 'base', part: '3001', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const baseline = mkModel([good]);
  const bad = mkModel([
    { id: 'x', part: '3001', color: 1, at: [0, 0, 0], step: 1 },
    { id: 'y', part: '3001', color: 2, at: [2, 0, 0], step: 1 },
  ]);
  bad.id = 'penetrating-candidate';
  const r = evaluateGlobalConnections(baseline, catalog, [bad]);

  assert.equal(r.stats.candidates, 1);
  assert.equal(r.stats.physicalInvalid, 1);
  assert.equal(r.stats.physicalValid, 0);
  assert.equal(r.candidates[0].physicalValid, false);
  assert.ok(r.candidates[0].reasons.includes('interpenetration'));
  assert.equal(r.candidates[0].reasons.includes('ok'), false);
});

test('P51B.10 确定性：同一输入多次调用逐字节一致，输出不含原始几何/缓冲/路径', () => {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const mid = studOn(base, 0, '3004', 'mid');
  const top = studOn(mid, 0, '3024', 'top', 14);
  const model = mkModel([base, mid, top]);
  const hypothesis = { id: 'h', changes: [{ partId: 'top', after: { at: top.at } }] };

  const a = evaluateGlobalConnections(model, catalog, [hypothesis]);
  const b = evaluateGlobalConnections(model, catalog, [hypothesis]);
  assert.deepEqual(a, b, '输出必须确定性');

  const text = JSON.stringify(a);
  for (const forbidden of ['x0', 'x1', 'y0', 'y1', 'z0', 'z1', 'buffer', 'pos', 'arrayBuffer']) {
    assert.equal(text.includes(`"${forbidden}"`), false, `不得泄漏原始字段 ${forbidden}`);
  }
  assert.deepEqual(a.baseline.connectedComponents, [['base', 'mid', 'top']]);
  assert.ok(a.baseline.snapContactCount >= 2);
});

test('P51B.11 候选先 recompute：声明姿态与 snap 不一致时披露 recompute-drift', () => {
  const base = { id: 'base', part: '3007', color: 1, at: [0, 0, 0], step: 1, status: 'confirmed' };
  const mid = studOn(base, 0, '3004', 'mid');
  const model = mkModel([base, mid]);
  const candidate = clone(model);
  candidate.id = 'rot-candidate';
  candidate.parts.find((p) => p.id === 'mid').rot = 90; // 与 snap 声明不一致的位姿

  const r = evaluateGlobalConnections(model, catalog, [candidate]);
  assert.equal(r.candidates[0].physicalValid, false, '位姿经生产重放发生漂移，必须披露');
  assert.ok(r.candidates[0].reasons.includes('recompute-drift'));

  // 独立复核：recompute 确实改变了 at，证明不是误报
  const replay = clone(candidate);
  const declared = clone(candidate.parts.find((p) => p.id === 'mid').at);
  recompute(replay, catalog);
  const after = replay.parts.find((p) => p.id === 'mid').at;
  assert.notDeepEqual(after, declared, 'recompute 必须实际改写漂移件的坐标');
});

test('P51B.12 限制与外壳：limitations 非空、格式固定、无身份确认', () => {
  const model = mkModel([{ id: 's', part: '3001', color: 1, at: [0, 0, 0], step: 1 }]);
  const r = evaluateGlobalConnections(model, catalog, []);
  assert.equal(r.format, 'brickkit.phase51b.connections/1');
  assert.ok(Array.isArray(r.limitations) && r.limitations.length > 0);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  assert.deepEqual(r.errors, []);
  assert.equal(typeof r.stats.candidates, 'number');
  assert.equal(typeof r.truncated, 'boolean');
});
