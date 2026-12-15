#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8'));
const outFile = path.join(ROOT, 'examples/lantern.reconstructed.6.1luna.brick.json');
const evidence = [
  'lantern_gt_side_flat_1',
  'lantern_gt_side_flat_2',
  'lantern_gt_top_ortho',
  'lantern_gt_base_ortho',
];
const COLORS = { pink: 29, darkPink: 5, lavender: 31, red: 4, darkBlue: 272, mint: 378 };
const b = createBuilder({
  catalog,
  meta: {
    name: '粉色灯笼（照片重建）',
    author: '6.1luna',
    createdAt: '2026-12-13',
    front: '+z',
    photoSet: 'examples/lantern.photos.6.1luna.json',
    buildScript: 'scripts/gen-lantern-6.1luna.mjs',
    description: '由 6.1luna 根据 4 张实拍照片和 BrickKit 零件目录独立重建。模型按照片可辨的四向支柱、中央红粉分段圆芯、两端交叉端盖搭建。没有可靠尺度参照，尺寸按照片诊断宽深约 8 格、可辨砖层估算为 35 片高；其余未拍角度仍属推断。',
  },
});

function crossLayer(colors, { y, h, mode, armLength = 2, coreSize = 4, step, module, note }) {
  return b.interlockedCross(colors, {
    center: 4,
    coreSize,
    armLength,
    armWidth: 1,
    y,
    h,
    mode,
    step,
    module,
    note,
    status: 'inferred',
    evidence,
  });
}

// 底端：薄荷绿底面、粉色穿芯层、深蓝中心与粉色外臂的端盖。
crossLayer({ coreColor: COLORS.mint, armColor: COLORS.mint }, {
  y: 0, h: 1, mode: 'cap', step: 1, module: 'base', note: '底面薄荷绿十字板',
});
crossLayer({ coreColor: COLORS.pink, armColor: COLORS.pink }, {
  y: 1, h: 3, mode: 'penetrate', step: 2, module: 'base', note: '底端粉色穿芯咬合砖层',
});
crossLayer({ coreColor: COLORS.darkBlue, armColor: COLORS.pink }, {
  y: 4, h: 3, mode: 'cap', step: 3, module: 'base', note: '底端深蓝芯座与粉色外臂',
});

// 轴向主体：7 节 2×2 圆砖芯柱，周围 4 根 1×1 圆砖粉柱；每节高 3 片。
const coreColors = [COLORS.red, COLORS.red, COLORS.pink, COLORS.red, COLORS.pink, COLORS.red, COLORS.red];
for (let i = 0; i < coreColors.length; i++) {
  const y = 7 + i * 3;
  const step = 4 + i;
  b.add('3941', coreColors[i], {
    at: [3, y, 3], step, module: 'core', status: 'inferred', evidence,
    note: `中央 2×2 圆芯第 ${i + 1}/7 节`,
  });
  b.diagonalQuad('3062b', COLORS.pink, {
    at: [6, y, 4], center: 4, step, module: 'columns', status: 'inferred', evidence,
    note: `四向 1×1 粉色圆柱第 ${i + 1}/7 节`,
  });
}

// 顶端：深蓝支座与粉色穿芯层、粉/深粉压缝层，顶部淡紫色双板。
crossLayer({ coreColor: COLORS.darkBlue, armColor: COLORS.pink }, {
  y: 28, h: 3, mode: 'penetrate', step: 11, module: 'canopy', note: '顶端深蓝芯座与粉色穿芯外臂',
});
crossLayer({ coreColor: COLORS.pink, armColor: COLORS.darkPink }, {
  y: 31, h: 3, mode: 'cap', step: 11, module: 'canopy', note: '顶端粉色压缝端盖（与下层预组装为端盖组件）',
});
b.add('3021', COLORS.lavender, {
  at: [2, 34, 2], rot: 90, step: 12, module: 'canopy', status: 'inferred', evidence,
  note: '顶面淡紫 2×3 板（左半）',
});
b.add('3021', COLORS.lavender, {
  at: [4, 34, 2], rot: 90, step: 12, module: 'canopy', status: 'inferred', evidence,
  note: '顶面淡紫 2×3 板（右半）',
});

b.assert();
const result = b.save(outFile);
const savedModel = JSON.parse(fs.readFileSync(outFile, 'utf8'));
console.log(JSON.stringify({ ok: true, file: result.file || outFile, parts: savedModel.parts.length, steps: 12, dimsEstimate: '8x8x35' }));
