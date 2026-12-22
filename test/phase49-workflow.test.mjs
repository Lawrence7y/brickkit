// Phase 49E：独立真实 CLI 联调与回归（49A init → 49B hashes/check → 49C digest/audit 全链路）。
//
// 全部样本都是 os.tmpdir 自建目录里由本测试程序生成的协议合成夹具（逐张字节不同的最小 PNG +
// 虚构字段），不代表任何真实实物采集成果，也不得计入真实实物清点/账本/留出；
// 不读用户照片、账本或正式留出内容，不依赖 .tmp、历史 out 或本机大库。
//
// 三条真实命令全部经 spawnSync(process.execPath, …) 调用，不 mock、不注入 checkCapture、
// 不伪造哈希：哈希来自真实 `physical-capture.mjs hashes` 输出，证据摘要来自真实
// `physical-batch.mjs digest` 输出，人工回填后走真实 `check` / `audit`。
//
// CLI 输出契约（49B 修复后）：check 成功时终端只输出 {ok:true, errors:[], summary}——完整
// manifest（含审核别名、自由备注、照片相对路径）只保留在 checkCapture({slotDir}) 的返回值里。
// 本测试用真实 checkCapture API 断言完整 manifest、实测角度、文件路径与真值绑定；对 CLI 成功
// 输出断言无清单及敏感字段，并确认 summary 中的阶段（truthLevel）与 slotId。若 CLI 仍回显
// manifest，本测试按失败记录（不跳过、不绕过）。
//
// 脱敏断言口径：对每条 CLI 输出做 JSON 结构化键检查与值精确对照（不得出现 partNo、
// truth.items、审核人/清点者别名、照片文件路径、尺度备注、照片 SHA 等），不做全文数字哨兵
// 扫描（'3005'/'3024' 等十六进制合法子串会误命中普通 SHA 摘要）。hashes 命令的
// id + photos/<文件名> + sha256 属协议明确供人工回填的脱敏产物，按白名单放行。
//
// 验收口径（shared.md）：空包 audit 退出 4（20 pending）；先写两份清点表、再手工确认
// truth=part-bom 后复检；该槽 admitted、其余 pending、退出 4；双录 BOM 分歧与照片字节被改
// 两个负例都必须退出 2 且涉事槽不得计入；CLI 只读。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { checkCapture } from '../tools/physical-capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KIT_CLI = path.join(ROOT, 'tools', 'physical-kit.mjs');
const CAPTURE_CLI = path.join(ROOT, 'tools', 'physical-capture.mjs');
const BATCH_CLI = path.join(ROOT, 'tools', 'physical-batch.mjs');
const PLAN_FIXTURE = path.join(ROOT, 'bench', 'fixtures', 'physical-plan.v1.json');

// 本机日历今天（与 physical-capture 的 todayLocal 同口径）：实际拍摄日可为当天，当天复核也合法。
const TODAY = (() => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();

// ── 程序生成最小 PNG（无第三方依赖；逐张尺寸/像素不同 → 每张独立 SHA-256） ─────────

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const pngChunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
/** 生成一张 8bit truecolor PNG；seed 区分槽、index 区分槽内照片，保证任何两张字节不同。 */
const makePng = (seed, index) => {
  const width = 16 + ((seed * 3 + index) % 6);
  const height = 12 + ((seed * 2 + index) % 4);
  const rgb = [(10 * seed + 3 * index) % 256, (17 + 5 * index) % 256, (29 + 7 * seed + 11 * index) % 256];
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type truecolor
  const scanline = Buffer.alloc(1 + width * 3);
  scanline[0] = 0; // filter none
  for (let x = 0; x < width * 3; x += 1) scanline[1 + x] = rgb[x % 3];
  const raw = Buffer.concat(Array.from({ length: height }, () => scanline));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

// ── 真实 CLI 调用、只读快照与结构化脱敏检查 ─────────────────────────────────────

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const cliRuns = [];
/** 通过 spawnSync 调真实 CLI；记录输出供结构化脱敏断言，不做任何 mock/注入。 */
const runCli = (label, kind, cli, args) => {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 180_000, windowsHide: true });
  cliRuns.push({ label, kind, r });
  assert.equal(r.error, undefined, `CLI ${label} 启动失败：${r.error}`);
  assert.equal(typeof r.status, 'number', `CLI ${label} 无退出码`);
  return r;
};
const parseJson = (r, label) => {
  try {
    return JSON.parse(r.stdout);
  } catch {
    assert.fail(`CLI ${label} stdout 不是合法 JSON：${String(r.stdout).slice(0, 200)}`);
  }
};

