// Phase 33 catalog integration integrity: live merged inputs vs verification report,
// geometry index/files, official LDraw manifest, CLI search surface and asset index.
//
// Read-only against tracked repository data. No out/ paths and no generated assets.
// Reproduce: node --test test/phase33-catalog-integrity.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partConnectors } from '../src/core/core.js';
import { searchCatalogParts } from '../src/core/catalog/search-catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const digestIds = (ids) => sha256([...ids].sort().join('\n'));
const sorted = (ids) => [...ids].sort();

const curated = readJSON('catalog/parts.json').parts;
const ext = readJSON('catalog/parts-ldraw.json').parts;
const merged = mergeCatalogParts(ext, curated);
const mergedIds = Object.keys(merged);
const verification = readJSON('catalog/ldraw/verification.json');
const geomIndex = readJSON('catalog/geom/index.json').parts;
const ldrawManifest = readJSON('catalog/ldraw/manifest.json');
const assetEntries = readJSON('catalog/assets-v1/index.json').parts;
const assetIds = new Set(assetEntries.map((entry) => entry.partId));

// Frozen evidence from out/phase33-hy4/ingest/ledger.md (105 `included` rows) and
// `git show HEAD:catalog/parts-ldraw.json` / `git show HEAD:catalog/parts.json`.
// The digest makes "the original 4609 IDs were not lost" a set assertion, not a
// historical count assertion: current merged minus these 105 IDs must be exactly
// the pre-Phase-33 baseline set.
const KNOWN_ADDED = [
  '15500', '15744', '1900', '2229', '22667', '24504', '2491', '28974', '30031',
  '30166', '30340', '3220', '3224', '33051', '33085', '33172', '33183', '3559',
  '3584', '37775', '3829c01', '3838', '40145', '4079', '42409', '42863', '4368',
  '4369', '4423', '4427', '4443', '4446', '4456', '4472', '46490', '46490c01',
  '46490c02', '5058', '5174', '5240', '5251', '5252', '5253', '5257', '53451',
  '5382', '5414', '5415', '5443', '55236', '5532', '5561', '5649', '5652',
  '5741', '5742', '5924', '5995', '61409', '6331', '64647', '65186', '65630',
  '65702', '6607', '6617', '6618', '6619', '67075', '6801', '6822', '6823',
  '6826', '6929', '6930', '6955', '69633', '69633c01', '69858', '6991',
  '7035', '7081', '7101', '7202', '7205', '7206', '7211', '7217', '7230',
  '7241', '7301', '7302', '7323', '73304', '7343', '7345', '73587', '7547',
  '75904', '85975', '86148', '87747', '90540', '98397', '98876',
];
const BASELINE_DIGEST = '7350b51d370d2232e46dfb9629c238b212ee4363a7acd4449f213d4b3ae245bc';
const BASELINE_COUNT = 4609;
const KNOWN_ADDED_SET = new Set(KNOWN_ADDED);

// High-use additions promoted into the static search recommendation list. The
// remaining additions are reachable by exact ID and --all but not advertised as
// default recommendations; that gap is documented in docs/phase33-catalog.md.
const RECOMMENDED_ADDED = [
  '22667', '30031', '30166', '33051', '33085', '33172', '33183', '4079',
  '4368', '4369', '4472', '46490', '5058', '5414', '5415', '55236', '5741',
  '5742', '61409', '69633', '69858', '7101', '85975', '98397',
];

// Final rebuilt catalog/editable-parts.json ID-set fingerprints.
const EDITABLE_KEPT_DIGEST = 'aea701f86bc189e44470a8e53809bdf00633eb92fc1f88bc05632965e0f31032';
const EDITABLE_DROPPED_DIGEST = 'becdb56aab0457c99f2719d28fe60375a727196d3d03defe6c4ad9c5d67c0b19';

