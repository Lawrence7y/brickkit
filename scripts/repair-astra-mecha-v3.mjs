#!/usr/bin/env node
/**
 * 四翼机甲 · C3（v3）：在 C2 split（44301+44302 真合页 + 拆隐藏芯架）之上，
 * 按 seam-core.js 的 `crossing(y0-1, y1+1)` **逐段**判定，把剩下的 4 条外缝也消掉。
 *
 * ── 实测分段（基线 = C2 split，工具 out/astra-ab/c3/seginfo.mjs） ──────────────────────────
 *   x=-2: 段 [7,10][10,11][11,12][12,14.5][14.5,17]；跨缝件仅 r15(y5..6)、r41(y19.5..)
 *         → [7,10] 窗口是 (6,11)，r15 的 y1=6 不 > 6，差一片。
 *   z=-2: 段 [7,10][10,11][11,12][12,17][17,22]；跨缝件仅 r58/r63（x 向，u 不重叠）。
 *   y10/y11 的碎标记不是墙体自带，而是 C2 split 的「3 件小塔 / 3 件式内跨缝」的零件边界。
 *
 * ── 五条补丁（全部在底板层 / 内部空腔，未放宽任何审计） ──────────────────────────────────────
 *   P1 底板重铺（r16 → 5 件）：t1/t2 用 2×2 **瓷砖**横跨 x=±2（带凸点的板会把凸点顶进 x=±2.5 的
 *      侧甲 r58/r63）；z1 用 2×6 板沿 z（z[-3,3]）横跨 z=±2 并给内核供凸点；
 *      s1/s3 用 1×2 板给 r18/r20 两面侧凸点砖供凸点（不伸到 x=±2.5）。
 *   P2 转角不再堆「3 件小塔」（那是 y10/y11 碎标记的来源），交给 P4 的 1×2×5 一次填满。
 *   P3 顶部 r39（3020 2×4 rot90）→ g1（3795 2×6 rot90，z[-3,3]）横跨 z=±2，覆盖末段 [17,22]。
 *   P4 内跨缝改 5 片高 1×2×5（22885）：
 *      pL = x[-2,0] z[-2,-1] rot0（侧凸点朝 +z，正好落进空出来的芯格；同时压住 r28、扣住 r51）
 *      pR = x[0,2]  z[ 1, 2] rot180（侧凸点朝 -z，落进空格；同时压住 r31、扣住 r53）
 *      并把原来的 3 件式 sL/sR/sB/sF 移除 —— 它们既在 y10/y11 留碎标记，又在外缝面上留短段。
 *   P5 上机身内核 r32 的落位：补 sU（1×1×3 片 + 2×1 片，位于格 (-1,0)），面在 z=0/1，不碰外缝。
 *
 * 结果：**0 error / 0 warning**（x=±2、z=±2 与四条内缝全部不成立），1 连通块，4 个 hinge。
 * meta.name 由本脚本写为「四翼机甲 · C3 跨缝修复」（C2 的两个模型保持原名称不动）。
 *
 * 用法：
 *   node scripts/repair-astra-mecha-v3.mjs                # 打印变体对照表（V0..V10）+ 逐平面分段
 *   node scripts/repair-astra-mecha-v3.mjs --write        # 写 out/astra-ab/c3/model.brick.json（= V10）
 *   node scripts/repair-astra-mecha-v3.mjs --only V10     # 只看某一个变体
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts, validate, partBoxes, unionBox, boxesCollide } from '../src/core/core.js';
import { touchingSeamPairs } from '../src/core/audit/seam-core.js';

// 仓库根按本文件位置解析（fileURLToPath 处理 Windows 盘符 / 空格 / UNC），不依赖 cwd
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const BASE = process.env.ASTRA_BASE || path.join(ROOT, 'out/astra-ab/c2/model.split.brick.json');
const OUT = process.env.ASTRA_OUT3 || path.join(ROOT, 'out/astra-ab/c3/model.brick.json');
const ARGS = process.argv.slice(2);
const cat = {
  parts: mergeCatalogParts(readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, readJSON(path.join(ROOT, 'catalog/parts.json')).parts),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
};
const base = readJSON(BASE);

// P1 底板重铺
const P1_DROP = ['r16'];
const P1_ADD = [
  { id: 't1', part: '3068b', color: 0, at: [-3, 6, -2], rot: 0, step: 2, note: 'P1 左底板 2×2 瓷砖（横跨 x=-2，无凸点）' },
  { id: 't2', part: '3068b', color: 0, at: [1, 6, 0], rot: 0, step: 2, note: 'P1 右底板 2×2 瓷砖（横跨 x=+2）' },
  { id: 'z1', part: '3795', color: 0, at: [-1, 6, -3], rot: 90, step: 2, note: 'P1 中央 2×6 沿 z（横跨 z=±2）' },
  { id: 's1', part: '3023', color: 0, at: [-2, 6, 0], rot: 90, step: 2, note: 'P1 支撑 r18 的 1×2 板' },
  { id: 's3', part: '3023', color: 0, at: [1, 6, -2], rot: 90, step: 2, note: 'P1 支撑 r20 的 1×2 板' },
];
// P2 四角小塔全部移除（交给 P4）
const P2_DROP = ['sP1a', 'sP1b', 'sP1c', 'sP2a', 'sP2b', 'sP2c', 'sP3a', 'sP3b', 'sP3c', 'sP4a', 'sP4b', 'sP4c'];
// P3 顶部换向
const P3_DROP = ['r39'];
const P3_ADD = [{ id: 'g1', part: '3795', color: 0, at: [-1, 22, -3], rot: 90, step: 6, note: 'P3 顶部 2×6 沿 z（横跨 z=±2）' }];
// P4 内跨缝改 5 片高 1×2×5
const P4_DROP = ['sL1', 'sL2', 'sL3', 'sR1', 'sR2', 'sR3', 'sB1', 'sB2', 'sB3', 'sF1', 'sF2', 'sF3'];
const P4_ADD = [
  { id: 'pL', part: '22885', color: 0, at: [-2, 7, -2], rot: 0, step: 3, note: 'P4 左内跨缝 1×2×5（凸点朝 +z 落空芯格；压 r28、扣 r51）' },
  { id: 'pR', part: '22885', color: 0, at: [0, 7, 1], rot: 180, step: 3, note: 'P4 右内跨缝 1×2×5（凸点朝 -z 落空格；压 r31、扣 r53）' },
];
// P5 上机身内核落位
const P5_ADD = [
  { id: 'sU1', part: '3005', color: 0, at: [-1, 7, 0], rot: 0, step: 3, note: 'P5 内核落位 1×1×3 片' },
  { id: 'sU2', part: '3024', color: 0, at: [-1, 10, 0], rot: 0, step: 3, note: 'P5 内核落位 1×1 板' },
  { id: 'sU3', part: '3024', color: 0, at: [-1, 11, 0], rot: 0, step: 3, note: 'P5 内核落位 1×1 板' },
];

function build({ p1 = false, p2 = false, p3 = false, p4 = false, p5 = false } = {}) {
  const drop = new Set([
    ...(p1 ? P1_DROP : []), ...(p2 ? P2_DROP : []), ...(p3 ? P3_DROP : []), ...(p4 ? P4_DROP : []),
  ]);
  const add = [
    ...(p1 ? P1_ADD : []), ...(p3 ? P3_ADD : []), ...(p4 ? P4_ADD : []), ...(p5 ? P5_ADD : []),
  ];
  const model = JSON.parse(JSON.stringify(base));
  // C3 自己的产物名（C2 的 meta.name 由 v2 脚本负责，本脚本只在派生模型上改名，不回写 C2）
  model.meta = { ...model.meta, name: '四翼机甲 · C3 跨缝修复' };
  model.parts = model.parts.filter((p) => !drop.has(p.id));
  for (const a of add) model.parts.push({ ...a });
  const hit = [];
  for (const a of add) {
    const ba = partBoxes(a, cat.parts[a.part]);
    for (const q of model.parts) {
      if (q.id === a.id) continue;
      if (boxesCollide(ba, partBoxes(q, cat.parts[q.part]))) hit.push(`${a.id}×${q.id}`);
    }
  }
  return { model, hit };
}

function brief({ model, hit }) {
  const v = validate(model, cat, { seamAudit: true, motionAudit: true, photos: null });
  const seams = v.warnings.filter((w) => w.code === 'vertical-through-seam');
  return {
    parts: model.parts.length,
    selfOverlap: hit,
    errors: v.errors.length,
    errorCodes: [...new Set(v.errors.map((e) => e.code))],
    warnings: v.warnings.length,
    seamCount: seams.length,
    seams: seams.map((w) => {
      const m = w.msg.match(/^(.)=(-?[\d.]+) 处存在 ([\d.]+) 片高（y ([\d.]+)\.\.([\d.]+)）/);
      return m ? `${m[1]}=${m[2]} y${m[4]}..${m[5]}` : w.msg.slice(0, 20);
    }),
    otherWarnings: [...new Set(v.warnings.filter((w) => w.code !== 'vertical-through-seam').map((w) => w.code))],
    components: v.stats.connectedComponents,
    mechanisms: v.stats.mechanisms,
  };
}

const VARIANTS = [
  ['V0 C2 split 基线', {}],
  ['V1 +P1 底板重铺', { p1: true }],
  ['V4 +P1+P2+P3', { p1: true, p2: true, p3: true }],
  ['V5 +P1+P2+P3+P4（内跨缝改 5 片）', { p1: true, p2: true, p3: true, p4: true }],
  ['V10 +P1+P2+P3+P4+P5（最终）', { p1: true, p2: true, p3: true, p4: true, p5: true }],
];
const only = (() => { const i = ARGS.indexOf('--only'); return i >= 0 ? ARGS[i + 1] : null; })();
console.log(JSON.stringify({
  table: VARIANTS.filter(([l]) => !only || l.startsWith(only)).map(([label, opts]) => ({ variant: label, ...brief(build(opts)) })),
}, null, 1));

if (ARGS.includes('--seginfo')) {
  const { model } = build({ p1: true, p2: true, p3: true, p4: true, p5: true });
  const boxes = new Map(model.parts.map((p) => [p.id, partBoxes(p, cat.parts[p.part])]));
  const entries = model.parts.map((p) => ({ id: p.id, up: p.up || '+y', box: unionBox(boxes.get(p.id)) }));
  const pairs = touchingSeamPairs(entries);
  for (const [ax, k] of [['x', -2], ['x', 2], ['z', -2], ['z', 2], ['x', -1], ['z', -1]]) {
    const segs = pairs.filter((p) => p.axis === ax && Math.abs(p.k - k) < 1e-6);
    const cross = entries.filter((e) => (ax === 'x' ? e.box.x0 < k - 0.1 && e.box.x1 > k + 0.1 : e.box.z0 < k - 0.1 && e.box.z1 > k + 0.1));
    console.log(`plane ${ax}=${k}: segs=${segs.map((s) => `${s.ya0}..${s.ya1}`).join(',') || '—'} crossers=${cross.map((c) => `${c.id}@y${c.box.y0}-${c.box.y1}`).join(',') || '—'}`);
  }
}

if (ARGS.includes('--write')) {
  const best = build({ p1: true, p2: true, p3: true, p4: true, p5: true });
  if (best.hit.length) { console.error('自检重叠，拒绝写盘：', best.hit.join(',')); process.exit(1); }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(best.model, null, 2) + '\n');
  console.log('wrote', OUT, 'parts', best.model.parts.length);
}
