
import fs from 'node:fs';
import { mergeCatalogParts, partConnectors } from '../src/core/core.js';
import { OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json','utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json','utf8')).parts;
const parts = mergeCatalogParts(ext, curated, {});
const ids = Object.keys(parts).sort();
const official = (id) => OFFICIAL_ALIASES[String(id)] || String(id);

const conn = {}, kept = [], dropped = [];
for (const id of ids) {
  const probe = { id: '_p', part: id, at: [0,0,0], rot: 0, up: '+y', snot: 0 };
  let n = 0;
  try { const c = partConnectors(probe, parts[id]) || {}; n = (c.studs?.length||0)+(c.receptors?.length||0); } catch {}
  conn[id] = n;
}
// 别名去重：同一 official 文件只保留一条，优先精选，其次编号短者
const byOfficial = new Map();
for (const id of ids) { const o = official(id); if (!byOfficial.has(o)) byOfficial.set(o, []); byOfficial.get(o).push(id); }
const aliasKeep = new Map();
for (const [o, list] of byOfficial) {
  if (list.length < 2) continue;
  // 精选件一律保留；只在「同一 official 且都是扩充件」时去重，优先编号短者
  const curatedOnes = list.filter((x) => curated[x]);
  if (curatedOnes.length) { for (const c of curatedOnes) aliasKeep.set(o + '#' + c, c); continue; }
  const sorted = list.slice().sort((a,b) => a.length-b.length || (a<b?-1:1));
  aliasKeep.set(o + '#ext', sorted[0]);
}
for (const id of ids) {
  const o = official(id);
  const keepId = curated[id] ? id : (aliasKeep.get(o + '#ext') || id);
  if (keepId !== id) { dropped.push({ id, reason: 'alias-duplicate', of: keepId, zh: parts[id].zh || parts[id].name }); continue; }
  if (!conn[id]) { dropped.push({ id, reason: 'no-connector', zh: parts[id].zh || parts[id].name, kind: parts[id].kind }); continue; }
  kept.push(id);
}
const out = {
  format: 'brickkit-editable-parts', version: 1, generatedAt: new Date().toISOString(),
  rule: '可添加到编辑页面 = 有连接器(studs+receptors>0) 且 非别名重复；全部保留件均有官方 .dat 可真实化',
  counts: {
    catalog: ids.length, kept: kept.length, dropped: dropped.length,
    keptCurated: kept.filter(id => curated[id]).length, keptExt: kept.filter(id => !curated[id]).length,
    dropNoConnector: dropped.filter(d => d.reason === 'no-connector').length,
    dropAlias: dropped.filter(d => d.reason === 'alias-duplicate').length,
    droppedConnectors: dropped.reduce((a,d)=>a+(conn[d.id]||0),0),
  },
  kept, dropped,
};
fs.mkdirSync('catalog', { recursive: true });
fs.writeFileSync('catalog/editable-parts.json', JSON.stringify(out, null, 1));
// 体积预估：沿用 ndjson 实测每件字节 × gz 比 0.121
const meas = JSON.parse(fs.readFileSync('out/part-geom-scan/ext-bake-measure.json','utf8'));
const sizeOf = new Map(meas.parts.map(([id, tris, bytes]) => [id, { tris, bytes }]));
let keptBytes = 0, keptTris = 0, droppedBytes = 0;
for (const id of kept) { const s = sizeOf.get(id); if (s) { keptBytes += s.bytes; keptTris += s.tris; } }
for (const d of dropped) { const s = sizeOf.get(d.id); if (s) droppedBytes += s.bytes; }
console.log(JSON.stringify({
  counts: out.counts,
  keptJsonMB: +(keptBytes/1048576).toFixed(1),
  keptGzMBEst: +(keptBytes/1048576*0.121).toFixed(1),
  keptTris: keptTris,
  droppedJsonMB: +(droppedBytes/1048576).toFixed(1),
  dropSamples: dropped.slice(0, 8),
}, null, 1));
