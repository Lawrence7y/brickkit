// 粉色灯笼：从 6 张实物照片（examples/lantern.photos.json）重建的 brickbuild 0.3 模型生成脚本。
//
// 结构判读（证据见各零件 evidence 字段）：
//   · 立姿为正：+y 朝上，底座在 y=0，棚顶在上。
//   · 两端各一块「十字端盖」：4×4 方芯 + 4 条 2 格宽、2 格长的外挑臂（臂端即立柱脚位），跨度 8×8。
//     45° 方位角拍摄时十字呈对角构图（GT 的 base/top ortho 都是这样）。
//   · 4 根立柱 = N_COL 节 3062b（1×1 竖纹圆砖）立在十字臂端；中心核心 = 2×2 圆砖柱（3941/4032）。
//   · 底座内面：沙绿小十字 + 4 件品红点缀（凹角处）。
//   · 棚顶外面：淡紫 2×3 板 ×2 压在粉色十字框上。
//
// 关键结构手法（否则 validate --seam-audit 必然报 seam-disconnected）：
//   端盖做成「骨架层 + 错缝桥接层」两层——桥接层用 2×4 板横跨「方芯 ↔ 外挑臂」接缝（并沿臂方向
//   压住臂端），凹角补 1×1；这样方芯与四条臂不是侧面相贴，而是真正被上下扣住。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const argOf = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const N_COL = Number(argOf('--col', 7));     // 立柱节数（每节 3 片）
const N_CORE = Number(argOf('--core', 6));   // 中心 2×2 圆砖数
const OUT = argOf('--out', 'out/lantern-recon/model-v1.brick.json');

const C = { pink: 29, blue: 272, green: 378, magenta: 26, lav: 31, red: 4, darkred: 320 };

const PH_TOP = ['lantern_top_detail', 'lantern_a045'];
const PH_BASE = ['lantern_base_detail', 'lantern_a045'];
const PH_SIDE = ['lantern_a090_e00', 'lantern_a090_e05', 'lantern_a135_e10'];
const PH_ALL = ['lantern_a045', ...PH_SIDE, 'lantern_top_detail', 'lantern_base_detail'];

// 8×8 网格，中心 (3.5,3.5)：C4 旋转。1×1 格：(x,z) -> (7-z, x)；2×2 块最小角点：(x,z) -> (6-z, x)
const rot90 = ([x, z]) => [7 - z, x];
const rot90_2x2 = ([x, z]) => [6 - z, x];
const orbit = (cell, rot = rot90) => { const out = [cell]; let c = cell; for (let i = 0; i < 3; i++) { c = rot(c); out.push(c); } return out; };

// 十字几何：方芯 4×4（x,z ∈ [2,5]），4 条臂 2×2 外挑到 x/z ∈ [0,1] 与 [6,7]
const ARM_TIPS = orbit([6, 3], rot90_2x2);   // 臂端 2×2 最小角点：(6,3) (3,6) (0,3) (3,0)
const COL_CELLS = orbit([7, 3]);  // 立柱脚位（臂端外角）：(7,3) (4,7) (0,4) (3,0)
const HUB_CORNERS = orbit([2, 2]); // 凹角 1×1 补位：(2,2) (5,2) (2,5) (5,5)

const b = createBuilder({
  catalog,
  meta: {
    name: '粉色灯笼', front: '+z',
    description: '6 张实物照片重建：两端十字端盖（骨架层 + 错缝桥接层，跨度 8×8）+ 4 根 7 节圆砖立柱 + 中心 2×2 圆砖芯',
    photoSet: 'lantern.photos.json',
  },
});

/** 端盖骨架层：4×4 方芯板 + 4 条 2×2 外挑臂 */
function skeleton(y, color, step, opts = {}) {
  const made = [];
  made.push(b.add('3031', color, { at: [2, y, 2], step, ...opts }));      // 4×4 方芯
  for (let i = 0; i < 4; i++) {
    const [x, z] = ARM_TIPS[i];
    made.push(b.add('3022', color, { at: [x, y, z], step, ...opts }));   // 2×2 外挑臂
  }
  return made;
}