const DRAFT_FILES = ['capture.json', 'count-a.json', 'count-b.json'];
const snapSlot = (slot) => Object.fromEntries(DRAFT_FILES.map((f) => {
  const p = path.join(slot, f);
  return [f, fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null];
}));
const assertDraftsUnchanged = (slot, before, label) => {
  assert.deepEqual(snapSlot(slot), before, `${label} 不得写回草稿`);
};

// ── 结构化脱敏：JSON 键集合 + 键值对精确对照（不做全文数字哨兵扫描） ────────────

/** 递归收集 JSON 的全部对象键与「键 → 标量值」对（数组沿用父键）。 */
const collectShape = (value, keys = new Set(), pairs = []) => {
  if (Array.isArray(value)) {
    value.forEach((v) => collectShape(v, keys, pairs));
    return { keys, pairs };
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k);
      if (v === null || typeof v !== 'object') pairs.push({ key: k, value: v });
      else collectShape(v, keys, pairs);
    }
    return { keys, pairs };
  }
  return { keys, pairs };
};

// 清单/照片行/审核/清点答案字段：任何 CLI 输出都不应出现的键（hashes 的回填字段除外）。
const SENSITIVE_KEYS = new Set([
  'manifest', 'photos', 'review', 'reviewer', 'items', 'partNo', 'color', 'count',
  'counterAlias', 'recordId', 'sha256', 'declaredSha256', 'declaredMatches', 'file',
  'azimuth', 'elevation', 'roll', 'poseSource', 'maskReviewed', 'kind', 'role',
  'scaleReferenceNote', 'photoNotes', 'bottomMissingReason', 'evidence', 'refs',
]);
// hashes 命令的协议脱敏产物：安全 id + photos/<文件名> + 计算摘要（明确供人工回填）。
const HASHES_ALLOWED_KEYS = new Set(['sha256', 'declaredSha256', 'declaredMatches', 'file']);
// 照片文件相对路径的精确形状（nextStep 指引文本里的「photos/ 」不会误命中）。
const PHOTO_PATH_RE = /^photos\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:png|jpe?g)$/i;
// 值精确对照哨兵：件号、尺度备注、审核与清点者别名（全部作为完整字符串值比对）。
const PRIVACY_VALUES = new Set(['3005', '3024', '人工实测三轴', 'counter_a', 'counter_b', 'rev_d01', 'rev_d02']);
// 数值型计数字段（summary.photos / summary.maskReviewed）不是清单回显，按类型放行。
const COUNT_KEY_ALLOW_NUMBERS = new Set(['photos', 'maskReviewed']);

/**
 * 对一条 CLI 输出做结构化脱敏断言：
 *   · 敏感键集合按命令种类白名单（hashes 放行 file/sha256 回填字段）；
 *   · 值精确对照：件号/别名/尺度备注不得作为完整字符串值出现；
 *   · 照片相对路径与照片 SHA-256 除 hashes 外不得出现。
 */
const assertStructuredPrivacy = (label, kind, r, { photoShas }) => {
  const parsed = parseJson(r, label);
  const { keys, pairs } = collectShape(parsed);
  const forbiddenKeys = new Set([...SENSITIVE_KEYS].filter((k) => !(kind === 'hashes' && HASHES_ALLOWED_KEYS.has(k))));
  for (const key of forbiddenKeys) {
    if (!keys.has(key)) continue;
    const values = pairs.filter((p) => p.key === key).map((p) => p.value);
    if (COUNT_KEY_ALLOW_NUMBERS.has(key) && values.length > 0 && values.every((v) => typeof v === 'number')) continue;
    assert.fail(`CLI ${label} 输出含敏感键「${key}」`);
  }
  const allowBackfillFields = kind === 'hashes';
  for (const { key, value } of pairs) {
    if (typeof value !== 'string') continue;
    assert.ok(!PRIVACY_VALUES.has(value), `CLI ${label} 输出泄露清点答案/备注/别名（键 ${key}）`);
    if (!allowBackfillFields) {
      assert.ok(!PHOTO_PATH_RE.test(value), `CLI ${label} 输出泄露照片文件路径（键 ${key}）`);
      assert.ok(!photoShas.has(value), `CLI ${label} 输出泄露照片 SHA-256（键 ${key}）`);
    }
  }
  return parsed;
};

