// 机制角度扫描：给一组机制角度组合渲染侧视/正视并算包围盒比例，
// 用来判断"实拍侧视更宽"是不是因为模型停在闭合姿态（翼还没展开）。
// 用法：node tools/mech-angle-scan.mjs <model.brick.json> --mech wings_front --angles -30,-20,-10,0
import fs from 'node:fs';
import { createRenderSession, extractRenderMask, maskBBox } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const mech = String(flag('mech', ''));
const angles = String(flag('angles', '0')).split(',').map(Number);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const base = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');

for (const a of angles) {
  const m = JSON.parse(JSON.stringify(base));
  for (const mm of m.mechanisms || []) if (!mech || mm.id === mech) mm.default = a;
  const s = await createRenderSession(m, buildModelGeometries(m, cat));
  const out = [];
  for (const az of [0, 90, 180, 270]) {
    const B = await extractRenderMask(await s.shot({ az, el: 5, w: 512, h: 512, ortho: true }));
    const b = maskBBox(B.mask, B.w, B.h);
    out.push(`${az}:${((b.maxX - b.minX + 1) / (b.maxY - b.minY + 1)).toFixed(2)}`);
  }
  await s.close();
  console.log(`angle=${a}  ` + out.join('  '));
}
