// 最小门接口验收夹具（接线契约）。外部意见：先锁契约，再生成生产数据。
//
// 夹具用**测试内定义**的目录条目（不动 catalog/parts.json），坐标取自 cottage 实测：
//   门 60623：size [4,1]，两销（局部 x=-1.65, z=-0.25；y 局部 1.0 / 17.5；r=0.15，h=0.5）
//   框 60596：size [4,1]，四孔（局部 x=±1.6, z=-0.25；y 1.0 / 17.5；r=0.125，h=0.5）
// 门/框共用 at=[2,1,5] → 销世界 (2.35, 2.0/18.5, 5.25)，孔世界 (2.40, 2.0/18.5, 5.25)。
//
// 契约：合法 → empty；偏心 0.10 / 轴向越界 / 门板撞框 / 第三件蹭环带 → volume；
// 朝向不支持 / 证据哈希不符 / 特征缺失 → **undecided**（不得通过）。
// 并钉住：本判据**不接受**连接关系与 exempt 回调——连接只证明关系，不证明无残余。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildInterface } from '../src/core/door-interface-check.mjs';
import { mergeCatalogParts, catalogInterfaceConflicts } from '../src/core/core.js';
import { interfaceResidual } from '../src/core/interface-residual.mjs';

const HASH = 'sha256:fixture';
const doorDef = {
  size: [4, 1], h: 18,
  interfaces: [
    // c[1] 是圆柱**底面**的局部 y（片）；实测销中心世界 y=2.0、h=0.5 → 底面 1.75 → 局部 0.75
    { kind: 'pin', mate: 'socket', c: [-1.65, 0.75, -0.25], r: 0.15, h: 0.5 },
    { kind: 'pin', mate: 'socket', c: [-1.65, 17.25, -0.25], r: 0.15, h: 0.5 },
  ],
  interfaceEvidence: { sha256: HASH, source: 'fixture', primitives: ['60623.dat:46', '60623.dat:76'] },
};
const frameDef = {
  size: [4, 1], h: 18,
  interfaces: [
    { kind: 'socket', mate: 'pin', c: [-1.6, 0.75, -0.25], r: 0.125, h: 0.5 },
    { kind: 'socket', mate: 'pin', c: [1.6, 0.75, -0.25], r: 0.125, h: 0.5 },
    { kind: 'socket', mate: 'pin', c: [-1.6, 17.25, -0.25], r: 0.125, h: 0.5 },
    { kind: 'socket', mate: 'pin', c: [1.6, 17.25, -0.25], r: 0.125, h: 0.5 },
  ],
  interfaceEvidence: { sha256: HASH, source: 'fixture', primitives: ['60596.dat:148', '60596.dat:152'] },
};
const doorPart = { id: 'door', part: '60623', at: [2, 1, 5], rot: 0, up: '+y' };
const framePart = { id: 'frame', part: '60596', at: [2, 1, 5], rot: 0, up: '+y' };
const box = (x0, x1, y0, y1, z0, z1) => ({ x0, x1, y0, y1, z0, z1 });
const FRAME_BOXES = [box(2, 6, 1, 2, 5, 6)];   // 底梁（含销座）

test('变换自检：销/孔的世界坐标必须等于实测值（否则后面全是假证据）', () => {
  const pins = buildInterface(doorPart, doorDef, { sha256: HASH });
  assert.equal(pins.ok, true);
  assert.deepEqual(pins.cylinders.map((c) => [c.x, +((c.y0 + c.y1) / 2).toFixed(3), c.z]), [[2.35, 2, 5.25], [2.35, 18.5, 5.25]]);
  const holes = buildInterface(framePart, frameDef, { sha256: HASH });
  assert.equal(holes.ok, true);
  assert.deepEqual(holes.cylinders.map((c) => [c.x, +((c.y0 + c.y1) / 2).toFixed(3), c.z]), [[2.4, 2, 5.25], [5.6, 2, 5.25], [2.4, 18.5, 5.25], [5.6, 18.5, 5.25]]);
});

test('证据不足一律 undecided，不得当成通过', () => {
  const upZ = buildInterface({ ...doorPart, up: '+z' }, doorDef, { sha256: HASH });
  assert.deepEqual([upZ.ok, upZ.reason], [false, 'unsupported-orientation']);
  const badHash = buildInterface(doorPart, doorDef, { sha256: 'sha256:tampered' });
  assert.deepEqual([badHash.ok, badHash.reason], [false, 'evidence-mismatch']);
  const noFeature = buildInterface(doorPart, { ...doorDef, interfaces: [] }, { sha256: HASH });
  assert.deepEqual([noFeature.ok, noFeature.reason], [false, 'missing-feature']);
  const noEvidence = buildInterface(doorPart, { ...doorDef, interfaceEvidence: undefined }, { sha256: HASH });
  assert.deepEqual([noEvidence.ok, noEvidence.reason], [false, 'evidence-missing']);
});

