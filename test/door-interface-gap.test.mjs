// 门销 / 销座：把「接口区尚未实现」固化成可复算的断言，而不是一句口头说明。
//
// 背景（2026-11）：60596（门框）与 60623（门）的碰撞代理都是特征拆盒，明确把门轴销排除在外
// （def.boxesLimitations 写着「门轴销尚未纳入」）。直接补一个销盒会与门框相交——因为真实的销座
// 缺口（销穿过上下横梁的孔）没有被代理表达。本文件钉住三条事实：
//   ① 官方 primitive 给出的销几何（坐标 / 半径 / 高度）；
//   ② 该销盒与当前门框代理**确实相交**——证明缺口是真缺口，不是措辞问题；
//   ③ 模型仍如实报 collision-incomplete，不能被悄悄改成「已验收」。
//
// 坐标换算不手推：先取目录本地盒与 partBoxes 世界盒的差值得到该实例的变换偏移，
// 再用同一偏移放销盒。这样即使 partBoxes 的 at 语义调整，本文件的销位置仍然跟着走。
//
// 一旦实现接口区（销座缺口 + 同轴不变扫掠），② 必须改为「不再相交」，并同步更新
// def.boxesLimitations 与本注释。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { partBoxes, boxesCollide, mergeCatalogParts, validate } from '../src/core/core.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(ext, curated) };

const LDU = { stud: 20, plate: 8 };
// 官方 .dat 实测（node tools/door-interface-proxies.mjs 可复算）
const PINS_LDU = [[-1, 4, 0], [-1, 136, 0]];        // 60623 的 2-4cylc
const PIN_R_LDU = 3, PIN_H_LDU = 4;                  // r=0.15 格，h=0.5 片
const SOCKETS_LDU = [[-32, 4, 5], [-32, 136, 5]];    // 60596 的 4-4cyli
const SOCKET_R_LDU = 2.5;                            // 0.125 格

/** 目录本地盒（已含 ldrawOrigin）与 partBoxes 世界盒之间的平移差值 */
function instanceOffset(part, at) {
  const def = cat.parts[part];
  const local = def.boxes[0];
  const world = partBoxes({ id: 'x', part, at, rot: 0, up: '+y' }, def)[0];
  return [world.x0 - local[0], world.y0 - local[2], world.z0 - local[4]];
}

const AT = [2, 1, 5];   // cottage 里门与框共用同一 at/rot
const doorOffset = instanceOffset('60623', AT);
const frameOffset = instanceOffset('60596', AT);

/** 把 LDraw 局部坐标换算到世界：先按 bounds() 口径换成目录本地（x,z ÷20、y ÷8 取反再加 origin），
 *  再用该实例的平移差值搬进世界。 */
function pinWorld(part, ldu, offset) {
  const o = curated[part].ldrawOrigin;
  const local = [ldu[0] / LDU.stud + o[0], o[1] - ldu[1] / LDU.plate, o[2] - ldu[2] / LDU.stud];
  return [local[0] + offset[0], local[1] + offset[1], local[2] + offset[2]];
}

test('官方 primitive 事实：门销 r=0.15 格 > 门框孔 r=0.125 格，且两者不同心 0.05 格', () => {
  assert.equal(+(PIN_R_LDU / LDU.stud - SOCKET_R_LDU / LDU.stud).toFixed(3), 0.025, '过盈 0.5 LDU = 0.025 格');
  const doorX = curated['60623'].ldrawOrigin[0] + PINS_LDU[0][0] / LDU.stud;
  const frameX = curated['60596'].ldrawOrigin[0] + SOCKETS_LDU[0][0] / LDU.stud;
  assert.equal(+Math.abs(doorX - frameX).toFixed(2), 0.05, '销轴与孔轴的径向偏差 0.05 格');
});

test('缺口是真的：按官方几何放出的销盒，与当前门框代理确实相交', () => {
  const frame = { id: 'f', part: '60596', at: AT, rot: 0, up: '+y' };
  const fb = partBoxes(frame, cat.parts['60596']);
  const r = PIN_R_LDU / LDU.stud, h = PIN_H_LDU / LDU.plate / 2;
  for (const ldu of PINS_LDU) {
    const [x, y, z] = pinWorld('60623', ldu, doorOffset);
    const pinBox = { x0: x - r, x1: x + r, y0: y - h, y1: y + h, z0: z - r, z1: z + r };
    const hit = boxesCollide(fb, [pinBox]);
    assert.ok(hit, `销盒 x=${x.toFixed(2)} y=${y.toFixed(2)} z=${z.toFixed(2)} 应与门框代理相交；` +
      '若已实现销座缺口，请把本条改为 assert.equal(hit, null)');
  }
  // 同一条换算也用于门框：销座孔必须落在门框实体内（否则说明偏移算错，断言会假通过）
  const socket = pinWorld('60596', SOCKETS_LDU[0], frameOffset);
  assert.ok(boxesCollide(fb, [{ x0: socket[0] - 0.125, x1: socket[0] + 0.125, y0: socket[1] - 0.25, y1: socket[1] + 0.25, z0: socket[2] - 0.125, z1: socket[2] + 0.125 }]),
    '销座孔中心必须落在门框代理实体内——否则偏移换算错了，上一条的「相交」是假证据');
});

test('模型仍如实报 collision-incomplete，不能把缺口标成已验收', () => {
  const cottage = JSON.parse(fs.readFileSync('examples/cottage.brick.json', 'utf8'));
  const r = validate(cottage, cat);
  const warn = r.warnings.find((w) => w.code === 'collision-incomplete');
  assert.ok(warn, '接口细节未实现前，这条 warning 必须继续出现');
  assert.deepEqual(warn.parts.slice().sort(), ['p017', 'p062']);
  for (const id of ['60596', '60623']) {
    assert.equal(cat.parts[id].boxesIncomplete, true, `${id} 必须仍标注 boxesIncomplete`);
    assert.match(cat.parts[id].boxesLimitations, /轴|销/, `${id} 的局限说明必须提到轴销`);
  }
});
