// 对照诊断：同一相机取景下的"投影宽高比"是否守恒。
// 模型 X=12 Y=29 Z=6，正视应得 12/29=0.41；若渲染出来是 0.99，说明相机在俯仰上有透视/取景误差。
import fs from 'node:fs';
import sharp from 'sharp';
import { createRenderSession, extractRenderMask, maskBBox } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const m = read('examples/mecha.brick.json');
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(m, cat);
const s = await createRenderSession(m, baked);

for (const [w, h] of [[512, 512], [768, 768], [512, 800]]) {
  for (const [az, el] of [[0, 0], [0, 5], [90, 0], [90, 5]]) {
    const B = await extractRenderMask(await s.shot({ az, el, w, h, ortho: true }));
    const b = maskBBox(B.mask, B.w, B.h);
    const bw = b.maxX - b.minX + 1, bh = b.maxY - b.minY + 1;
    console.log(`画幅 ${w}x${h}  az=${az} el=${el}  掩膜 ${bw}x${bh}  asp=${(bw / bh).toFixed(3)}`);
  }
  console.log('');
}
await s.close();