// ── 共享夹具状态（node:test 串行执行；全部位于本测试自建的 os.tmpdir 目录） ────

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orca49e-workflow-'));
const PKG = path.join(TMP, 'pkg');
const slotDir = (slotId) => path.join(PKG, 'dev', slotId);
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 自建目录清理失败不影响结论 */ } });

const BASE_IDS = ['flat_0', 'flat_90', 'flat_180', 'flat_270', 'top', 'bottom', 'explode_01', 'spread'];
const MEASURED_ANGLES = {
  flat_0: [0, 0], flat_90: [90, 0], flat_180: [180, 0], flat_270: [270, 0],
  top: [0, 88], bottom: [0, -88], explode_01: [30, 25], spread: [0, 75],
};
const IDENTITY = {
  D01: { objectId: 'synth-obj-d01', familyId: 'synth-fam-d01' },
  D02: { objectId: 'synth-obj-d02', familyId: 'synth-fam-d02' },
};
const REVIEWERS = { D01: 'rev_d01', D02: 'rev_d02' };
// 全流程出现过的照片 SHA-256 集合（供脱敏断言；hashes 白名单命令除外不得输出）。
const photoShasSeen = new Set();
// 清点答案（协议测试数据，非真实实物）：件号/色号取自仓库目录的常见件。
const ITEMS_AGREE = [{ partNo: '3005', color: 15, count: 2 }, { partNo: '3024', color: 4, count: 1 }];

const readCapture = (slotId) => JSON.parse(fs.readFileSync(path.join(slotDir(slotId), 'capture.json'), 'utf8'));
const writeCapture = (slotId, capture) => fs.writeFileSync(path.join(slotDir(slotId), 'capture.json'), JSON.stringify(capture, null, 2));
const readCount = (slotId, side) => JSON.parse(fs.readFileSync(path.join(slotDir(slotId), `count-${side}.json`), 'utf8'));
const writeCount = (slotId, side, record) => fs.writeFileSync(path.join(slotDir(slotId), `count-${side}.json`), JSON.stringify(record, null, 2));

/**
 * 按协议把一个开发槽从空草稿填到「照片齐备、摘要未回填」：
 * 程序生成各不相同且可解码的 PNG → photos/x.png；逐张登记实测机位（roll 允许竖构图 90°）、
 * 掩膜四项复核、当天拍摄日期、实测三轴与实物尺度说明；sha256 留空待 hashes 回填。
 */
const fillSlotPhotos = (slotId, seed) => {
  const slot = slotDir(slotId);
  const capture = readCapture(slotId);
  capture.objectId = IDENTITY[slotId].objectId;
  capture.familyId = IDENTITY[slotId].familyId;
  capture.capturedAt = TODAY; // 实际拍摄日可为当天
  capture.expectedDims = { xStuds: 2, zStuds: 4, yPlates: 5 };
  capture.scaleReferenceNote = '人工实测三轴'; // 实测尺度（实物实测来源口径）
  capture.photos = capture.photos.map((row, i) => {
    const [azimuth, elevation] = MEASURED_ANGLES[row.id];
    fs.writeFileSync(path.join(slot, 'photos', `${row.id}.png`), makePng(seed, i));
    return {
      ...row,
      file: `photos/${row.id}.png`,
      azimuth,
      elevation,
      roll: row.id === 'flat_90' ? 90 : 0, // 竖向 roll 合法
      poseSource: 'measured',
      sha256: '', // 待 hashes 回填
      maskReviewed: true,
      review: { reviewer: REVIEWERS[slotId], date: TODAY, subject: true, background: true, details: true, scale: true },
    };
  });
  writeCapture(slotId, capture);
  return capture;
};

/** 调真实 hashes CLI 并把输出摘要人工回填到 capture.json（工具本身不改记录）。 */
const backfillHashes = (slotId) => {
  const slot = slotDir(slotId);
  const before = snapSlot(slot);
  const r = runCli(`hashes ${slotId}`, 'hashes', CAPTURE_CLI, ['hashes', '--slot', slot]);
  assert.equal(r.status, 0, `hashes ${slotId} 应退出 0：${r.stdout.slice(0, 300)}`);
  assertDraftsUnchanged(slot, before, `hashes ${slotId}`);
  const out = parseJson(r, `hashes ${slotId}`);
  assert.equal(out.ok, true);
  assert.equal(out.hashes.length, BASE_IDS.length);
  const byId = new Map();
  for (const row of out.hashes) {
    assert.equal(row.ok, true);
    // 49B 脱敏修复后：hashes 行只含 {id, ok, sha256, declaredMatches}，不再回显 file/declaredSha256/bytes。
    assert.equal(row.declaredMatches, false, '回填前声明摘要为空，必不匹配');
    assert.match(row.sha256, /^[0-9a-f]{64}$/);
    byId.set(row.id, row.sha256);
    photoShasSeen.add(row.sha256);
  }
  const capture = readCapture(slotId);
  for (const photo of capture.photos) photo.sha256 = byId.get(photo.id);
  writeCapture(slotId, capture);
  return byId;
};