test('Phase 33 additions are exactly the known 105 IDs and the original 4609 ID set is intact', () => {
  assert.equal(KNOWN_ADDED.length, KNOWN_ADDED_SET.size, '冻结清单不得重复');
  const phase33Flagged = Object.keys(ext).filter((id) => ext[id].phase33 === true);
  assert.deepEqual(sorted(phase33Flagged), sorted(KNOWN_ADDED), 'parts-ldraw.json 的 phase33 标记必须与冻结清单一致');
  assert.deepEqual(Object.keys(curated).filter((id) => ext[id]?.phase33 === true), [], '精选层不得被标成 Phase 33 新增');

  const unexpectedExtra = KNOWN_ADDED.filter((id) => !Object.hasOwn(merged, id));
  assert.deepEqual(unexpectedExtra, [], '所有已知新增必须真实进入合并目录');
  const baseline = mergedIds.filter((id) => !KNOWN_ADDED_SET.has(id));
  assert.equal(baseline.length, BASELINE_COUNT, '原基线件数不得丢失');
  assert.equal(digestIds(baseline), BASELINE_DIGEST, '原基线 ID 集合必须逐件保留，不能只保留数量');

  const overlap = Object.keys(curated).filter((id) => Object.hasOwn(ext, id)).length;
  assert.equal(mergedIds.length, new Set([...Object.keys(curated), ...Object.keys(ext)]).size);
  assert.equal(mergedIds.length, Object.keys(curated).length + Object.keys(ext).length - overlap);
});

test('verification report and geometry index cover the same ID set as the live merged catalog', () => {
  const verificationIds = verification.results.map((row) => row.id);
  assert.deepEqual(sorted(verificationIds), sorted(mergedIds));
  assert.equal(new Set(verificationIds).size, verificationIds.length, 'verification 不得有重复行');
  assert.equal(verification.summary.total, mergedIds.length);
  assert.equal(verification.summary.verified, verification.results.length);
  assert.equal(verification.summary.missing, 0);
  assert.deepEqual(verification.missing, []);
  assert.deepEqual(verification.summary.hardErrors, [], '不得放宽 catalog-verify 硬错误门禁');
  assert.deepEqual(verification.summary.hardErrorsHandWritten, [], '不得放宽手写定义硬错误门禁');

  assert.deepEqual(sorted(Object.keys(geomIndex)), sorted(mergedIds), '几何索引必须覆盖合并目录的每一件');
  for (const id of KNOWN_ADDED) {
    assert.ok(verification.results.some((row) => row.id === id && row.ok === true), `${id} 必须有 ok=true 的验证记录`);
  }
});

test('new geometry assets have matching file sizes, decompressed byte counts and SHA-256 digests', () => {
  for (const id of KNOWN_ADDED) {
    const entry = geomIndex[id];
    assert.ok(entry, `${id} 缺少几何索引条目`);
    assert.equal(entry.file, `${id}.bin.gz`);
    assert.ok(Number.isFinite(entry.bytes) && entry.bytes > 0, `${id} 缺少解压字节数`);
    assert.ok(Number.isFinite(entry.gzBytes) && entry.gzBytes > 0, `${id} 缺少压缩字节数`);

    const file = path.join(ROOT, 'catalog/geom', entry.file);
    assert.ok(fs.existsSync(file), `${id} 缺少几何文件 ${entry.file}`);
    const compressed = fs.readFileSync(file);
    assert.equal(compressed.length, entry.gzBytes, `${id} 压缩文件大小不符`);
    assert.equal(sha256(compressed), entry.sha256, `${id} 几何文件 SHA-256 不符`);
    assert.equal(zlib.gunzipSync(compressed).length, entry.bytes, `${id} 解压字节数不符`);
  }
});

test('new catalog records point to the actual official LDraw files with manifest-matching digests', () => {
  for (const id of KNOWN_ADDED) {
    const manifestPart = ldrawManifest.parts[id];
    const manifestFile = ldrawManifest.files[`parts/${id}.dat`];
    assert.ok(manifestPart && manifestFile, `${id} 缺少 LDraw manifest 记录`);
    assert.equal(manifestPart.sha256, manifestFile.sha256, `${id} manifest 两处摘要不一致`);

    const dat = fs.readFileSync(path.join(ROOT, 'catalog/ldraw', `parts/${id}.dat`));
    assert.equal(sha256(dat), manifestFile.sha256, `${id} .dat SHA-256 不符`);
    assert.equal(dat.length, manifestFile.bytes, `${id} .dat 字节数不符`);

    assert.equal(ext[id].auto, true, `${id} 必须是自动提取件`);
    assert.match(ext[id].source || '', new RegExp(manifestFile.sha256), `${id} source 必须回指同一份 .dat 摘要`);
  }
});

test('exact CLI search finds every addition and static recommendations keep the known high-use subset', () => {
  // CLI catalog 命令直接调用 searchCatalogParts；这里走同一实现，避免 105 次进程启动。
  for (const id of KNOWN_ADDED) {
    const result = searchCatalogParts({ curated, merged, query: id });
    assert.ok(result.rows.some((row) => row.partId === id && row.matchType === 'exact'), `${id} 精确件号必须由默认 CLI 搜索命中`);
  }
  const recommended = searchCatalogParts({ curated, merged, scope: 'recommended' });
  const recommendedIds = new Set(recommended.rows.map((row) => row.partId));
  for (const id of RECOMMENDED_ADDED) {
    assert.ok(recommendedIds.has(id), `${id} 应保留在推荐检索清单中`);
  }
});

