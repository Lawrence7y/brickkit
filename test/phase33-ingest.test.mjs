// Phase33 B：离线回归（干净 checkout 可用；绝不读 out/ 或 catalog/ldraw-full）。
// 证据源：catalog/phase33-inputs.json + catalog/phase33-ingestion.json（tracked 紧凑 records/ids）
// 守护点：原有 4609 件未改写；新件进入 loadRepoCatalog/Builder；连接器与几何真实；
// 官方/Tracker 来源与许可如实；closure 可在 catalog/ldraw 离线解析；--check 零写入且可独立运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRepoCatalog } from '../src/core/builder/catalog-source.js';
import { createBuilder } from '../src/core/builder.js';
import { partBoxes, partConnectors } from '../src/core/core.js';
import { decodeGeomAsset } from '../src/viewer/geom-assets.js';
import { refCandidates } from '../src/ldraw/ldraw.js';
import { parseLine } from '../src/ldraw/loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (rel) => path.join(ROOT, rel);
const readJson = (rel) => JSON.parse(fs.readFileSync(P(rel), 'utf8'));
const inputs = readJson('catalog/phase33-inputs.json');
const summary = readJson('catalog/phase33-ingestion.json');
const records = summary.records;
const idsLedger = summary.ids;
const geomIndex = readJson('catalog/geom/index.json');
const manifest = readJson('catalog/ldraw/manifest.json');
const extFile = readJson('catalog/parts-ldraw.json');
const ext = extFile.parts;
const curated = readJson('catalog/parts.json').parts;
const cat = loadRepoCatalog();
const canonical = (v) => {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
};
const stripPhase = (v) => v ? Object.fromEntries(Object.entries(v).filter(([k]) => !k.startsWith('phase33'))) : {};
const probe = (id) => ({ id: 'p1', part: id, at: [0, 0, 0], rot: 0, up: '+y' });
const datText = (id) => fs.readFileSync(P(`catalog/ldraw/parts/${id}.dat`), 'utf8');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

test('证据与基线：只依赖 tracked 文件，既有 4609 件逐条未改写', () => {
  assert.ok(summary.records && summary.ids, 'tracked 证据必须包含 records/ids');
  assert.equal(summary.includedIds.length, Object.keys(records).length);
  assert.equal(idsLedger.length, inputs.ids.length);
  assert.equal(summary.baseline.canonicalSha256, inputs.baseline.canonicalSha256);
  assert.equal(summary.baselineStats.kept, inputs.baselineStats.kept);
  const baseIds = [...new Set([...Object.keys(ext).filter((id) => !ext[id]?.phase33), ...Object.keys(curated)])].sort();
  assert.equal(baseIds.length, inputs.baseline.merged);
  const h = crypto.createHash('sha256');
  for (const id of baseIds) {
    h.update(id); h.update('\n');
    h.update(canonical({ ...stripPhase(ext[id]), ...stripPhase(curated[id]) })); h.update('\n');
  }
  assert.equal(h.digest('hex'), inputs.baseline.canonicalSha256);
  assert.equal(summary.totals.mergedAfter, Object.keys(cat.parts).length);
  assert.equal(extFile.stats.kept, Object.keys(ext).length);
  assert.deepEqual(extFile.stats.keptByMode, summary.stats.keptByMode);
});

test('输入清单覆盖两类报告与指定 ID；review / 2682 语义冲突不收录', () => {
  const ids = new Set(inputs.ids.map((e) => e.id));
  for (const id of ['30031', '98397', '4079', '4079b', '30166', '5414', '5415', '4368', '4369',
    '7101', '5741', '5742', '69633', '46490', '15500', '24504', '30340', '3838', '61409',
    '87747', '3829c01', '37775', '46490c01', '46490c02', '69633c01', '2682a',
    '40918', '43903', '77834', '80280', '80281', '100729']) assert.ok(ids.has(id), `输入清单必须包含 ${id}`);
  const status = (id) => idsLedger.find((r) => r.id === id)?.status;
  const bad2682 = idsLedger.find((r) => r.id === '2682');
  assert.equal(bad2682.status, 'skipped-review');
  assert.match(bad2682.reason, /语义不符|Monorail/);
  assert.ok(cat.parts['2682a'], 'Plant Serrated Leaf 2682a 应仍是既有目录记录');
  for (const id of ['4498', '15391', '15392', '21459']) assert.equal(status(id), 'skipped-review');
  for (const [id, other] of [['46490', '46490c01'], ['69633', '69633c01']]) {
    const d = cat.parts[id];
    assert.equal(d.phase33Role, 'subpart');
    assert.ok(d.phase33AssemblyNote && d.phase33AssemblyNote.includes(other));
  }
});

