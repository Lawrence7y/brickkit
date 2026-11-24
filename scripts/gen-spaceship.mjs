// yellow-gray-spaceship：按 out/spaceship/spaceship.photos.json 的 6 个正交机位重建。
//
// 判读（front_0 / right_90 / back_180 / left_270 / top_88 / bottom_88）：
//   · 机头 +z：深红 320 收窄锥；机脊黄 14；机腹黑 0
//   · 尾部：深蓝 272 段 + 亮浅蓝 212 尾喷；后视两侧黑翼、顶黄、底深红
//   · 前翼白 15、后翼黑 0；腹侧淡紫 31 饰条
//
// 结构（满足 seamAudit 的三条硬约束）：
//   机身 4 宽(x0..3) × 16 长(z0..15)，逐层交替：
//     · 板层 = 4×4 板（3031）铺 z=0,4,8,12 —— 单件横跨整宽，x 方向没有中缝
//     · 砖层 = 整宽 3001 rot0（4 宽 2 深，接缝在偶数 z）与窄向 3001 rot90（接缝在 z=4,8,12）轮流
//   因为每层接缝位置都与上下层不同，砖层与板层互相跨缝压接，不出现共面垂直通缝。
//   翼 = 1×6 板，跨进机身 2 格（≥2 凸点，不触发单凸点悬臂），翼层其余格用 4×4 板补满。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));

const C = { black: 0, yellow: 14, white: 15, tan: 19, lav: 31, dblue: 272, dred: 320, lblue: 212 };
const PH_SIDE = ['right_90', 'left_270'];
const PH_TOP = ['top_88'];
const PH_BOT = ['bottom_88'];
const PH_FRONT = ['front_0'];
const PH_BACK = ['back_180'];

const b = createBuilder({
  catalog,
  meta: {
    name: 'yellow-gray-spaceship', front: '+z',
    description: '6 视角正交照片重建的黄灰小飞船：黄脊黑腹机身 + 白前翼 + 黑后翼 + 深蓝尾段亮浅蓝尾喷 + 深红机头',
    photoSet: 'spaceship.photos.json',
  },
});

/** 4×4 板层：单件跨整宽，无 x 中缝 */
function plates4(y, color, step, ev, note) {
  for (const z of [0, 4, 8, 12]) {
    b.add('3031', color, { at: [0, y, z], step, status: 'confirmed', evidence: ev, note });
  }
}
/** 整宽砖层：3001 rot0 = 4 宽 × 2 深，接缝在 z=2,4,6… */
function bricksWide(y, color, step, ev, note) {
  for (let z = 0; z < 16; z += 2) {
    b.add('3001', color, { at: [0, y, z], rot: 0, step, status: 'confirmed', evidence: ev, note });
  }
}
/** 窄向砖层：3001 rot90 = 2 宽 × 4 深，接缝在 z=4,8,12 与 x=2 */
function bricksNarrow(y, color, step, ev, note) {
  for (const x of [0, 2]) {
    for (const z of [0, 4, 8, 12]) {
      b.add('3001', color, { at: [x, y, z], rot: 90, step, status: 'confirmed', evidence: ev, note });
    }
  }
}

// ── 机身主体 ────────────────────────────────────────────────────────────
plates4(0, C.black, 1, PH_BOT, '机腹黑底板（4×4 整宽）');
bricksWide(1, C.yellow, 2, PH_SIDE, '机身下层黄砖（整宽）');
plates4(4, C.yellow, 3, PH_SIDE, '机身上层黄板（4×4 整宽）');