/**
 * 写两份独立协议盲录（recordId/counterAlias/evidence 各自独立，各含对方没有的 photoId 与
 * SHA-256），摘要经真实 digest CLI 计算后人工回填；itemsB 传 null 表示双录一致。
 */
const writeBlindCounts = (slotId, { itemsB = null } = {}) => {
  const slot = slotDir(slotId);
  const capture = readCapture(slotId);
  const sides = [
    ['a', ['flat_0', 'flat_90', 'top', 'explode_01'], ITEMS_AGREE],
    ['b', ['flat_180', 'flat_270', 'bottom', 'spread'], itemsB === null ? ITEMS_AGREE : itemsB],
  ];
  for (const [side, refIds, items] of sides) {
    const file = path.join(slot, `count-${side}.json`);
    const record = readCount(slotId, side);
    record.recordId = `synth-rec-${slotId.toLowerCase()}-${side}`;
    record.counterAlias = `counter_${side}`;
    record.objectId = capture.objectId;
    record.batchId = capture.familyId; // batchId = familyId
    record.source = 'manual-count-from-physical-object';
    record.truth.level = 'part-bom';
    record.truth.annotatedAt = TODAY;
    record.truth.items = items;
    record.evidence.refs = refIds.map((id) => ({ photoId: id, sha256: capture.photos.find((p) => p.id === id).sha256 }));
    record.evidence.digest = '';
    writeCount(slotId, side, record);
    // 真实 digest CLI：先算摘要（此时表内 digest 为空），再人工回填。
    const before = snapSlot(slot);
    const d = runCli(`digest ${slotId}-${side}`, 'digest', BATCH_CLI, ['digest', '--record', file]);
    assert.equal(d.status, 0, `digest ${slotId}/${side} 应退出 0：${d.stdout.slice(0, 300)}`);
    assertDraftsUnchanged(slot, before, `digest ${slotId}/${side}`);
    const out = parseJson(d, `digest ${slotId}/${side}`);
    assert.equal(out.ok, true);
    assert.match(out.digest, /^[0-9a-f]{64}$/);
    record.evidence.digest = out.digest;
    writeCount(slotId, side, record);
  }
};

const manualConfirmTruth = (slotId) => {
  const capture = readCapture(slotId);
  capture.truth = { level: 'part-bom', source: 'manual-count-from-physical-object' };
  writeCapture(slotId, capture);
};

const audit = (label) => {
  const r = runCli(label, 'audit', BATCH_CLI, ['audit', '--root', PKG]);
  return { r, report: parseJson(r, label) };
};
const slotRow = (report, slotId) => report.slots.find((s) => s.id === slotId);
const codesOf = (row) => new Set([...row.gaps, ...row.errorCodes]);

/**
 * check CLI 成功契约：终端只输出 {ok:true, errors:[], summary}——完整 manifest（含审核别名、
 * 自由备注、照片相对路径）不得回显；summary 必须带 schema/slotId/truthLevel（阶段）。
 * 完整 manifest 细节由真实 checkCapture API 断言（见各阶段）。
 */
const assertCheckCliSuccess = (r, label, { slotId, truthLevel }) => {
  assert.equal(r.status, 0, `${label} 应退出 0：${r.stdout.slice(0, 400)}`);
  const out = parseJson(r, label);
  assert.equal(out.ok, true);
  assert.deepEqual(out.errors, []);
  assert.equal(out.manifest, undefined, `${label} 成功时不得回显完整 manifest（清单只经 checkCapture API 返回）`);
  assert.ok(!('manifest' in out), `${label} 成功输出不得含 manifest 键`);
  assert.ok(out.summary !== null && typeof out.summary === 'object', `${label} 应含 summary`);
  assert.equal(out.summary.schema, 'brickkit-physical-capture-check/1');
  assert.equal(out.summary.slotId, slotId);
  assert.equal(out.summary.truthLevel, truthLevel);
  return out;
};

