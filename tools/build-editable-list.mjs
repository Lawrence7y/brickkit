// Rebuild the editor's authoritative addable-parts list from tracked catalog data.
// Reproduce: node tools/build-editable-list.mjs
//
// Contract:
//   - kept = connectors(studs+receptors) > 0 and not an alias duplicate;
//   - every kept part must have a real geometry asset: catalog/geom/index.json entry,
//     matching .bin.gz bytes/SHA-256/decompressed bytes, and verification.json ok:true;
//   - source labels (official vs Parts Tracker) come from per-part records, never a blanket claim;
//   - a rerun with unchanged inputs is a byte-for-byte no-op, including generatedAt.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { mergeCatalogParts, partConnectors } from '../src/core/core.js';
import { OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';

const readJSON = (rel) => JSON.parse(fs.readFileSync(rel, 'utf8'));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const MiB = (bytes) => +(bytes / 1048576).toFixed(1);
const canonical = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

const curated = readJSON('catalog/parts.json').parts;
const ext = readJSON('catalog/parts-ldraw.json').parts;
const parts = mergeCatalogParts(ext, curated, {});
const ids = Object.keys(parts).sort();
const geomDoc = readJSON('catalog/geom/index.json');
const geomIndex = geomDoc.parts;
const verification = readJSON('catalog/ldraw/verification.json');
const verified = new Map(verification.results.map((row) => [String(row.id), row]));

// Alias identity is an ID mapping only. It decides dedupe, not physical equivalence.
const aliasKeyOf = (id) => OFFICIAL_ALIASES[String(id)] || String(id);

/**
 * Connector counts are computed with the same canonical probe as the engine tests.
 * Do not swallow errors here: a malformed definition must fail the rebuild rather
 * than silently become "no connector".
 */
const conn = {};
for (const id of ids) {
  const probe = { id: '_p', part: id, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  const c = partConnectors(probe, parts[id]);
  conn[id] = (c?.studs?.length || 0) + (c?.receptors?.length || 0);
}

// Alias dedupe: one entry per alias target; curated wins, otherwise the shorter ID wins.
const byAlias = new Map();
for (const id of ids) {
  const key = aliasKeyOf(id);
  if (!byAlias.has(key)) byAlias.set(key, []);
  byAlias.get(key).push(id);
}
const aliasKeep = new Map();
for (const [key, list] of byAlias) {
  if (list.length < 2) continue;
  const curatedOnes = list.filter((id) => curated[id]);
  if (curatedOnes.length) {
    for (const id of curatedOnes) aliasKeep.set(`${key}#${id}`, id);
    continue;
  }
  const shortest = list.slice().sort((a, b) => a.length - b.length || (a < b ? -1 : 1))[0];
  aliasKeep.set(`${key}#ext`, shortest);
}

const kept = [], dropped = [];
for (const id of ids) {
  const key = aliasKeyOf(id);
  const keepId = curated[id] ? id : (aliasKeep.get(`${key}#ext`) || id);
  if (keepId !== id) {
    dropped.push({ id, reason: 'alias-duplicate', of: keepId, zh: parts[id].zh || parts[id].name });
    continue;
  }
  if (!conn[id]) {
    dropped.push({ id, reason: 'no-connector', zh: parts[id].zh || parts[id].name, kind: parts[id].kind });
    continue;
  }
  kept.push(id);
}

/** Real geometry gate: index entry + disk bytes + digest + decompression + verification row. */
function geometryOf(id) {
  const entry = geomIndex[id];
  if (!entry) throw new Error(`${id}: catalog/geom/index.json 缺少几何条目`);
  if (!Number.isFinite(entry.bytes) || entry.bytes <= 0
    || !Number.isFinite(entry.gzBytes) || entry.gzBytes <= 0 || !entry.sha256) {
    throw new Error(`${id}: 几何条目的 bytes/gzBytes/sha256 不完整`);
  }
  const file = path.join('catalog/geom', entry.file || `${id}.bin.gz`);
  const compressed = fs.readFileSync(file); // missing file throws, never a silent fallback
  if (compressed.length !== entry.gzBytes) throw new Error(`${id}: ${file} gzBytes ${compressed.length} != index ${entry.gzBytes}`);
  if (sha256(compressed) !== entry.sha256) throw new Error(`${id}: ${file} SHA-256 与索引不符`);
  if (zlib.gunzipSync(compressed).length !== entry.bytes) throw new Error(`${id}: ${file} 解压字节数与索引不符`);
  const verificationRow = verified.get(id);
  if (!verificationRow || verificationRow.ok !== true) throw new Error(`${id}: verification.json 没有 ok:true 记录`);
  return entry;
}

let keptBytes = 0, keptGzBytes = 0, keptTris = 0, droppedBytes = 0, droppedGzBytes = 0;
for (const id of kept) {
  const entry = geometryOf(id);
  keptBytes += entry.bytes;
  keptGzBytes += entry.gzBytes;
  keptTris += Number(entry.tris) || 0;
}
for (const item of dropped) {
  const entry = geomIndex[item.id];
  if (!entry) continue; // dropped parts are not a geometry gate; never invent bytes
  droppedBytes += entry.bytes || 0;
  droppedGzBytes += entry.gzBytes || 0;
}

const payload = {
  format: 'brickkit-editable-parts',
  version: 1,
  rule: '可添加到编辑页面 = 有连接器(studs+receptors>0) 且 非别名重复；全部保留件均有真实几何资产（catalog/geom/index.json 与磁盘 .bin.gz 的字节数/SHA-256/解压字节数核对），官方或 Parts Tracker 以逐件来源标注为准',
  counts: {
    catalog: ids.length,
    kept: kept.length,
    dropped: dropped.length,
    keptCurated: kept.filter((id) => curated[id]).length,
    keptExt: kept.filter((id) => !curated[id]).length,
    dropNoConnector: dropped.filter((d) => d.reason === 'no-connector').length,
    dropAlias: dropped.filter((d) => d.reason === 'alias-duplicate').length,
    droppedConnectors: dropped.reduce((sum, d) => sum + (conn[d.id] || 0), 0),
  },
  geometry: {
    source: 'catalog/geom/index.json',
    verification: 'catalog/ldraw/verification.json',
    checked: kept.length,
    verifiedOk: kept.length,
    trackerLabeled: kept.filter((id) => parts[id].ldrawStatus === 'unofficial-tracker').length,
    keptBytes,
    keptGzBytes,
    keptTris,
    droppedBytes,
    droppedGzBytes,
  },
  kept,
  dropped,
};

const outFile = 'catalog/editable-parts.json';
const previous = fs.existsSync(outFile) ? readJSON(outFile) : null;
const unchanged = previous && canonical({ ...previous, generatedAt: null }) === canonical({ ...payload, generatedAt: null });
const generatedAt = unchanged ? previous.generatedAt : new Date().toISOString();
const out = { format: payload.format, version: payload.version, generatedAt, ...payload };

fs.mkdirSync(path.dirname(outFile), { recursive: true });
if (!unchanged) fs.writeFileSync(outFile, JSON.stringify(out, null, 1));

console.log(JSON.stringify({
  changed: !unchanged,
  generatedAt,
  counts: out.counts,
  geometry: {
    checked: out.geometry.checked,
    verifiedOk: out.geometry.verifiedOk,
    trackerLabeled: out.geometry.trackerLabeled,
    keptMB: MiB(keptBytes),
    keptGzMB: MiB(keptGzBytes),
    keptTris,
    droppedGzMB: MiB(droppedGzBytes),
  },
  dropSamples: dropped.slice(0, 8),
}, null, 1));
