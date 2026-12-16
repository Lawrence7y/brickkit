#!/usr/bin/env node
// Phase33 B：_additive_ 零件增量补录（可在干净 checkout 上复现/自检）。
//
// 输入（全部 tracked，绝不依赖 out/ 或 catalog/ldraw-full）：
//   catalog/phase33-inputs.json        ID 清单、基线 SHA-256、基线 stats
//   catalog/phase33-ingestion.json     紧凑逐 ID 证据（--check 用它核对真实磁盘）
//   catalog/ldraw/parts|p             官方/Tracker .dat 依赖闭包（已入库可再分发）
// 输出（仅本任务 Owned 范围）：
//   catalog/parts-ldraw.json           只新增件号；既有 4609 条记录逐字节不动；单行紧凑序列化
//   catalog/geom/<id>.bin.gz           单件真实几何 BKG1
//   catalog/geom/index.json            只新增清单条目；单行紧凑序列化
//   catalog/ldraw/manifest.json        来源、许可、SHA-256 与 URL
//   catalog/phase33-ingestion.json     确定性紧凑证据（含 records/ids/stats）
//   out/phase33-hy4/ingest/            人类可读 ledger 与提取中间件（可缺失；不是自检输入）
//
// 复现：node tools/phase33-ingest.mjs
// 零写入自检：node tools/phase33-ingest.mjs --check
//   --check 只用 tracked 元数据 + catalog/ldraw + catalog/geom 核对真实 catalog/def/hash/几何，
//   不需要 out/、catalog/ldraw-full、网络或临时文件，也不写任何仓库文件。
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { refCandidates, OFFICIAL_ALIASES } from '../src/ldraw/ldraw.js';
import { parseLine, createResolver, buildPart } from '../src/ldraw/loader.mjs';
import { decodeGeomAsset } from '../src/viewer/geom-assets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (rel) => path.join(ROOT, rel);
const CHECK = process.argv.includes('--check');
const readJson = (rel) => JSON.parse(fs.readFileSync(P(rel), 'utf8'));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const writeIfChanged = (rel, text) => {
  const file = P(rel);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return false;
  if (CHECK) throw new Error(`--check: ${rel} 与当前状态不一致（--check 不写文件）`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
};
const writeBufIfChanged = (rel, buf) => {
  const file = P(rel);
  if (fs.existsSync(file) && sha(fs.readFileSync(file)) === sha(buf)) return false;
  if (CHECK) throw new Error(`--check: ${rel} 二进制不一致`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return true;
};
const normRef = (raw) => String(raw).trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '');
const MIRROR = P('catalog/ldraw');
const OVERLAY = P('out/phase33-hy4/sources');
// 正常重跑优先用已入库的 redistributable closure；仅当 A worker 的 overlay 真的存在时把它作为补充根。
// --check 绝不使用 overlay / ldraw-full / out。
const SOURCE_ROOTS = CHECK ? [MIRROR] : [MIRROR, ...(fs.existsSync(OVERLAY) ? [OVERLAY] : [])];

// 46490/69633 的官方 .dat 只是子件；完整总成独立建条，不能互相当作等价件。
const SUBPART_NOTES = {
  '46490': '官方 LDraw 名称仅指 Steering Wheel Bearing Body Back 子件；不是完整 46490c01 方向盘总成（另见 46490c01/46490c02）。',
  '69633': '官方 LDraw 名称仅指 Shock Absorber 18L Body 子件；不是完整 69633c01/67498-f1/f2 减震器总成。',
};

function findSource(ref, roots = SOURCE_ROOTS) {
  const rels = refCandidates(String(ref).toLowerCase());
  if (!rels.includes(normRef(ref))) rels.push(normRef(ref));
  for (const rel of rels) {
    if (rel.split('/').includes('..')) continue;
    for (const root of roots) {
      const f = path.join(root, rel);
      if (fs.existsSync(f) && fs.statSync(f).isFile()) return { rel, file: f };
    }
  }
  return null;
}
const targetPath = (rel) => {
  if (rel.split('/').includes('..')) throw new Error(`拒绝路径穿越：${rel}`);
  return path.join(MIRROR, rel);
};
const headerDesc = (text) => {
  const l = text.split(/\r?\n/).find((x) => /^0\s+\S/.test(x) && !/^0\s+(!|Name:|Author:|BFC|STEP|FILE|NOFILE)/i.test(x));
  return l ? l.replace(/^0\s+/, '').trim() : '';
};
const ldrawStatus = (text) => (/^0\s+!LDRAW_ORG\s+Unofficial_/im.test(text) ? 'unofficial-tracker' : 'official');
const licenseOf = (text) => {
  const m = text.match(/^0\s+!LICENSE\s+(.+)$/im);
  return m ? m[1].trim() : '';
};
const provenanceOf = (rel, text) => {
  const status = ldrawStatus(text);
  const unofficial = status !== 'official';
  return {
    ldrawStatus: status,
    license: licenseOf(text),
    source: unofficial ? 'LDraw.org Parts Tracker 非官方提交（社区审阅，非官方发布）' : 'LDraw.org 官方零件库',
    url: unofficial ? `https://library.ldraw.org/library/unofficial/${rel}` : `https://library.ldraw.org/library/official/${rel}`,
  };
};
const sourceString = (id, status, license, digest) => {
  const label = status === 'official' ? 'LDraw 官方零件库' : 'LDraw Parts Tracker 非官方提交';
  return `${label} 几何自动提取（Phase33 增量，parts/${id}.dat，sha256 ${digest}，文件许可：${license || '未声明'}）`;
};

function ensureClosure(mainId, manifest, addedFiles, warnings) {
  const queue = [normRef(`${OFFICIAL_ALIASES[mainId] || mainId}.dat`)];
  const seen = new Set();
  let main = null;
  while (queue.length) {
    const ref = queue.shift();
    if (seen.has(ref)) continue;
    seen.add(ref);
    const found = findSource(ref);
    if (!found) throw new Error(`本地依赖缺失：${mainId} → ${ref}`);
    const text = fs.readFileSync(found.file, 'utf8');
    const dest = targetPath(found.rel);
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(found.file, dest);
      addedFiles.push(found.rel);
    } else if (sha(fs.readFileSync(dest)) !== sha(text)) {
      if (found.rel === `parts/${mainId}.dat`) throw new Error(`主 .dat 内容冲突：${mainId}`);
      warnings.push(`依赖 ${found.rel} 已有不同版本，保留既有文件`);
    }
    if (!fs.existsSync(dest)) throw new Error(`无法读取依赖 ${found.rel}`);
    const localText = fs.readFileSync(dest, 'utf8');
    const prov = provenanceOf(found.rel, localText);
    const digest = sha(fs.readFileSync(dest));
    const bytes = fs.statSync(dest).size;
    if (!manifest.files[found.rel]) {
      manifest.files[found.rel] = { sha256: digest, bytes, url: prov.url, ldrawStatus: prov.ldrawStatus, license: prov.license, provenance: prov.source };
      addedFiles.push(found.rel);
    }
    if (/^parts\/[^/]+\.dat$/.test(found.rel) && !manifest.parts[mainId]) {
      const id = path.basename(found.rel, '.dat').toLowerCase();
      manifest.parts[id] = {
        officialId: id, file: found.rel, sha256: digest, bytes,
        desc: headerDesc(localText), name: '',
        ldrawStatus: prov.ldrawStatus, license: prov.license, provenance: prov.source,
      };
    }
    if (ref === normRef(`${OFFICIAL_ALIASES[mainId] || mainId}.dat`)) main = localText;
    for (const line of localText.split(/\r?\n/)) {
      const rec = parseLine(line);
      if (rec && rec.type === 1) queue.push(normRef(rec.file));
    }
  }
  if (!main) throw new Error(`${mainId}: 主 .dat 未解析`);
  return main;
}

