// 模型三向尺寸（正确单位换算）。
// partBoxes 的 x/z 单位 = stud，y 单位 = 片（PLATE，0.4 stud）。三者要统一到 stud 才能算比例。
// 用法：node tools/model-bbox.mjs <model.brick.json>
import fs from 'node:fs';
import { mergeCatalogParts, partBoxes, PLATE } from '../src/core/core.js';

const file = process.argv[2];
if (!file) { console.error('用法：node tools/model-bbox.mjs <model.brick.json>'); process.exit(2); }
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(file);
const acc = new Map();
const ext = (m) => m || { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
const all = ext();
for (const p of model.parts) {
  const def = cat.parts[p.part];
  if (!def) continue;
  for (const b of partBoxes(p, def)) {
    for (const key of [null, p.module]) {
      const m = key === null ? all : ext(acc.get(key));
      m.x0 = Math.min(m.x0, b.x0); m.x1 = Math.max(m.x1, b.x1);
      m.y0 = Math.min(m.y0, b.y0); m.y1 = Math.max(m.y1, b.y1);
      m.z0 = Math.min(m.z0, b.z0); m.z1 = Math.max(m.z1, b.z1);
      if (key !== null) acc.set(key, m);
    }
  }
}
// 统一到 stud：x/z 已是 stud；y 片 × PLATE = stud
const W = all.x1 - all.x0, D = all.z1 - all.z0, Hp = all.y1 - all.y0, H = Hp * PLATE;
console.log(JSON.stringify({
  note: 'x/z 单位 stud；y 原始单位片（已×0.4 换成 stud）',
  bboxStud: { x: +W.toFixed(2), yStud: +H.toFixed(2), z: +D.toFixed(2) },
  yPlates: +Hp.toFixed(1),
  aspect: {
    'az=0/180 (X / Ystud)': +(W / H).toFixed(3),
    'az=90/270 (Z / Ystud)': +(D / H).toFixed(3),
    'top (X / Z)': +(W / D).toFixed(3),
  },
  modules: Object.fromEntries([...acc].map(([k, m]) => [k, {
    x: `${m.x0.toFixed(1)}..${m.x1.toFixed(1)} (${(m.x1 - m.x0).toFixed(1)})`,
    yStud: `${(m.y0 * PLATE).toFixed(1)}..${(m.y1 * PLATE).toFixed(1)}`,
    z: `${m.z0.toFixed(1)}..${m.z1.toFixed(1)} (${(m.z1 - m.z0).toFixed(1)})`,
  }])),
}, null, 2));
