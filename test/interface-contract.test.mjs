// test/interface-contract.test.mjs
//
// src/core/interface-contract.js 的最小反例测试（全部实跑，不依赖完整 60239）。
//
// 覆盖的是本模块存在的理由——builder 的两处宽松口径：
//   ① findCandidates 的 minEngagedConnectors 对**全部已有零件**累加扣合数（builder.js:1169-1188）；
//   ② tryAdd 的显式 on+stud+receptor 分支不读 minEngaged/require*（builder.js:911-930）。
// 以及「同名父件 + 显式接口 kind + 多点扣合」这套严格契约本身的行为。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import {
  normalizeContract, defaultMinEngaged, expectedEngagementOnParent,
  findStrictPlacements, applyStrictPlacement, poseAmbiguity, isAxialKind, AXIAL_KINDS,
} from '../src/core/interface-contract.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = (() => {
  const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
  const ext = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8'));
  const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8'));
  return { parts: { ...(ext.parts || {}), ...(curated.parts || {}) }, colors: colors.colors || colors };
})();

/** 单颗顶凸点的父件（59900 小锥只有 1 个 top stud）+ 一块 2×4 基板。 */
function oneStudRig() {
  const b = createBuilder({ catalog, meta: { name: 'one-stud' } });
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.add('59900', 25, { at: [0, 3, 0], step: 2, id: 'cone' });
  return b;
}

test('[IC-1] 默认扣合门槛：stud 接口 2 点，轴向接口 1 点', () => {
  assert.equal(defaultMinEngaged({ requireStudKinds: ['top'] }), 2);
  assert.equal(defaultMinEngaged({ requireStudKinds: ['side'] }), 2);
  assert.equal(defaultMinEngaged({ requireStudKinds: ['pin'], requireReceptorKinds: ['axle'] }), 1);
  assert.equal(defaultMinEngaged({ requireStudKinds: ['rim'], requireReceptorKinds: ['tyre'] }), 1);
  assert.deepEqual([...AXIAL_KINDS], ['pin', 'hole', 'axle', 'rim', 'tyre', 'bar', 'clip']);
  assert.equal(isAxialKind('pin'), true);
  assert.equal(isAxialKind('top'), false);
});

test('[IC-2] 契约必须点名父件与接口 kind：缺任一项直接抛错，不退化成全局搜索', () => {
  assert.throws(() => normalizeContract({ requireStudKinds: ['top'] }), /必须显式给 parent 或非空 parents\[\]/);
  assert.throws(() => normalizeContract({ parent: 'chassis' }), /必须显式给非空的 requireStudKinds \/ requireReceptorKinds，或显式 anyInterface:true/);
  assert.throws(() => normalizeContract({ parent: 'x', requireStudKinds: [], requireReceptorKinds: [] }), /必须显式给|空数组/);
  // anyInterface 是显式口子：不能与具体 kind 同时给（语义重叠）
  assert.throws(() => normalizeContract({ parent: 'x', anyInterface: true, requireStudKinds: ['top'] }), /anyInterface:true 不能与/);
  // 但 anyInterface:true 仍必须点名父件
  assert.throws(() => normalizeContract({ anyInterface: true }), /必须显式给 parent/);
  const anyC = normalizeContract({ parent: 'x', anyInterface: true });
  assert.equal(anyC.anyInterface, true);
  assert.equal(anyC.minEngaged, 2, 'anyInterface 默认仍是 ≥2 点（单凸点悬臂不允许）');
  assert.throws(() => normalizeContract({ parents: [], requireStudKinds: ['top'] }), /必须显式给 parent/);
  assert.throws(() => normalizeContract({ parent: 'x', requireStudKinds: ['top'], minEngaged: 0 }), /minEngaged 必须是 ≥1/);
  const c = normalizeContract({ parent: 'x', requireStudKinds: ['top'] });
  assert.deepEqual(c.parents, ['x']);
  assert.equal(c.minEngaged, 2);
  assert.equal(c.under, false);
});

test('[IC-3] 按父件复算扣合数：单颗凸点的父件上 3023b 只能得到 1 对（要求 2 → 0 候选）', () => {
  const b = oneStudRig();
  const parent = b.getPart('cone');
  // snapPart 直接落位（0 号凸点 / 0 号底孔）
  const eng = expectedEngagementOnParent({
    catalog, parent, part: '3023b', color: 15,
    candidate: { stud: 0, receptor: 0, rot: 0, up: '+y' }, under: false,
  });
  assert.equal(eng.ok, true);
  assert.equal(eng.engaged, 1, '单凸点父件上只能有 1 对真实扣合');

  const found = findStrictPlacements(b, catalog, '3023b', { parent: 'cone', requireStudKinds: ['top'], minEngaged: 2 });
  assert.equal(found.candidates.length, 0, 'minEngaged 2 必须把单点候选全部剔除');
  assert.ok(found.rejected.engagement > 0, `剔除原因必须可追踪：${JSON.stringify(found.rejected)}`);
});