test('合法姿态：实测偏心 0.05 → 残余 empty', () => {
  const pins = buildInterface(doorPart, doorDef, { sha256: HASH }).cylinders;
  const holes = buildInterface(framePart, frameDef, { sha256: HASH }).cylinders;
  const pin = pins[0], hole = holes[0];
  const r = interfaceResidual({ hole, pin, frameBoxes: FRAME_BOXES, rHole: hole.r, rAllowed: 0.200 });
  assert.equal(r.state, 'empty', JSON.stringify(r));
});

test('侵入例全部 volume：偏心 0.10 / 轴向越界 / 门板撞框 / 第三件蹭环带', () => {
  const pins = buildInterface(doorPart, doorDef, { sha256: HASH }).cylinders;
  const hole = buildInterface(framePart, frameDef, { sha256: HASH }).cylinders[0];
  const legal = pins[0];
  const cases = [
    // 注意方向：实测销本来就比孔偏 0.05（售 2.35 vs 孔 2.40），在同侧再加 0.10 反而只有 0.05 净偏心。
    // 这里显式取「相对孔轴 0.10」，即 2.40+0.10=2.50。
    ['偏心 0.10（相对孔轴）', { pin: { ...legal, x: +(hole.x + 0.10).toFixed(3) }, frameBoxes: FRAME_BOXES }],
    ['轴向越界', { pin: { ...legal, y0: legal.y0 + 0.15, y1: legal.y1 + 0.15 }, frameBoxes: [box(2, 6, 1, 2.5, 5, 6)] }],
    ['门板撞框', { pin: legal, frameBoxes: FRAME_BOXES, otherBoxes: [box(2.2, 2.4, 1.2, 1.9, 5.0, 5.4)] }],
    ['第三件蹭环带', { pin: legal, frameBoxes: FRAME_BOXES, otherBoxes: [box(2.54, 2.58, 1.2, 1.9, 5.2, 5.3)] }],
  ];
  for (const [label, args] of cases) {
    const r = interfaceResidual({ hole, rHole: hole.r, rAllowed: 0.200, ...args });
    assert.equal(r.state, 'volume', `${label} 必须报 volume：${JSON.stringify(r)}`);
  }
});

test('合并守卫：实测目录有 interfaces 而精选目录没有时，必须留痕并被判 undecided（不得当成"没有接口"通过）', () => {
  const ext = { '60623': { size: [4, 1], h: 18, interfaces: [{ kind: 'pin', mate: 'socket', c: [-1.65, 0.75, -0.25], r: 0.15, h: 0.5 }] } };
  const curated = { '60623': { size: [4, 1], h: 18 } };
  const merged = mergeCatalogParts(ext, curated);
  assert.equal(merged['60623'].interfacesDroppedFromMeasured, true, '合并必须留痕，不能静默丢弃');

  const rows = catalogInterfaceConflicts(ext, curated).filter((r) => r.field === 'interfaces');
  assert.equal(rows.length, 1, '冲突账必须列出被丢弃的接口特征');
  assert.equal(rows[0].kind, 'dropped-from-measured');

  const verdict = buildInterface(doorPart, merged['60623'], { sha256: HASH });
  assert.deepEqual([verdict.ok, verdict.reason], [false, 'evidence-dropped-in-merge'],
    '运行期必须报「证据在合并中丢失」，而不是 missing-feature 或无接口通过');

  // 对照：精选目录自己带接口时不应留痕
  const ok = mergeCatalogParts({ '60623': { size: [4, 1], h: 18 } }, { '60623': doorDef });
  assert.equal(ok['60623'].interfacesDroppedFromMeasured, undefined);
});

test('不存在整对豁免通道：判据入口不接收连接关系，也不接受 exempt 回调', () => {
  // 只扫**代码**（去掉块注释与行注释），否则注释里写的「不接收 exempt」会被误判成实现了它
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const src = strip(fs.readFileSync('src/core/door-interface-check.mjs', 'utf8') + fs.readFileSync('src/core/interface-residual.mjs', 'utf8'));
  assert.ok(!/exempt\s*\(/.test(src), '接口判据不得出现 exempt 调用通道');
  assert.ok(!/connMap|rigidAdj/.test(src), '连接关系不得进入碰撞判据');
  // 同一对零件里门板撞框，无论它们「连接得多好」，都必须 volume（上一用例已覆盖），这里再钉一次入口形状
  const pins = buildInterface(doorPart, doorDef, { sha256: HASH }).cylinders;
  const hole = buildInterface(framePart, frameDef, { sha256: HASH }).cylinders[0];
  const r = interfaceResidual({ hole, pin: pins[0], frameBoxes: FRAME_BOXES, otherBoxes: [box(2.2, 2.4, 1.2, 1.9, 5.0, 5.4)], rHole: hole.r, rAllowed: 0.2 });
  assert.equal(r.state, 'volume');
});
