// 检查一对零件的实际几何关系：包围盒、连接器坐标、是否真的扣合。
// 用法：node tools/inspect-pair.mjs <model.brick.json> <idA> <idB>
import fs from 'node:fs';
import { mergeCatalogParts, partBoxes, partConnectors, partsConnected } from '../src/core/core.js';

const [file, idA, idB] = process.argv.slice(2);
if (!file || !idA || !idB) { console.error('用法：node tools/inspect-pair.mjs <model.brick.json> <idA> <idB>'); process.exit(2); }
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
  colors: read('catalog/colors.json').colors,
};
const model = read(file);
const get = (id) => model.parts.find((p) => p.id === id);
const A = get(idA), B = get(idB);
if (!A || !B) { console.error(`找不到零件 ${!A ? idA : idB}`); process.exit(2); }
const dA = catalog.parts[A.part], dB = catalog.parts[B.part];
const show = (p, d) => {
  const boxes = partBoxes(p, d);
  const c = partConnectors(p, d);
  console.log(`\n${p.id}  ${p.part}  color=${p.color}  at=[${p.at}]  up=${p.up || '+y'}  rot=${p.rot ?? 0}  snot=${p.snot ?? 0}`);
  console.log('  boxes  :', boxes.map((b) => `x${b.x0}..${b.x1} y${b.y0}..${b.y1} z${b.z0}..${b.z1}`).join(' | '));
  console.log('  studs  :', c.studs.slice(0, 8).map((s) => `#${s.index} ${s.kind} ${s.dir} [${s.pos.map((v) => +v.toFixed(2))}]`).join(' '));
  console.log('  recept :', c.receptors.slice(0, 8).map((s) => `#${s.index} ${s.kind} ${s.dir} [${s.pos.map((v) => +v.toFixed(2))}]`).join(' '));
};
show(A, dA);
show(B, dB);
console.log(`\npartsConnected(${idA}, ${idB}) = ${partsConnected(A, dA, B, dB)}`);
console.log(`partsConnected(${idB}, ${idA}) = ${partsConnected(B, dB, A, dA)}`);
// 竖向间距
const ba = partBoxes(A, dA), bb = partBoxes(B, dB);
const yA = [Math.min(...ba.map((b) => b.y0)), Math.max(...ba.map((b) => b.y1))];
const yB = [Math.min(...bb.map((b) => b.y0)), Math.max(...bb.map((b) => b.y1))];
console.log(`\n竖向：${idA} y ${yA[0]}..${yA[1]}，${idB} y ${yB[0]}..${yB[1]} → 间隙 ${(Math.max(yA[0], yB[0]) - Math.min(yA[1], yB[1])).toFixed(2)}`);