function closureRefsLocal(id) {
  const out = new Set();
  const queue = [normRef(`${OFFICIAL_ALIASES[id] || id}.dat`)];
  const seen = new Set();
  while (queue.length) {
    const ref = queue.shift();
    if (seen.has(ref)) continue;
    seen.add(ref);
    const found = findSource(ref, [MIRROR]);
    if (!found) throw new Error(`${id}: catalog/ldraw 缺少依赖 ${ref}`);
    out.add(found.rel);
    for (const line of fs.readFileSync(found.file, 'utf8').split(/\r?\n/)) {
      const r = parseLine(line);
      if (r && r.type === 1) queue.push(normRef(r.file));
    }
  }
  return out;
}

function encodeGeom(built) {
  const groups = Object.entries(built.groups).filter(([, a]) => a && a.length).sort((a, b) => Number(a[0]) - Number(b[0]));
  const lines = Object.entries(built.lines).filter(([, a]) => a && a.length).sort((a, b) => Number(a[0]) - Number(b[0]));
  const all = [...groups.flatMap(([, a]) => a), ...lines.flatMap(([, a]) => a)];
  if (!all.length || all.some((v) => !Number.isFinite(v))) throw new Error('几何为空或含非有限坐标');
  const q = all.map((v) => Math.round(v));
  const useFloat = q.some((v) => v > 32767 || v < -32768);
  const version = useFloat ? 2 : 1;
  const scale = 1000;
  const coordBytes = useFloat ? 4 : 2;
  const coord = useFloat ? (v) => v : (v) => v / scale;
  const min = [0, 1, 2].map((i) => all.reduce((v, x, j) => (j % 3 === i ? Math.min(v, x) : v), Infinity));
  const max = [0, 1, 2].map((i) => all.reduce((v, x, j) => (j % 3 === i ? Math.max(v, x) : v), -Infinity));
  let size = 4 + 2 + 24 + 8;
  for (const [, a] of groups) size += 6 + a.length * coordBytes;
  for (const [, a] of lines) size += 6 + a.length * coordBytes;
  const buf = Buffer.alloc(size);
  buf.write('BKG1', 0, 'ascii'); buf.writeUInt16LE(version, 4);
  let off = 6;
  for (const v of [...min, ...max]) { buf.writeFloatLE(v, off); off += 4; }
  buf.writeUInt32LE(groups.length, off); off += 4;
  buf.writeUInt32LE(lines.length, off); off += 4;
  const put = (arr) => {
    for (const v of arr) {
      const cv = coord(v);
      if (useFloat) { buf.writeFloatLE(cv, off); off += 4; }
      else { buf.writeInt16LE(Math.round(cv * scale), off); off += 2; }
    }
  };
  for (const [color, arr] of groups) { buf.writeUInt16LE(Number(color), off); off += 2; buf.writeUInt32LE(arr.length / 3, off); off += 4; put(arr); }
  for (const [color, arr] of lines) { buf.writeUInt16LE(Number(color), off); off += 2; buf.writeUInt32LE(arr.length / 6, off); off += 4; put(arr); }
  if (off !== size) throw new Error(`几何字节数不符 ${off} != ${size}`);
  return { raw: buf, meta: {
    bytes: size, gzBytes: 0,
    tris: groups.reduce((n, [, a]) => n + a.length / 9, 0),
    verts: groups.reduce((n, [, a]) => n + a.length / 3, 0),
    bbox: [...min, ...max].map((v) => Math.round(v * 1e4) / 1e4),
    groups: groups.length, lines: lines.reduce((n, [, a]) => n + a.length / 6, 0),
    quant: useFloat ? 'float32' : 'int16',
  } };
}

