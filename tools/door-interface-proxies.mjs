#!/usr/bin/env node
// 从官方 .dat 提取门销 / 门框销座的圆柱事实（只读，不写目录）。
//
// 为什么需要它：60596/60623 的碰撞代理目前明确写了「门轴销尚未纳入」。要把销与销座
// 纳入检测，坐标与半径必须来自官方 primitive 引用，不能手填——否则「按模型平移看相交数
// 变少」式的改法会再次发生（见 audit/v1-continuation-20261102 的撤回记录）。
//
// 用法：node tools/door-interface-proxies.mjs [--json]
import fs from 'node:fs';

const LDU = { stud: 20, plate: 8 };   // 1 格 = 20 LDU；1 片 = 8 LDU
const PRESETS = {
  '2-4cylc.dat': { kind: 'pin' },
  '4-4cyli.dat': { kind: 'socket' },
};

/** 解析 .dat 里的「primitive 引用」行：1 <color> <x> <y> <z> <a b c d e f g h i> <file> */
function primitiveLines(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('0')) return;
    const parts = t.split(/\s+/);
    if (parts[0] !== '1') return;
    const nums = parts.slice(2, 14).map(Number);
    if (nums.length < 12 || nums.some((n) => !Number.isFinite(n))) return;
    const file = parts[14];
    if (!file) return;
    out.push({ line: i + 1, pos: nums.slice(0, 3), m: nums.slice(3, 12), file });
  });
  return out;
}

/** 缩放矩阵 → 圆柱半径与高度（LDraw 圆柱沿局部 y，半径取 x/z 缩放，高度取 y 缩放） */
function cylinderOf({ pos, m }) {
  const sx = Math.hypot(m[0], m[3], m[6]);
  const sy = Math.hypot(m[1], m[4], m[7]);
  const sz = Math.hypot(m[2], m[5], m[8]);
  return { c: pos, rLdu: +((sx + sz) / 2).toFixed(4), hLdu: +sy.toFixed(4) };
}

const read = (id) => fs.readFileSync(`catalog/ldraw/parts/${id}.dat`, 'utf8');
const out = {};
for (const id of ['60596', '60623']) {
  const lines = primitiveLines(read(id));
  const found = [];
  for (const l of lines) {
    const preset = PRESETS[l.file];
    if (!preset) continue;
    const cyl = cylinderOf(l);
    found.push({
      kind: preset.kind,
      file: l.file,
      line: l.line,
      centerLdu: cyl.c,
      radiusLdu: cyl.rLdu,
      heightLdu: cyl.hLdu,
      centerStud: [cyl.c[0] / LDU.stud, cyl.c[1] / LDU.plate, cyl.c[2] / LDU.stud].map((v) => +v.toFixed(4)),
      radiusStud: +(cyl.rLdu / LDU.stud).toFixed(4),
      heightPlate: +(cyl.hLdu / LDU.plate).toFixed(4),
    });
  }
  out[id] = found;
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  for (const [id, list] of Object.entries(out)) {
    console.log(`=== ${id}（${list.length} 个圆柱 primitive）`);
    for (const f of list) {
      console.log(`  L${String(f.line).padStart(4)} ${f.kind.padEnd(6)} ${f.file.padEnd(12)} 中心(LDU)=${f.centerLdu.join(',')} r=${f.radiusLdu} h=${f.heightLdu} | 中心(格)=${f.centerStud.join(',')} r=${f.radiusStud} 格 h=${f.heightPlate} 片`);
    }
  }
}
