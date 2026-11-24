// Compare official geometry candidates without inventing a model or connectors.
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { trianglesFromText, bboxFromText } from '../src/ldraw/ldraw.js';
import { createResolver } from '../src/ldraw/loader.mjs';
const out = 'out/mecha-reconstruction-20261104'; fs.mkdirSync(out, { recursive: true });
const resolve = createResolver();
const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['3062b', '3959', '64644', '23306', '4588', '30151a'];
const canvas = createCanvas(ids.length * 240, 430), ctx = canvas.getContext('2d');
ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
const records = [];
for (const [index, id] of ids.entries()) {
  const text = resolve(`${id}.dat`); if (!text) throw new Error(`Missing ${id}`);
  const triangles = trianglesFromText(text, resolve), bbox = bboxFromText(text, resolve);
  const stand = p => {
    const span = bbox.max.map((v, i) => v - bbox.min[i]);
    const axis = span.indexOf(Math.max(...span));
    return axis === 0 ? [p[1], p[0], p[2]] : axis === 2 ? [p[0], p[2], p[1]] : p;
  };
  const view = input => { const p = stand(input); return [p[0] * 0.94 + p[2] * 0.34, p[1] * 0.985 - (-p[0] * 0.34 + p[2] * 0.94) * 0.17, -p[0] * 0.34 + p[2] * 0.94]; };
  const polys = triangles.map(t => t.map(view));
  const xs = polys.flatMap(t => t.map(p => p[0])), ys = polys.flatMap(t => t.map(p => p[1]));
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const scale = Math.min(190 / (x1 - x0), 290 / (y1 - y0));
  const ox = index * 240 + 120 - (x0 + x1) * scale / 2, oy = 185 - (y0 + y1) * scale / 2;
  polys.sort((a, b) => a.reduce((s, p) => s + p[2], 0) / a.length - b.reduce((s, p) => s + p[2], 0) / b.length);
  for (const p of polys) {
    const a = p[1].map((v, j) => v - p[0][j]), b = p[2].map((v, j) => v - p[0][j]);
    const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const norm = Math.hypot(...n) || 1;
    const shade = Math.round(115 + 95 * Math.max(0, (n[0] * -0.3 - n[1] * 0.5 + n[2] * 0.8) / norm));
    ctx.beginPath(); p.forEach(([x, y], i) => i ? ctx.lineTo(ox + x * scale, oy + y * scale) : ctx.moveTo(ox + x * scale, oy + y * scale)); ctx.closePath();
    ctx.fillStyle = `rgb(${shade},${shade + 3},${shade + 7})`; ctx.fill();
  }
  ctx.fillStyle = '#111'; ctx.font = '20px Arial'; ctx.fillText(id, index * 240 + 25, 355);
  ctx.font = '13px Arial'; ctx.fillText(`${(bbox.max[1] - bbox.min[1]).toFixed(1)} LDU high`, index * 240 + 25, 382);
  records.push({ id, description: text.split(/\r?\n/)[0], bboxLdu: bbox, source: `catalog/ldraw-full/parts/${id}.dat` });
}
fs.writeFileSync(path.join(out, 'column-candidates.png'), canvas.toBuffer('image/png'));
fs.writeFileSync(path.join(out, 'column-candidates.json'), JSON.stringify(records, null, 2));
console.log(JSON.stringify({ candidates: ids, out }));
