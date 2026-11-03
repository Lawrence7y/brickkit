// 门接口证据文件（catalog/interfaces.json）的漂移门禁与真实数据验收。
//
// 为什么独立成文件：零件定义是 assetLock 的被锁对象，parts.json 改一字节就会让全库
// contentHash 变化、装配夹具的锁全部失效（实测会打挂 AS-03/AS-04）。接口特征是**附加证据**，
// 放 catalog/interfaces.json，不动零件定义。
//
// 两道门：
//   ① 漂移门禁：interfaces.json 必须等于 tools/gen-door-interfaces.mjs 从官方 .dat 复算的结果；
//   ② 真实数据验收：用文件里的真实特征 + cottage 的 at/rot 摆放，两处销的残余必须 empty；
//      证据哈希改一位就必须 undecided。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { doorInterfaces } from '../tools/gen-door-interfaces.mjs';
import { buildInterface } from '../src/core/door-interface-check.mjs';
import { interfaceResidual } from '../src/core/interface-residual.mjs';
import { partBoxes } from '../src/core/core.js';

const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const IFACE = JSON.parse(fs.readFileSync('catalog/interfaces.json', 'utf8')).parts;

/** 把接口文件里的条目与目录定义合成 checker 需要的 def 形状 */
const withInterfaces = (id) => ({ ...catalog.parts[id], interfaces: IFACE[id].interfaces, interfaceEvidence: IFACE[id].evidence });

test('漂移门禁：interfaces.json 必须等于从官方 .dat 复算的结果', () => {
  const gen = doorInterfaces(catalog);
  for (const id of ['60596', '60623']) {
    assert.deepEqual(IFACE[id].interfaces, gen[id].interfaces, `${id}.interfaces 与复算不一致——请跑 node tools/gen-door-interfaces.mjs --write`);
    assert.deepEqual(IFACE[id].evidence, gen[id].evidence, `${id}.evidence 与复算不一致`);
  }
});

test('证据哈希来自 LDraw 资产清单，且被真正校验（改一位即 undecided）', () => {
  const manifest = JSON.parse(fs.readFileSync('catalog/ldraw/manifest.json', 'utf8'));
  for (const id of ['60596', '60623']) {
    assert.equal(IFACE[id].evidence.sha256, manifest.parts[id].sha256, `${id} 的证据哈希必须引用资产清单`);
  }
  const door = { id: 'd', part: '60623', at: [2, 1, 5], rot: 0, up: '+y' };
  assert.equal(buildInterface(door, withInterfaces('60623'), IFACE['60623'].evidence).ok, true);
  const tampered = { ...IFACE['60623'].evidence, sha256: IFACE['60623'].evidence.sha256.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) };
  const bad = buildInterface(door, withInterfaces('60623'), tampered);
  assert.deepEqual([bad.ok, bad.reason], [false, 'evidence-mismatch']);
});

test('真实数据验收：cottage 摆放（门/框 at=[2,1,5]）下两处销的残余都是 empty', () => {
  const door = { id: 'd', part: '60623', at: [2, 1, 5], rot: 0, up: '+y' };
  const frame = { id: 'f', part: '60596', at: [2, 1, 5], rot: 0, up: '+y' };
  const pins = buildInterface(door, withInterfaces('60623'), IFACE['60623'].evidence);
  const holes = buildInterface(frame, withInterfaces('60596'), IFACE['60596'].evidence);
  assert.equal(pins.ok && holes.ok, true);
  const fb = partBoxes(frame, catalog.parts['60596']);
  for (const pin of pins.cylinders) {
    let best = null;
    for (const c of holes.cylinders) {
      const d = Math.hypot(c.x - pin.x, c.z - pin.z) + Math.abs((c.y0 + c.y1) / 2 - (pin.y0 + pin.y1) / 2);
      if (!best || d < best.d) best = { c, d };
    }
    const r = interfaceResidual({ hole: best.c, pin, frameBoxes: fb, rHole: best.c.r, rAllowed: 0.200 });
    assert.equal(r.state, 'empty', `销 y=${(pin.y0 + pin.y1) / 2} 的残余必须为空：${JSON.stringify(r)}`);
  }
});
