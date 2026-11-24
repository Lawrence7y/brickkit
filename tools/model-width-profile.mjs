// 模型正视的等价宽度剖面：与 tools/wing-profile.mjs 同口径（宽度/中位宽）。
// 用来判断"实拍主体/翼展 = 0.83，模型 0.5"这类比例差距到底该改哪一层。
// 用法：node tools/model-width-profile.mjs <model.brick.json> --az 0 [--bands 20]
import fs from 'node:fs';
import { createRenderSession, extractRenderMask } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const az = Number(flag('az', 0)), el = Number(flag('el', 0));
const bands = Number(flag('bands', 20));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const s = await createRenderSession(model, buildModelGeometries(model, cat));
const B = await extractRenderMask(await s.shot({ az, el, w: 512, h: 512, ortho: true }));
await s.close();

const rows = [];
let top = Infinity, bot = -Infinity;
for (let y = 0; y < B.h; y++) {
  let l = Infinity, r = -1;
  for (let x = 0; x < B.w; x++) if (B.mask[y * B.w + x]) { if (x < l) l = x; if (x > r) r = x; }
  if (l <= r) { rows.push({ y, w: r - l + 1 }); top = Math.min(top, y); bot = Math.max(bot, y); }
}
const ws = rows.map((o) => o.w).sort((a, b) => a - b);
const median = ws[Math.floor(ws.length / 2)];
const maxW = ws[ws.length - 1];
const H = bot - top + 1;
const wingRows = rows.filter((o) => o.w > median * 1.05);
console.log(JSON.stringify({
  model: modelFile, az, el, heightPx: H, medianWidth: median, maxWidth: maxW,
  wingOverBody: +(maxW / median).toFixed(2),
  wingBand: wingRows.length ? {
    fromTopPct: +((Math.min(...wingRows.map((o) => o.y)) - top) / H * 100).toFixed(1),
    toTopPct: +((Math.max(...wingRows.map((o) => o.y)) - top) / H * 100).toFixed(1),
  } : null,
  profile: Array.from({ length: bands }, (_, k) => {
    const y0 = Math.round(top + H * k / bands), y1 = Math.round(top + H * (k + 1) / bands);
    let mx = 0;
    for (const o of rows) if (o.y >= y0 && o.y < y1) mx = Math.max(mx, o.w);
    return +(mx / median).toFixed(2);
  }),
}, null, 2));
