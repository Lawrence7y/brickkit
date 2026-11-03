#!/usr/bin/env node
// 生成 / 校验门接口特征（销 / 销座），产出 **catalog/interfaces.json**。
//
// 为什么不写进 catalog/parts.json：零件定义是资产锁（assetLock）的被锁对象，
// parts.json 改一个字节，全库每个零件的 contentHash 都会变，装配夹具的锁立刻失效。
// 接口特征是**附加证据**，放独立文件即可，不动零件定义。
//
// 依据官方 .dat 的 primitive 引用（销 2-4cylc / 孔 4-4cyli），坐标落进目录框架
// （与 def.boxes 同框：x 取正、z 取负、y 为片且从底面起算）；
// 证据哈希引用 catalog/ldraw/manifest.json 里同名的 sha256 —— 不另造哈希口径。
//
// 用法：
//   node tools/gen-door-interfaces.mjs            # 校验 catalog/interfaces.json 与复算结果一致
//   node tools/gen-door-interfaces.mjs --write    # 写回
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const LDU = { stud: 20, plate: 8 };
const PRESETS = { '2-4cylc.dat': 'pin', '4-4cyli.dat': 'socket' };
const OUT = 'catalog/interfaces.json';

function parsePrimitives(id, root, expectedHash) {
  const bytes = fs.readFileSync(path.join(root, `catalog/ldraw/parts/${id}.dat`));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expectedHash) {
    throw new Error(`${id}.dat 的实际内容与 manifest 哈希不符`);
  }
  const text = bytes.toString('utf8');
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('0')) return;
    const parts = t.split(/\s+/);
    if (parts[0] !== '1') return;
    const nums = parts.slice(2, 14).map(Number);
    const kind = PRESETS[parts[14]];
    if (!kind || nums.length < 12 || nums.some((n) => !Number.isFinite(n))) return;
    const m = nums.slice(3, 12);
    const sx = Math.hypot(m[0], m[3], m[6]);
    const sy = Math.hypot(m[1], m[4], m[7]);
    const sz = Math.hypot(m[2], m[5], m[8]);
    const rLdu = (sx + sz) / 2, hLdu = sy;
    // 只收铰接销/孔：竖直小圆柱（把手那种 r=9/h=1 的圆盘排除）
    if (rLdu > 4 || hLdu > 5) return;
    out.push({ kind, line: i + 1, c: nums.slice(0, 3), rLdu, hLdu });
  });
  return out;
}

export function doorInterfaces(catalog, { root = '.' } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'catalog/ldraw/manifest.json'), 'utf8'));
  const out = {};
  for (const id of ['60596', '60623']) {
    const def = catalog.parts[id];
    if (!def) throw new Error(`目录缺少 ${id}`);
    const entry = manifest?.parts?.[id];
    if (!entry?.sha256) throw new Error(`manifest 缺少 ${id}.dat 的 sha256`);
    const prims = parsePrimitives(id, root, entry.sha256);
    if (!prims.length) throw new Error(`${id} 未找到销/孔 primitive`);
    const o = def.ldrawOrigin;
    out[id] = {
      part: id,
      interfaces: prims.map((p) => ({
        kind: p.kind,
        mate: p.kind === 'pin' ? 'socket' : 'pin',
        c: [
          +(p.c[0] / LDU.stud + o[0]).toFixed(4),
          +((def.h - p.c[1] / LDU.plate) - p.hLdu / 2 / LDU.plate).toFixed(4),
          +(-p.c[2] / LDU.stud + o[2]).toFixed(4),
        ],
        r: +(p.rLdu / LDU.stud).toFixed(4),
        h: +(p.hLdu / LDU.plate).toFixed(4),
      })),
      evidence: {
        sha256: entry.sha256,
        source: `catalog/ldraw/parts/${id}.dat`,
        primitives: prims.map((p) => `${id}.dat:${p.line}`),
      },
    };
  }
  return out;
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain) {
  const catalog = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
  const generated = doorInterfaces(catalog);
  if (process.argv.includes('--write')) {
    fs.writeFileSync(OUT, JSON.stringify({ version: 1, note: '门销/销座接口特征（由 tools/gen-door-interfaces.mjs 从官方 .dat 生成）', parts: generated }, null, 2) + '\n');
    console.log('written:', OUT, Object.keys(generated).join(', '));
  } else {
    const cur = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    for (const [id, patch] of Object.entries(generated)) {
      if (JSON.stringify(cur.parts[id]) !== JSON.stringify(patch)) {
        throw new Error(`${id} 与复算结果不一致——跑 node tools/gen-door-interfaces.mjs --write`);
      }
    }
    console.log('interfaces.json 与官方 .dat 一致');
  }
}
