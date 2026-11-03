// 门销/销座接口区的三态残余判定（规范 v2 第四节的正反例）。
//
// 这些用例全部用 cottage 的**实测世界坐标**（见 tools/door-interface-proxies.mjs 与
// audit/mech-groups-20261102/NEXT-door-interface-design.md）：
//   孔轴 (2.40, 5.25) r=0.125，孔深 y 1.75..2.25；销 (2.35, 5.25) r=0.15；底梁盒 x2..6 y1..2 z5..6。
// 判据口径：残余 = { (P∩F*)\A , D∩F* }，A 是半径 ∈ [0.125,0.200] 的环带 ∩ 授权销。
// **0.075 是长度**，所以这里用区间细分判断「残余是否有体积」，不允许用体积或布尔命中相减。
import test from 'node:test';
import assert from 'node:assert/strict';
import { interfaceResidual } from '../src/core/interface-residual.mjs';

const box = (x0, x1, y0, y1, z0, z1) => ({ x0, x1, y0, y1, z0, z1 });
const FRAME = [box(2, 6, 1, 2, 5, 6)];                     // 底梁
const HOLE = { x: 2.40, z: 5.25, r: 0.125, y0: 1.75, y1: 2.25 };
const pin = (x = 2.35, y0 = 1.75, y1 = 2.25) => ({ x, z: 5.25, r: 0.15, y0, y1 });

const run = (args) => interfaceResidual({ rHole: 0.125, rAllowed: 0.200, hole: HOLE, pin: pin(), frameBoxes: FRAME, ...args });

test('径向上限：实测偏心 0.05 格必须放行', () => {
  const r = run({});
  assert.equal(r.state, 'empty', `0.05 偏心的最大径向侵入 0.075 正好落在允许环带内：${JSON.stringify(r)}`);
});

test('径向上限：偏心 0.10 格必须报穿透（即使仍小于旧 0.15 门槛）', () => {
  const r = run({ pin: pin(2.50) });
  assert.equal(r.state, 'volume', `最大侵入 0.125 > 0.075，必须拒绝：${JSON.stringify(r)}`);
  assert.equal(r.witness.kind, 'pin-outside-allowed');
});

test('轴向有限：销伸出孔深之外的实体段必须报穿透', () => {
  // 梁加厚到 y1=2.5，孔深仍是 1.75..2.25 → 销在 2.25..2.4 那段是「插进实心梁」
  const thick = [box(2, 6, 1, 2.5, 5, 6)];
  const r = run({ pin: pin(2.35, 1.9, 2.4), frameBoxes: thick });
  assert.equal(r.state, 'volume', '径向再合法，轴向越界也不能放过');
});

test('扣除局部性：同一对零件里门板撞竖框，必须报穿透（不接受整对豁免）', () => {
  const r = run({ otherBoxes: [box(2.2, 2.4, 1.2, 1.9, 5.0, 5.4)] });
  assert.equal(r.state, 'volume', '门板与梁实心部分相交，即使体积很小也必须 error');
  assert.equal(r.witness.kind, 'other-part-vs-frame');
});

test('第三件不得享用补偿：外部薄片落在允许环带内，仍必须报穿透', () => {
  // 薄片在半径约 0.15 格处（处于 [0.125,0.200] 环带内），但它不是授权销
  const sliver = [box(2.54, 2.58, 1.2, 1.9, 5.2, 5.3)];
  const r = run({ otherBoxes: sliver });
  assert.equal(r.state, 'volume', '补偿只属于授权销；第三件落在环带里也是穿透');
});

test('真穿透与真空腔要区分：完全落在孔腔内的门板区域放行', () => {
  // 只占据孔腔内（半径 < 0.125 且 y 在孔深内）
  const inCavity = run({ otherBoxes: [box(2.37, 2.43, 1.80, 2.20, 5.22, 5.28)] });
  assert.equal(inCavity.state, 'empty', `孔腔是真空腔，任何物体都可以用：${JSON.stringify(inCavity)}`);
  // 同样的 x/z，但 y 掉到孔深之外（1.2..1.9 与 1.75..2.25 只在 1.75..1.9 重叠，且整体不 inside）
  const dipsBelow = run({ otherBoxes: [box(2.37, 2.43, 1.20, 1.90, 5.22, 5.28)] });
  assert.equal(dipsBelow.state, 'volume', '孔腔之外就是实心梁，掉下去就是穿透');
});