function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const stripPhase = (v) => v ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('phase33'))) : {};

function verifyBaseline(inputs, ext, curated) {
  const ids = [...new Set([...Object.keys(ext).filter((id) => !ext[id]?.phase33), ...Object.keys(curated)])].sort();
  const h = crypto.createHash('sha256');
  for (const id of ids) {
    h.update(id); h.update('\n');
    h.update(canonical({ ...stripPhase(ext[id]), ...stripPhase(curated[id]) })); h.update('\n');
  }
  return { ids, hash: h.digest('hex') };
}

const MODE_KEYS = ['withTopStuds', 'noTopStuds', 'partialStuds', 'centerStuds', 'subGridClamped', 'needsManual', 'antiMeasured', 'antiAssumed', 'decomposed', 'interiorStuds', 'boxCoverageRejected', 'wheelRim', 'wheelTyre', 'minifig'];
function modeCountsOf(def) {
  const c = Object.fromEntries(MODE_KEYS.map((k) => [k, 0]));
  if (def.centerStuds?.length) c.centerStuds++;
  else if (Array.isArray(def.studCells) && def.studCells.length) c.partialStuds++;
  else if (def.studs > 0) c.withTopStuds++;
  else c.noTopStuds++;
  if (def.subGrid) c.subGridClamped++;
  if (def.needsManual) c.needsManual++;
  if (def.antistudSource === 'measured') c.antiMeasured++;
  if (def.antistudSource === 'assumed') c.antiAssumed++;
  if (def.boxesSource === 'ldraw-heightmap') c.decomposed++;
  if (Array.isArray(def.studCells)) c.interiorStuds += def.studCells.filter((s) => s.length > 2).length;
  if (/覆盖率仅/.test(def.needsManualBoxesReason || '')) c.boxCoverageRejected++;
  if (def.wheel?.role === 'rim') c.wheelRim++;
  if (def.wheel?.role === 'tyre') c.wheelTyre++;
  if (def.category === 'minifig') c.minifig++;
  return c;
}
function expectedStats(inputs, records) {
  const stats = JSON.parse(JSON.stringify(inputs.baselineStats));
  stats.kept = inputs.baselineStats.kept + Object.keys(records).length;
  for (const k of MODE_KEYS) stats.keptByMode[k] = (stats.keptByMode[k] || 0) + Object.values(records).reduce((n, r) => n + (r.modeCounts?.[k] || 0), 0);
  return stats;
}

