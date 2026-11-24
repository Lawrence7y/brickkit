// diff 性能基准：直接测量「同一张渲染图按 4 个滚转角打分」的耗时，
// 对比「每个角度重解码 PNG」与「解码一次 + 内存旋转」两种实现。
// 用法：node tools/diff-bench.mjs <model.brick.json> [--az 0] [--reps 5]
import fs from 'node:fs';
import { createRenderSession, prepareRender, rotatePrepared } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const az = Number(flag('az', 0));
const reps = Number(flag('reps', 5));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const s = await createRenderSession(model, buildModelGeometries(model, cat));

const t = async (label, fn) => {
  // 预热一次，避免把首次 JIT/缓存算进去
  await fn();
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < reps; i++) await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6 / reps;
  console.log(`${label.padEnd(28)} ${ms.toFixed(1)} ms/次`);
  return ms;
};

const buf = await s.shot({ az, el: 0, w: 320, h: 320, ortho: true });
const decodeX4 = await t('解码 4 次（旧路径）', async () => {
  for (let k = 0; k < 4; k++) await prepareRender(buf);
});
const onceRotate = await t('解码 1 次 + 内存旋转 ×3', async () => {
  const base = await prepareRender(buf);
  for (let k = 1; k < 4; k++) rotatePrepared(base, k * 90);
});
console.log(`\n提速 ${(decodeX4 / Math.max(1, onceRotate)).toFixed(2)}×`);
console.log('说明：这里只量"一张渲染图的四向打分准备"；整轮 diff 还要加上浏览器渲染与照片算分，');
console.log('      但每张照片的粗扫是 5 个 az × 4 向，正是这段被反复调用。');
await s.close();