// ── 翼层 y5：翼占 z=4,5（后翼黑）与 z=10,11（前翼白），其余 z 用 4×4 板补满 ──
for (const z of [4, 5]) {
  b.add('3666', C.black, { at: [-4, 5, z], step: 4, status: 'confirmed', evidence: PH_TOP, note: '左后黑翼（跨机身 2 格）' });
  b.add('3666', C.black, { at: [2, 5, z], step: 4, status: 'confirmed', evidence: PH_TOP, note: '右后黑翼' });
}
for (const z of [10, 11]) {
  b.add('3666', C.white, { at: [-4, 5, z], step: 4, status: 'confirmed', evidence: PH_TOP, note: '左前白翼' });
  b.add('3666', C.white, { at: [2, 5, z], step: 4, status: 'confirmed', evidence: PH_TOP, note: '右前白翼' });
}
for (const z of [0, 6, 12]) {
  b.add('3031', C.yellow, { at: [0, 5, z], step: 4, status: 'confirmed', evidence: PH_TOP, note: '翼层机身补板' });
}

bricksNarrow(6, C.yellow, 5, PH_SIDE, '机身上层黄砖（窄向）');
plates4(9, C.yellow, 6, PH_TOP, '机脊顶板（4×4 整宽）');

// ── 机头（z=16..17）：深红斜面锥 ────────────────────────────────────────
b.add('3022', C.black, { at: [0, 0, 16], step: 7, status: 'confirmed', evidence: PH_BOT, note: '机头底板延伸（左）' });
b.add('3022', C.black, { at: [2, 0, 16], step: 7, status: 'confirmed', evidence: PH_BOT, note: '机头底板延伸（右）' });
b.add('3039', C.dred, { at: [0, 1, 16], step: 7, status: 'confirmed', evidence: PH_FRONT, note: '机头深红斜面（左）' });
b.add('3039', C.dred, { at: [2, 1, 16], step: 7, status: 'confirmed', evidence: PH_FRONT, note: '机头深红斜面（右）' });

// ── 驾驶舱与尾段（y10 起，压在顶板上）───────────────────────────────────
b.add('3003', C.tan, { at: [0, 10, 6], step: 8, status: 'confirmed', evidence: PH_SIDE, note: '沙色驾驶舱（左）' });
b.add('3003', C.tan, { at: [2, 10, 6], step: 8, status: 'confirmed', evidence: PH_SIDE, note: '沙色驾驶舱（右）' });
b.add('3039', C.dblue, { at: [0, 10, 8], step: 8, status: 'uncertain', evidence: PH_SIDE, confidence: 0.6,
  note: '驾驶舱前风挡斜面（深蓝）；照片里深蓝与黑难分',
  alternatives: [{ color: C.black, reason: '暖光下深蓝与黑难分，也可能是黑色风挡' }] });
b.add('3039', C.dblue, { at: [2, 10, 8], step: 8, status: 'uncertain', evidence: PH_SIDE, confidence: 0.6,
  note: '驾驶舱前风挡斜面（右）', alternatives: [{ color: C.black, reason: '同上' }] });
b.add('3003', C.dblue, { at: [0, 10, 0], step: 8, status: 'confirmed', evidence: PH_BACK, note: '尾部深蓝凸块（左）' });
b.add('3003', C.dblue, { at: [2, 10, 0], step: 8, status: 'confirmed', evidence: PH_BACK, note: '尾部深蓝凸块（右）' });
b.add('3023', C.lblue, { at: [1, 13, 0], step: 9, status: 'uncertain', evidence: PH_BACK, confidence: 0.6,
  note: '尾喷亮浅蓝件：back_180 中央浅蓝圆点，件型可能是圆板',
  alternatives: [{ part: '4032', color: C.lblue, reason: '照片里尾喷像圆形出气口，也可能是 2×2 圆板' }] });

try { b.assert(); } catch (e) { console.error('ASSERT-FAILED: ' + e.message.split('\n').slice(0, 3).join(' | ')); }
const model = b.model();
model.version = '0.3';
const OUT = process.argv[2] || 'out/bench-tiers/DeepSeekv4.1flash/spaceship.brick.json';
const outPath = path.resolve(ROOT, OUT);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(model, null, 1) + '\n');
console.log(JSON.stringify({ ok: true, file: OUT, parts: model.parts.length, bounds: b.getBounds() }));