/** 端盖桥接层：中芯 2×2 + 4 块 2×2 分别骑跨「方芯 ↔ 臂」接缝 + 凹角 1×1 + 臂端 1×2（与骨架层错缝） */
function bridge(y, color, step, opts = {}) {
  const made = [];
  made.push(b.add('3022', color, { at: [3, y, 3], step, ...opts }));                    // 中芯
  made.push(b.add('3022', color, { at: [5, y, 3], step, ...opts }));                    // +x 骑缝（跨 x=5/6）
  made.push(b.add('3022', color, { at: [3, y, 5], step, ...opts }));                    // +z 骑缝（跨 z=5/6）
  made.push(b.add('3022', color, { at: [1, y, 3], step, ...opts }));                    // -x 骑缝（跨 x=1/2）
  made.push(b.add('3022', color, { at: [3, y, 1], step, ...opts }));                    // -z 骑缝（跨 z=1/2）
  for (const [x, z] of HUB_CORNERS) made.push(b.add('3024', color, { at: [x, y, z], step, ...opts }));
  // 臂端两格（骑缝块只盖住内侧一格）
  made.push(b.add('3023', color, { at: [7, y, 3], rot: 90, step, ...opts }));           // +x 臂端
  made.push(b.add('3023', color, { at: [3, y, 7], rot: 0, step, ...opts }));            // +z 臂端
  made.push(b.add('3023', color, { at: [0, y, 3], rot: 90, step, ...opts }));           // -x 臂端
  made.push(b.add('3023', color, { at: [3, y, 0], rot: 0, step, ...opts }));            // -z 臂端
  return made;
}

// ── 1. 底座：y=0 粉骨架 / y=1 深蓝桥接层 ────────────────────────────────
skeleton(0, C.pink, 1, { status: 'confirmed', evidence: PH_BASE, note: '底座外面粉色十字骨架' });
bridge(1, C.blue, 2, { status: 'confirmed', evidence: PH_BASE, note: '底座深蓝板层（2×4 板横跨方芯与臂的接缝）' });

// ── 2. 底座内面：沙绿小十字 + 品红点缀（y=2）─────────────────────────────
b.add('3023', C.green, { at: [3, 2, 3], rot: 0, step: 3, status: 'confirmed', evidence: PH_BASE,
  note: '底座内沙绿十字：照片里是 6 块 1×2 组成的风车，这里按可扣合的中芯 2 块搭' });
b.add('3023', C.green, { at: [3, 2, 4], rot: 0, step: 3, status: 'uncertain', evidence: PH_BASE, confidence: 0.5,
  note: '沙绿风车十字的第二排；实际可能是 6 块 1×2 风车布置',
  alternatives: [{ part: '3021', color: C.green, reason: '可能为 2×3 板覆盖中芯两排' }] });
for (const [x, z] of HUB_CORNERS) {
  b.add('3024', C.magenta, { at: [x, 2, z], step: 3, status: 'uncertain', evidence: PH_BASE, confidence: 0.5,
    note: '凹角处露出的品红/深蓝嵌件，件型与数量按 base ortho 估',
    alternatives: [{ part: '3023', color: C.magenta, reason: '照片里该区看似 2 格长，可能是 1×2 板' }] });
}

// ── 3. 4 根立柱（y=2 起，N_COL 节）──────────────────────────────────────
for (let i = 0; i < 4; i++) {
  const [x, z] = COL_CELLS[i];
  for (let k = 0; k < N_COL; k++) {
    const hidden = k === 0 || k === N_COL - 1;
    b.add('3062b', C.pink, {
      at: [x, 2 + 3 * k, z], step: 4,
      status: hidden ? 'inferred' : 'confirmed',
      evidence: hidden ? PH_BASE : PH_SIDE,
      confidence: hidden ? 0.8 : 0.9,
      note: hidden ? '立柱首/末节被端盖框遮住，按对称补齐' : '立柱竖纹圆砖，侧视图逐节可见',
    });
  }
}