test('[IC-4] 对照：同一落位在裸 builder 上会被接受（说明本模块不是重复实现，而是收紧口径）', () => {
  const b = oneStudRig();
  const direct = b.tryAdd('3023b', 15, { on: 'cone', stud: 0, receptor: 0, step: 3 });
  assert.equal(direct.ok, true, 'builder 的显式分支不读 minEngaged：这是已知宽松口径');
  // 本模块的等价请求必须拒绝
  const strict = applyStrictPlacement(b, catalog, '3023b', 15, { parent: 'cone', requireStudKinds: ['top'], minEngaged: 2 }, { step: 3 });
  assert.equal(strict.ok, false);
  assert.equal(strict.code, 'no-valid-interface');
  assert.equal(strict.candidateCount, 0);
});

test('[IC-5] 跨邻件凑数被挡住：邻件凸点不能补足「点名父件上的第二颗凸点」', () => {
  // base 上并排放两个单凸点锥：各自只有 1 点。旧 findCandidates 会把两颗都算进 engagedConnectors。
  const b = createBuilder({ catalog, meta: { name: 'two-cones' } });
  b.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  b.add('59900', 25, { at: [0, 1, 0], step: 2, id: 'coneA' });
  b.add('59900', 25, { at: [0, 1, 2], step: 2, id: 'coneB' });
  // 在 coneA 上：只有 1 对（coneA 顶凸点 ↔ 3023b 底孔 #0）；coneB 不接触。
  const found = findStrictPlacements(b, catalog, '3023b', { parent: 'coneA', requireStudKinds: ['top'], minEngaged: 2 });
  assert.equal(found.candidates.length, 0, '点名父件只有 1 点时，别处的凸点不得凑数');
  const eng = expectedEngagementOnParent({
    catalog, parent: b.getPart('coneA'), part: '3023b', color: 15,
    candidate: { stud: 0, receptor: 0, rot: 0, up: '+y' }, under: false,
  });
  assert.equal(eng.engaged, 1);
});