test('asset index has no baseline loss; any pending additions are exactly the known Phase 33 set', () => {
  for (const id of assetIds) assert.ok(Object.hasOwn(merged, id), `资产索引含合并目录之外的 ID：${id}`);
  const pending = mergedIds.filter((id) => !assetIds.has(id));
  for (const id of pending) assert.ok(KNOWN_ADDED_SET.has(id), `资产索引丢失了基线件：${id}`);
  // 资产重建后 pending 应为空；该断言在重建前后都成立。
  if (pending.length === 0) assert.deepEqual(sorted(assetIds), sorted(mergedIds));
});

test('editable-parts.json matches the final 4714/4079/635 ID sets, with real geometry', () => {
  const editable = readJSON('catalog/editable-parts.json');
  const droppedIds = editable.dropped.map((row) => row.id);
  assert.equal(editable.counts.catalog, mergedIds.length);
  assert.equal(editable.counts.kept, editable.kept.length);
  assert.equal(editable.counts.dropped, droppedIds.length);
  assert.equal(editable.kept.length, 4079);
  assert.equal(droppedIds.length, 635);
  assert.equal(digestIds(editable.kept), EDITABLE_KEPT_DIGEST);
  assert.equal(digestIds(droppedIds), EDITABLE_DROPPED_DIGEST);
  assert.equal(editable.kept.length + droppedIds.length, mergedIds.length);
  assert.deepEqual([...new Set(editable.kept)].sort(), sorted(editable.kept));
  assert.equal(new Set(droppedIds).size, droppedIds.length);

  const droppedSet = new Set(droppedIds);
  const keptSet = new Set(editable.kept);
  for (const id of ['4519', '32123a', '30031', '98397', '30166', '5414', '4368', '1900', '87747']) {
    assert.ok(keptSet.has(id), `${id} 必须在可添加清单中`);
  }
  // 把手件只断言当前引擎确有 bar 接口记录；不把接口记录写成物理支持证明。
  for (const id of ['30031', '98397']) {
    const conn = partConnectors({ id: '_p', part: id, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 }, merged[id]);
    const records = [...(conn.studs || []), ...(conn.receptors || [])];
    assert.equal(records.length, 1, `${id} 应只有一条已核实 bar 接口记录`);
    assert.equal(records[0].kind, 'bar');
  }
  for (const id of ['61409', '65630']) {
    assert.ok(droppedSet.has(id), `${id} 仍无连接器，必须保持不支持`);
    assert.equal(editable.dropped.find((row) => row.id === id).reason, 'no-connector');
  }

  const verifiedIds = new Set(verification.results.filter((row) => row.ok === true).map((row) => row.id));
  for (const id of editable.kept) {
    assert.ok(geomIndex[id], `${id} 保留件缺少几何索引`);
    assert.ok(verifiedIds.has(id), `${id} 保留件缺少 verification ok:true`);
  }
  for (const id of ['4519', '32123a', '30031', '98397', '30166', '5414', '4368', '1900', '87747']) {
    const entry = geomIndex[id];
    const compressed = fs.readFileSync(path.join(ROOT, 'catalog/geom', entry.file));
    assert.equal(compressed.length, entry.gzBytes);
    assert.equal(sha256(compressed), entry.sha256);
    assert.equal(zlib.gunzipSync(compressed).length, entry.bytes);
  }

  const oldZero = droppedIds.filter((id) => !ext[id]?.phase33).length;
  const newZero = droppedIds.filter((id) => ext[id]?.phase33 === true).length;
  assert.equal(oldZero, 618, '651 个旧零接口件减去 33 个已补接口件应为 618');
  assert.equal(newZero, 17, 'Phase 33 新增的零接口件应为 17');
  assert.equal(oldZero + newZero, 635);
  assert.equal(KNOWN_ADDED.filter((id) => keptSet.has(id)).length, 88);
  const importedTracker = KNOWN_ADDED.filter((id) => ext[id].ldrawStatus === 'unofficial-tracker');
  assert.equal(importedTracker.length, 69);
  assert.equal(editable.geometry.trackerLabeled, 68);
  assert.deepEqual(importedTracker.filter((id) => droppedSet.has(id)), ['65630']);
});
