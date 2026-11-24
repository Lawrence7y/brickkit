// diff 各环节耗时拆解：渲染截图 / 解码 / 掩膜 / 直方图 / 色类图 / 结构相似度 / IoU，
// 找出真正的瓶颈，避免对着非瓶颈做优化。
// 用法：node tools/diff-profile.mjs <model.brick.json> [--az 0] [--reps 3]
import fs from 'node:fs';
import { createRenderSession, extractRenderMask, rgbHistogram, colorClassImage, maskCentroid, gridStructureSim, scaledShiftedIoU, maskAspect, aspectSim } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const az = Number(flag('az', 0)), reps = Number(flag('reps', 3));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const s = await createRenderSession(model, buildModelGeometries(model, cat));

const time = async (label, fn) => {
  const r0 = await fn();               // 预热
  const t0 = process.hrtime.bigint();
  let last = r0;
  for (let i = 0; i < reps; i++) last = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / reps;
  console.log(`${label.padEnd(24)} ${ms.toFixed(1)} ms`);
  return { ms, v: last };
};

const shot = await time('① 浏览器截图 320px', () => s.shot({ az, el: 0, w: 320, h: 320, ortho: true }));
const mask = await time('② 解码+掩膜', () => extractRenderMask(shot.v));
const hist = await time('③ 颜色直方图', () => rgbHistogram(mask.v.rgba, mask.v.w, mask.v.h, mask.v.mask));
const cls = await time('④ 色类图', () => colorClassImage(mask.v.rgba, mask.v.w * mask.v.h));
const cen = await time('⑤ 掩膜质心', () => maskCentroid(mask.v.mask, mask.v.w, mask.v.h));
const iou = await time('⑥ 尺度归一 IoU', () => scaledShiftedIoU(mask.v.mask, mask.v.mask, mask.v.w, mask.v.h, cen.v, cen.v, 1));
const st = await time('⑦ 结构相似度 16×16', () => gridStructureSim(
  { mask: mask.v.mask, classes: cls.v, w: mask.v.w, h: mask.v.h },
  { mask: mask.v.mask, classes: cls.v, w: mask.v.w, h: mask.v.h }));
const total = shot.ms + mask.ms + hist.ms + cls.ms + cen.ms + iou.ms + st.ms;
console.log(`\n合计 ${total.toFixed(1)} ms，其中截图占 ${(shot.ms / total * 100).toFixed(0)}%`);
console.log('（每张照片粗扫 5 az × 4 滚转 = 20 次；10 张照片 ≈ 200 次）');
await s.close();
