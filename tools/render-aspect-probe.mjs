// 各方位渲染包围盒比例探针：验证"实拍比渲染更窄更高"是取景差异还是几何差异。
// 用法：node tools/render-aspect-probe.mjs <model.brick.json> [--el 5] [--az 0,90,180,270]
import fs from 'node:fs';
import { createRenderSession, extractRenderMask, maskBBox } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const el = Number(flag('el', 5));
const azList = String(flag('az', '0,45,90,135,180,225,270,315')).split(',').map(Number);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(model, catalog);
const session = await createRenderSession(model, baked.parts ? baked : null);
try {
  const rows = [];
  for (const az of azList) {
    const buf = await session.shot({ az, el, w: 512, h: 512, ortho: true });
    const r = await extractRenderMask(buf);
    const b = maskBBox(r.mask, r.w, r.h);
    const w = b.maxX - b.minX + 1, h = b.maxY - b.minY + 1;
    rows.push({ az, el, w, h, aspect: +(w / h).toFixed(3), widthFill: +(w / r.w).toFixed(2), heightFill: +(h / r.h).toFixed(2) });
  }
  console.table(rows);
} finally {
  await session.close();
}
