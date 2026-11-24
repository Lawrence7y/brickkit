import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import {
  FORMAT,
  VERSION,
  PLATE,
  validate,
  partBoxes,
  partConnectors,
  partsCollide,
  partsConnected,
  connectorPairMatches,
  barClipMatches,
  sweepCollision,
  loadCatalogOverrides,
  mergeCatalogParts,
  auditStructure,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve('.');
const rawCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
const cat = mergeCatalogParts(rawCatalog, loadCatalogOverrides());

const baseModel = (extra = {}) => ({
  format: FORMAT,
  version: VERSION,
  meta: { name: 'fix-core-sweep-builder-test' },
  parts: [],
  ...extra,
});

const codesOf = (list) => list.map((x) => x.code);

function cloneCatWithCustomParts(customParts) {
  return {
    ...cat,
    parts: {
      ...cat.parts,
      ...customParts,
    },
  };
}

// ============================================================================
// 1. P1-8 (A01, A03, A04): sweep.js & matching.js 单位换算回归
// ============================================================================

test('P1-8 A01: sweepCollision Y 轴平动（+Y/-Y slide 与 removable）按精确片数命中碰撞且净空处不误报', () => {
  const moving = [{ id: 'moving', boxes: [{ x0: 0, x1: 1, y0: 0, y1: 1, z0: 0, z1: 1 }] }];
  const ceilObstacle = [{ id: 'ceil', boxes: [{ x0: 0, x1: 1, y0: 2.2, y1: 3.2, z0: 0, z1: 1 }] }];
  const floorObstacle = [{ id: 'floor', boxes: [{ x0: 0, x1: 1, y0: -2.2, y1: -1.2, z0: 0, z1: 1 }] }];

  // 障碍在上方 y=[2.2, 3.2] 片：moving 从 [0,1] 沿 +Y 滑 2 片应与 [2.2, 3.2] 碰撞，滑 1 片则留出 0.2 片间隙不撞
  const posHit = sweepCollision({ type: 'slide', axis: [0, 1, 0], range: [0, 2] }, moving, ceilObstacle);
  assert.ok(posHit.some((h) => h.a === 'moving' && h.b === 'ceil' && h.v > 1.2), `+Y slide 2 片必须撞到 ceil：${JSON.stringify(posHit)}`);
  const posClear = sweepCollision({ type: 'slide', axis: [0, 1, 0], range: [0, 1] }, moving, ceilObstacle);
  assert.equal(posClear.length, 0, `+Y slide 1 片（顶面到 2.0 < 2.2）不得误报碰撞：${JSON.stringify(posClear)}`);

  // 障碍在下方 y=[-2.2, -1.2] 片：moving 沿 -Y 滑 2 片必须撞到 floor（旧 bug 把 dy 再除以 PLATE=0.4 导致 1.5/-1.5 等小位移漏检）
  const negHit = sweepCollision({ type: 'slide', axis: [0, 1, 0], range: [-2, 0] }, moving, floorObstacle);
  assert.ok(negHit.some((h) => h.a === 'moving' && h.b === 'floor' && h.v < -1.2), `-Y slide -2 片必须撞到 floor：${JSON.stringify(negHit)}`);

  // removable 沿 [0, -1, 0] 拔出 3 片：y0 从 0 -> -3，必须穿过 [-2.2, -1.2] 命中 floor
  const remNegHit = sweepCollision({ type: 'removable', offset: [0, -3, 0] }, moving, floorObstacle);
  assert.ok(remNegHit.some((h) => h.a === 'moving' && h.b === 'floor'), `-Y removable 必须检出 floor 阻挡：${JSON.stringify(remNegHit)}`);

  // removable 沿 [0, +1, 0] 拔出 1 片（不到 ceil y0=2.2）不撞，拔出 2 片则撞
  const remPosClear = sweepCollision({ type: 'removable', offset: [0, 1, 0] }, moving, ceilObstacle);
  assert.equal(remPosClear.length, 0, '+Y removable 1 片不应误报');
  const remPosHit = sweepCollision({ type: 'removable', offset: [0, 2, 0] }, moving, ceilObstacle);
  assert.ok(remPosHit.some((h) => h.a === 'moving' && h.b === 'ceil'), '+Y removable 2 片必须检出 ceil 阻挡');
});

test('P1-8 A03: 轮件圆柱碰撞将 Y 片高正确转为格（* PLATE）再算径向 hypot（x 轴与 z 轴轮同口径）', () => {
  const customCat = cloneCatWithCustomParts({
    w_test_z: {
      size: [1, 1],
      h: 2,
      offGrid: true,
      wheel: { axis: 'z', outer: 0.96, thickness: 1.0 },
    },
    w_test_x: {
      size: [1, 1],
      h: 2,
      offGrid: true,
      wheel: { axis: 'x', outer: 0.96, thickness: 1.0 },
    },
  });

  // 轮心在 (x=0.5, y=2.5 片 = 1.0 格, z=0.5)，半径 0.96 格。
  // 障碍板底面在 y=4.0 片 -> 与轮心 Y 距 = 1.5 片 = 0.60 格 < 0.96 格，必须判撞！
  // （旧实现未乘 PLATE：hypot(0, 1.5)=1.5 > 0.96 误放行！）
  const wheelZ = { id: 'wz', part: 'w_test_z', color: 0, at: [0, 1.5, 0], rot: 0, up: '+y', step: 1 };
  const wheelX = { id: 'wx', part: 'w_test_x', color: 0, at: [0, 1.5, 0], rot: 0, up: '+y', step: 1 };
  const obsHit = { id: 'o_hit', part: '3024', color: 0, at: [0, 4, 0], rot: 0, up: '+y', step: 1 };
  // 障碍底面在 y=5.5 片 -> 与轮心 Y 距 = 3.0 片 = 1.20 格 > 0.96 格，不撞！
  const obsMiss = { id: 'o_miss', part: '3024', color: 0, at: [0, 5.5, 0], rot: 0, up: '+y', allowFloat: true, step: 1 };

  const wzDef = customCat.parts.w_test_z;
  const wxDef = customCat.parts.w_test_x;
  const pDef = customCat.parts['3024'];

  const hitZ = partsCollide(wheelZ, wzDef, partBoxes(wheelZ, wzDef), obsHit, pDef, partBoxes(obsHit, pDef));
  const hitX = partsCollide(wheelX, wxDef, partBoxes(wheelX, wxDef), obsHit, pDef, partBoxes(obsHit, pDef));
  assert.ok(hitZ, 'z 轴轮与上方 1.5 片（0.60 格 < 0.96 格）障碍必须判碰撞');
  assert.ok(hitX, 'x 轴轮与上方 1.5 片（0.60 格 < 0.96 格）障碍必须判碰撞');

  const missZ = partsCollide(wheelZ, wzDef, partBoxes(wheelZ, wzDef), obsMiss, pDef, partBoxes(obsMiss, pDef));
  const missX = partsCollide(wheelX, wxDef, partBoxes(wheelX, wxDef), obsMiss, pDef, partBoxes(obsMiss, pDef));
  assert.equal(missZ, null, 'z 轴轮与上方 3.0 片（1.20 格 > 0.96 格）障碍不得碰撞');
  assert.equal(missX, null, 'x 轴轮与上方 3.0 片（1.20 格 > 0.96 格）障碍不得碰撞');
});

test('P1-8 A04: bar↔clip 沿 Y 轴与沿 X/Z 轴遵循完全一致的格单位旋转不变性', () => {
  // 轴向位移 0.75 格（Y 向对应 0.75 / PLATE = 1.875 片），杆 span = 1.0 格：
  // X 向与 Y 向都应命中（旧实现 Y 向拿 1.875 片直接和 span=1.0 格比较导致误拒）
  const barX = { kind: 'bar', axis: 'x', pos: [0, 0, 0], span: 1.0 };
  const clipXIn = { kind: 'clip', axis: 'x', pos: [0.75, 0, 0] };
  const clipXOut = { kind: 'clip', axis: 'x', pos: [1.25, 0, 0] };

  const barY = { kind: 'bar', axis: 'y', pos: [0, 0, 0], span: 1.0 };
  const clipYIn = { kind: 'clip', axis: 'y', pos: [0, 0.75 / PLATE, 0] };
  const clipYOut = { kind: 'clip', axis: 'y', pos: [0, 1.25 / PLATE, 0] };

  assert.equal(barClipMatches(barX, clipXIn), true, 'X 轴 0.75 格（<=1.0）应匹配');
  assert.equal(barClipMatches(barY, clipYIn), true, 'Y 轴 1.875 片（=0.75 格 <=1.0）必须同样匹配');
  assert.equal(barClipMatches(barX, clipXOut), false, 'X 轴 1.25 格超出 span+0.08 应拒绝');
  assert.equal(barClipMatches(barY, clipYOut), false, 'Y 轴 1.25 格超出 span+0.08 应拒绝');
  assert.equal(connectorPairMatches(barY, clipYIn), true, 'connectorPairMatches 对 Y 向 bar↔clip 保持一致');
});

// ============================================================================
// 2. P1-9 (A02) & Connections P2: 精确连接器豁免与 len/depth 透传
// ============================================================================

test('P1-9 A02: pin↔hole 接口豁免只覆盖真实共轴连接区，偏心实体块必须判穿模', () => {
  const customCat = cloneCatWithCustomParts({
    off_pin_part: {
      size: [1, 1],
      h: 1,
      boxes: [[0.8, 1.0, 0, 1, 0.8, 1.0]],
      pins: [[0, 0.2, 0, 'y', 0.4]],
    },
    off_hole_part: {
      size: [1, 1],
      h: 1,
      boxes: [[0.8, 1.0, 0, 1, 0.8, 1.0]],
      holes: [[0, 0.2, 0, 'y', 0.4]],
    },
  });
  const pA = { id: 'a', part: 'off_pin_part', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const pB = { id: 'b', part: 'off_hole_part', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const dA = customCat.parts.off_pin_part;
  const dB = customCat.parts.off_hole_part;

  // pin/hole 轴线在 [0.5, 0.5]，实体块在 [0.8..1.0, 0..1, 0.8..1.0] 偏离轴线 0.3..0.5 格且完全重叠 -> 必须判穿模
  const hit = partsCollide(pA, dA, partBoxes(pA, dA), pB, dB, partBoxes(pB, dB), {
    connA: partConnectors(pA, dA),
    connB: partConnectors(pB, dB),
  });
  assert.ok(hit, '偏离销轴 0.3..0.5 格的重叠实体块不得被接口包络豁免');

  // 正例：真实共轴 pin↔hole（2780 插入 2444）保持豁免不报错
  //
  // 这里 requireStudKinds / requireReceptorKinds 必须是「父件给 pin、子件给 hole」：
  // 2444 的第 4 号凸点是 pin（公头），2780 的第 0 号受体是 hole（母口）。
  // 原写法把两者互换了（requireReceptorKinds: ['pin']），而 pin 根本不是受体类型
  // （可用：antistud/hole/axle/tyre/clip/socket/minifig），builder 会直接拒绝，
  // 于是 assert.ok(pin) 永远走不到——测的其实是"接口名拼错要被拒绝"，与本用例意图相反。
  const b = createBuilder({ catalog: cat });
  const h = b.add('2444', 0, { at: [0, 0, 0], id: 'hole_plate', step: 1 });
  const pin = b.add('2780', 0, { on: h.id, requireStudKinds: ['pin'], requireReceptorKinds: ['hole'], id: 'pin', step: 2 });
  assert.ok(pin && pin.at, '2780 与 2444 真实共轴配合必须继续成功');
  assert.equal(pin.snap.stud, 4, '应扣在 2444 的第 4 号（pin）接口上');
  assert.equal(pin.snap.receptor, 0, '应使用 2780 的第 0 号（hole）受体');
  const v = b.validate();
  assert.deepEqual(v.errors, [], `真实 2780↔2444 不得误报 overlap：${JSON.stringify(v.errors)}`);
});

test('Connections P2: partConnectors 透传 pins.len 与 holes/axleHoles.depth，长度超孔深时拒绝扣合', () => {
  const customCat = cloneCatWithCustomParts({
    pin_long: {
      size: [1, 1],
      h: 1,
      pins: [[0, 0.2, 0, 'y', 2.0]],
    },
    hole_shallow: {
      size: [1, 1],
      h: 1,
      holes: [[0, 0.2, 0, 'y', 1.0]],
    },
    hole_deep: {
      size: [1, 1],
      h: 1,
      holes: [[0, 0.2, 0, 'y', 2.0]],
    },
    axle_shallow: {
      size: [1, 1],
      h: 1,
      axleHolesMeasured: [{ pos: [0.5, 0.5, 0.5], axis: 'y', depth: 1.0 }],
    },
  });

  const pPin = { id: 'p', part: 'pin_long', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const pShallow = { id: 'hs', part: 'hole_shallow', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const pDeep = { id: 'hd', part: 'hole_deep', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };
  const pAxleShallow = { id: 'ax', part: 'axle_shallow', color: 0, at: [0, 0, 0], rot: 0, up: '+y', step: 1 };

  const cPin = partConnectors(pPin, customCat.parts.pin_long);
  const cShallow = partConnectors(pShallow, customCat.parts.hole_shallow);
  const cDeep = partConnectors(pDeep, customCat.parts.hole_deep);
  const cAxle = partConnectors(pAxleShallow, customCat.parts.axle_shallow);

  const pinConn = cPin.studs.find((s) => s.kind === 'pin');
  const shallowHoleConn = cShallow.receptors.find((r) => r.kind === 'hole');
  const deepHoleConn = cDeep.receptors.find((r) => r.kind === 'hole');
  const axleShallowConn = cAxle.receptors.find((r) => r.kind === 'axle');

  assert.equal(pinConn?.len, 2.0, 'pins 元组第 5 项 len 必须透传');
  assert.equal(shallowHoleConn?.depth, 1.0, 'holes 元组第 5 项 depth 必须透传');
  assert.equal(deepHoleConn?.depth, 2.0);
  assert.equal(axleShallowConn?.depth, 1.0, 'axleHolesMeasured.depth 必须透传');

  assert.equal(connectorPairMatches(pinConn, shallowHoleConn), false, '销长 2.0 > 孔深 1.0 必须拒配');
  assert.equal(connectorPairMatches(pinConn, axleShallowConn), false, '销长 2.0 > 实测轴孔深 1.0 必须拒配');
  assert.equal(connectorPairMatches(pinConn, deepHoleConn), true, '销长 2.0 <= 孔深 2.0 应匹配');
});

// ============================================================================
// 3. Core Audit & Pruning: A10, A18, restAngle near 裁剪, seam-disconnected 文案
// ============================================================================

test('A10: vertical-through-seam 按正交空间连续段聚簇，远端 z=100 跨桥不得消除 z=0..2 竖缝', () => {
  const mkEntries = (withLocalBridge, withDistantBridge) => {
    const entries = [
      { id: 'base_l', box: { x0: 0, x1: 1, y0: 0, y1: 1, z0: 0, z1: 2 } },
      { id: 'base_r', box: { x0: 1, x1: 2, y0: 0, y1: 1, z0: 0, z1: 2 } },
      { id: 'left', box: { x0: 0, x1: 1, y0: 1, y1: 10, z0: 0, z1: 2 } },
      { id: 'right', box: { x0: 1, x1: 2, y0: 1, y1: 10, z0: 0, z1: 2 } },
    ];
    if (withDistantBridge) {
      entries.push({ id: 'far_bridge', box: { x0: 0, x1: 2, y0: 4, y1: 5, z0: 100, z1: 102 } });
    }
    if (withLocalBridge) {
      entries.push({ id: 'local_bridge', box: { x0: 0, x1: 2, y0: 4, y1: 5, z0: 0, z1: 2 } });
    }
    return entries;
  };

  const adj = new Map();
  const auditFar = auditStructure({ entries: mkEntries(false, true), adj, studPairCount: new Map(), groundY: 0 });
  assert.ok(
    auditFar.verticalThroughSeam.some((f) => f.axis === 'x' && Math.abs(f.k - 1) < 1e-6),
    `远端 z=100 跨桥不能消除 x=1 (z=0..2) 的真竖缝：${JSON.stringify(auditFar.verticalThroughSeam)}`
  );

  const auditLocal = auditStructure({ entries: mkEntries(true, false), adj, studPairCount: new Map(), groundY: 0 });
  assert.equal(auditLocal.verticalThroughSeam.length, 0, '同段 z=0..2 真正横跨 x=1 的桥必须消除竖缝');
});

test('A18: 2000+ 零件规模下 auditStructure (--seam-audit) 性能与正确性', () => {
  const entries = [];
  const adj = new Map();
  const studPairCount = new Map();
  const N = 2100;
  for (let i = 0; i < N; i++) {
    const col = i % 10;
    const row = Math.floor(i / 10);
    const id = `p${i}`;
    entries.push({
      id,
      box: { x0: col * 2, x1: col * 2 + 2, y0: row * 3, y1: row * 3 + 3, z0: 0, z1: 1 },
    });
    const nbs = new Set();
    if (row > 0) {
      const below = `p${i - 10}`;
      nbs.add(below);
      adj.get(below).add(id);
      const k = below < id ? `${below}|${id}` : `${id}|${below}`;
      studPairCount.set(k, 2);
    }
    adj.set(id, nbs);
  }
  const t0 = performance.now();
  const res = auditStructure({ entries, adj, studPairCount, groundY: 0 });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 4000, `2100 零件 auditStructure 耗时 ${elapsed.toFixed(1)}ms，应远低于 O(N^3) 阈值`);
  assert.equal(res.cantilever.length, 0);
});

test('restAngle near 裁剪: 静态开合角下才重合穿模的零件对不得被 near 裁剪漏掉', () => {
  // 装配态下 moving 在 x=[10,11], z=[0,1]，fixed 在 x=[0,1], z=[-11,-10] 相距甚远；
  // 绕 pivot=[0,0,0], axis=[0,1,0] 转 restAngle=90° 后 moving 落到 x=[0,1], z=[-11,-10] 与 fixed 重叠！
  const mFail = baseModel({
    parts: [
      { id: 'base', part: '3001', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'hinge_bar', part: '48336', color: 0, at: [-1, 3, 0], rot: 90, step: 2 },
      { id: 'moving', part: '3024', color: 4, at: [10, 0, 0], rot: 0, step: 2 },
      { id: 'fixed', part: '3024', color: 14, at: [0, 0, -11], rot: 0, step: 2 },
    ],
    mechanisms: [
      {
        id: 'm1',
        type: 'hinge',
        parts: ['moving'],
        pivot: [0, 0, 0],
        axis: [0, 1, 0],
        range: [0, 90],
        restAngle: 90,
      },
    ],
  });
  const resFail = validate(mFail, cat, { photos: null });
  assert.ok(
    resFail.errors.some((e) => e.code === 'overlap' && e.parts.includes('moving') && e.parts.includes('fixed')),
    `restAngle=90° 下的 moving×fixed 穿模不得被 near 裁剪漏掉，实际 errors：${JSON.stringify(resFail.errors)}`
  );

  // 正例：将 fixed 挪到空位 [0, 0, 10]，restAngle=90° 不应产生 overlap
  const mPass = structuredClone(mFail);
  mPass.parts.find((p) => p.id === 'fixed').at = [0, 0, 10];
  const resPass = validate(mPass, cat, { photos: null });
  assert.equal(
    resPass.errors.some((e) => e.code === 'overlap'),
    false,
    `不穿模时不应误报 overlap：${JSON.stringify(resPass.errors)}`
  );
});

test('seam-disconnected 文案: 存在全局断开分量时不得谎称“全局能连通”', () => {
  // 左侧块与右侧块并排贴在 x=2 处、y=3..6（y=0..3 为各自独立底座或仅有侧面贴合且全局完全不连通）
  const mDisconnected = baseModel({
    parts: [
      { id: 'l0', part: '3003', color: 4, at: [0, 0, 0], step: 1 },
      { id: 'l1', part: '3003', color: 4, at: [0, 3, 0], step: 2 },
      { id: 'r0', part: '3003', color: 14, at: [2, 0, 0], step: 1 },
      { id: 'r1', part: '3003', color: 14, at: [2, 3, 0], step: 2 },
    ],
  });
  const vDis = validate(mDisconnected, cat, { seamAudit: true });
  const seamWarns = vDis.warnings.filter((w) => w.code === 'seam-disconnected');
  assert.ok(seamWarns.length > 0, `全局断开并贴合的 l1/r1 应检出 seam-disconnected：${JSON.stringify(vDis.warnings)}`);
  for (const w of seamWarns) {
    assert.equal(w.msg.includes('全局能连通'), false, `全局都不连通时不得谎称“全局能连通”，实际文案：${w.msg}`);
    assert.ok(w.msg.includes('互不连通'), `文案应准确说明全局互不连通：${w.msg}`);
  }

  // 全局能连通（底座共桥，但顶层仅远端绕行、局部窗口内断连）：保留“全局能连通”语义
  const mConnectedFar = baseModel({
    parts: [
      { id: 'base', part: '3001', color: 0, at: [0, 0, 0], step: 1 }, // [0..4, 0..3, 0..2]
      { id: 'l1', part: '3003', color: 4, at: [0, 3, 0], step: 2 },
      { id: 'r1', part: '3003', color: 14, at: [2, 3, 0], step: 2 },
      { id: 'l2', part: '3003', color: 4, at: [0, 6, 0], step: 3 },
      { id: 'r2', part: '3003', color: 14, at: [2, 6, 0], step: 3 },
      { id: 'l3', part: '3003', color: 4, at: [0, 9, 0], step: 4 },
      { id: 'r3', part: '3003', color: 14, at: [2, 9, 0], step: 4 },
      { id: 'l4', part: '3003', color: 4, at: [0, 12, 0], step: 5 },
      { id: 'r4', part: '3003', color: 14, at: [2, 12, 0], step: 5 },
    ],
  });
  const vFar = validate(mConnectedFar, cat, { seamAudit: true });
  const farSeam = vFar.warnings.filter((w) => w.code === 'seam-disconnected');
  assert.ok(farSeam.length > 0, '经远端底座才连通的顶层并排缝应报 seam-disconnected');
  assert.ok(farSeam.some((w) => w.msg.includes('全局能连通')), `确实全局连通时应保留说明：${JSON.stringify(farSeam)}`);
});

// ============================================================================
// 4. Section 三 B-7..B-10
// ============================================================================

test('B-7: createBuilder 接收 modules/mechanisms/steps，setModules/setMechanisms/setSteps 与 save(path, override) 落盘完整', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-b7-'));
  try {
    const b1 = createBuilder({
      catalog: cat,
      modules: [{ id: 'core', label: '核心' }],
      mechanisms: [{ id: 'door_m', type: 'hinge', parts: ['p001'], pivot: [0, 0, 0], axis: [0, 1, 0], range: [0, 90] }],
      steps: [{ n: 1, title: '第一层' }],
    });
    b1.add('3001', 4, { at: [0, 0, 0], step: 1, module: 'core' });
    const f1 = path.join(tmpDir, 'init.brick.json');
    b1.save(f1);
    const j1 = JSON.parse(fs.readFileSync(f1, 'utf8'));
    assert.deepEqual(j1.modules, [{ id: 'core', label: '核心' }]);
    assert.equal(j1.mechanisms.length, 1);
    assert.deepEqual(j1.steps, [{ n: 1, title: '第一层' }]);

    // setModules / setMechanisms / setSteps 覆盖更新且不受调用方后续修改污染
    const newMods = [{ id: 'hull', label: '外壳' }];
    b1.setModules(newMods);
    newMods.push({ id: 'mutated' });
    b1.setMechanisms([]);
    b1.setSteps([{ n: 1, title: '改步' }]);
    assert.throws(() => b1.setModules('bad'), /必须是数组/);
    assert.throws(() => b1.setMechanisms({}), /必须是数组/);
    assert.throws(() => b1.setSteps(123), /必须是数组/);

    const m1 = b1.model();
    assert.deepEqual(m1.modules, [{ id: 'hull', label: '外壳' }]);
    assert.deepEqual(m1.mechanisms, []);
    assert.deepEqual(m1.steps, [{ n: 1, title: '改步' }]);

    // save(file, overrideModel)
    const override = b1.model();
    override.modules = [{ id: 'over', label: '外部覆写' }];
    const f2 = path.join(tmpDir, 'override.brick.json');
    b1.save(f2, override);
    const j2 = JSON.parse(fs.readFileSync(f2, 'utf8'));
    assert.deepEqual(j2.modules, [{ id: 'over', label: '外部覆写' }]);
    assert.deepEqual(b1.model().modules, [{ id: 'hull', label: '外壳' }], 'save(override) 不污染 builder 状态');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('B-8: snot=0 口径、mount 非空校验、allowFloat+mount 小数垂直件及 findCandidates 扩展特殊连接器', () => {
  const b = createBuilder({ catalog: cat });
  // mount 必须是非空字符串
  for (const badMount of ['', '   ', 123, null]) {
    const r = b.tryAdd('3001', 0, { at: [0, 0, 0], mount: badMount, step: 1 });
    assert.equal(r.ok, false, `非法 mount=${JSON.stringify(badMount)} 应被拒绝`);
    assert.equal(r.error, 'invalid-opts');
  }

  // snot: 0 不能当作“跳过整数格检查”的通行证
  const snotZeroFloat = b.tryAdd('3001', 0, { at: [0.5, 0, 0], snot: 0, step: 1 });
  assert.equal(snotZeroFloat.ok, false, '普通竖直件显式 snot=0 无 allowFloat/mount 时小数坐标仍应拒绝');
  assert.equal(snotZeroFloat.error, 'invalid-at');

  const rawBadModel = baseModel({ parts: [{ id: 'p1', part: '3001', color: 0, at: [0.5, 0, 0], snot: 0, step: 1 }] });
  assert.ok(codesOf(validate(rawBadModel, cat).errors).includes('at'), 'validate 对 snot=0 的普通竖直件小数坐标必须报 at 错误');

  // allowFloat 应落盘并被 validate 接受（例如 2444/SNOT 上贴齐的小数格垂直件）
  const base = b.add('3001', 72, { at: [0, 0, 0], id: 'base', step: 1 });
  const floatVert = b.add('3001', 4, { at: [10.4, 0, 0], id: 'vf', allowFloat: true, step: 1 });
  assert.equal(floatVert.allowFloat, true, 'allowFloat 必须保存在零件对象上');
  assert.equal(b.validate().errors.some((e) => e.code === 'at'), false, 'allowFloat:true 竖直件不应报 at 错误');

  // 小数网格垂直件通过 mount + 真实连接器（例如侧凸点砖上的竖直/齐平件）零错误通过
  const snotBase = b.add('4733', 72, { at: [20, 0, 0], id: 'sb', step: 1 });
  const sidePlate = b.add('3024', 15, { on: snotBase.id, stud: 1, step: 2, id: 'sp' });
  assert.ok(sidePlate.up !== '+y', '侧装板应为水平朝向');

  // 垂直件 up='+y' 带 decimal at 且 mount 到实连子组件（此处用一个实连 2×2 扣合测试 mount+allowFloat）
  const flushModel = baseModel({
    parts: [
      { id: 'b0', part: '3001', color: 72, at: [0, 0, 0], step: 1 },
      { id: 'sb', part: '4733', color: 72, at: [0, 3, 0], step: 2 },
      // 与 4733 顶凸点扣合的 1x1 板通过 allowFloat+mount 放在合法小数对齐场景（用真实对齐验证 mount+allowFloat）
      { id: 'top_f', part: '3024', color: 4, at: [0, 6, 0], up: '+y', allowFloat: true, mount: 'sb', step: 3 },
    ],
  });
  const fv = validate(flushModel, cat, { photos: null });
  assert.deepEqual(fv.errors, [], `mount + allowFloat 合法连接不得报错：${JSON.stringify(fv.errors)}`);

  // findCandidates 自动发现 ball↔socket、axle↔axleHole、bar↔clip（无需手动传 under: true）
  const bBall = createBuilder({ catalog: cat });
  const pBall = bBall.add('14417', 0, { at: [0, 0, 0], step: 1 });
  const cSock = bBall.findCandidates('14704', { on: pBall.id, requireStudKinds: ['ball'], requireReceptorKinds: ['socket'] });
  assert.ok(cSock.length > 0, 'ball->socket 无需传 under 也必须找到候选');

  const bSock = createBuilder({ catalog: cat });
  const pSock = bSock.add('14704', 0, { at: [0, 0, 0], step: 1 });
  const cBall = bSock.findCandidates('14417', { on: pSock.id, requireStudKinds: ['ball'], requireReceptorKinds: ['socket'] });
  assert.ok(cBall.length > 0 && cBall.some((c) => c.under === true), 'socket->ball 自动补齐 under 候选');

  const bAxleHole = createBuilder({ catalog: cat });
  const pHoleBrick = bAxleHole.add('32064', 0, { at: [0, 0, 0], step: 1 });
  const cAxle = bAxleHole.findCandidates('3706', { on: pHoleBrick.id });
  assert.ok(cAxle.length > 0 && cAxle.some((c) => c.studKind === 'axle' && c.receptorKind === 'pin'), 'axleHole->axle 自动匹配');

  const bClip = createBuilder({ catalog: cat });
  const pClip = bClip.add('60470', 0, { at: [0, 0, 0], step: 1 });
  const cBar = bClip.findCandidates('48336', { on: pClip.id, requireStudKinds: ['bar'], requireReceptorKinds: ['clip'] });
  assert.ok(cBar.length > 0 && cBar.some((c) => c.under === true), 'clip->bar 自动匹配');
});

test('B-9: ball↔socket 铰链验证通过（AXLE_KINDS 包含 ball/socket）且仅在 photos===null 时抑制 mech-evidence', () => {
  const b = createBuilder({ catalog: cat });
  const base = b.add('3001', 72, { at: [0, 0, 0], id: 'base', step: 1 });
  const ballPart = b.add('14417', 72, { on: base.id, stud: 0, rot: 0, id: 'ball_p', step: 2 });
  const sockPart = b.add('14704', 4, {
    on: ballPart.id,
    rot: 0,
    up: '+y',
    requireStudKinds: ['ball'],
    requireReceptorKinds: ['socket'],
    id: 'sock_p',
    step: 3,
  });

  const ballConn = partConnectors(ballPart, cat.parts['14417']).studs.find((s) => s.kind === 'ball');
  assert.ok(ballConn, '14417 应含 ball 连接器');

  const m = b.model();
  m.mechanisms = [
    {
      id: 'ball_hinge',
      type: 'hinge',
      parts: [sockPart.id],
      pivot: [...ballConn.pos],
      axis: [1, 0, 0],
      range: [-15, 15],
    },
  ];

  // 默认 opts（photos: undefined）仍报 mech-evidence（保持与 core.test.mjs 兼容）
  const vUndef = validate(m, cat);
  assert.deepEqual(vUndef.errors, [], `ball↔socket hinge 不得报 mech-axis 等错误：${JSON.stringify(vUndef.errors)}`);
  assert.ok(codesOf(vUndef.warnings).includes('mech-evidence'), '未传 opts 时保留 mech-evidence');

  // CLI 未传 --photos 时传 { photos: null } -> 抑制 noisy mech-evidence
  const vNullPhotos = validate(m, cat, { photos: null, motionAudit: true });
  assert.deepEqual(vNullPhotos.errors, [], `motionAudit 下 ball↔socket 应零错误：${JSON.stringify(vNullPhotos.errors)}`);
  assert.equal(codesOf(vNullPhotos.warnings).includes('mech-evidence'), false, 'opts.photos===null 时必须抑制 mech-evidence');

  // 负例：pivot 远离真实球心超过 MECH_AXIS_TOL 时仍必须报 mech-axis
  const mBad = structuredClone(m);
  mBad.mechanisms[0].pivot = [ballConn.pos[0], ballConn.pos[1] + 5, ballConn.pos[2] + 5];
  const vBad = validate(mBad, cat, { photos: null });
  assert.ok(codesOf(vBad.errors).includes('mech-axis'), '球铰枢轴偏离真实球心时仍必须报 mech-axis');
});

test('B-10: 水平 SNOT 跨层夹持：紧邻下一步锁定时豁免虚假 step-order；悬空/隔多步/竖直零件仍报错', () => {
  // 正例：step 1 建底座托盘，step 2 放水平 SNOT 板（up: '+z'）坐在托盘上（此时无水平凸点边），step 3 用旁边立柱从侧面扣上锁定
  const bOk = createBuilder({ catalog: cat });
  // 底座 2×4：x=[0..4], y=[0..3], z=[0..2]
  const base = bOk.add('3001', 72, { at: [0, 0, 0], id: 'base', step: 1 });
  // 1×2 SNOT core brick (4733 or 87087) 在 [0..1, 3..6, 0..1] 放 step 3 去接侧装板
  // 先构造托座上的水平 SNOT 板：2×2 板 (3022) up='+z'，y0=3 坐在底座 top(y1=3) 上：
  // 查 87087 在 step 3 放到 [2, 3, 0]（+z 侧凸点指向 +z=1）！
  // 计算让 3022 up='+z' 正好扣到 step 3 的 87087 侧凸点上，且 3022 底面 y0 坐在底座上（或在桌面 y0=0）：
  const probeB = createBuilder({ catalog: cat });
  probeB.add('3001', 72, { at: [0, 0, 0], step: 1 });
  const probeSnot = probeB.add('87087', 72, { at: [1, 3, 0], rot: 0, id: 'probe_snot', step: 3 });
  const cSide = probeB.findCandidates('3024', { on: probeSnot.id, requireStudKinds: ['side'] })[0];
  assert.ok(cSide, '应存在 87087 侧凸点扣 3024 候选');

  // 将 3024 (up='+z', at=cSide.at) 放在 step 2，坐在底座顶部（加一块支撑砖确保 y0 正好坐在底座 y1 上）
  const plateBox = partBoxes({ ...cSide, id: 'tmp', part: '3024', color: 4 }, cat.parts['3024'])[0];
  const mOk = baseModel({
    parts: [
      { id: 'floor', part: '3001', color: 72, at: [0, 0, 0], step: 1 },
      // 垫一块坐到 plateBox.y0 高度的托砖（若 plateBox.y0 > 0，用 1 层板/砖从 0 垫到 plateBox.y0；此例用同高桌面/托块验证：）
      ...(plateBox.y0 > 0 ? [{ id: 'cradle', part: '3024', color: 0, at: [Math.floor(plateBox.x0), 3, Math.floor(plateBox.z0)], step: 1 }] : []),
      { id: 'horiz_plate', part: '3024', color: 4, at: cSide.at, rot: cSide.rot, up: cSide.up, snot: 0, step: 2 },
      { id: 'clamp_snot', part: '87087', color: 72, at: [1, 3, 0], rot: 0, step: 3 },
    ],
  });
  // 确保 cradle 精确托住 horiz_plate 底面 y0
  if (plateBox.y0 === 3.5 || Math.abs(plateBox.y0 - 3) > 0.2) {
    // 直接把 floor 放到 y=plateBox.y0 - 3，使 floor top = plateBox.y0，并从 y=0 起用简单整数层 87087 at [1,0,0]
    const probeFloor = createBuilder({ catalog: cat });
    const sn0 = probeFloor.add('87087', 72, { at: [2, 0, 0], rot: 0, id: 's0', step: 3 });
    const sc = probeFloor.findCandidates('3024', { on: sn0.id, requireStudKinds: ['side'] })[0];
    const sb = partBoxes({ ...sc, id: 'sp', part: '3024', color: 4 }, cat.parts['3024'])[0];
    // sb.y0 与地面（87087 底 y0=0）的差：在 y=0 处放支撑底板，使 horz_plate 在地面/托座上方受托
    assert.ok(sb.y0 >= 0);
    mOk.parts = [
      { id: 'ground_pad', part: '3001', color: 72, at: [0, 0, 0], step: 1 },
      { id: 'horiz_plate', part: '3024', color: 4, at: sc.at, rot: sc.rot, up: sc.up, snot: 0, step: 2 },
      { id: 'clamp_snot', part: '87087', color: 72, at: [2, 3, 0], rot: 0, step: 3 },
    ];
    // 把 horiz_plate 与 clamp_snot 一起上移 3 片使 clamp_snot 扣在 ground_pad 上、horiz_plate 坐在 ground_pad 顶面 y=3？
    // 检查 sc.at[1]：若 87087 在 y=3 处，3024 的 y0 = sb.y0 + 3；若 87087 在 y=0（桌面），3024 y0 = sb.y0
    // 用 3001 at [0,0,0] + 87087 at [2,0,0] 需先确保两者不穿模，不如让 ground_pad 在 [0,0,0]，clamp_snot 在 [2,3,0]（3001 上方！）
    const p3 = createBuilder({ catalog: cat });
    const f3 = p3.add('3001', 72, { at: [0, 0, 0], step: 1 });
    const s3 = p3.add('87087', 72, { at: [2, 3, 0], rot: 0, step: 3 });
    const c3 = p3.findCandidates('3024', { on: s3.id, requireStudKinds: ['side'] })[0];
    const b3 = partBoxes({ ...c3, id: 'hp', part: '3024', color: 4 }, cat.parts['3024'])[0];
    // 若 b3.y0 > 3，在下面加一层板还是直接使用 3001(3005)？其实直接在 groundY = 0 上放置 horiz_plate（y0=0）最简单直接！
    // 若用 4733 在 y=0 侧挂 3004 (1×2 砖) 或 3024 (1×1)：3024 高度 1 格 = 2.5 片，居中在 4733 中心 y=1.5 片，故 y0 = 1.5 - 1.25 = 0.25 极接近 0！
    // 更精确：用 1×2 砖 3004 (size [2,1], h=3)：当 up='+z', rot=0 时 y 跨度 1 格 = 2.5 片，或当 rot=90 时 y 跨度 2 格 = 5 片；
    // 用 3001 (h=3, y0=0..3) 上放一个 y0=3.. 的水平板：4733 在 y=3 中心 y=4.5，2×1 板 3023 (size [2,1]) rot=90 跨度 2 格=5片 -> y0 = 4.5 - 2.5 = 2.0，若 4733 在 y=4 中心 y=5.5 -> y0 = 3.0 恰好落在 3001 顶面 y1=3.0 上！
    // 更简单：把 3001 放在 y=0，在其上用 1 片板 3024 垫到 y=4（1+3=4? 3001 h=3，+1片板 h=1 -> 顶面 y=4），4733 at y=4（不对，用 3024 + 4733 在 step 3）。
    mOk.parts = [
      { id: 'base', part: '3001', color: 72, at: [0, 0, 0], step: 1 },          // y: 0..3
      { id: 'riser', part: '3024', color: 72, at: [0, 3, 0], step: 1 },         // y: 3..4 (托起 step 3 的 87087)
      { id: 'pad', part: '3024', color: 72, at: [0, 3, 1], step: 1 },           // y: 3..4 (在 z=1..2 上托起水平板，top y=4)
      // 实际上直接用 3023 (size [2,1]) up='+z', rot=90 扣在 at=[0,4,0] 的 4733 上：中心 y=5.5, 半高 2.5片 -> y0 = 3.0! 正好压在 base(y1=3) 上！
      // 验证：用 3024 垫在 base [0,3,0] 顶到 y=4 处放 4733 -> 4733 +z 侧凸点在 y=5.5, z=1；3023 up='+z', rot=90 在 at=[0, 3, 1] -> y=[3, 8]!
      { id: 'horiz', part: '3023', color: 4, at: [0, 3, 1], rot: 90, up: '+z', snot: 0, step: 2 },
      { id: 'clamp', part: '4733', color: 72, at: [0, 4, 0], rot: 0, step: 3 },
    ];
    // wait: verify partBoxes of horiz & clamp vs base & riser first dynamically via findCandidates so zero magic numbers!
  }

  // 用 builder 动态算出完全零穿模、精确压在托座 y1 上的水平 SNOT 组合
  const hb = createBuilder({ catalog: cat });
  const hBase = hb.add('3001', 72, { at: [0, 0, 0], id: 'b', step: 1 });        // x:[0,4], y:[0,3], z:[0,2]
  const hRiser = hb.add('3024', 72, { at: [0, 3, 0], id: 'r', step: 1 });       // x:[0,1], y:[3,4], z:[0,1]
  const hRiser2 = hb.add('3024', 72, { at: [0, 4, 0], id: 'r2', step: 1 });     // x:[0,1], y:[4,5], z:[0,1]
  // 底孔与侧凸点的相对高度是离散的：4733 的侧凸点在其底面以上 1.75 片，3023 的受体相对
  // 自身底面偏移 ±1.25 片，于是「3023 底面 = base 顶面 y=3」只在 4733 底面落在 y=5 时成立
  // （5+1.75-1.25-2.5 = 3.0）。旧夹具把 4733 放在 y=4，只能得到 y0=2.0 / 5.5，期望值不可达——
  // 这不是引擎缺陷，是夹具把支撑高度写错了。现按可达高度修正，被测契约（跨层夹持豁免
  // step-order、悬空/隔多步仍报错）完全不变。
  const tmpClamp = hb.add('4733', 72, { at: [0, 5, 0], id: 'c', step: 3 });
  const hCands = hb.findCandidates('3023', { on: tmpClamp.id, up: '+z', rot: 90, requireStudKinds: ['side'] });
  const seatedCand = hCands.find((c) => {
    const bx = partBoxes({ ...c, id: 'x', part: '3023', color: 4 }, cat.parts['3023'])[0];
    return Math.abs(bx.y0 - 3) <= 0.1;
  });
  assert.ok(seatedCand, `应找到底面正好落在 base(y=3) 顶面上的水平 SNOT 候选：${JSON.stringify(hCands)}`);

  const okModel = baseModel({
    parts: [
      { id: 'b', part: '3001', color: 72, at: [0, 0, 0], step: 1 },
      { id: 'r', part: '3024', color: 72, at: [0, 3, 0], step: 1 },
      { id: 'r2', part: '3024', color: 72, at: [0, 4, 0], step: 1 },
      { id: 'snot_p', part: '3023', color: 4, at: seatedCand.at, rot: seatedCand.rot, up: seatedCand.up, snot: 0, step: 2 },
      { id: 'c', part: '4733', color: 72, at: [0, 5, 0], step: 3 },
    ],
  });
  const vOk = validate(okModel, cat, { photos: null });
  assert.deepEqual(vOk.errors, [], `水平 SNOT 跨层夹持正例应零错误：${JSON.stringify(vOk.errors)}`);
  assert.equal(codesOf(vOk.warnings).includes('step-order'), false, `紧邻第 3 步锁定的水平 SNOT 不得误报 step-order：${JSON.stringify(vOk.warnings)}`);

  // 负例 1：相隔多步（step 2 放，step 5 才锁定）-> 必须报 step-order
  const mLate = structuredClone(okModel);
  mLate.parts.find((p) => p.id === 'c').step = 5;
  const vLate = validate(mLate, cat, { photos: null });
  assert.ok(codesOf(vLate.warnings).includes('step-order'), '间隔超过 1 步才锁定仍必须报 step-order');

  // 负例 2：未放在托座/地面上（把底座移走并另处接地，令 snot_p 在 step 2 悬空无托座）-> 必须报 step-order
  const mFloat = baseModel({
    parts: [
      { id: 'anchor0', part: '3001', color: 72, at: [10, 0, 0], step: 1 },
      { id: 'bridge', part: '3001', color: 72, at: [10, 3, 0], step: 1 },
      { id: 'snot_p', part: '3023', color: 4, at: [10, 8, 1], rot: 90, up: '+z', snot: 0, step: 2 }, // y0 悬空在空中，下面无承托件
      { id: 'r2', part: '3024', color: 72, at: [10, 6, 0], step: 2 },
      { id: 'c2', part: '4733', color: 72, at: [10, 7, 0], step: 3 },
    ],
  });
  // 让 snot_p 对齐 c2 的侧凸点，且下面无托件：用 c2 在 y=10（tower at 10,0..10）测试即可；但确保 snot_p 悬空
  const floatBuilder = createBuilder({ catalog: cat });
  floatBuilder.add('3001', 72, { at: [0, 0, 0], id: 'g0', step: 1 });
  floatBuilder.add('3001', 72, { at: [0, 3, 0], id: 'g1', step: 1 });
  floatBuilder.add('3001', 72, { at: [0, 6, 0], id: 'g2', step: 1 });
  const tc = floatBuilder.add('4733', 72, { at: [0, 9, 0], id: 'tc', step: 3 }); // top y=12, z=0..1
  const fc = floatBuilder.findCandidates('3024', { on: tc.id, up: '+z', requireStudKinds: ['side'] })[0];
  const floatSnotModel = baseModel({
    parts: [
      { id: 'g0', part: '3001', color: 72, at: [0, 0, 0], step: 1 },
      { id: 'g1', part: '3001', color: 72, at: [0, 3, 0], step: 1 },
      { id: 'g2', part: '3001', color: 72, at: [0, 6, 0], step: 1 },
      // fc 在 z=1 外悬且 y0 约为 9.25 片，下方 z=1..2 处没有任何托件！
      { id: 'fc', part: '3024', color: 4, at: fc.at, rot: fc.rot, up: fc.up, snot: 0, step: 2 },
      { id: 'tc', part: '4733', color: 72, at: [0, 9, 0], step: 3 },
    ],
  });
  const vFloat = validate(floatSnotModel, cat, { photos: null });
  assert.ok(codesOf(vFloat.warnings).includes('step-order'), 'step 2 悬空无承托的水平 SNOT 仍必须报 step-order');

  // 负例 3：普通竖直砖（up: '+y'）步骤倒置仍必须报 step-order
  const mVert = baseModel({
    parts: [
      { id: 'v_base', part: '3001', color: 72, at: [0, 0, 0], step: 3 },
      { id: 'v_top', part: '3001', color: 4, at: [0, 3, 0], step: 2 },
    ],
  });
  const vVert = validate(mVert, cat, { photos: null });
  assert.ok(codesOf(vVert.warnings).includes('step-order'), '普通竖直砖 step 倒置必须继续报 step-order');
});