test('无同名 .dat 的审计 ID 走官方规范件号，不重复建条', () => {
  const maps = {
    '40918': ['40918-f1', '40918-f2'], '43903': ['43903-f1'],
    '77834': ['77834-f1', '77834-f2'], '80280': ['73389'], '80281': ['73398'], '100729': ['1872'],
  };
  for (const [auditId, canonicalIds] of Object.entries(maps)) {
    const rec = idsLedger.find((r) => r.id === auditId);
    assert.equal(rec.status, 'mapped-to-canonical-present');
    assert.deepEqual(rec.canonicalIds, canonicalIds);
    for (const cid of canonicalIds) {
      assert.ok(cat.parts[cid], `${cid}: 规范件在合并目录`);
      assert.ok(geomIndex.parts[cid], `${cid}: 规范件有几何资产`);
    }
  }
});

test('每件新增记录都在正常合并目录与 Builder 中可用，且定义与 tracked 证据一致', () => {
  for (const id of summary.includedIds) {
    const rec = records[id], d = extFile.parts[id], mergedDef = cat.parts[id];
    assert.ok(mergedDef, `${id}: loadRepoCatalog 缺失`);
    assert.equal(canonical(d), rec.defSha256, `${id}: 定义与 tracked 证据一致`);
    assert.equal(d.name, rec.name);
    assert.equal(d.category, rec.category);
    assert.deepEqual(d.size, rec.size);
    assert.equal(d.h, rec.h);
    assert.equal(d.studs, rec.studs);
    assert.deepEqual(d.ldrawOrigin, rec.ldrawOrigin);
    const b = createBuilder({ catalog: cat, meta: { name: `phase33-${id}`, front: '+x' } });
    const r = b.tryAdd(id, 5, { at: [0, 0, 0], step: 1, id: 'p' });
    assert.equal(r.ok, true, `${id}: ${r.message}`);
    assert.deepEqual(b.validate().errors, [], `${id}: Builder validate errors`);
  }
});

test('包围盒有限非空、连接器有界一致，无幽灵凸点', () => {
  const fields = [['holes', 'hole'], ['axleHoles', 'axle'], ['clips', 'clip'], ['pins', 'pin'], ['bars', 'bar'], ['sideStuds', 'side']];
  for (const id of summary.includedIds) {
    const d = cat.parts[id];
    const boxes = partBoxes(probe(id), d);
    assert.ok(Array.isArray(boxes) && boxes.length > 0, `${id}: 非空盒`);
    for (const bx of boxes) {
      for (const k of ['x0', 'x1', 'y0', 'y1', 'z0', 'z1']) assert.ok(Number.isFinite(bx[k]), `${id}: 盒 ${k}`);
      assert.ok(bx.x1 > bx.x0 && bx.y1 > bx.y0 && bx.z1 > bx.z0, `${id}: 正体积盒`);
    }
    const conn = partConnectors(probe(id), d);
    for (const c of [...conn.studs, ...conn.receptors]) assert.ok(Array.isArray(c.pos) && c.pos.length === 3 && c.pos.every(Number.isFinite), `${id}: 连接器有限三分量`);
    if (d.studs === 0) assert.ok(!conn.studs.some((c) => c.kind === 'stud'), `${id}: 无顶凸点不得出现默认 stud`);
    for (const [field, kind] of fields) {
      if (!Array.isArray(d[field]) || !d[field].length) continue;
      const n = conn.studs.filter((c) => c.kind === kind).length + conn.receptors.filter((c) => c.kind === kind).length;
      assert.ok(n >= d[field].length, `${id}: ${field} 应在 partConnectors 中兑现`);
    }
  }
});