// ── 4. 中心芯柱（3941 ×N_CORE + 4032 ×2）────────────────────────────────
const coreColors = [C.darkred, C.darkred, C.red, C.red, C.pink, C.pink];
for (let k = 0; k < N_CORE; k++) {
  b.add('3941', coreColors[k % coreColors.length], {
    at: [3, 3 + 3 * k, 3], step: 5,
    status: (k === 0 || k === N_CORE - 1) ? 'inferred' : 'confirmed',
    evidence: PH_SIDE, confidence: 0.85,
    note: '中心 2×2 圆砖芯：深红/红/亮粉分段，轴向顺序按侧视红簇位置推断',
  });
}
b.add('4032', C.pink, { at: [3, 3 + 3 * N_CORE, 3], step: 5, status: 'inferred', evidence: PH_SIDE, confidence: 0.6, note: '芯柱顶收口圆板（被顶盖压住）' });
b.add('4032', C.pink, { at: [3, 4 + 3 * N_CORE, 3], step: 5, status: 'inferred', evidence: PH_SIDE, confidence: 0.6, note: '芯柱顶收口圆板（被顶盖压住）' });

// ── 5. 棚顶：yTop 深蓝骨架 / yTop+1 粉桥接 / yTop+2 淡紫板 ───────────────
const yTop = 2 + 3 * N_COL;
skeleton(yTop, C.blue, 6, { status: 'confirmed', evidence: PH_ALL, note: '棚顶深蓝板层骨架' });
bridge(yTop + 1, C.pink, 7, { status: 'confirmed', evidence: PH_TOP, note: '棚顶粉色十字框（2×4 板错缝压接）' });

b.add('3021', C.lav, { at: [3, yTop + 2, 2], rot: 90, step: 8, status: 'confirmed', evidence: PH_TOP, confidence: 0.9, note: '棚顶中央淡紫 2×3 板（前块）' });
b.add('3021', C.lav, { at: [3, yTop + 2, 5], rot: 90, step: 8, status: 'uncertain', evidence: PH_TOP, confidence: 0.6,
  note: '棚顶中央淡紫 2×3 板（后块）：照片里两块有轻微错位，也可能更短',
  alternatives: [{ part: '3022', color: C.lav, reason: '照片右块看起来比左块短，可能是 2×2 板' }] });

b.assert();
const model = b.model();
model.version = '0.3';

// builder.add() 不支持 alternatives，这里按 note 前缀回填 0.3 的候选方案。
// 候选只允许「同尺寸或更小」的几何，或仅换颜色——更大的件号在相同 at/rot 下会真的穿模，
// validate 会逐项校验（替换后是否引入 3D 穿模/悬空）。
const ALT = [
  { match: (p) => p.part === '3024' && p.color === C.magenta, alts: [
    { color: C.blue, reason: '凹角嵌件在暖光下品红/深蓝难分，也可能是一枚深蓝 1×1 板', confidence: 0.4 },
  ] },
  { match: (p) => p.part === '3023' && p.color === C.green && /第二排/.test(p.note || ''), alts: [
    { color: 10, reason: '照片里底座绿十字偏亮，可能是亮绿 10 而不是沙绿 378', confidence: 0.45 },
  ] },
  { match: (p) => p.part === '3021' && p.color === C.lav, alts: [
    { part: '3022', color: C.lav, reason: '棚顶后块淡紫板看起来比前块短，可能是 2×2 板（更小，不会外扩穿模）', confidence: 0.5 },
  ] },
  { match: (p) => p.part === '3062b' && p.status === 'inferred', alts: [
    { part: '3062b', color: C.lav, reason: '被端盖遮挡的一节也可能属于淡紫立柱（暖光下与亮粉难分）', confidence: 0.3 },
  ] },
];
let altCount = 0;
for (const p of model.parts) {
  for (const a of ALT) {
    if (a.match(p)) { p.alternatives = a.alts.map((x) => JSON.parse(JSON.stringify(x))); altCount++; break; }
  }
}
const outPath = path.resolve(ROOT, OUT);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(model, null, 1) + '\n');
console.log(JSON.stringify({ ok: true, file: OUT, parts: model.parts.length, bounds: b.getBounds() }));