/** 真实 checkCapture API 公共断言：manifest 绑定（槽/身份/尺度/来源）与真值绑定。 */
const assertApiManifestBinding = (slotId, truth) => {
  const api = checkCapture({ slotDir: slotDir(slotId) }); // 与 CLI 同一真实实现，完整 manifest 只在这里返回
  assert.equal(api.ok, true, `checkCapture(${slotId}) 应通过：${JSON.stringify(api.errors)}`);
  assert.deepEqual(api.errors, []);
  const manifest = api.manifest;
  assert.ok(manifest !== null && typeof manifest === 'object', 'API 必须返回完整 manifest');
  assert.equal(manifest.schema, 'brickkit-eval-dataset/1');
  const object = manifest.objects[0];
  assert.equal(object.slotId, slotId);
  assert.equal(object.split, 'dev');
  assert.equal(object.sourceType, 'real-photo');
  assert.equal(object.capturedAt, TODAY);
  assert.equal(object.objectId, IDENTITY[slotId].objectId);
  assert.equal(object.familyId, IDENTITY[slotId].familyId);
  assert.deepEqual(object.truth, truth);
  assert.deepEqual(object.expectedDims, { xStuds: 2, zStuds: 4, yPlates: 5 });
  assert.equal(object.scaleReferenceNote, '人工实测三轴');
  return object;
};

// ── 阶段 1：真实 init（临时空目录） ─────────────────────────────────────────────

test('真实 init：临时空目录生成 20 槽空采集包，plan 逐字节取自 fixture，草稿全空', () => {
  const r = runCli('init', 'init', KIT_CLI, ['init', '--out', PKG]);
  assert.equal(r.status, 0, `init 应退出 0：${r.stdout.slice(0, 300)}`);
  const out = parseJson(r, 'init');
  assert.equal(out.ok, true);
  assert.equal(out.schema, 'brickkit-physical-kit-init/1');
  assert.equal(out.slots, 20);
  assert.equal(out.categories, 6);
  assert.equal(out.holdoutQuota, 10);

  // plan.json 与仓库固定公开计划逐字节一致。
  assert.equal(fs.readFileSync(path.join(PKG, 'plan.json')).equals(fs.readFileSync(PLAN_FIXTURE)), true);

  const devEntries = fs.readdirSync(path.join(PKG, 'dev')).sort();
  assert.deepEqual(devEntries, Array.from({ length: 20 }, (_, i) => `D${String(i + 1).padStart(2, '0')}`));
  // D01（stack）：8 行照片全空；D18（mechanism）：另含 closed/open。
  const d01 = readCapture('D01');
  assert.equal(d01.schema, 'brickkit-physical-capture/1');
  assert.equal(d01.slotId, 'D01');
  assert.equal(d01.category, 'stack');
  assert.equal(d01.split, 'dev');
  assert.equal(d01.sourceType, 'real-photo');
  assert.equal(d01.objectId, '');
  assert.equal(d01.truth.level, 'none');
  assert.equal(d01.truth.source, '');
  assert.equal(d01.photos.length, BASE_IDS.length);
  for (const photo of d01.photos) {
    assert.equal(photo.file, '');
    assert.equal(photo.sha256, '');
    assert.equal(photo.azimuth, null);
    assert.equal(photo.poseSource, '');
    assert.equal(photo.maskReviewed, false);
  }
  assert.equal(fs.readdirSync(path.join(slotDir('D01'), 'photos')).length, 0);
  const d18 = readCapture('D18');
  assert.equal(d18.category, 'mechanism');
  assert.deepEqual(d18.photos.map((p) => p.id), [...BASE_IDS, 'closed', 'open']);
  // 清点表为空白草稿（无预写真值）。
  const blank = readCount('D01', 'a');
  assert.equal(blank.recordId, '');
  assert.equal(blank.counterAlias, '');
  assert.equal(blank.evidence.digest, '');
  assert.equal(blank.truth.level, '');
  assert.deepEqual(blank.truth.items, []);
});

// ── 阶段 2：空包 audit（退出 4，20 pending） ────────────────────────────────────