const inputs = readJson('catalog/phase33-inputs.json');
const extFile = readJson('catalog/parts-ldraw.json');
const curated = readJson('catalog/parts.json').parts;
const baseline = verifyBaseline(inputs, extFile.parts, curated);
if (baseline.ids.length !== inputs.baseline.merged || baseline.hash !== inputs.baseline.canonicalSha256) {
  throw new Error('基线 4609 件记录已变更：拒绝在已被改写的目录上做增量补录');
}
const merged = new Set(baseline.ids);
const manifest = readJson('catalog/ldraw/manifest.json');
const geomIndex = readJson('catalog/geom/index.json');
const summaryPath = 'catalog/phase33-ingestion.json';
const summary = fs.existsSync(P(summaryPath)) ? readJson(summaryPath) : null;

// ─────────────────────────────────────────────────────────────
// --check：纯读，tracked-only。用紧凑 records 核对真实 catalog/def/geometry/closure/stats。
// ─────────────────────────────────────────────────────────────
if (CHECK) {
  if (!summary?.records) throw new Error('--check: 缺少 tracked 证据 catalog/phase33-ingestion.json.records');
  const records = summary.records;
  if (summary.baseline?.canonicalSha256 !== inputs.baseline.canonicalSha256) throw new Error('--check: 基线摘要不一致');
  if (summary.baselineStats?.kept !== inputs.baselineStats.kept) throw new Error('--check: 基线 stats 不一致');
  const includedIds = summary.includedIds;
  if (includedIds.length !== Object.keys(records).length || includedIds.some((id) => !records[id])) throw new Error('--check: includedIds 与 records 不一致');
  for (const id of includedIds) {
    const rec = records[id];
    const file = path.join(MIRROR, rec.sourceFile);
    if (!fs.existsSync(file)) throw new Error(`--check: 缺少 ${rec.sourceFile}`);
    const text = fs.readFileSync(file, 'utf8');
    if (sha(text) !== rec.sourceSha256) throw new Error(`--check: ${id} 源 .dat sha 不符`);
    if (ldrawStatus(text) !== rec.ldrawStatus || licenseOf(text) !== rec.license) throw new Error(`--check: ${id} 来源/许可不符`);
    const def = extFile.parts[id];
    if (!def?.phase33) throw new Error(`--check: ${id} 未进入合并目录`);
    if (canonical(def) !== rec.defSha256) throw new Error(`--check: ${id} 目录定义与 tracked 证据不符`);
    if (!def.source.includes(rec.license || '未声明') || !def.source.includes(rec.ldrawStatus === 'official' ? '官方零件库' : 'Parts Tracker')) {
      throw new Error(`--check: ${id} source 未如实标注官方/Tracker 与许可`);
    }
    const m = geomIndex.parts[id];
    if (!m || canonical(m) !== canonical(rec.geometry)) throw new Error(`--check: ${id} 几何清单与证据不符`);
    const gz = fs.readFileSync(P(`catalog/geom/${m.file}`));
    if (sha(gz) !== m.sha256 || gz.length !== m.gzBytes) throw new Error(`--check: ${id} 几何字节/哈希不符`);
    const raw = zlib.gunzipSync(gz);
    if (raw.length !== m.bytes) throw new Error(`--check: ${id} 解压字节不符`);
    const g = decodeGeomAsset(raw, { quantScale: geomIndex.quantScale });
    if (!g || g.triCount !== m.tris || g.vertCount !== m.verts || g.lineSegments !== m.lines) throw new Error(`--check: ${id} BKG1 解码不符`);
    const mf = manifest.files[rec.sourceFile];
    if (!mf || mf.sha256 !== rec.sourceSha256 || mf.ldrawStatus !== rec.ldrawStatus || mf.license !== rec.license) throw new Error(`--check: ${id} manifest 来源/许可不符`);
    if (!manifest.parts[id]) throw new Error(`--check: ${id} manifest.parts 缺失`);
    for (const rel of closureRefsLocal(id)) {
      if (!manifest.files[rel]) throw new Error(`--check: ${id} 依赖 ${rel} 未登记`);
    }
  }
  const stats = expectedStats(inputs, records);
  if (canonical(extFile.stats) !== canonical(stats)) throw new Error('--check: stats 非最新（kept/keptByMode）');
  const statusById = new Map((summary.ids || []).map((r) => [r.id, r.status]));
  if (statusById.size !== inputs.ids.length || inputs.ids.some((e) => !statusById.has(e.id))) throw new Error('--check: 逐 ID ledger 不完整');
  for (const id of includedIds) if (statusById.get(id) !== 'included') throw new Error(`--check: ${id} ledger 状态不符`);
  for (const e of inputs.ids) {
    if (e.decision !== 'include' && statusById.get(e.id) !== 'skipped-review') throw new Error(`--check: ${e.id} review 状态不符`);
    if (e.canonicalIds && statusById.get(e.id) !== 'mapped-to-canonical-present') throw new Error(`--check: ${e.id} 规范件映射状态不符`);
  }
  console.log(JSON.stringify({ check: true, totals: summary.totals, filesChecked: includedIds.length, warnings: summary.warnings || [] }, null, 2));
  process.exit(0);
}

