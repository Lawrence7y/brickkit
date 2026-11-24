// 空闲凸点扫描：列出模型里**没有被任何子件占用**的凸点，按高度分组。
// 补件时先用它找可用接口，避免"看着有空位其实凸点已被占、或方向不对"。
// 用法：node tools/free-studs.mjs <model.brick.json> [--y 18:24] [--dir +y] [--limit 40]
import fs from 'node:fs';
import { mergeCatalogParts, partBoxes, partConnectors, partsCollide } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const file = args.find((a) => a.endsWith('.brick.json'));
if (!file) { console.error('用法：node tools/free-studs.mjs <model.brick.json> [--y 18:24] [--dir +y] [--limit 40]'); process.exit(2); }
const yRange = String(flag('y', '-999:999')).split(':').map(Number);
const wantDir = flag('dir', null);
const limit = Number(flag('limit', 40));
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(file);
const dOf = (p) => catalog.parts[p.part];
const conn = new Map();
for (const p of model.parts) if (dOf(p)) conn.set(p.id, partConnectors(p, dOf(p)));

// 一个凸点"被占用" = 存在另一个零件的任一受体落在它附近（0.2 格内且同向反向）
const used = new Set();
for (const p of model.parts) {
  const c = conn.get(p.id);
  if (!c) continue;
  for (const r of c.receptors) {
    for (const [qid, qc] of conn) {
      if (qid === p.id) continue;
      for (const s of qc.studs) {
        const d = Math.hypot(s.pos[0] - r.pos[0], s.pos[1] - r.pos[1], s.pos[2] - r.pos[2]);
        if (d < 0.2 && s.dir === negate(r.dir)) used.add(`${qid}#${s.index}`);
      }
    }
  }
}
function negate(dir) { return dir ? dir.replace('+', '\u0000').replace('-', '+').replace('\u0000', '-') : dir; }

const rows = [];
for (const p of model.parts) {
  const c = conn.get(p.id);
  if (!c) continue;
  const boxes = partBoxes(p, dOf(p));
  const occupied = model.parts.filter((o) => o.id !== p.id && partsCollide(p, dOf(p), boxes, o, dOf(o), partBoxes(o, dOf(o)))).map((o) => o.id);
  for (const s of c.studs) {
    if (s.kind !== 'top') continue;   // 只看朝上的凸点：侧装要另配 SNOT 砖，单独判断
    if (used.has(`${p.id}#${s.index}`)) continue;
    const y = s.pos[1];
    if (y < yRange[0] || y > yRange[1]) continue;
    if (wantDir && s.dir !== wantDir) continue;
    rows.push({ part: p.id, idx: s.index, partNo: p.part, color: p.color, dir: s.dir, pos: s.pos.map((v) => +v.toFixed(2)), module: p.module, colliding: occupied });
  }
}
rows.sort((a, b) => b.pos[1] - a.pos[1] || a.pos[0] - b.pos[0]);
console.log(JSON.stringify({ ok: true, total: rows.length, freeStuds: rows.slice(0, limit) }, null, 2));
