/**
 * @fileoverview 黄灰小飞船实拍重建脚本（D:\bingdown\黄灰小飞船 6 视角正交实拍）。
 * 坐标系：front = +z（机头 +z，机尾 -z）；中心轴 x = 7.0（总翼展 x ∈ [0..13] = 14 格）；
 *        底盘底面 y = 0 片，最高黑色尾盖顶面 y = 11 片。
 * 规范：全部由 createBuilder() 拼装，SNOT 后喷口通过 b.getFreeStuds() + b.add(..., { on }) 计算扣合。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const curated = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/colors.json'), 'utf8')).colors;
const catalog = { parts: curated, colors };

const outArgIdx = process.argv.indexOf('--out');
const outFile = outArgIdx >= 0 && process.argv[outArgIdx + 1]
  ? process.argv[outArgIdx + 1]
  : path.join(ROOT, 'out/yellow-gray-spaceship/yellow-gray-spaceship.brick.json');

const MODULES = [
  { id: 'chassis', label: '底盘与侧裙', explode: [0, -6, 0] },
  { id: 'nose', label: '机头前舱', explode: [0, 0, 8] },
  { id: 'wings', label: '左右主翼', explode: [0, 4, 0] },
  { id: 'core_body', label: '机身中段与侧舱', explode: [0, 8, 0] },
  { id: 'tail_assembly', label: '尾翼与后喷口', explode: [0, 10, -8] },
];

const b = createBuilder({
  catalog,
  modules: MODULES,
  meta: {
    name: '黄灰小飞船',
    author: 'brickkit',
    front: '+z',
    description: '基于 6 视角正交实拍照片重建：4×8+4×4 黑底盘、双侧 2×4 白蓝楔形翼、SNOT 后喷口与黄色尾翼。',
    photoSet: 'photos.json',
  },
});

const addP = (part, color, opts) => b.add(part, color, { status: 'confirmed', ...opts });

// =========================================================================
// 1. chassis（底座 y=0..1）：4×8 + 4×4 黑底盘，两侧 1×6 淡紫裙板，错缝跨接桥
// =========================================================================
addP('3035', 0, { at: [5, 0, 8], rot: 90, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90'] });  // x=5..8, z=8..15
addP('3031', 0, { at: [5, 0, 4], rot: 0, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90'] });   // x=5..8, z=4..7
addP('3710', 31, { at: [4, 0, 12], rot: 90, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a270_e00'] }); // x=4, z=12..15 淡紫
addP('3710', 31, { at: [9, 0, 12], rot: 90, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a090_e00'] }); // x=9, z=12..15 淡紫
addP('3024', 2, { at: [4, 0, 11], rot: 0, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a270_e00'] });   // x=4, z=11 绿
addP('3024', 2, { at: [9, 0, 11], rot: 0, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a090_e00'] });   // x=9, z=11 绿
addP('3623', 0, { at: [4, 0, 8], rot: 90, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a270_e00'] });   // x=4, z=8..10 黑
addP('3623', 272, { at: [9, 0, 8], rot: 90, step: 1, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a090_e00'] }); // x=9, z=8..10 深蓝

// y=1 错缝跨接层（注意 z=14..15 x=5..8 由机头前砖 y=1..4 直接坐于底盘，x=4,9 在 z=12..13 用 2×2 跨越淡紫裙板与底盘）
addP('3022', 0, { at: [4, 1, 12], rot: 0, step: 2, module: 'chassis', status: 'inferred' }); // x=4..5, z=12..13
addP('3022', 0, { at: [6, 1, 12], rot: 0, step: 2, module: 'chassis', status: 'inferred' }); // x=6..7, z=12..13
addP('3022', 0, { at: [8, 1, 12], rot: 0, step: 2, module: 'chassis', status: 'inferred' }); // x=8..9, z=12..13

addP('3022', 2, { at: [4, 1, 10], rot: 0, step: 2, module: 'chassis', evidence: ['ext_a270_e00', 'ext_bottom_e-90'] }); // x=4..5, z=10..11 绿带
addP('3022', 0, { at: [6, 1, 10], rot: 0, step: 2, module: 'chassis', status: 'inferred' });
addP('3022', 2, { at: [8, 1, 10], rot: 0, step: 2, module: 'chassis', evidence: ['ext_a090_e00', 'ext_bottom_e-90'] }); // x=8..9, z=10..11 绿带

// 跨过 z=7/8 接缝与 x=4..9 的主翼底座带（z=6..9）
addP('3020', 0, { at: [4, 1, 6], rot: 90, step: 2, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a270_e00'] });   // x=4..5, z=6..9
addP('3020', 0, { at: [6, 1, 6], rot: 90, step: 2, module: 'chassis', status: 'inferred' });                                 // x=6..7, z=6..9
addP('3020', 272, { at: [8, 1, 6], rot: 90, step: 2, module: 'chassis', evidence: ['ext_bottom_e-90', 'ext_a090_e00'] }); // x=8..9, z=6..9

// 后段底板与落地滑橇底座（y=0..1, z=1..5）
addP('3022', 0, { at: [4, 0, 2], rot: 0, step: 2, module: 'chassis', status: 'inferred' });  // x=4..5, z=2..3
addP('3023', 0, { at: [4, 0, 4], rot: 90, step: 2, module: 'chassis', status: 'inferred' }); // x=4, z=4..5
addP('3022', 0, { at: [8, 0, 2], rot: 0, step: 2, module: 'chassis', status: 'inferred' });  // x=8..9, z=2..3
addP('3023', 0, { at: [9, 0, 4], rot: 90, step: 2, module: 'chassis', status: 'inferred' }); // x=9, z=4..5
addP('3710', 0, { at: [5, 1, 1], rot: 90, step: 2, module: 'chassis', status: 'inferred' }); // x=5, z=1..4 跨接 y=0..1
addP('3710', 0, { at: [8, 1, 1], rot: 90, step: 2, module: 'chassis', status: 'inferred' }); // x=8, z=1..4 跨接 y=0..1
addP('3023', 0, { at: [4, 1, 5], rot: 0, step: 2, module: 'chassis', evidence: ['ext_bottom_e-90'] });   // x=4..5, z=5
addP('3023', 272, { at: [8, 1, 5], rot: 0, step: 2, module: 'chassis', evidence: ['ext_bottom_e-90'] }); // x=8..9, z=5
addP('3022', 0, { at: [6, 1, 3], rot: 0, step: 2, module: 'chassis', status: 'inferred' }); // x=6..7, z=3..4
addP('3023', 0, { at: [6, 1, 5], rot: 0, step: 2, module: 'chassis', status: 'inferred' }); // x=6..7, z=5

// =========================================================================
// 2. nose（机头前舱 z=11..15）：前缘弧面斜坡 + 灰框前脸 + 沙色双弧顶 + 深蓝/深灰顶饰
// =========================================================================
// 前缘弧面侧边斜坡（x=4,9 在 z=14 垫暗红 1×1，11477 前伸至 z=15..16, y=1..3）
addP('3024', 320, { at: [4, 1, 14], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00', 'ext_a270_e00'] });
addP('3024', 320, { at: [9, 1, 14], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00', 'ext_a090_e00'] });
addP('11477', 320, { at: [4, 1, 15], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00', 'ext_a270_e00', 'ext_top_e90', 'ext_bottom_e-90'] });
addP('11477', 320, { at: [9, 1, 15], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00', 'ext_a090_e00', 'ext_top_e90', 'ext_bottom_e-90'] });

// 机头正面砖层（z=14..15, y=1..4 直接坐于 4×8 黑底盘 y=1 上）：暗红 1×1 + 浅灰 1×2 + 沙色 1×1
addP('3005', 320, { at: [5, 1, 15], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00'] });
addP('3004', 71, { at: [6, 1, 15], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00'] });
addP('3005', 19, { at: [8, 1, 15], rot: 0, step: 3, module: 'nose', evidence: ['ext_a000_e00'] });
addP('3010', 19, { at: [5, 1, 14], rot: 0, step: 3, module: 'nose', status: 'inferred' }); // z=14 横跨支撑

// z=12..13 侧围与内芯（y=2..5）：左蓝右黄 + 内部横锁
addP('3004', 1, { at: [4, 2, 12], rot: 90, step: 3, module: 'nose', evidence: ['ext_a270_e00'] });   // x=4, z=12..13, y=2..5
addP('3004', 14, { at: [9, 2, 12], rot: 90, step: 3, module: 'nose', evidence: ['ext_a090_e00'] });  // x=9, z=12..13, y=2..5
addP('3020', 71, { at: [5, 2, 12], rot: 0, step: 3, module: 'nose', status: 'inferred' });           // x=5..8, z=12..13, y=2..3
addP('3020', 14, { at: [5, 3, 12], rot: 0, step: 3, module: 'nose', status: 'inferred' });           // x=5..8, z=12..13, y=3..4

// y=4 机头沙色弧坡（15068 × 2 在 z=14..15, y=4..6）与 z=12..13 错缝锁定层（y=4..5）
addP('15068', 19, { at: [5, 4, 14], rot: 0, step: 4, module: 'nose', evidence: ['ext_a000_e00', 'ext_top_e90'] });
addP('15068', 19, { at: [7, 4, 14], rot: 0, step: 4, module: 'nose', evidence: ['ext_a000_e00', 'ext_top_e90'] });
addP('3020', 14, { at: [5, 4, 12], rot: 0, step: 4, module: 'nose', status: 'inferred' }); // x=5..8, z=12..13, y=4..5

// y=5..7 两侧深蓝弧坡与顶盖阶梯
addP('11477', 272, { at: [4, 5, 12], rot: 0, step: 5, module: 'nose', evidence: ['ext_a000_e00', 'ext_a270_e00', 'ext_top_e90'] }); // x=4, z=12..13, y=5..7
addP('11477', 272, { at: [9, 5, 12], rot: 0, step: 5, module: 'nose', evidence: ['ext_a000_e00', 'ext_a090_e00', 'ext_top_e90'] }); // x=9, z=12..13, y=5..7
addP('3020', 14, { at: [5, 5, 11], rot: 0, step: 5, module: 'nose', status: 'inferred' });  // x=5..8, z=11..12, y=5..6
addP('3023', 14, { at: [6, 5, 13], rot: 0, step: 5, module: 'nose', status: 'inferred' });  // x=6..7, z=13, y=5..6
addP('3069b', 272, { at: [6, 6, 13], rot: 0, step: 5, module: 'nose', evidence: ['ext_a000_e00', 'ext_top_e90'] }); // 深蓝 1×2 顶饰
addP('3022', 72, { at: [6, 6, 11], rot: 0, step: 5, module: 'nose', evidence: ['ext_top_e90'] });   // 中央深灰 2×2
addP('3024', 72, { at: [5, 6, 11], rot: 0, step: 5, module: 'nose', evidence: ['ext_top_e90'] });
addP('3024', 72, { at: [8, 6, 11], rot: 0, step: 5, module: 'nose', evidence: ['ext_top_e90'] });

// =========================================================================
// 3. wings（左右主翼 z=8..9，翼展 x=0..13）：错缝拼出 y=2..4 机身平台，再横锁双翼
// =========================================================================
// z=10..11 内芯与两侧（y=2..4），相邻层正交错缝
addP('3022', 14, { at: [4, 2, 10], rot: 0, step: 6, module: 'wings', evidence: ['ext_a270_e00'] }); // x=4..5, y=2
addP('3022', 14, { at: [6, 2, 10], rot: 0, step: 6, module: 'wings', status: 'inferred' });       // x=6..7, y=2
addP('3022', 4, { at: [8, 2, 10], rot: 0, step: 6, module: 'wings', evidence: ['ext_a090_e00'] });  // x=8..9, y=2
addP('3023', 14, { at: [4, 3, 10], rot: 90, step: 6, module: 'wings', evidence: ['ext_a270_e00'] }); // x=4, z=10..11, y=3
addP('3020', 14, { at: [5, 3, 10], rot: 0, step: 6, module: 'wings', status: 'inferred' });          // x=5..8, y=3
addP('3023', 4, { at: [9, 3, 10], rot: 90, step: 6, module: 'wings', evidence: ['ext_a090_e00'] });  // x=9, z=10..11, y=3
addP('3020', 14, { at: [5, 4, 10], rot: 0, step: 6, module: 'wings', status: 'inferred' });          // x=5..8, y=4

// z=8..9 机翼底座（y=2..4），相邻层同样横竖交错
addP('3023', 14, { at: [4, 2, 8], rot: 90, step: 6, module: 'wings', status: 'inferred' }); // x=4, z=8..9, y=2
addP('3020', 0, { at: [5, 2, 8], rot: 0, step: 6, module: 'wings', status: 'inferred' });   // x=5..8, z=8..9, y=2
addP('3023', 4, { at: [9, 2, 8], rot: 90, step: 6, module: 'wings', status: 'inferred' });  // x=9, z=8..9, y=2
addP('3022', 0, { at: [4, 3, 8], rot: 0, step: 6, module: 'wings', status: 'inferred' });   // x=4..5, y=3
addP('3022', 0, { at: [6, 3, 8], rot: 0, step: 6, module: 'wings', status: 'inferred' });   // x=6..7, y=3
addP('3022', 272, { at: [8, 3, 8], rot: 0, step: 6, module: 'wings', status: 'inferred' }); // x=8..9, y=3

// 左翼 (-x, x=0..4) + 右翼 (+x, x=9..13) 通过 b.symmetricWings 自动镜像手性 41770↔41769，再补齐不对称锁臂与衬垫
b.symmetricWings([
  { part: '41770', color: 1, rightColor: 272, at: [0, 3, 8], rot: 270, evidence: ['ext_bottom_e-90'] },
  { part: '41770', color: 15, at: [1, 5, 8], rot: 270, evidence: ['ext_top_e90'] },
], { centerX: 7, step: 7, module: 'wings', status: 'confirmed' });

// 不对称中层锁臂（y=4）与中央补平
addP('3023', 0, { at: [0, 4, 8], rot: 0, step: 7, module: 'wings', evidence: ['ext_a270_e00'] });
addP('3023', 27, { at: [2, 4, 8], rot: 0, step: 7, module: 'wings', evidence: ['ext_a270_e00'] });
addP('3710', 15, { at: [2, 4, 9], rot: 0, step: 7, module: 'wings', status: 'inferred' }); // x=2..5, z=9 白锁臂（压住主身 2 格+翼 2 格）
addP('3023', 71, { at: [4, 4, 8], rot: 0, step: 7, module: 'wings', status: 'inferred' }); // x=4..5, z=8
addP('3710', 4, { at: [8, 4, 8], rot: 0, step: 7, module: 'wings', evidence: ['ext_a090_e00', 'ext_a000_e00'] });   // x=8..11, z=8 红锁臂（双凸点咬合机身、底翼与白面翼）
addP('3023', 0, { at: [12, 4, 8], rot: 0, step: 7, module: 'wings', evidence: ['ext_a090_e00'] });                   // x=12..13, z=8 黑翼尖与后缘齐平
addP('3023', 15, { at: [8, 4, 9], rot: 0, step: 7, module: 'wings', status: 'inferred' });                    // x=8..9, z=9 白衬垫
addP('3022', 0, { at: [6, 4, 8], rot: 0, step: 7, module: 'wings', status: 'inferred' });   // x=6..7, z=8..9, y=4
addP('3020', 0, { at: [5, 5, 8], rot: 0, step: 7, module: 'wings', status: 'inferred' });   // x=5..8, z=8..9, y=5

// =========================================================================
// 4. core_body（机身中段与把柄侧舱 z=4..10, y=2..8）
// =========================================================================
addP('3023', 14, { at: [4, 2, 6], rot: 90, step: 8, module: 'core_body', evidence: ['ext_a270_e00'] });
addP('3020', 4, { at: [5, 2, 6], rot: 0, step: 8, module: 'core_body', status: 'inferred' }); // x=5..8, z=6..7, y=2
addP('3023', 1, { at: [9, 2, 6], rot: 90, step: 8, module: 'core_body', evidence: ['ext_a090_e00'] });
addP('3020', 0, { at: [5, 2, 4], rot: 0, step: 8, module: 'core_body', status: 'inferred' }); // x=5..8, z=4..5, y=2

addP('3022', 0, { at: [4, 3, 6], rot: 0, step: 8, module: 'core_body', status: 'inferred' });   // x=4..5, z=6..7, y=3
addP('3022', 0, { at: [6, 3, 6], rot: 0, step: 8, module: 'core_body', status: 'inferred' });   // x=6..7, z=6..7, y=3
addP('3022', 272, { at: [8, 3, 6], rot: 0, step: 8, module: 'core_body', status: 'inferred' }); // x=8..9, z=6..7, y=3

// y=4..6 侧把柄舱 48336（对称镜像）+ 核心错缝锁层
b.symmetricWings([{ part: '48336', color: 19, at: [4, 4, 6], rot: 270 }], {
  centerX: 7, step: 9, module: 'core_body', status: 'confirmed', evidence: ['ext_top_e90'],
});
addP('3020', 0, { at: [5, 4, 6], rot: 0, step: 9, module: 'core_body', status: 'inferred' });

addP('3022', 308, { at: [4, 5, 6], rot: 0, step: 9, module: 'core_body', evidence: ['ext_top_e90', 'ext_a270_e00'] }); // x=4..5 深棕锁盖
addP('3022', 14, { at: [6, 5, 6], rot: 0, step: 9, module: 'core_body', status: 'inferred' });
addP('3022', 4, { at: [8, 5, 6], rot: 0, step: 9, module: 'core_body', evidence: ['ext_top_e90', 'ext_a090_e00'] });   // x=8..9 红锁盖

// y=6 黄色托层 + 4 块 2412b 散热格栅 + y=7 浅灰 1×2 与黄色 2×6 主背脊
addP('3020', 14, { at: [5, 6, 9], rot: 0, step: 10, module: 'core_body', evidence: ['ext_top_e90'] });
addP('3023', 14, { at: [6, 6, 8], rot: 0, step: 10, module: 'core_body', status: 'inferred' });
addP('3020', 14, { at: [5, 6, 6], rot: 0, step: 10, module: 'core_body', evidence: ['ext_top_e90'] });
addP('2412b', 0, { at: [5, 7, 9], rot: 90, step: 10, module: 'core_body', evidence: ['ext_top_e90'] }); // 前段黑格栅 (-x)
addP('2412b', 0, { at: [8, 7, 9], rot: 90, step: 10, module: 'core_body', evidence: ['ext_top_e90'] }); // 前段黑格栅 (+x)
addP('2412b', 4, { at: [5, 7, 6], rot: 90, step: 10, module: 'core_body', evidence: ['ext_top_e90'] }); // 中段红格栅 (-x)
addP('2412b', 4, { at: [8, 7, 6], rot: 90, step: 10, module: 'core_body', evidence: ['ext_top_e90'] }); // 中段红格栅 (+x)

addP('3023', 71, { at: [6, 7, 10], rot: 0, step: 10, module: 'core_body', evidence: ['ext_top_e90'] }); // z=10 浅灰 1×2
addP('3795', 14, { at: [6, 7, 4], rot: 90, step: 10, module: 'core_body', evidence: ['ext_top_e90', 'ext_a090_e00'] }); // x=6..7, z=4..9

// =========================================================================
// 5. tail_assembly（尾翼与 SNOT 后喷口 z=0..5, y=0..11）
// =========================================================================
// 后部落地黑弧鳍（61678 坐于 y=1, z=1..4, y=1..4）与 y=4 侧衬
b.symmetricWings([{ part: '61678', color: 0, at: [4, 1, 1], rot: 180 }], {
  centerX: 7, step: 11, module: 'tail_assembly', status: 'confirmed', evidence: ['ext_bottom_e-90', 'ext_a180_e00'],
});

// 中后柱 y=3..7（z=4..5 在 y=7 留出 x=6..7 供 2×6 主背脊通过；y=2 已由 core_body [5,2,4] 铺设）
addP('3020', 0, { at: [5, 3, 4], rot: 0, step: 11, module: 'tail_assembly', status: 'inferred' }); // x=5..8, z=4..5, y=3..4
addP('3020', 2, { at: [5, 4, 4], rot: 0, step: 11, module: 'tail_assembly', evidence: ['ext_a090_e00', 'ext_a270_e00'] }); // 绿层 y=4..5
addP('3020', 14, { at: [5, 5, 4], rot: 0, step: 11, module: 'tail_assembly', status: 'inferred' }); // y=5..6
addP('3022', 14, { at: [4, 6, 4], rot: 0, step: 11, module: 'tail_assembly', status: 'inferred' }); // x=4..5, z=4..5, y=6..7
addP('3022', 14, { at: [6, 6, 4], rot: 0, step: 11, module: 'tail_assembly', status: 'inferred' }); // x=6..7, z=4..5, y=6..7
addP('3022', 14, { at: [8, 6, 4], rot: 0, step: 11, module: 'tail_assembly', status: 'inferred' }); // x=8..9, z=4..5, y=6..7
// x=5 & x=8 在 z=4..5 y=7..8 的 1×2 托板（与主背脊 x=6..7 平齐到 y=8）
addP('3023', 14, { at: [5, 7, 4], rot: 90, step: 11, module: 'tail_assembly', status: 'inferred' });
addP('3023', 14, { at: [8, 7, 4], rot: 90, step: 11, module: 'tail_assembly', status: 'inferred' });

// 上层黄色 8 格大尾翼（z=4..5, x=3..10, y=8..9）+ 对称黑端盖
b.symmetricWings([
  { part: '41770', color: 14, at: [3, 8, 4], rot: 270 },
  { part: '3024', color: 0, at: [3, 9, 4], rot: 0 },
], { centerX: 7, step: 12, module: 'tail_assembly', status: 'confirmed', evidence: ['ext_top_e90', 'ext_a180_e00'] });

// SNOT 尾部转换框架（z=1..3）：两翼臂后移到 z=1，中央凹进 z=2 还原顶/底视 U 形槽
addP('3023', 0, { at: [5, 2, 1], rot: 90, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=5, z=1..2, y=2
addP('3023', 0, { at: [8, 2, 1], rot: 90, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=8, z=1..2, y=2
addP('3023', 0, { at: [5, 3, 1], rot: 90, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=5, z=1..2, y=3
addP('3023', 0, { at: [8, 3, 1], rot: 90, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=8, z=1..2, y=3
addP('3710', 0, { at: [5, 2, 3], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' });  // x=5..8, z=3, y=2..3
addP('3710', 0, { at: [5, 3, 3], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' });  // x=5..8, z=3, y=3..4
const exhaustSnot = addP('11211', 0, { at: [6, 1, 2], rot: 180, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=6..7, z=2, y=1..4
addP('3020', 272, { at: [5, 4, 1], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=5..8, z=1..2, y=4..5 横锁
addP('3710', 0, { at: [5, 4, 3], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' });   // x=5..8, z=3, y=4..5

const snotTailL = addP('87087', 272, { at: [5, 5, 1], rot: 180, step: 13, module: 'tail_assembly', evidence: ['ext_a180_e00', 'ext_top_e90'] }); // x=5, y=5..8, z=1
addP('3005', 272, { at: [5, 5, 2], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=5, z=2, y=5..8
const snotTailM = addP('11211', 272, { at: [6, 5, 2], rot: 180, step: 13, module: 'tail_assembly', evidence: ['ext_a180_e00'] }); // x=6..7, y=5..8, z=2（凹入1格）
const snotTailR = addP('87087', 272, { at: [8, 5, 1], rot: 180, step: 13, module: 'tail_assembly', evidence: ['ext_a180_e00', 'ext_top_e90'] }); // x=8, y=5..8, z=1
addP('3005', 272, { at: [8, 5, 2], rot: 0, step: 13, module: 'tail_assembly', status: 'inferred' }); // x=8, z=2, y=5..8
addP('3623', 272, { at: [5, 8, 1], rot: 90, step: 13, module: 'tail_assembly', evidence: ['ext_top_e90'] }); // x=5, z=1..3
addP('3623', 272, { at: [8, 8, 1], rot: 90, step: 13, module: 'tail_assembly', evidence: ['ext_top_e90'] }); // x=8, z=1..3
addP('3022', 272, { at: [6, 8, 2], rot: 0, step: 13, module: 'tail_assembly', evidence: ['ext_top_e90'] });  // x=6..7, z=2..3（z=1 留 U 形空槽）

// 跨越 z=3..4 接缝的品红/黑顶帽（y=9..11），彻底锁住前后段
addP('3022', 5, { at: [6, 9, 3], rot: 0, step: 13, module: 'tail_assembly', evidence: ['ext_a180_e00', 'ext_a270_e00'] });
addP('3022', 0, { at: [6, 10, 3], rot: 0, step: 13, module: 'tail_assembly', evidence: ['ext_top_e90', 'ext_a180_e00'] });

const pickRearStud = (partId, fallbackIdx = 0) => {
  const studs = b.getFreeStuds(partId);
  const back = studs.filter((s) => s.dir === '-z').sort((a, b2) => a.pos[0] - b2.pos[0]);
  return (back[0] ?? studs[fallbackIdx])?.index ?? fallbackIdx;
};

// 上组 SNOT 竖贴（receptor 0 落在 y=3..8，receptor 1 落在 y=5.5..10.5；这里统一在 3022 用 receptor: 2 配合 snotTailM 左凸点[x=6.5]）
addP('3023', 322, {
  on: snotTailL.id,
  stud: pickRearStud(snotTailL.id),
  receptor: 1,
  up: '-z',
  rot: 90,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_a180_e00', 'ext_top_e90', 'ext_a270_e00'],
});
addP('3023', 1, {
  on: snotTailR.id,
  stud: pickRearStud(snotTailR.id),
  receptor: 1,
  up: '-z',
  rot: 90,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_a180_e00', 'ext_top_e90', 'ext_a090_e00'],
});
addP('3022', 272, {
  on: snotTailM.id,
  stud: pickRearStud(snotTailM.id),
  receptor: 0,
  up: '-z',
  rot: 0,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_a180_e00'],
});

// 中央下喷口：白 15573 跳线板（中心凸点落在 x=7.0 正中）→ 沙色圆筒 3062b → 蓝色圆板 4073
const jumperBridge = addP('15573', 15, {
  on: exhaustSnot.id,
  stud: pickRearStud(exhaustSnot.id),
  receptor: 0,
  up: '-z',
  rot: 0,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_bottom_e-90', 'ext_a180_e00'],
});
const nozzleBody = addP('3062b', 19, {
  on: jumperBridge.id,
  stud: pickRearStud(jumperBridge.id),
  up: '-z',
  rot: 0,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_bottom_e-90', 'ext_a180_e00'],
});
addP('4073', 1, {
  on: nozzleBody.id,
  stud: pickRearStud(nozzleBody.id),
  up: '-z',
  rot: 0,
  step: 13,
  module: 'tail_assembly',
  evidence: ['ext_a180_e00'],
});

b.autoStep({ force: false });
b.assert();
const saved = b.save(outFile);
const partCount = saved?.parts?.length ?? JSON.parse(fs.readFileSync(outFile, 'utf8')).parts.length;
console.log(JSON.stringify({ ok: true, file: outFile, parts: partCount, bounds: b.getBounds() }));