test('空包 audit：退出 4、20 槽全部 pending、隔离组只报未知配额', () => {
  const { r, report } = audit('audit 空包');
  assert.equal(r.status, 4, `空包 audit 应退出 4：${r.stdout.slice(0, 300)}`);
  assert.equal(report.schema, 'brickkit-physical-batch-audit/1');
  assert.deepEqual(report.errors, []);
  assert.equal(report.summary.devTotal, 20);
  assert.equal(report.summary.pending, 20);
  assert.equal(report.summary.invalid, 0);
  assert.equal(report.summary.admitted, 0);
  assert.equal(report.summary.status, 'dev-pending');
  assert.equal(report.summary.holdoutStatus, 'unknown');
  assert.equal(report.isolation.holdoutQuota, 10);
  assert.equal(report.isolation.visible, false);
  assert.equal(report.policy.fixtureModeAllowed, false);
  for (const row of report.slots) {
    assert.equal(row.state, 'pending', `槽 ${row.id} 应 pending`);
    assert.equal(row.channels.admitted, false);
    assert.ok(row.gaps.includes('capture-empty'), `槽 ${row.id} 缺口应含 capture-empty`);
  }
});

// ── 阶段 3：D01 照片回填（hashes CLI → 人工回填）→ 清点前 none：CLI 只报 summary ─

test('D01：真实 hashes 出哈希回填后，清点前（truth=none）check CLI 只输出 summary，完整 manifest 经 checkCapture API 断言', () => {
  const capture = fillSlotPhotos('D01', 1);
  assert.equal(capture.truth.level, 'none');
  const shaById = backfillHashes('D01'); // 含 hashes 只读断言

  const slot = slotDir('D01');
  const before = snapSlot(slot);
  const r = runCli('check D01 清点前', 'check', CAPTURE_CLI, ['check', '--slot', slot]);
  assertCheckCliSuccess(r, 'check D01 清点前', { slotId: 'D01', truthLevel: 'none' });
  assertDraftsUnchanged(slot, before, 'check（清点前）');

  // 真实 checkCapture API：完整 manifest、实测角度、文件路径与真值绑定细节。
  const object = assertApiManifestBinding('D01', { level: 'none', source: '无逐件真值（照片预检阶段，待双人清点）' });
  assert.equal(object.photos.length, BASE_IDS.length);
  for (const photo of object.photos) {
    const [azimuth, elevation] = MEASURED_ANGLES[photo.id];
    assert.equal(photo.file, `photos/${photo.id}.png`, `photos[${photo.id}].file 应规范化`);
    assert.equal(photo.azimuth, azimuth);
    assert.equal(photo.elevation, elevation);
    assert.equal(photo.roll, photo.id === 'flat_90' ? 90 : 0); // 竖向 roll 合法
    assert.equal(photo.poseSource, 'measured');
    assert.equal(photo.split, 'dev');
    assert.equal(photo.maskReviewed, true);
    assert.equal(photo.sha256, shaById.get(photo.id), `photos[${photo.id}].sha256 应与 hashes 回填一致`);
    assert.deepEqual(photo.review, { reviewer: REVIEWERS.D01, date: TODAY, subject: true, background: true, details: true, scale: true });
  }
  // 未自动获得真值：manifest 保留 none + 中性说明；磁盘草稿保持 {level:'none', source:''}。
  const onDisk = readCapture('D01');
  assert.deepEqual(onDisk.truth, { level: 'none', source: '' });
});

// ── 阶段 4：清点前 audit：D01 只能 pending，不计入准入 ─────────────────────────

test('清点前 audit：D01 pending（capture-truth-pending），其余 19 槽仍空，退出 4', () => {
  const { r, report } = audit('audit 清点前');
  assert.equal(r.status, 4);
  assert.deepEqual(report.errors, []);
  const d01 = slotRow(report, 'D01');
  assert.equal(d01.state, 'pending');
  assert.equal(d01.channels.captureReady, true);
  assert.equal(d01.channels.blindReady, false);
  assert.equal(d01.channels.admitted, false);
  assert.equal(d01.channels.captureStage, 'pre');
  const gaps = codesOf(d01);
  assert.ok(gaps.has('capture-truth-pending'), `D01 缺口：${d01.gaps.join(',')}`);
  assert.ok(gaps.has('count-a-empty') && gaps.has('count-b-empty'), `D01 缺口：${d01.gaps.join(',')}`);
  assert.equal(report.summary.admitted, 0);
  assert.equal(report.summary.pending, 20);
  for (const row of report.slots) {
    if (row.id === 'D01') continue;
    assert.equal(row.state, 'pending');
    assert.ok(row.gaps.includes('capture-empty'));
  }
});

// ── 阶段 5：先双盲录 → 手工确认 truth → 复检 → audit：1 admitted / 19 pending ───