// ─────────────────────────────────────────────────────────────
// 正常增量：只写 Owned 范围；out/ 不存在时自动创建，但不是自检输入。
// ─────────────────────────────────────────────────────────────
const ledger = [];
const warnings = [];
const addedFiles = [...(manifest.phase33?.addedFiles || [])];
const available = new Map();
for (const entry of inputs.ids) {
  const id = entry.id;
  const rec = { id, sources: entry.sources, decision: entry.decision, rebrickableNames: entry.rebrickableNames || [], ldrawTitles: entry.ldrawTitles || [] };
  if (entry.decision !== 'include') { rec.status = 'skipped-review'; rec.reason = entry.reason; ledger.push(rec); continue; }
  if (merged.has(id)) {
    if (extFile.parts[id]?.phase33) {
      rec.status = 'included';
      const d = extFile.parts[id];
      Object.assign(rec, { name: d.name, category: d.category, kind: d.kind, size: d.size, h: d.h, studs: d.studs, ldrawOrigin: d.ldrawOrigin, geometry: geomIndex.parts[id] });
    } else { rec.status = 'skipped-already-present'; rec.reason = '已在合并目录（保留既有定义，不改写）'; }
    ledger.push(rec); continue;
  }
  const src = findSource(`${id}.dat`);
  if (!src) {
    if (Array.isArray(entry.canonicalIds) && entry.canonicalIds.length) {
      const present = entry.canonicalIds.filter((cid) => merged.has(cid) && geomIndex.parts[cid]);
      rec.status = present.length === entry.canonicalIds.length ? 'mapped-to-canonical-present' : 'mapped-to-canonical-incomplete';
      rec.canonicalIds = entry.canonicalIds;
      rec.sourceNote = entry.sourceNote || '';
      rec.reason = `审计 ID 无同名 .dat；官方 LDraw 规范件号 ${entry.canonicalIds.join(', ')} ${present.length === entry.canonicalIds.length ? '已在合并目录且有几何资产，不重复建条' : '尚未全部进入合并目录/几何索引'}。D worker 负责搜索映射。`;
    } else {
      rec.status = 'unresolved-no-source';
      rec.reason = '本地 catalog/ldraw 与可选 out/phase33-hy4/sources overlay 均无精确 .dat；不按近似猜测';
    }
    ledger.push(rec); continue;
  }
  rec.status = 'candidate'; rec.sourceFile = 'parts/' + path.basename(src.file); rec.sourceSha256 = sha(fs.readFileSync(src.file));
  available.set(id, rec); ledger.push(rec);
}