test('[IC-6] 多点扣合成立时正常落位，并产出 receipt（父件 / 凸点 / 底孔 / 扣合数）', () => {
  const b = createBuilder({ catalog, meta: { name: 'plates' } });
  b.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const r = applyStrictPlacement(b, catalog, '3023b', 15, {
    parent: 'base', requireStudKinds: ['top'], minEngaged: 2, region: { x: [0, 6], z: [0, 6] },
  }, { step: 2, id: 'plate' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.actual.engagedOnParent, 2);
  assert.equal(r.actual.snap.on, 'base');
  assert.equal(r.actual.at.length, 3);
  assert.ok(Number.isInteger(r.actual.at[0]) && Number.isInteger(r.actual.at[2]));
  // 落位后模型里确实有这件
  assert.ok(b.getPart('plate'));
});

test('[IC-7] 重复展示去重是显式请求；逐件落位仍是默认；不同姿态进入 poseAmbiguity 诊断', () => {
  const b = createBuilder({ catalog, meta: { name: 'dedupe' } });
  b.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const registry = new Map();
  const contract = { parent: 'base', requireStudKinds: ['top'], minEngaged: 2, anchor: [0, null, 0], anchorRadius: 6 };
  const first = applyStrictPlacement(b, catalog, '3023b', 15, contract, { step: 2, id: 'p1', registry });
  assert.equal(first.ok, true, first.error);
  const before = b.parts().length;
  // 默认：同一请求再来一次仍然是**新的一件**（说明书里两块同型板是两块真零件）
  const second = applyStrictPlacement(b, catalog, '3023b', 15, contract, { step: 3, id: 'p2', registry });
  assert.equal(second.ok, true);
  assert.notEqual(second.deduped, true);
  assert.equal(b.parts().length, before + 1, '默认必须逐件落位，不得把两块同型板并成一块');

  // 显式 dedupeByRequest：同一请求签名只落一件（用于「同一段图例在两页重复展示」）
  const b2 = createBuilder({ catalog, meta: { name: 'dedupe2' } });
  b2.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const c2 = { parent: 'base', requireStudKinds: ['top'], minEngaged: 2, anchor: [0, null, 0], anchorRadius: 6 };
  const a1 = applyStrictPlacement(b2, catalog, '3023b', 15, c2, { step: 2, id: 'q1', dedupeByRequest: true });
  assert.equal(a1.ok, true, a1.error);
  const n2 = b2.parts().length;
  const a2 = applyStrictPlacement(b2, catalog, '3023b', 15, c2, { step: 3, id: 'q2', dedupeByRequest: true });
  assert.equal(a2.ok, true);
  assert.equal(a2.deduped, true, '同一请求签名必须去重');
  assert.equal(b2.parts().length, n2, '去重不得新增零件实例');

  // 显式 reuseOf：跨页引用同一件（不同姿态必须报错，不能被当成一件）
  const b3 = createBuilder({ catalog, meta: { name: 'reuse' } });
  b3.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const r1 = applyStrictPlacement(b3, catalog, '3023b', 15, { parent: 'base', requireStudKinds: ['top'], minEngaged: 2 }, { step: 2, id: 'real' });
  assert.equal(r1.ok, true, r1.error);
  const reuse = applyStrictPlacement(b3, catalog, '3023b', 15, { parent: 'base', requireStudKinds: ['top'], minEngaged: 2 }, { step: 9, reuseOf: 'real' });
  assert.equal(reuse.ok, true);
  assert.equal(reuse.deduped, true);
  assert.equal(reuse.partId, 'real');
  assert.throws(() => applyStrictPlacement(b3, catalog, '3023b', 15,
    { parent: 'base', requireStudKinds: ['top'], minEngaged: 2, pose: 'stand-v1' }, { step: 9, reuseOf: 'real' }),
  /不同姿态不得合并/, '姿态不一致时必须报错，而不是复用');

  const amb = poseAmbiguity([
    { part: '73200', color: 272, pose: 'stand-v1', interfaceKey: 'a:0', step: 1 },
    { part: '73200', color: 272, pose: 'seated-v1', interfaceKey: 'b:0', step: 2 },
    { part: '3023b', color: 15, pose: null, interfaceKey: 'c:0', step: 3 },
  ]);
  assert.equal(amb.length, 1);
  assert.equal(amb[0].key, '73200|272');
  assert.deepEqual(amb[0].poses.sort(), ['seated-v1', 'stand-v1']);
  assert.equal(amb[0].ambiguous, true);
});

test('[IC-8] bounds / region 是硬过滤，且按零件实体盒判（不是 at 角点）', () => {
  const b = createBuilder({ catalog, meta: { name: 'bounds' } });
  b.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  // region 只留 x0..1：1×2 板横放（沿 x 占 2 格）放不下，竖放（沿 z 占 2 格、x 占 1 格）可以
  const tight = findStrictPlacements(b, catalog, '3023b', {
    parent: 'base', requireStudKinds: ['top'], minEngaged: 2, region: { x: [0, 1], z: [0, 6] },
  });
  assert.ok(tight.rejected.region > 0, '区域过滤必须真的淘汰候选');
  for (const c of tight.candidates) {
    const probe = { id: 'p', part: '3023b', color: 15, at: c.at, rot: c.rot, up: c.up };
    assert.ok(c.at[0] >= 0 && c.at[0] <= 1, `候选 at.x=${c.at[0]} 越界`);
    void probe;
  }
  // bounds 把整个零件盒限制在 x<=1 时，横放件必须被淘汰
  const bounded = findStrictPlacements(b, catalog, '3023b', {
    parent: 'base', requireStudKinds: ['top'], minEngaged: 2, bounds: { x: [0, 1], z: [0, 6], y: [-0.01, 10] },
  });
  assert.ok(bounded.rejected.bounds > 0, '包络过滤必须淘汰探出边界的落位');
  assert.ok(bounded.candidates.every((c) => c.rot === 90 || c.rot === 270), '越界淘汰后只剩竖放');
});

test('[IC-9] 轴向接口（销/孔、轮辋/轮胎）允许 1 对，且 pinsAxis 可约束', () => {
  const b = createBuilder({ catalog, meta: { name: 'wheel' } });
  b.add('28324', 15, { at: [0, 0, 0], step: 1, id: 'chassis' });
  const u = b.findCandidates('18892', { parentParts: ['chassis'], under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngagedConnectors: 2 });
  assert.ok(u.length > 0, '轮轴砖应能倒扣到底盘');
  const axle = b.tryAdd('18892', 0, { on: u[0].on, stud: u[0].stud, receptor: u[0].receptor, rot: u[0].rot, up: u[0].up, under: true, step: 2, id: 'axle' });
  assert.equal(axle.ok, true, axle.message);
  const rim = applyStrictPlacement(b, catalog, '11208', 71, {
    parent: 'axle', requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngaged: 1, pinsAxis: 'z',
  }, { step: 3, id: 'rim' });
  assert.equal(rim.ok, true, rim.error);
  assert.equal(rim.actual.engagedOnParent, 1);
  assert.equal(rim.actual.pinsAxis, 'z');
  // 约束不存在的轴 → 全淘汰（而不是静默放宽）
  const bad = findStrictPlacements(b, catalog, '11208', {
    parent: 'axle', requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngaged: 1, pinsAxis: 'x',
  });
  assert.equal(bad.candidates.length, 0);
  assert.ok(bad.rejected.pinsAxis > 0);
});

test('[IC-10] 点名不存在的父件 → 抛错（拼错的 id 不能静默变成零候选）', () => {
  const b = createBuilder({ catalog, meta: { name: 'missing' } });
  b.add('3958', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  assert.throws(() => findStrictPlacements(b, catalog, '3023b', { parent: 'no-such-part', requireStudKinds: ['top'] }),
    /父件 no-such-part 还没有 add 过/);
});