test('D01：先写两份清点表（真实 digest 回填）再手工确认 part-bom 后复检；audit 1 admitted、其余 19 pending、退出 4', () => {
  // 与指南实际顺序一致：两名清点者先完成双录，管理员随后才手工确认 truth。
  writeBlindCounts('D01'); // 含 digest CLI 只读断言与人工回填
  manualConfirmTruth('D01');

  const slot = slotDir('D01');
  const before = snapSlot(slot);
  const r = runCli('check D01 清点后', 'check', CAPTURE_CLI, ['check', '--slot', slot]);
  assertCheckCliSuccess(r, 'check D01 清点后', { slotId: 'D01', truthLevel: 'part-bom' });
  assertDraftsUnchanged(slot, before, 'check（清点后）');

  // API 复检：真值绑定抬到 part-bom，照片行与清点前逐字段一致（绑定不被复检改写）。
  const object = assertApiManifestBinding('D01', { level: 'part-bom', source: 'manual-count-from-physical-object' });
  assert.equal(object.photos.length, BASE_IDS.length);
  for (const photo of object.photos) {
    assert.equal(photo.file, `photos/${photo.id}.png`);
    assert.equal(photo.poseSource, 'measured');
    assert.equal(photo.roll, photo.id === 'flat_90' ? 90 : 0);
  }
  assert.deepEqual(readCapture('D01').truth, { level: 'part-bom', source: 'manual-count-from-physical-object' });

  const { r: a, report } = audit('audit 双录后');
  assert.equal(a.status, 4, `双录后 audit 应退出 4：${a.stdout.slice(0, 400)}`);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.diagnostics, []);
  const d01 = slotRow(report, 'D01');
  assert.equal(d01.state, 'admitted');
  assert.equal(d01.channels.admitted, true);
  assert.equal(d01.channels.captureStage, 'post');
  assert.deepEqual(d01.gaps, []);
  assert.equal(report.summary.admitted, 1);
  assert.equal(report.summary.pending, 19);
  assert.equal(report.summary.invalid, 0);
  assert.equal(report.summary.status, 'dev-pending'); // 20 套未齐：仍不宣称就绪
  for (const row of report.slots) {
    if (row.id === 'D01') continue;
    assert.equal(row.state, 'pending');
    assert.equal(row.channels.admitted, false);
  }
});

// ── 阶段 6：D02 独立回填（不同对象/照片字节）→ 2 admitted / 18 pending ─────────

test('D02 独立回填同协议走通（先双录后确认 truth）：check 通过、audit 2 admitted / 18 pending、退出 4', () => {
  fillSlotPhotos('D02', 2);
  backfillHashes('D02');
  writeBlindCounts('D02');
  manualConfirmTruth('D02');
  const r = runCli('check D02', 'check', CAPTURE_CLI, ['check', '--slot', slotDir('D02')]);
  assertCheckCliSuccess(r, 'check D02', { slotId: 'D02', truthLevel: 'part-bom' });
  const object = assertApiManifestBinding('D02', { level: 'part-bom', source: 'manual-count-from-physical-object' });
  assert.equal(object.photos.length, BASE_IDS.length);
  // 照片字节与 D01 互不相同（跨槽独立 SHA）。
  const d01Shas = new Set(readCapture('D01').photos.map((p) => p.sha256));
  for (const photo of readCapture('D02').photos) {
    assert.ok(!d01Shas.has(photo.sha256), '跨槽照片字节不得重复');
    assert.equal(photo.file, `photos/${photo.id}.png`);
  }

  const { r: a, report } = audit('audit 双槽');
  assert.equal(a.status, 4);
  assert.equal(report.summary.admitted, 2);
  assert.equal(report.summary.pending, 18);
  assert.equal(slotRow(report, 'D02').state, 'admitted');
  assert.equal(slotRow(report, 'D01').state, 'admitted');
});

// ── 阶段 7：全流程结构化脱敏与只读审计 ──────────────────────────────────────────