test('BKG1 真实几何：源文件/索引/磁盘哈希、解码与 tracked 记录一致', () => {
  for (const id of summary.includedIds) {
    const rec = records[id], m = geomIndex.parts[id];
    assert.equal(canonical(m), canonical(rec.geometry), `${id}: 几何清单与 tracked 证据一致`);
    assert.equal(sha(datText(id)), rec.sourceSha256, `${id}: .dat sha`);
    const gz = fs.readFileSync(P(`catalog/geom/${m.file}`));
    assert.equal(sha(gz), m.sha256); assert.equal(gz.length, m.gzBytes);
    const raw = zlib.gunzipSync(gz); assert.equal(raw.length, m.bytes);
    const g = decodeGeomAsset(raw, { quantScale: geomIndex.quantScale });
    assert.ok(g && g.triCount > 0, `${id}: 真实三角形`);
    assert.equal(g.triCount, m.tris); assert.equal(g.vertCount, m.verts); assert.equal(g.lineSegments, m.lines);
    for (let i = 0; i < 3; i++) assert.ok(g.bbox.max[i] > g.bbox.min[i], `${id}: 非空包围盒`);
  }
});

test('官方/Tracker 来源与逐文件许可如实标注，closure 可离线解析', () => {
  for (const id of summary.includedIds) {
    const rec = records[id], d = cat.parts[id], text = datText(id);
    const expected = /^0\s+!LDRAW_ORG\s+Unofficial_/im.test(text) ? 'unofficial-tracker' : 'official';
    const license = (text.match(/^0\s+!LICENSE\s+(.+)$/im) || [])[1]?.trim() || '';
    assert.equal(rec.ldrawStatus, expected, `${id}: tracked 来源`);
    assert.equal(rec.license, license, `${id}: 逐文件许可`);
    assert.equal(d.ldrawStatus, expected); assert.equal(d.license, license);
    assert.ok(d.source.includes(expected === 'official' ? '官方零件库' : 'Parts Tracker'));
    assert.ok(d.source.includes(license || '未声明'));
    const mf = manifest.files[`parts/${id}.dat`];
    assert.ok(mf && mf.ldrawStatus === expected && mf.license === license && mf.sha256 === rec.sourceSha256);
    assert.ok(manifest.parts[id]);
    if (expected === 'unofficial-tracker') assert.match(mf.url, /\/unofficial\//);
    else assert.match(mf.url, /\/official\//);
  }
  const seen = new Set();
  const queue = summary.includedIds.map((id) => `parts/${id}.dat`);
  while (queue.length) {
    const rel = queue.shift();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const f = path.join(ROOT, 'catalog/ldraw', rel);
    assert.ok(fs.existsSync(f), `闭包缺少 ${rel}`);
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const r = parseLine(line);
      if (!r || r.type !== 1) continue;
      const ref = String(r.file).trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '');
      const next = refCandidates(ref).find((c) => fs.existsSync(path.join(ROOT, 'catalog/ldraw', c)));
      assert.ok(next, `${rel} → ${ref} 必须在 catalog/ldraw 内离线可解析`);
      queue.push(next);
    }
  }
});

test('--check 零写入且仅靠 tracked 文件通过', () => {
  const watched = ['catalog/parts-ldraw.json', 'catalog/geom/index.json', 'catalog/ldraw/manifest.json',
    'catalog/phase33-ingestion.json', 'catalog/phase33-inputs.json'];
  const before = watched.map((f) => sha(fs.readFileSync(P(f))));
  execFileSync(process.execPath, ['tools/phase33-ingest.mjs', '--check'], { cwd: ROOT, stdio: 'pipe', timeout: 120000 });
  assert.deepEqual(watched.map((f) => sha(fs.readFileSync(P(f)))), before, '--check 不得改动仓库文件');
});