for (const [id] of available) {
  try { available.get(id).closureDesc = headerDesc(ensureClosure(id, manifest, addedFiles, warnings)); }
  catch (e) { available.get(id).status = 'unresolved-source-closure'; available.get(id).reason = String(e.message || e); }
}
const extractable = [...available.entries()].filter(([, r]) => r.status === 'candidate').map(([id]) => id);

// normal-only 提取中间件（允许写 out/；干净 checkout 下会自动创建）
if (extractable.length) {
  const ingestDir = P('out/phase33-hy4/ingest');
  fs.mkdirSync(ingestDir, { recursive: true });
  writeIfChanged('out/phase33-hy4/ingest/extract-inputs.json', JSON.stringify(extractable, null, 2) + '\n');
  const roots = ['catalog/ldraw', ...(fs.existsSync(OVERLAY) ? ['out/phase33-hy4/sources'] : [])];
  execFileSync(process.execPath, ['tools/gen-parts-catalog.mjs',
    '--dir', roots[0], '--roots', roots.join(','),
    '--allow-ids', 'out/phase33-hy4/ingest/extract-inputs.json',
    '--only-ids', 'out/phase33-hy4/ingest/extract-inputs.json',
    '-o', 'out/phase33-hy4/ingest/extracted.json'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
}
const extractedFile = P('out/phase33-hy4/ingest/extracted.json');
const extracted = fs.existsSync(extractedFile) ? JSON.parse(fs.readFileSync(extractedFile, 'utf8')) : { parts: {} };
const resolve = createResolver(SOURCE_ROOTS);
const addedIds = [];

for (const [id, rec] of available) {
  if (rec.status !== 'candidate') continue;
  const def = extracted.parts?.[id];
  if (!def) { rec.status = 'unresolved-extraction-filtered'; rec.reason = '官方 .dat 存在但自动提取守门未产出定义（不猜测、不伪造）'; continue; }
  if (!Array.isArray(def.size) || def.size.length !== 2 || def.size.some((v) => !Number.isFinite(v) || v < 1)
    || !Number.isFinite(def.h) || def.h < 1 || !Number.isFinite(def.studs)) {
    rec.status = 'unresolved-invalid-definition'; rec.reason = '自动提取结果未通过尺寸/凸点有限性守门'; continue;
  }
  if (def.needsManual) { rec.status = 'unresolved-needs-manual'; rec.reason = '官方几何外挑无法自动判定（needsManual），不猜接口'; continue; }
  let built, asset;
  try {
    built = buildPart({ partId: id, def, resolve, color: 16 });
    if (!built) throw new Error('官方 .dat 构建几何失败');
    asset = encodeGeom(built);
    const g = decodeGeomAsset(asset.raw, { quantScale: geomIndex.quantScale || 1000 });
    if (!g || g.triCount !== asset.meta.tris || g.vertCount !== asset.meta.verts) throw new Error('BKG1 往返解码校验失败');
  } catch (e) { rec.status = 'unresolved-geometry'; rec.reason = String(e.message || e); continue; }
  const gz = zlib.gzipSync(asset.raw, { level: 9, mtime: 0 });
  asset.meta.gzBytes = gz.length; asset.meta.sha256 = sha(gz);
  writeBufIfChanged(`catalog/geom/${id}.bin.gz`, gz);
  geomIndex.parts[id] = { file: `${id}.bin.gz`, ...asset.meta };
  const local = path.join(MIRROR, 'parts', `${id}.dat`);
  const text = fs.readFileSync(local, 'utf8');
  const status = ldrawStatus(text), license = licenseOf(text), digest = sha(text);
  const addDef = { ...def, source: sourceString(id, status, license, digest), phase33: true, ldrawStatus: status, license, sourceFile: `parts/${id}.dat`, sourceSha256: digest };
  if (SUBPART_NOTES[id]) { addDef.phase33Role = 'subpart'; addDef.phase33AssemblyNote = SUBPART_NOTES[id]; }
  if (!extFile.parts[id]) { extFile.parts[id] = addDef; addedIds.push(id); }
  Object.assign(rec, { name: def.name, category: def.category, kind: def.kind, size: def.size, h: def.h, studs: def.studs, ldrawOrigin: def.ldrawOrigin, geometry: geomIndex.parts[id] });
  rec.status = 'included';
}

const byStatus = {};
for (const r of ledger) byStatus[r.status] = (byStatus[r.status] || 0) + 1;
const allIncludedIds = ledger.filter((r) => r.status === 'included').map((r) => r.id)
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

// 统一来源口径（含既有 phase33 记录的旧 source 纠正）+ 子件标注
const records = {};
for (const id of allIncludedIds) {
  const d = extFile.parts[id];
  const rel = `parts/${id}.dat`;
  const text = fs.readFileSync(path.join(MIRROR, rel), 'utf8');
  const prov = provenanceOf(rel, text), digest = sha(text), license = licenseOf(text);
  d.source = sourceString(id, prov.ldrawStatus, license, digest);
  d.ldrawStatus = prov.ldrawStatus; d.license = license; d.sourceFile = rel; d.sourceSha256 = digest;
  if (SUBPART_NOTES[id]) { d.phase33Role = 'subpart'; d.phase33AssemblyNote = SUBPART_NOTES[id]; }
  const mf = manifest.files[rel];
  if (mf) { mf.url = prov.url; mf.ldrawStatus = prov.ldrawStatus; mf.license = license; mf.provenance = prov.source; mf.sha256 = digest; mf.bytes = fs.statSync(path.join(MIRROR, rel)).size; }
  if (manifest.parts[id]) { manifest.parts[id].ldrawStatus = prov.ldrawStatus; manifest.parts[id].license = license; manifest.parts[id].sha256 = digest; }
  records[id] = {
    sourceFile: rel, sourceSha256: digest, ldrawStatus: prov.ldrawStatus, license,
    name: d.name, category: d.category, kind: d.kind, size: d.size, h: d.h, studs: d.studs, ldrawOrigin: d.ldrawOrigin,
    defSha256: canonical(d), geometry: geomIndex.parts[id], modeCounts: modeCountsOf(d),
    ...(SUBPART_NOTES[id] ? { phase33Role: 'subpart' } : {}),
  };
}
for (const rel of new Set([...addedFiles, ...allIncludedIds.flatMap((id) => [...closureRefsLocal(id)])])) {
  const entry = manifest.files[rel], file = targetPath(rel);
  if (!entry || !fs.existsSync(file)) continue;
  const prov = provenanceOf(rel, fs.readFileSync(file, 'utf8'));
  entry.url = prov.url; entry.ldrawStatus = prov.ldrawStatus; entry.license = prov.license; entry.provenance = prov.source;
  entry.sha256 = sha(fs.readFileSync(file)); entry.bytes = fs.statSync(file).size;
}

const stats = expectedStats(inputs, records);
extFile.stats = stats;
extFile.phase33 = {
  format: 'brickkit-phase33-catalog', includedIds: allIncludedIds,
  source: 'catalog/phase33-inputs.json + catalog/ldraw 可再分发 .dat 闭包（增量提取，既有记录未改写）',
  note: '每条记录仍带官方/Tracker 来源、许可与哈希；本块只记录增量 ID，不是运行时依赖。',
};
manifest.phase33 = {
  format: 'brickkit-phase33-closure',
  source: 'LDraw 官方发布库 + LDraw Parts Tracker 非官方提交（逐文件见 ldrawStatus/license/provenance）',
  license: manifest.license, licenseUrl: manifest.licenseUrl,
  includedIds: allIncludedIds, addedFiles: [...new Set(addedFiles)].sort(),
  note: 'Phase33 仅追加 .dat 与依赖；不把 Tracker 文件标成官方；既有登记文件不改内容。',
};
const compactLedger = ledger.map((r) => ({
  id: r.id, status: r.status,
  ...(r.reason ? { reason: r.reason } : {}),
  ...(r.canonicalIds ? { canonicalIds: r.canonicalIds } : {}),
  ...(r.sources ? { sources: r.sources } : {}),
  ...(r.status === 'included' ? { name: r.name, category: r.category, size: r.size, h: r.h, sourceFile: `parts/${r.id}.dat`, ldrawStatus: records[r.id]?.ldrawStatus } : {}),
}));
const out = {
  format: 'brickkit-phase33-ingestion', version: 2,
  note: 'tracked 紧凑证据：records 为逐件定义/来源/几何哈希，ids 为逐 ID 状态。--check 只用本文件与 catalog/ 下 tracked 文件验证真实磁盘；重跑 node tools/phase33-ingest.mjs。',
  totals: { inputs: ledger.length, ...byStatus, includedNow: allIncludedIds.length, mergedAfter: new Set([...Object.keys(extFile.parts), ...Object.keys(curated)]).size },
  baseline: inputs.baseline, baselineStats: inputs.baselineStats,
  stats, includedIds: allIncludedIds, records, ids: compactLedger, warnings,
};
writeIfChanged('catalog/ldraw/manifest.json', JSON.stringify(manifest, null, 2) + '\n');
writeIfChanged('catalog/parts-ldraw.json', JSON.stringify(extFile) + '\n');
writeIfChanged('catalog/geom/index.json', JSON.stringify(geomIndex) + '\n');
writeIfChanged(summaryPath, JSON.stringify(out, null, 2) + '\n');
writeIfChanged('out/phase33-hy4/ingest/ledger.json', JSON.stringify({ format: 'brickkit-phase33-ledger', totals: out.totals, ids: ledger }, null, 2) + '\n');
console.log(JSON.stringify({ check: false, totals: out.totals, includedIds: allIncludedIds, warnings }, null, 2));