test('脱敏与只读：结构化键/值检查各 CLI 输出无清单与敏感字段，终态 audit 不写回任何草稿', () => {
  // 本地路径泄露仍按原文检查（路径字符串不会误命中十六进制摘要）。
  const tmpVariants = new Set();
  for (const base of [TMP, (() => { try { return fs.realpathSync(TMP); } catch { return TMP; } })()]) {
    tmpVariants.add(base);
    tmpVariants.add(base.replaceAll('\\', '/'));
  }
  assert.ok(cliRuns.length >= 10, '应已累计足够多的真实 CLI 调用');
  for (const run of cliRuns) {
    const { label, kind, r } = run;
    const combined = `${r.stdout}\n${r.stderr}`;
    assert.ok(combined.length < 250_000, `CLI ${label} 输出异常巨大`);
    for (const variant of tmpVariants) {
      assert.ok(!combined.includes(variant), `CLI ${label} 输出泄露本地路径`);
    }
    assert.ok(!combined.includes('IHDR') && !combined.includes('IDAT'), `CLI ${label} 输出原图字节`);
    assert.ok(!/(?:^|\n)\s*at\s+.*:\d+:\d+/.test(combined), `CLI ${label} 输出堆栈`);
    // 结构化键与值精确对照（partNo/truth.items/审核人/文件路径/备注/照片 SHA 等）。
    assertStructuredPrivacy(label, kind, r, { photoShas: photoShasSeen });
  }
  // 终态 audit 复跑：结果确定，且不写回任何已填槽与未填槽的草稿。
  const filled = ['D01', 'D02'];
  const untouched = 'D15';
  const before = new Map([...filled, untouched].map((id) => [id, snapSlot(slotDir(id))]));
  const { r, report } = audit('audit 终态复跑');
  assert.equal(r.status, 4);
  assert.equal(report.summary.admitted, 2);
  assert.equal(report.summary.pending, 18);
  for (const id of [...filled, untouched]) assertDraftsUnchanged(slotDir(id), before.get(id), `终态 audit（${id}）`);
});

// ── 阶段 8：负例 A —— 双录 BOM 分歧必须退出 2 且该槽不得计入 ───────────────────

test('负例 A：双录 BOM 分歧 → 退出 2、D02 invalid（items-disagree/admission-rejected）、D01 不受累', () => {
  const record = readCount('D02', 'b');
  record.truth.items[0].count = 3; // A 报 2、B 报 3：真分歧
  writeCount('D02', 'b', record);
  const { r, report } = audit('audit BOM 分歧');
  assert.equal(r.status, 2, `BOM 分歧应退出 2：${r.stdout.slice(0, 400)}`);
  assert.ok(report.errors.length > 0);
  const d02 = slotRow(report, 'D02');
  assert.equal(d02.state, 'invalid');
  assert.equal(d02.channels.admitted, false);
  const codes = codesOf(d02);
  assert.ok(codes.has('items-disagree'), `D02 缺口：${[...codes].join(',')}`);
  assert.ok(codes.has('admission-rejected'), `D02 缺口：${[...codes].join(',')}`);
  assert.equal(slotRow(report, 'D01').state, 'admitted');
  assert.equal(report.summary.admitted, 1);
  assert.equal(report.summary.invalid, 1);

  // 修复分歧（恢复一致双录）后回到退出 4：证明退出 2 确由该负例引起。
  const restored = readCount('D02', 'b');
  restored.truth.items[0].count = 2;
  writeCount('D02', 'b', restored);
  const { r: r2, report: report2 } = audit('audit BOM 修复');
  assert.equal(r2.status, 4);
  assert.equal(report2.summary.admitted, 2);
  assert.equal(slotRow(report2, 'D02').state, 'admitted');
});

// ── 阶段 9：负例 B —— 照片字节被改后不得计入 ───────────────────────────────────

test('负例 B：照片字节被改 → 退出 2、D02 invalid（photo-sha-mismatch）且不再计入准入，还原后恢复', () => {
  const photoPath = path.join(slotDir('D02'), 'photos', 'flat_0.png');
  const original = fs.readFileSync(photoPath);
  fs.writeFileSync(photoPath, makePng(99, 3)); // 仍是合法可解码 PNG，但字节已改

  const { r, report } = audit('audit 照片被改');
  assert.equal(r.status, 2, `照片被改应退出 2：${r.stdout.slice(0, 400)}`);
  assert.ok(report.errors.length > 0);
  const d02 = slotRow(report, 'D02');
  assert.equal(d02.state, 'invalid');
  assert.equal(d02.channels.admitted, false); // 被改后不得计入
  assert.ok(d02.errorCodes.includes('photo-sha-mismatch'), `D02 错误码：${d02.errorCodes.join(',')}`);
  assert.equal(slotRow(report, 'D01').state, 'admitted');
  assert.equal(report.summary.admitted, 1);

  // 还原原字节后回到退出 4：证明拒绝确实来自字节改动。
  fs.writeFileSync(photoPath, original);
  const { r: r2, report: report2 } = audit('audit 照片还原');
  assert.equal(r2.status, 4);
  assert.equal(report2.summary.admitted, 2);
  assert.equal(report2.summary.pending, 18);
  assert.equal(slotRow(report2, 'D02').state, 'admitted');
  assert.equal(report2.summary.status, 'dev-pending');
});
