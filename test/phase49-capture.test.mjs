// Phase 49B：实物开发样本照片与实测证据预检回归。
// 只用自造临时 PNG/JPEG 夹具（os.tmpdir 下的自建目录）；不读现有实际照片、不依赖 .tmp/out/正式数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  checkCapture, hashPhotos, __setTodayForTest,
  TOLERANCE, parsePhotoPath, fileStringIssue, windowsReservedIssue,
} from '../tools/physical-capture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'physical-capture.mjs');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const codes = (r) => [...new Set((r.errors || []).map((e) => e.code))];
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });

// 测试临时根：每个用例/文件结束时清理，只清理自己新建的目录。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orca49b-capture-'));
test.after(() => { try { __setTodayForTest(null); fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ } });

// 固定「今天」为 2026-12-19，使「当天可用、未来/不合法拒绝」与运行时钟无关。
const TODAY = '2026-12-19';
__setTodayForTest(TODAY);

let seq = 0;
const nextRoot = () => {
  seq += 1;
  const root = path.join(TMP, `c${seq}`);
  fs.mkdirSync(path.join(root, 'dev', 'D01', 'photos'), { recursive: true });
  return { root, slot: path.join(root, 'dev', 'D01') };
};

// ── 合成夹具：自造可解码 PNG/JPEG（不同像素色，避免同字节） ────────────────

async function makeImages(n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const img = sharp({ create: { width: 16 + i, height: 12 + i, channels: 3, background: { r: (i * 37 + 11) % 256, g: (i * 91 + 23) % 256, b: (i * 53 + 7) % 256 } } });
    const png = await img.png().toBuffer();
    const jpg = await img.jpeg({ quality: 92 }).toBuffer();
    out.push({ png, jpg });
  }
  return out;
}

const BASE_IDS = ['flat_0', 'flat_90', 'flat_180', 'flat_270', 'top', 'bottom', 'explode_01', 'spread'];
const ANGLES = {
  flat_0: [0, 0], flat_90: [90, 0], flat_180: [180, 0], flat_270: [270, 0],
  top: [0, 88], bottom: [0, -88],
  explode_01: [30, 25], spread: [0, 75], closed: [15, 30], open: [60, 30], spread_02: [0, 70], detail_hi: [45, 20],
};
const KINDS = {
  flat_0: ['exterior', 'appearance'], flat_90: ['exterior', 'appearance'], flat_180: ['exterior', 'appearance'], flat_270: ['exterior', 'appearance'],
  top: ['exterior', 'appearance'], bottom: ['bottom', 'appearance'],
  explode_01: ['detail', 'exploded'], spread: ['detail', 'exploded'], spread_02: ['detail', 'exploded'],
  closed: ['detail', 'detail'], open: ['detail', 'detail'], detail_hi: ['detail', 'detail'],
};

/** 生成一个完整的槽目录（全部通过），可传 over 覆盖 capture 字段或逐张覆盖回调。 */
async function makeSlot({ ids = BASE_IDS, category = 'stack', over = {}, photoOver = null, truth = { level: 'none', source: '' }, fileStyle = 'photos', exts = null } = {}) {
  const { root, slot } = nextRoot();
  const images = await makeImages(ids.length);
  const photos = ids.map((id, i) => {
    const ext = (exts && exts[i]) || (i % 2 === 0 ? 'png' : 'jpg');
    const buf = ext === 'png' ? images[i].png : images[i].jpg;
    fs.writeFileSync(path.join(slot, 'photos', `${id}.${ext}`), buf);
    const [az, el] = ANGLES[id] || [0, 30];
    const [kind, role] = KINDS[id] || ['detail', 'detail'];
    const row = {
      id, file: fileStyle === 'photos' ? `photos/${id}.${ext}` : `${id}.${ext}`,
      kind, role, azimuth: az, elevation: el, roll: 0, poseSource: 'measured', sha256: sha256(buf),
      maskReviewed: true,
      review: { reviewer: 'reviewer_a', date: '2026-12-18', subject: true, background: true, details: true, scale: true },
    };
    return photoOver ? (photoOver(row, i) || row) : row;
  });
  const capture = {
    schema: 'brickkit-physical-capture/1', slotId: 'D01', category, split: 'dev', sourceType: 'real-photo',
    objectId: 'stack-01', familyId: 'stack-01', capturedAt: '2026-12-18',
    expectedDims: { xStuds: 8, zStuds: 6, yPlates: 24 }, scaleReferenceNote: '1×2 标尺同框照',
    bottomMissingReason: '', truth, photos,
    ...over,
  };
  const write = (c = capture) => fs.writeFileSync(path.join(slot, 'capture.json'), JSON.stringify(c, null, 2));
  write();
  return { root, slot, capture, write, photos, images };
}

/** 按目录构造 capture（用于目录布局/链接类用例）。 */
function writeSlot(root, slotId, capture) {
  const slot = path.join(root, 'dev', slotId);
  fs.mkdirSync(path.join(slot, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(slot, 'capture.json'), JSON.stringify(capture, null, 2));
  return slot;
}

test('空草稿（A 初始空包形态）：check 必拒且列出缺口；hashes 仍可运行（不要求空日期/全 null 尺度）', async () => {
  // 与 tools/physical-kit.mjs 的 captureFor 同形态：空身份、空日期、全 null 尺度、空 file/sha/角度。
  const { root, slot } = nextRoot();
  const blankPhotos = BASE_IDS.map((id) => ({
    id, file: '', kind: id === 'bottom' ? 'bottom' : ['explode_01', 'spread'].includes(id) ? 'detail' : 'exterior',
    role: ['explode_01', 'spread'].includes(id) ? 'exploded' : 'appearance',
    azimuth: null, elevation: null, roll: null, poseSource: '', sha256: '', maskReviewed: false,
    review: { reviewer: '', date: '', subject: false, background: false, details: false, scale: false },
  }));
  const blank = {
    schema: 'brickkit-physical-capture/1', slotId: 'D01', category: 'stack', split: 'dev', sourceType: 'real-photo',
    objectId: '', familyId: '', capturedAt: '', expectedDims: { xStuds: null, zStuds: null, yPlates: null },
    scaleReferenceNote: '', bottomMissingReason: '', truth: { level: 'none', source: '' }, photos: blankPhotos,
  };
  fs.writeFileSync(path.join(slot, 'capture.json'), JSON.stringify(blank, null, 2));
  const c = checkCapture({ slotDir: slot });
  assert.equal(c.ok, false);
  assert.equal(c.manifest, null);
  const cs = codes(c);
  assert.ok(cs.includes('capture-date-missing'), JSON.stringify(cs));
  assert.ok(cs.includes('scale-measure-missing'), JSON.stringify(cs));
  assert.ok(cs.includes('capture-identity-missing'), JSON.stringify(cs));
  // hashes：空草稿可运行（不要求身份/日期/尺度/审核/机位），只回空缺项——不打开任何文件也不崩。
  // 空 file 属于行级「尚未回填」：errors 用 photo-file-invalid，且 hashes 该行 ok:false（不是全局参数错误）。
  const h = hashPhotos({ slotDir: slot });
  assert.ok(!codes(h).some((c) => ['capture-date-missing', 'capture-identity-missing', 'scale-measure-missing', 'capture-date-invalid'].includes(c)), JSON.stringify(codes(h)));
  assert.equal(h.hashes.length, BASE_IDS.length);
  for (const row of h.hashes) { assert.equal(row.ok, false); assert.equal(row.code, 'photo-file-invalid'); }
  // 空草稿不因空日期/全 null 尺度/空身份报错（这些只属于完整 check 的非空要求）。
  const hc = codes(h);
  for (const notCode of ['capture-date-missing', 'capture-identity-missing', 'scale-measure-missing', 'capture-date-invalid']) {
    assert.ok(!hc.includes(notCode), `hashes 不应对空草稿报 ${notCode}`);
  }
  void root;
});

// ── 正例：清点前（none）与清点后（part-bom）同照片均可预检 ───────────────────

test('正例：清点前 none 完整预检通过，manifest 为单对象且 file 规范化 photos/x', async () => {
  const f = await makeSlot();
  const r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.deepEqual(r.errors, []);
  assert.equal(r.manifest.schema, 'brickkit-eval-dataset/1');
  assert.equal(r.manifest.objects.length, 1);
  const o = r.manifest.objects[0];
  assert.equal(o.slotId, 'D01');
  assert.equal(o.category, 'stack');
  assert.equal(o.sourceType, 'real-photo');
  assert.equal(o.split, 'dev');
  assert.equal(o.objectId, 'stack-01');
  assert.equal(o.familyId, 'stack-01');
  assert.equal(o.capturedAt, '2026-12-18');
  assert.ok(o.expectedDims.xStuds > 0 && o.expectedDims.zStuds > 0 && o.expectedDims.yPlates > 0);
  assert.equal(o.scaleReferenceNote, '1×2 标尺同框照');
  assert.equal(o.photos.length, BASE_IDS.length);
  for (const p of o.photos) {
    assert.match(p.file, /^photos\/[A-Za-z0-9._-]+\.(png|jpg)$/, `file 必须规范为 photos/<名>：${p.file}`);
    assert.ok(!p.file.startsWith('photos/photos/'));
    assert.equal(p.sha256, f.photos.find((x) => x.id === p.id).sha256);
    assert.equal(p.split, 'dev');
    assert.equal(p.maskReviewed, true);
    assert.equal(p.poseSource, 'measured');
  }
  // 清点前：manifest 保留 none，仅替换中性说明；manifest 不声明独立来源/真值通过。
  assert.equal(o.truth.level, 'none');
  assert.equal(o.truth.source, '无逐件真值（照片预检阶段，待双人清点）');
  assert.equal(r.summary.truthLevel, 'none');
  assert.equal(r.summary.maskReviewed, BASE_IDS.length);
  // 原 capture 不被改写（只读）。
  const after = JSON.parse(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'));
  assert.equal(after.truth.level, 'none');
  assert.equal(after.truth.source, '');
});

test('正例：清点后 part-bom + manual-count-from-physical-object 原样保留，且可被 auditIntake 消费', async () => {
  const f = await makeSlot({ truth: { level: 'part-bom', source: 'manual-count-from-physical-object' } });
  const r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const o = r.manifest.objects[0];
  assert.equal(o.truth.level, 'part-bom');
  assert.equal(o.truth.source, 'manual-count-from-physical-object');
  assert.equal(r.summary.truthLevel, 'part-bom');
  // 与 phase47 的审计器互操作：manifest 已验证/泄漏通过，对象来自 real-photo + 独立来源。
  const { validateDataset, detectGroupLeakage } = await import('../src/core/optimize/dataset.js');
  const { buildEvidenceReport } = await import('../src/core/optimize/dataset-evidence.js');
  assert.equal(validateDataset(r.manifest).ok, true);
  assert.equal(detectGroupLeakage(r.manifest).ok, true);
  const ev = buildEvidenceReport(r.manifest).objects[0];
  assert.equal(ev.evidenceClass, 'independent-evidence');
  assert.equal(ev.truth.independent, true);
  assert.equal(ev.maskReview.complete, true);
  assert.equal(ev.scaleAnchor.sourceKind, 'physical-measure');
  // 同照片：清点前后照片完全一致，仅 truth 不同。
  const f2 = await makeSlot({ truth: { level: 'none', source: '' } });
  assert.deepEqual(checkCapture({ slotDir: f2.slot }).manifest.objects[0].photos, r.manifest.objects[0].photos);
});

test('正例：当天拍摄 + 当天复核 + 裸文件名兼容 → manifest 规范 photos/x；更多 detail 证据照可加', async () => {
  const ids = [...BASE_IDS, 'spread_02', 'detail_hi'];
  const f = await makeSlot({
    ids, fileStyle: 'bare',
    over: { capturedAt: TODAY },
    photoOver: (row) => ({ ...row, review: { ...row.review, date: TODAY } }),
  });
  const r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const files = r.manifest.objects[0].photos.map((p) => p.file);
  assert.ok(files.every((x) => x.startsWith('photos/') && !x.startsWith('photos/photos/')));
  assert.ok(files.includes('photos/spread_02.png') || files.includes('photos/spread_02.jpg'));
  // 追加证据照必须是 detail/detail 且仍实测机位；凭 id 不算机位照（exterior 被拒）。
  const bad = await makeSlot({ ids: [...BASE_IDS, 'detail_hi'], photoOver: (row) => (row.id === 'detail_hi' ? { ...row, kind: 'exterior' } : row) });
  assert.ok(codes(checkCapture({ slotDir: bad.slot })).includes('photo-unknown-id'));
});

test('正例：竖构图 roll=90/180/270 合法（不设 ±15° 硬否决），但仍须 measured 与合理角度范围', async () => {
  for (const roll of [90, 180, 270, -90, 0, 3]) {
    const f = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, roll } : row) });
    const r = checkCapture({ slotDir: f.slot });
    assert.equal(r.ok, true, `roll=${roll} 应合法：${JSON.stringify(r.errors)}`);
    assert.equal(r.manifest.objects[0].photos[0].roll, roll);
  }
  // 超出合理范围（|roll| > 360）与缺失仍拒绝。
  const out = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, roll: 541 } : row) });
  assert.ok(codes(checkCapture({ slotDir: out.slot })).includes('photo-pose-invalid'));
  const miss = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, roll: null } : row) });
  assert.ok(codes(checkCapture({ slotDir: miss.slot })).includes('photo-pose-missing'));
  const assumed = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, poseSource: 'assumed' } : row) });
  assert.ok(codes(checkCapture({ slotDir: assumed.slot })).includes('photo-pose-not-measured'));
  assert.equal(TOLERANCE.azimuthDeg, 20);
});

// ── 摘要与哈希 ───────────────────────────────────────────────────────────────

test('hashes：初次未填摘要可运行，只打印安全 id 与计算 SHA-256，不改记录；回填后 check 通过', async () => {
  const f = await makeSlot({ photoOver: (row) => ({ ...row, sha256: '' }) });
  const before = fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8');
  const h = hashPhotos({ slotDir: f.slot });
  assert.equal(h.ok, true, JSON.stringify(h.errors));
  assert.equal(h.hashes.length, BASE_IDS.length);
  for (const row of h.hashes) {
    assert.equal(row.ok, true);
    assert.equal(row.declaredMatches, false);
    assert.match(row.sha256, /^[0-9a-f]{64}$/);
    // hashes 只回必要安全 id、摘要与状态：不含文件路径、字节数或原声明摘要回显。
    assert.deepEqual(Object.keys(row).sort(), ['declaredMatches', 'id', 'ok', 'sha256']);
    assert.ok(!JSON.stringify(row).includes('photos/'));
  }
  assert.equal(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'), before, 'hashes 不得改记录');
  // 未回填时 check 必须拒绝（缺失摘要）。
  const c0 = checkCapture({ slotDir: f.slot });
  assert.equal(c0.ok, false);
  assert.ok(codes(c0).includes('photo-sha-missing'));

  // 人工回填：只改照片 sha256 字段。
  const cap = JSON.parse(before);
  const byId = new Map(h.hashes.map((x) => [x.id, x.sha256]));
  for (const p of cap.photos) p.sha256 = byId.get(p.id);
  fs.writeFileSync(path.join(f.slot, 'capture.json'), JSON.stringify(cap, null, 2));
  const c1 = checkCapture({ slotDir: f.slot });
  assert.equal(c1.ok, true, JSON.stringify(c1.errors));
  for (const p of c1.manifest.objects[0].photos) assert.equal(p.sha256, byId.get(p.id));
});

test('实际摘要：可解码夹具的 SHA-256 与独立计算一致（PNG/JPEG 各一）', async () => {
  const f = await makeSlot();
  const r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, true);
  for (const p of r.manifest.objects[0].photos) {
    const raw = fs.readFileSync(path.join(f.slot, p.file));
    assert.equal(p.sha256, sha256(raw), `photos[${p.id}] 摘要应与磁盘独立计算一致`);
  }
  // 解码器确实读到了 PNG 与 JPEG 两种格式。
  assert.ok(r.manifest.objects[0].photos.some((p) => p.file.endsWith('.png')));
  assert.ok(r.manifest.objects[0].photos.some((p) => p.file.endsWith('.jpg')));
});

test('摘要拒绝：修改、缺失、同字节改名、扩展名与真实格式不符', async () => {
  // 修改后摘要不符
  const a = await makeSlot();
  const img = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  fs.writeFileSync(path.join(a.slot, 'photos', 'flat_0.png'), img);
  assert.ok(codes(checkCapture({ slotDir: a.slot })).includes('photo-sha-mismatch'));

  // 同字节改名：把 flat_0.png 的字节复制成另一登记文件 dup.png（id 不同、同 kind/role），check 必须抓重复字节
  const b = await makeSlot({ photoOver: (row) => row });
  fs.copyFileSync(path.join(b.slot, 'photos', 'flat_0.png'), path.join(b.slot, 'photos', 'dup.png'));
  const capB = JSON.parse(fs.readFileSync(path.join(b.slot, 'capture.json'), 'utf8'));
  capB.photos[2] = { ...capB.photos[2], file: 'photos/dup.png' };
  fs.writeFileSync(path.join(b.slot, 'capture.json'), JSON.stringify(capB, null, 2));
  const rb = checkCapture({ slotDir: b.slot });
  assert.equal(rb.ok, false);
  assert.ok(codes(rb).includes('photo-duplicate-bytes'), JSON.stringify(codes(rb)));

  // 扩展名与真实格式不符：PNG 字节写成 flat_0.jpg
  const c = await makeSlot();
  fs.copyFileSync(path.join(c.slot, 'photos', 'flat_0.png'), path.join(c.slot, 'photos', 'flat_0.jpg'));
  const capC = JSON.parse(fs.readFileSync(path.join(c.slot, 'capture.json'), 'utf8'));
  capC.photos[0].file = 'photos/flat_0.jpg';
  capC.photos[0].sha256 = sha256(fs.readFileSync(path.join(c.slot, 'photos', 'flat_0.jpg')));
  fs.writeFileSync(path.join(c.slot, 'capture.json'), JSON.stringify(capC, null, 2));
  assert.ok(codes(checkCapture({ slotDir: c.slot })).includes('photo-format-mismatch'));
});

// ── 负例：路径/文件名/注入/特殊设备名/非图片/损坏/过大 ──────────────────────

test('路径安全：越界、绝对路径、Windows 分隔符、控制字符、特殊设备名、photos 前缀注入全拒且不回显', async () => {
  const unsafeFiles = [
    '../outside.png', 'photos/../outside.png', '/etc/passwd.png', 'C:outside.png', 'C:/x/flat_0.png',
    'photos\\flat_0.png', 'photos/sub/flat_0.png', 'photos/photos/flat_0.png', 'photos/flat_0.png.exe',
    'CON.png', 'photos/NUL.jpg', 'photos/COM1.png', 'photos/LPT9.png', 'photos/aux.png', 'photos/trailing .png',
    'photos/flat_0.png.', 'photos/flat\x01_0.png', 'photos/flat_0.png\x00.txt', '  photos/flat_0.png  ',
    'photos/flat_0.png/', 'photos//flat_0.png', 'photos/..', 'photos/.', 'photos/', '',
  ];
  for (const file of unsafeFiles) {
    const f = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, file } : row) });
    const r = checkCapture({ slotDir: f.slot });
    assert.equal(r.ok, false, `file=${JSON.stringify(file)} 必须被拒`);
    assert.ok(codes(r).includes('photo-file-invalid'), `file=${JSON.stringify(file)}：${codes(r)}`);
    // 错误不得回显危险输入/路径。
    const text = JSON.stringify(r);
    assert.ok(!text.includes('\u0000') && !text.includes('../outside') && !text.includes('C:/x') && !text.includes('C:outside'), '错误不得回显路径');
    assert.ok(!text.includes('CON.png') && !text.includes('NUL.jpg'), '错误不得回显特殊设备名');
  }
  // 路径函数本身：photos/x 通过、裸 x 兼容并规范化。
  assert.equal(parsePhotoPath('photos/flat_0.png').normalized, 'photos/flat_0.png');
  assert.equal(parsePhotoPath('flat_0.png').normalized, 'photos/flat_0.png');
  assert.equal(parsePhotoPath('photos/flat_0.png').ok, true);
  assert.equal(parsePhotoPath('../x.png').ok, false);
  assert.equal(fileStringIssue('photos/x.png'), null);
  assert.equal(windowsReservedIssue('CON.png') !== null, true);
});

test('链接/junction 拒绝：槽目录、photos/、照片文件、capture.json 四类链接都失败关闭', async (t) => {
  // 用 Windows junction（无需管理员权限）覆盖目录链接；文件级 symlink 若本机无权限则单独标记跳过。
  let junctionOk = true;
  try {
    const probe = fs.mkdtempSync(path.join(TMP, 'probe-'));
    fs.mkdirSync(path.join(probe, 'd'));
    fs.symlinkSync(path.join(probe, 'd'), path.join(probe, 'j'), 'junction');
    fs.rmSync(probe, { recursive: true, force: true });
  } catch { junctionOk = false; }

  // 1) 照片文件：优先真 symlink；没有权限时用 junction 目录冒充照片文件名不可能（文件级 junction 只对目录），
  //    故用「photos/ 目录本身是 junction」的用例覆盖目录级逃逸；文件级 symlink 有权限时也跑。
  const f = await makeSlot();
  const outsideDir = path.join(f.root, 'outside-dir');
  fs.mkdirSync(outsideDir);
  const outsidePng = path.join(outsideDir, 'flat_0.png');
  fs.copyFileSync(path.join(f.slot, 'photos', 'flat_0.png'), outsidePng);
  fs.rmSync(path.join(f.slot, 'photos', 'flat_0.png'));
  let fileLinkMade = false;
  try { fs.symlinkSync(outsidePng, path.join(f.slot, 'photos', 'flat_0.png'), 'file'); fileLinkMade = true; } catch { fileLinkMade = false; }
  if (fileLinkMade) {
    const r = checkCapture({ slotDir: f.slot });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('photo-file-link'), JSON.stringify(codes(r)));
  }
  // 2) photos/ 是 junction（指向槽外的同内容目录）
  if (junctionOk) {
    const g = await makeSlot();
    const gPhotos = path.join(g.root, 'real-photos');
    fs.renameSync(path.join(g.slot, 'photos'), gPhotos);
    fs.symlinkSync(gPhotos, path.join(g.slot, 'photos'), 'junction');
    const r = checkCapture({ slotDir: g.slot });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('photos-dir-link'), JSON.stringify(codes(r)));
    // 3) 槽目录本身是 junction（经 alias 路径）
    const alias = path.join(f.root, 'dev', 'D02');
    fs.symlinkSync(f.slot, alias, 'junction');
    const cap2 = JSON.parse(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'));
    cap2.slotId = 'D02';
    fs.writeFileSync(path.join(f.slot, 'capture.json'), JSON.stringify(cap2, null, 2));
    const ra = checkCapture({ slotDir: alias });
    assert.equal(ra.ok, false);
    assert.ok(codes(ra).includes('slot-link'), JSON.stringify(codes(ra)));
    // 4) capture.json 是 junction 不行（只对目录）；用「照片文件是 junction 到目录」——也是链接，须拒。
    const h = await makeSlot();
    const hPhotos = path.join(h.root, 'real-photos');
    fs.renameSync(path.join(h.slot, 'photos'), hPhotos);
    fs.symlinkSync(hPhotos, path.join(h.slot, 'photos'), 'junction');
    fs.rmSync(path.join(h.slot, 'photos'));
    fs.symlinkSync(hPhotos, path.join(h.slot, 'photos'), 'junction');
    const rh = checkCapture({ slotDir: h.slot });
    assert.equal(rh.ok, false);
    assert.ok(codes(rh).includes('photos-dir-link'), JSON.stringify(codes(rh)));
  }
  if (!junctionOk && !fileLinkMade) t.skip('当前环境无符号链接/junction 权限');
});

test('非图片/内容损坏/截断/过大/空文件：拒绝读取并给脱敏失败码', async () => {
  // 文本冒充 PNG
  const a = await makeSlot();
  fs.writeFileSync(path.join(a.slot, 'photos', 'flat_0.png'), 'not an image at all........');
  let r = checkCapture({ slotDir: a.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('photo-not-image'), JSON.stringify(codes(r)));
  // 截断 PNG（去掉 IEND）
  const b = await makeSlot();
  const png = fs.readFileSync(path.join(b.slot, 'photos', 'flat_0.png'));
  fs.writeFileSync(path.join(b.slot, 'photos', 'flat_0.png'), png.subarray(0, png.length - 12));
  r = checkCapture({ slotDir: b.slot });
  assert.ok(codes(r).includes('photo-not-image'), JSON.stringify(codes(r))); // 签名层缺 IEND
  // 像素内容损坏（CRC/IDAT 破坏）：解码器拒绝
  const c = await makeSlot();
  const badPng = Buffer.from(fs.readFileSync(path.join(c.slot, 'photos', 'flat_0.png')));
  badPng[badPng.length - 40] ^= 0xff;
  fs.writeFileSync(path.join(c.slot, 'photos', 'flat_0.png'), badPng);
  r = checkCapture({ slotDir: c.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('photo-decode-failed'), JSON.stringify(codes(r)));
  // 截断 JPEG（去 EOI）
  const d = await makeSlot({ exts: ['jpg', ...BASE_IDS.slice(1).map(() => 'png')] });
  const jpg = fs.readFileSync(path.join(d.slot, 'photos', 'flat_0.jpg'));
  fs.writeFileSync(path.join(d.slot, 'photos', 'flat_0.jpg'), jpg.subarray(0, jpg.length - 2));
  r = checkCapture({ slotDir: d.slot });
  assert.ok(codes(r).includes('photo-not-image'), JSON.stringify(codes(r)));
  // 空文件
  const e = await makeSlot();
  fs.writeFileSync(path.join(e.slot, 'photos', 'flat_0.png'), '');
  r = checkCapture({ slotDir: e.slot });
  assert.ok(codes(r).includes('photo-empty'), JSON.stringify(codes(r)));
  // 过大：capture.json 超限（用大字符串）
  const f = await makeSlot();
  const cap = JSON.parse(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'));
  cap.note = 'x'.repeat(300 * 1024);
  fs.writeFileSync(path.join(f.slot, 'capture.json'), JSON.stringify(cap));
  r = checkCapture({ slotDir: f.slot });
  assert.ok(codes(r).includes('capture-too-large'), JSON.stringify(codes(r)));
  // 缺失文件、目录冒充文件
  const g = await makeSlot();
  fs.rmSync(path.join(g.slot, 'photos', 'flat_0.png'));
  assert.ok(codes(checkCapture({ slotDir: g.slot })).includes('photo-file-missing'));
  const h = await makeSlot();
  fs.rmSync(path.join(h.slot, 'photos', 'flat_0.png'));
  fs.mkdirSync(path.join(h.slot, 'photos', 'flat_0.png'));
  assert.ok(codes(checkCapture({ slotDir: h.slot })).includes('photo-file-not-regular'));
});

// ── 元数据：越权覆盖/split/source/身份/字段 ───────────────────────────────────

test('越权覆盖拒绝：holdout、其他 split/source 覆盖、未知字段、身份非法、槽不匹配', async () => {
  const cases = [
    ['split holdout', { over: { split: 'holdout' } }, 'capture-split-not-dev'],
    ['split dev-other', { over: { split: 'validation' } }, 'capture-split-not-dev'],
    ['sourceType synthetic', { over: { sourceType: 'synthetic-render' } }, 'capture-source-not-real-photo'],
    ['sourceType manual', { over: { sourceType: 'real-manual' } }, 'capture-source-not-real-photo'],
    ['photo.split 覆盖', { photoOver: (row, i) => (i === 0 ? { ...row, split: 'dev' } : row) }, 'capture-override-forbidden'],
    ['photo.split holdout', { photoOver: (row, i) => (i === 0 ? { ...row, split: 'holdout' } : row) }, 'capture-override-forbidden'],
    ['photo.sourceType 覆盖', { photoOver: (row, i) => (i === 0 ? { ...row, sourceType: 'real-photo' } : row) }, 'capture-override-forbidden'],
    ['truth.split 覆盖', { truth: { level: 'none', source: '', split: 'holdout' } }, 'capture-override-forbidden'],
    ['顶层未知字段', { over: { extra: 1 } }, 'capture-unknown-field'],
    ['schema 不对', { over: { schema: 'other/1' } }, 'capture-schema-invalid'],
    ['slotId 非法', { over: { slotId: 'D21' } }, 'capture-slot-id-invalid'],
    ['category 非法', { over: { category: 'misc' } }, 'capture-category-invalid'],
    ['objectId 路径', { over: { objectId: 'a/b' } }, 'capture-identity-invalid'],
    ['objectId 冒号', { over: { objectId: 'C:x' } }, 'capture-identity-invalid'],
    ['objectId 控制字符', { over: { objectId: 'a\u0001b' } }, 'capture-identity-invalid'],
    ['objectId 用槽号', { over: { objectId: 'D01' } }, 'capture-identity-invalid'],
    ['familyId 空', { over: { familyId: '' } }, 'capture-identity-missing'],
    ['familyId 用槽号', { over: { familyId: 'D01' } }, 'capture-identity-invalid'],
    ['truth.level part-bom 但 source 空', { truth: { level: 'part-bom', source: '' } }, 'capture-truth-source-invalid'],
    ['truth.level part-bom 但 source 合成', { truth: { level: 'part-bom', source: 'synthetic-render-of-known-model' } }, 'capture-truth-source-invalid'],
    ['truth.level connection-graph', { truth: { level: 'connection-graph', source: 'manual-count-from-physical-object' } }, 'capture-truth-level-invalid'],
    ['truth.level none 但 source 独立来源', { truth: { level: 'none', source: 'manual-count-from-physical-object' } }, 'capture-truth-source-invalid'],
    ['capturedAt 空（完整 check 必须非空）', { over: { capturedAt: '' } }, 'capture-date-missing'],
    ['capturedAt 未来', { over: { capturedAt: '2999-01-01' } }, 'capture-date-invalid'],
    ['capturedAt 不存在的日期', { over: { capturedAt: '2026-02-30' } }, 'capture-date-invalid'],
  ];
  for (const [label, opts, code] of cases) {
    const f = await makeSlot(opts);
    const r = checkCapture({ slotDir: f.slot });
    assert.equal(r.ok, false, `${label} 必须被拒`);
    assert.ok(codes(r).includes(code), `${label}：期望 ${code}，实际 ${codes(r)}`);
    assert.ok(!JSON.stringify(r).includes('a\u0001b'), '不得回显控制字符输入');
  }
});

test('槽目录布局/绑定：非 D01..D20、不在 dev/ 下、与 plan.json 不一致', async () => {
  // 槽目录名不合法
  const okF = await makeSlot();
  const bad = path.join(okF.root, 'dev', 'X1');
  fs.mkdirSync(path.join(bad, 'photos'), { recursive: true });
  fs.copyFileSync(path.join(okF.slot, 'capture.json'), path.join(bad, 'capture.json'));
  let r = checkCapture({ slotDir: bad });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('slot-id-invalid'), JSON.stringify(codes(r)));
  // 不在 dev/ 下
  const other = path.join(okF.root, 'shelf', 'D01');
  fs.mkdirSync(path.join(other, 'photos'), { recursive: true });
  fs.copyFileSync(path.join(okF.slot, 'capture.json'), path.join(other, 'capture.json'));
  fs.cpSync(path.join(okF.slot, 'photos'), path.join(other, 'photos'), { recursive: true });
  r = checkCapture({ slotDir: other });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('slot-layout-invalid'), JSON.stringify(codes(r)));
  // plan.json 类别不一致（可选绑定：存在即核对）
  const planF = await makeSlot({ category: 'stack' });
  fs.writeFileSync(path.join(planF.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'mechanism' }] }));
  r = checkCapture({ slotDir: planF.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('category-slot-mismatch'), JSON.stringify(codes(r)));
  // plan 中无该槽
  const planG = await makeSlot();
  fs.writeFileSync(path.join(planG.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D02', category: 'stack' }] }));
  r = checkCapture({ slotDir: planG.slot });
  assert.ok(codes(r).includes('slot-not-in-plan'), JSON.stringify(codes(r)));
  // slotId 与目录名不一致
  const mismatch = await makeSlot({ over: { slotId: 'D02' } });
  r = checkCapture({ slotDir: mismatch.slot });
  assert.ok(codes(r).includes('slot-id-mismatch'), JSON.stringify(codes(r)));
});

// ── 覆盖度：五面 / 底面原因 / 拆解平铺 / 机关 ─────────────────────────────────

// ── 边界修正回归：父级链接 / 损坏计划 / 非法类别 / 正常槽 ─────────────────

test('父级链接：另一个包/dev 指向自建空包 dev 的 junction → 槽所在包根/dev/槽三级边界拒绝，不读 capture.json', async () => {
  // 项目有自己的临时根；另建「另一个包」：copy 一个完整自建槽到 other/dev/D01，然后把 other/dev 设为指向它自己的
  // 另一份 dev 的 junction，模拟「临时根/另一个包/dev 指向自建空包 dev」的逃逸；槽路径的解析越界被拒。
  let junctionOk = true;
  try {
    const probe = path.join(TMP, 'probe-j');
    fs.mkdirSync(path.join(probe, 'd'), { recursive: true });
    fs.symlinkSync(path.join(probe, 'd'), path.join(probe, 'j'), 'junction');
    fs.rmSync(probe, { recursive: true, force: true });
  } catch { junctionOk = false; }
  if (!junctionOk) return; // 无 junction 权限的环境无法构造该用例

  // 真实槽（自建）放在 own/ 包；另一个包 other/ 的 dev 做成指向 own/dev 的 junction。
  const own = await makeSlot();
  const ownRoot = own.root; // .../cN  → 这里 ownRoot 下是 dev/D01
  const otherRoot = path.join(TMP, `other-${Date.now()}`);
  fs.mkdirSync(otherRoot, { recursive: true });
  // other/dev 用 junction 指向 own 的 dev
  fs.symlinkSync(path.join(ownRoot, 'dev'), path.join(otherRoot, 'dev'), 'junction');
  // other 的包根里没有 plan.json（独立槽形态），但 dev 本身是链接 → 应在读取 capture.json 之前拒绝。
  const escapedSlot = path.join(otherRoot, 'dev', 'D01');
  const r = checkCapture({ slotDir: escapedSlot });
  assert.equal(r.ok, false, '包内 dev 是 junction 时必须拒绝');
  assert.equal(r.manifest, null);
  assert.ok(codes(r).some((c) => c === 'dev-dir-link'), `期望 dev-dir-link，实际 ${codes(r)}`);
  assert.ok(!codes(r).includes('photo-file-missing') && !codes(r).includes('photo-sha-missing'), '不得深入读取照片/摘要');

  // 另一变体：整个包根是 junction（指向 ownRoot）→ package-root-link，同样在读取前拒。
  const aliasRoot = path.join(TMP, `alias-root-${Date.now()}`);
  fs.symlinkSync(ownRoot, aliasRoot, 'junction');
  const r2 = checkCapture({ slotDir: path.join(aliasRoot, 'dev', 'D01') });
  assert.equal(r2.ok, false);
  assert.ok(codes(r2).includes('package-root-link'), `期望 package-root-link，实际 ${codes(r2)}`);
  assert.equal(r2.manifest, null);

  // 同级变体：槽本身是 junction 指向 own 的槽 → 仍被 slot-link 拒。
  const aliasSlot = path.join(otherRoot, 'dev', 'D99');
  let madeSlotLink = false;
  try { fs.symlinkSync(own.slot, aliasSlot, 'junction'); madeSlotLink = true; } catch { madeSlotLink = false; }
  if (madeSlotLink) {
    const r3 = checkCapture({ slotDir: aliasSlot });
    assert.equal(r3.ok, false);
  }
  // hashes 同样先校验边界（不读 capture.json/照片）。
  const h = hashPhotos({ slotDir: escapedSlot });
  assert.equal(h.ok, false);
  assert.ok(codes(h).includes('dev-dir-link'), JSON.stringify(codes(h)));
  assert.deepEqual(h.hashes, []);

  // 正常槽仍通过（独立无计划）。
  const okR = checkCapture({ slotDir: own.slot });
  assert.equal(okR.ok, true, JSON.stringify(okR.errors));
});

test('损坏/异常 plan.json 失败关闭（只有不存在 ENOENT 才按独立槽放行）：链接、非文件、过大、坏 JSON、结构无效、重复、类别非法', async () => {
  // 1) 有效 plan（与 capture.category 一致）→ 通过
  const good = await makeSlot({ category: 'stack' });
  fs.writeFileSync(path.join(good.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'stack' }] }));
  let r = checkCapture({ slotDir: good.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));

  // 2) 不存在 plan.json（ENOENT）→ 独立槽，通过
  const standalone = await makeSlot({ category: 'stack' });
  assert.equal(fs.existsSync(path.join(standalone.root, 'plan.json')), false);
  r = checkCapture({ slotDir: standalone.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));

  // 3) 坏 JSON → plan-json-invalid
  const badJson = await makeSlot();
  fs.writeFileSync(path.join(badJson.root, 'plan.json'), '{ not json ');
  r = checkCapture({ slotDir: badJson.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('plan-json-invalid'), JSON.stringify(codes(r)));

  // 4) 结构无效（slots 缺失/不是数组）→ plan-invalid
  for (const bad of [{}, { slots: 'x' }, { slots: [1, 2] }, []]) {
    const f = await makeSlot();
    fs.writeFileSync(path.join(f.root, 'plan.json'), JSON.stringify(bad));
    const rr = checkCapture({ slotDir: f.slot });
    assert.equal(rr.ok, false, JSON.stringify(bad));
    assert.ok(codes(rr).includes('plan-invalid'), `${JSON.stringify(bad)}: ${codes(rr)}`);
  }

  // 5) 重复匹配当前槽 → plan-slot-duplicate
  const dup = await makeSlot();
  fs.writeFileSync(path.join(dup.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'stack' }, { id: 'D01', category: 'stack' }] }));
  r = checkCapture({ slotDir: dup.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('plan-slot-duplicate'), JSON.stringify(codes(r)));

  // 6) 类别非法（不在 CATEGORY_ORDER）→ plan-category-invalid（固定文案，不回显原值）
  const badCat = await makeSlot();
  fs.writeFileSync(path.join(badCat.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'not-a-category' }] }));
  r = checkCapture({ slotDir: badCat.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('plan-category-invalid'), JSON.stringify(codes(r)));
  assert.ok(!JSON.stringify(r).includes('not-a-category'), '不得回显 plan 原始类别值');

  // 7) 过大 → plan-too-large
  const tooBig = await makeSlot();
  fs.writeFileSync(path.join(tooBig.root, 'plan.json'), ' '.repeat(300 * 1024));
  r = checkCapture({ slotDir: tooBig.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('plan-too-large'), JSON.stringify(codes(r)));

  // 8) plan.json 是目录 → plan-not-regular
  const dirPlan = await makeSlot();
  fs.mkdirSync(path.join(dirPlan.root, 'plan.json'));
  r = checkCapture({ slotDir: dirPlan.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('plan-not-regular'), JSON.stringify(codes(r)));

  // 9) plan.json 是符号链接/junction → plan-link（有链接权限时）
  let linkOk = true;
  try {
    const probe = path.join(TMP, 'probe-pl');
    fs.mkdirSync(probe, { recursive: true });
    fs.writeFileSync(path.join(probe, 'x'), '{}');
    fs.symlinkSync(path.join(probe, 'x'), path.join(probe, 'l'), 'file');
    fs.rmSync(probe, { recursive: true, force: true });
  } catch { linkOk = false; }
  if (linkOk) {
    const linkPlan = await makeSlot();
    fs.writeFileSync(path.join(linkPlan.root, 'real-plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'stack' }] }));
    fs.symlinkSync(path.join(linkPlan.root, 'real-plan.json'), path.join(linkPlan.root, 'plan.json'), 'file');
    r = checkCapture({ slotDir: linkPlan.slot });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('plan-link'), JSON.stringify(codes(r)));
  }

  // hashes 同样先验 plan 再碰图片：损坏 plan 时返回 plan 错误、hashes 为空。
  const hbad = await makeSlot();
  fs.writeFileSync(path.join(hbad.root, 'plan.json'), '{broken');
  const h = hashPhotos({ slotDir: hbad.slot });
  assert.equal(h.ok, false);
  assert.ok(codes(h).includes('plan-json-invalid'), JSON.stringify(codes(h)));
  assert.deepEqual(h.hashes, []);
});

test('category-slot-mismatch 文案不拼接 plan 原值：PRIVATE_TEST_MARKER 不出现在 stdout/stderr', async () => {
  const MARKER = 'PRIVATE_TEST_MARKER';
  const f = await makeSlot({ category: 'stack' });
  fs.writeFileSync(path.join(f.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: MARKER }] }));
  // 错误 JSON 固定通用文案，不含原值
  const r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, false);
  assert.ok(!JSON.stringify(r).includes(MARKER), '错误 JSON 不得包含 plan 原值');
  // 同一 plan 但类别合法却与 capture 不一致（stack vs mechanism）：也不拼 plan 原值
  const f2 = await makeSlot({ category: 'stack' });
  fs.writeFileSync(path.join(f2.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'mechanism' }] }));
  const r2 = checkCapture({ slotDir: f2.slot });
  assert.equal(r2.ok, false);
  assert.ok(codes(r2).includes('category-slot-mismatch'), JSON.stringify(codes(r2)));
  assert.ok(!JSON.stringify(r2).includes('mechanism'), '不拼入 plan 原类别值');

  // CLI：stdout/stderr 均不含哨兵
  for (const planCategory of [MARKER, 'mechanism']) {
    const g = await makeSlot({ category: 'stack' });
    fs.writeFileSync(path.join(g.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: planCategory }] }));
    const cli = runCli(['check', '--slot', g.slot]);
    assert.equal(cli.status, 2);
    const combined = `${cli.stdout}\n${cli.stderr}`;
    assert.ok(!combined.includes(MARKER), 'CLI stdout/stderr 不得包含哨兵');
    assert.ok(!combined.includes('mechanism'), 'CLI 不得回显 plan 原类别值');
    // stdout 必须是纯 JSON（stderr 无内容或可解析时一并忽略）；不得是日志噪声。
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(Array.isArray(parsed.errors) && parsed.errors.length > 0, '应输出通用错误 JSON');
    assert.equal(parsed.manifest, null);
    if (planCategory === 'mechanism') {
      assert.ok(parsed.errors.some((e) => e.code === 'category-slot-mismatch'), '应报类别不符，且不拼接原值');
    } else {
      assert.ok(parsed.errors.some((e) => e.code === 'plan-category-invalid'), '应报 plan 类别非法');
    }
  }
  // 正常槽（含独立无计划）CLI 仍成功 exit 0
  const okSlot = await makeSlot({ category: 'stack' });
  const okCli = runCli(['check', '--slot', okSlot.slot]);
  assert.equal(okCli.status, 0, okCli.stderr);
  const okPlan = await makeSlot({ category: 'stack' });
  fs.writeFileSync(path.join(okPlan.root, 'plan.json'), JSON.stringify({ schema: 'brickkit-physical-plan/1', slots: [{ id: 'D01', category: 'stack' }] }));
  const okPlanCli = runCli(['check', '--slot', okPlan.slot]);
  assert.equal(okPlanCli.status, 0, okPlanCli.stderr);
});

test('覆盖度：缺机位、底面原因缺失/冲突、缺拆解/平铺、机关类开闭缺失或误放', async () => {
  const drop = async (ids, cat = 'stack') => (await makeSlot({ ids, category: cat })).slot;
  for (const id of ['flat_0', 'flat_90', 'flat_180', 'flat_270']) {
    const f = await makeSlot({ ids: BASE_IDS.filter((x) => x !== id) });
    const r = checkCapture({ slotDir: f.slot });
    if (id === 'bottom' || id === 'spread' || id === 'explode_01') continue;
    assert.ok(codes(r).includes('coverage-flat-missing'), id + ': ' + codes(r));
  }
  assert.ok(codes(checkCapture({ slotDir: await drop(BASE_IDS.filter((x) => x !== 'top')) })).includes('coverage-top-missing'));
  assert.ok(codes(checkCapture({ slotDir: await drop(BASE_IDS.filter((x) => x !== 'explode_01')) })).includes('coverage-explode-missing'));
  assert.ok(codes(checkCapture({ slotDir: await drop(BASE_IDS.filter((x) => x !== 'spread')) })).includes('coverage-spread-missing'));

  // 底面：删掉 bottom 且不写原因 → 拒绝；写原因 → 通过；同时有照片与原因 → 冲突。
  const noBottom = await makeSlot({ ids: BASE_IDS.filter((x) => x !== 'bottom') });
  let r = checkCapture({ slotDir: noBottom.slot });
  assert.ok(codes(r).includes('bottom-missing-reason'), JSON.stringify(codes(r)));
  const withReason = await makeSlot({ ids: BASE_IDS.filter((x) => x !== 'bottom'), over: { bottomMissingReason: '底板粘在展示架上，不能翻过来' } });
  r = checkCapture({ slotDir: withReason.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.summary.hasBottom, false);
  const conflict = await makeSlot({ over: { bottomMissingReason: '粘在展示架上' } });
  assert.ok(codes(checkCapture({ slotDir: conflict.slot })).includes('bottom-reason-conflict'));

  // mechanism 类：缺 closed/open 拒绝；stack 类放 closed 拒绝。
  const mech0 = await makeSlot({ ids: BASE_IDS.filter((x) => x !== 'bottom'), category: 'mechanism', over: { bottomMissingReason: '粘在展示架上' } });
  r = checkCapture({ slotDir: mech0.slot });
  assert.ok(codes(r).includes('coverage-mechanism-missing'), JSON.stringify(codes(r)));
  const mechOk = await makeSlot({
    ids: [...BASE_IDS.filter((x) => x !== 'bottom'), 'closed', 'open'], category: 'mechanism', over: { bottomMissingReason: '粘在展示架上' },
  });
  r = checkCapture({ slotDir: mechOk.slot });
  assert.equal(r.ok, true, JSON.stringify(r.errors));

  // 非 mechanism 放 closed
  const badMech = await makeSlot({ photoOver: (row) => row, ids: [...BASE_IDS, 'closed'] });
  r = checkCapture({ slotDir: badMech.slot });
  assert.ok(codes(r).includes('photo-category-mismatch'), JSON.stringify(codes(r)));
});

// ── 机位容差：方位/俯仰依据拍摄规范；不默认相机角度 ─────────────────────────

test('机位容差：方位 ±20°、平视 −10..15°、顶视 70..90°、底视 −90..−70°；null/缺省/非实测全拒', async () => {
  const at = async (id, [az, el]) => (await makeSlot({ photoOver: (row) => (row.id === id ? { ...row, azimuth: az, elevation: el } : row) })).slot;
  assert.equal(TOLERANCE.azimuthDeg, 20);
  // 平视方位：20 差内通过，21 差拒绝
  assert.equal(checkCapture({ slotDir: await at('flat_0', [20, 10]) }).ok, true);
  assert.equal(checkCapture({ slotDir: await at('flat_0', [340, -10]) }).ok, true);
  assert.ok(codes(checkCapture({ slotDir: await at('flat_0', [21, 0]) })).includes('photo-azimuth-out-of-tolerance'));
  assert.ok(codes(checkCapture({ slotDir: await at('flat_90', [111, 0]) })).includes('photo-azimuth-out-of-tolerance'));
  assert.ok(codes(checkCapture({ slotDir: await at('flat_180', [201, 0]) })).includes('photo-azimuth-out-of-tolerance'));
  assert.ok(codes(checkCapture({ slotDir: await at('flat_270', [291, 0]) })).includes('photo-azimuth-out-of-tolerance'));
  // 平视俯角
  assert.equal(checkCapture({ slotDir: await at('flat_0', [0, 15]) }).ok, true);
  assert.equal(checkCapture({ slotDir: await at('flat_0', [0, -10]) }).ok, true);
  assert.ok(codes(checkCapture({ slotDir: await at('flat_0', [0, 16]) })).includes('photo-elevation-out-of-tolerance'));
  assert.ok(codes(checkCapture({ slotDir: await at('flat_0', [0, -11]) })).includes('photo-elevation-out-of-tolerance'));
  // 顶视
  assert.equal(checkCapture({ slotDir: await at('top', [0, 70]) }).ok, true);
  assert.equal(checkCapture({ slotDir: await at('top', [0, 90]) }).ok, true);
  assert.ok(codes(checkCapture({ slotDir: await at('top', [0, 69]) })).includes('photo-elevation-out-of-tolerance'));
  // 底视
  assert.equal(checkCapture({ slotDir: await at('bottom', [0, -90]) }).ok, true);
  assert.equal(checkCapture({ slotDir: await at('bottom', [0, -70]) }).ok, true);
  assert.ok(codes(checkCapture({ slotDir: await at('bottom', [0, -60]) })).includes('photo-elevation-out-of-tolerance'));
  // 未实测：null/空串 poseSource/assumed/inferred
  for (const patch of [{ azimuth: null }, { elevation: null }, { roll: null }, { poseSource: '' }, { poseSource: 'assumed' }, { poseSource: 'inferred' }]) {
    const f = await makeSlot({ photoOver: (row, i) => (i === 1 ? { ...row, ...patch } : row) });
    const r = checkCapture({ slotDir: f.slot });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(codes(r).includes('photo-pose-missing') || codes(r).includes('photo-pose-not-measured'), JSON.stringify(codes(r)));
  }
  // 机关/拆解/平铺照同样不得默认角度
  const f = await makeSlot({ photoOver: (row) => (row.id === 'open' ? { ...row, azimuth: null } : row), ids: [...BASE_IDS, 'closed', 'open'] });
  assert.ok(codes(checkCapture({ slotDir: f.slot })).includes('photo-pose-missing'));
});

// ── 掩膜四项 + 复核别名 + 真实日期 ────────────────────────────────────────────

test('掩膜与复核：四项缺一即拒；maskReviewed=true 不能单凭；别名/日期非法；复核早于拍摄', async () => {
  const patchReview = async (patch) => (await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, review: { ...row.review, ...patch } } : row) })).slot;
  for (const key of ['subject', 'background', 'details', 'scale']) {
    const r = checkCapture({ slotDir: await patchReview({ [key]: false }) });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('review-check-missing'), key + ': ' + codes(r));
    assert.ok(codes(r).includes('mask-reviewed-unproven'), key + ': ' + codes(r));
  }
  // review 四项过但 maskReviewed=false → 矛盾 + 未审
  const f = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, maskReviewed: false } : row) });
  const r = checkCapture({ slotDir: f.slot });
  assert.ok(codes(r).includes('mask-flag-inconsistent'));
  assert.ok(codes(r).includes('mask-not-reviewed'));
  // 复核别名：真实姓名/非法字符/空值拒绝；错误不回显姓名
  const realName = await patchReview({ reviewer: '张三' });
  const rr = checkCapture({ slotDir: realName });
  assert.ok(codes(rr).includes('review-reviewer-invalid'));
  assert.ok(!JSON.stringify(rr).includes('张三'), '错误不得回显真实姓名');
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ reviewer: 'a/b' }) })).includes('review-reviewer-invalid'));
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ reviewer: '' }) })).includes('review-reviewer-missing'));
  // 日期：不存在的日历日、未来、空值拒绝；当天可用；复核不能早于拍摄。
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ date: '2026-02-30' }) })).includes('review-date-invalid'));
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ date: '2026-13-01' }) })).includes('review-date-invalid'));
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ date: '2999-01-01' }) })).includes('review-date-invalid'));
  assert.ok(codes(checkCapture({ slotDir: await patchReview({ date: '' }) })).includes('review-date-missing'));
  const early = await makeSlot({ photoOver: (row) => ({ ...row, review: { ...row.review, date: '2026-12-17' } }), over: { capturedAt: '2026-12-18' } });
  assert.ok(codes(checkCapture({ slotDir: early.slot })).includes('review-date-before-capture'));
  const sameDay = await makeSlot({ photoOver: (row) => ({ ...row, review: { ...row.review, date: TODAY } }), over: { capturedAt: TODAY } });
  assert.equal(checkCapture({ slotDir: sameDay.slot }).ok, true);
});

// ── 尺度与独立来源类型 ───────────────────────────────────────────────────────

test('尺度：缺轴/半截/字符串/空说明/合成推导/待测全拒；实物实测才通过', async () => {
  const withDims = async (patch) => (await makeSlot({ over: patch })).slot;
  // 三轴都 null（未实测）：空草稿只对 hashes 合法（可回填），完整 check 必须拒绝。
  const allNull = await makeSlot({ over: { expectedDims: { xStuds: null, zStuds: null, yPlates: null } } });
  const rn = checkCapture({ slotDir: allNull.slot });
  assert.equal(rn.ok, false, '全 null 尺度不得通过完整 check');
  assert.ok(codes(rn).includes('scale-measure-missing'), JSON.stringify(codes(rn)));
  const hAllNull = hashPhotos({ slotDir: allNull.slot });
  assert.equal(hAllNull.ok, true, '全 null 尺度在 hashes 阶段仍可回填哈希');
  assert.equal(hAllNull.hashes.length, BASE_IDS.length);
  // 其它：拒绝
  const bad = [
    [{ expectedDims: { xStuds: 8, zStuds: null, yPlates: 24 } }, 'scale-dims-partial'],
    [{ expectedDims: { xStuds: 8, zStuds: 6 } }, 'scale-dims-invalid'],
    [{ expectedDims: { xStuds: '8', zStuds: 6, yPlates: 24 } }, 'scale-dims-invalid'],
    [{ expectedDims: { xStuds: 8, zStuds: 0, yPlates: 24 } }, 'scale-dims-invalid'],
    [{ expectedDims: { xStuds: 8, zStuds: 6, yPlates: 24, w: 1 } }, 'scale-dims-invalid'],
    [{ expectedDims: null }, 'scale-dims-missing'],
    [{ scaleReferenceNote: '' }, 'scale-note-missing'],
    [{ scaleReferenceNote: 'synthetic-render-of-known-model' }, 'scale-source-not-physical'],
    [{ scaleReferenceNote: '1×2 标尺同框照（待测）' }, 'scale-source-not-physical'],
    [{ scaleReferenceNote: '尚未人工实测' }, 'scale-source-not-physical'],
    [{ scaleReferenceNote: '模型推导尺寸' }, 'scale-source-not-physical'],
  ];
  for (const [patch, code] of bad) {
    const r = checkCapture({ slotDir: await withDims(patch) });
    assert.equal(r.ok, false, JSON.stringify(patch));
    assert.ok(codes(r).includes(code), `${JSON.stringify(patch)} 期望 ${code}，实际 ${codes(r)}`);
  }
  // 实物实测口径（含 1×2 标尺同框照 / 人工实测 / 实测三轴）通过
  for (const note of ['1×2 标尺同框照', '人工实测三轴', 'caliper 实测', '实测三轴：游标卡尺']) {
    const r = checkCapture({ slotDir: await withDims({ scaleReferenceNote: note }) });
    assert.equal(r.ok, true, `${note}: ${JSON.stringify(r.errors)}`);
  }
});

// ── 先元数据后读取：未通过不得打开任何图片 ───────────────────────────────────

test('先元数据后读取：元数据有错时不打开任何图片（即使文件不存在/路径危险也不出现文件级读取）', async () => {
  // photos/ 整个目录缺失 + 元数据也错（split=holdout）：应只报元数据错，不出现 photos-dir-missing。
  const f = await makeSlot({ over: { split: 'holdout' } });
  fs.rmSync(path.join(f.slot, 'photos'), { recursive: true, force: true });
  let r = checkCapture({ slotDir: f.slot });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('capture-split-not-dev'));
  assert.ok(!codes(r).includes('photos-dir-missing'), '元数据有错时不得进入读取阶段');
  assert.ok(!codes(r).includes('photo-file-missing'));
  // 元数据全过、文件缺：才会报文件级错误。
  const g = await makeSlot();
  fs.rmSync(path.join(g.slot, 'photos', 'flat_0.png'));
  r = checkCapture({ slotDir: g.slot });
  assert.ok(codes(r).includes('photo-file-missing'));
  // hashes 同样先元数据：非法 file 只报元数据错，不尝试打开。
  const h = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, file: '../x.png' } : row), moreOver: undefined });
  const hh = hashPhotos({ slotDir: h.slot });
  assert.equal(hh.ok, false);
  assert.ok(codes(hh).includes('photo-file-invalid'));
  assert.deepEqual(hh.hashes, []);
});

// ── CLI：退出码、约束、脱敏、只读 ────────────────────────────────────────────

test('CLI check/hashes：--help 退出 0；用法错误为通用 JSON 且 exit 2；stdout/stderr 不泄露敏感哨兵', async () => {
  // --help 退出 0
  for (const args of [['--help'], ['help']]) {
    const r = runCli(args);
    assert.equal(r.status, 0, JSON.stringify(args));
    assert.match(r.stdout, /用法/);
  }
  const SENTINEL = 'S3CR3T_/etc/passwd_哨兵';
  const usageCases = [
    [SENTINEL],
    ['check', '--bogus', SENTINEL],
    ['check', '--slot'],
    ['check', '--slot', 'x', '--slot', 'y'],
    ['check', '--slot', SENTINEL, '--extra'],
    ['hashes', '--slot'],
    ['hashes', '--slot', 'x', '--help'],
    ['check', '--help'],
  ];
  for (const args of usageCases) {
    const r = runCli(args);
    assert.equal(r.status, 2, `${JSON.stringify(args)} 应 exit 2`);
    const combined = `${r.stdout}\n${r.stderr}`;
    assert.ok(!combined.includes(SENTINEL), `${JSON.stringify(args)} 泄露哨兵`);
    assert.ok(!combined.includes('/etc/passwd'), `${JSON.stringify(args)} 泄露路径`);
    assert.ok(combined.includes('"ok":false') && combined.includes('"errors"'), `${JSON.stringify(args)} 应返回 JSON`);
    assert.ok(!/\sat\s+\S+:\d+:\d+/.test(combined), '不得输出堆栈');
  }
  // 检查结果 JSON 不泄露本地绝对路径
  const f = await makeSlot();
  const r = runCli(['check', '--slot', f.slot]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes(f.root) && !r.stdout.includes(f.root.replace(/\\/g, '/')), 'stdout 不得含本地路径');
  const h = runCli(['hashes', '--slot', f.slot]);
  assert.equal(h.status, 0, h.stderr);
  assert.ok(!h.stdout.includes(f.root) && !h.stdout.includes(f.root.replace(/\\/g, '/')), 'hashes stdout 不得含本地路径');
});

test('CLI check 成功只输出脱敏摘要：无照片文件名、审核别名、自由文本、可识别对象/家族；内部 API 仍保留完整 manifest', async () => {
  const f = await makeSlot({
    over: { scaleReferenceNote: '1×2 标尺同框照（SENSITIVE_SCALE_NOTE 哨兵）' },
    truth: { level: 'part-bom', source: 'manual-count-from-physical-object' },
  });
  const r = runCli(['check', '--slot', f.slot]);
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.manifest, undefined, 'CLI 成功不得打印完整 manifest');
  const sm = parsed.summary;
  assert.equal(sm.schema, 'brickkit-physical-capture-check/1');
  assert.equal(sm.slotId, 'D01');
  assert.equal(sm.truthLevel, 'part-bom');
  assert.equal(typeof sm.photos, 'number');
  assert.equal(typeof sm.scoringPhotos, 'number');
  assert.equal(typeof sm.maskReviewed, 'number');
  assert.equal(typeof sm.hasBottom, 'boolean');
  // 脱敏：无文件名/相对路径/审核别名/可识别 objectId、familyId/自由文本/期望尺寸
  const text = r.stdout + r.stderr;
  for (const forbidden of ['flat_0.png', 'photos/', 'reviewer_a', 'stack-01', 'SENSITIVE_SCALE_NOTE', 'objectId', 'familyId', 'reviewer', 'scaleReferenceNote']) {
    assert.ok(!text.includes(forbidden), `CLI 成功输出不得包含 ${forbidden}`);
  }
  // 内部 API 未丢字段：checkCapture 返回的 manifest 仍是完整单对象（C 直接导入）。
  const internal = checkCapture({ slotDir: f.slot });
  assert.equal(internal.ok, true);
  assert.equal(internal.manifest.schema, 'brickkit-eval-dataset/1');
  const o = internal.manifest.objects[0];
  assert.equal(o.objectId, 'stack-01');
  assert.equal(o.familyId, 'stack-01');
  assert.equal(o.photos[0].file, 'photos/flat_0.png');
  assert.equal(o.photos[0].review.reviewer, 'reviewer_a');
  assert.equal(o.scaleReferenceNote, '1×2 标尺同框照（SENSITIVE_SCALE_NOTE 哨兵）');
  assert.equal(o.truth.source, 'manual-count-from-physical-object');
  assert.equal(o.truth.level, 'part-bom');
  // 内部 API 的 summary 同样是脱敏摘要。
  assert.equal(internal.summary.objectId, undefined);
  assert.equal(internal.summary.familyId, undefined);
  // hashes CLI 只输出安全 id/摘要/状态。
  const h = runCli(['hashes', '--slot', f.slot]);
  assert.equal(h.status, 0);
  const hp = JSON.parse(h.stdout);
  assert.equal(hp.ok, true);
  assert.ok(hp.hashes.every((x) => !('file' in x) && !('bytes' in x) && !('declaredSha256' in x)));
  assert.ok(!h.stdout.includes('photos/') && !h.stdout.includes('reviewer_a'));
});

test('--help 混用其它参数按用法错误 exit 2 通用 JSON；单独 --help 仍 exit 0', () => {
  for (const args of [['--help', 'unexpected'], ['--help', '--slot', 'x'], ['check', '--help'], ['-h', 'x'], ['help', 'check']]) {
    const r = runCli(args);
    assert.equal(r.status, 2, `${JSON.stringify(args)} 应 exit 2`);
    const combined = `${r.stdout}\n${r.stderr}`;
    assert.ok(combined.includes('"ok":false') && combined.includes('"errors"'), `${JSON.stringify(args)} 应输出通用 JSON`);
    assert.ok(!combined.includes('unexpected') && !combined.includes('"x"'), `${JSON.stringify(args)} 不回显输入`);
    assert.ok(!/^用法：\n/m.test(combined), '混用 help 不应打印 USAGE 全文');
  }
  for (const args of [['--help'], ['help'], ['-h']]) {
    const r = runCli(args);
    assert.equal(r.status, 0, JSON.stringify(args));
    assert.match(r.stdout, /用法/);
  }
});

test('CLI 只读：check/hashes 前后 capture.json 与 photos 哈希集完全不变；失败时错误 JSON 脱敏', async () => {
  const f = await makeSlot();
  const capBefore = fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8');
  const photoHashes = () => Object.fromEntries(fs.readdirSync(path.join(f.slot, 'photos')).sort().map((n) => [n, sha256(fs.readFileSync(path.join(f.slot, 'photos', n)))]));
  const before = photoHashes();
  const c = runCli(['check', '--slot', f.slot]);
  assert.equal(c.status, 0);
  runCli(['hashes', '--slot', f.slot]);
  assert.equal(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'), capBefore, 'check/hashes 不得改写 capture.json');
  assert.deepEqual(photoHashes(), before);

  // 失败：错误 JSON 只含 code/msg/字段，不含危险输入原文/路径/堆栈
  const bad = await makeSlot({ photoOver: (row, i) => (i === 0 ? { ...row, file: '../outside.png' } : row) });
  const r = runCli(['check', '--slot', bad.slot]);
  assert.equal(r.status, 2);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.manifest, null);
  assert.ok(parsed.errors.length >= 1);
  const text = `${r.stdout}\n${r.stderr}`;
  assert.ok(!text.includes('outside.png'), '错误不得回显危险文件名');
  assert.ok(!text.includes(bad.root) && !text.includes(bad.root.replace(/\\/g, '/')), '错误不得含本地路径');
  assert.ok(!/\sat\s+\S+:\d+:\d+/.test(text), '不得输出堆栈');
  // 每条错误都有 code 与 msg，且字段集受控（不含 raw 输入字段）。
  for (const e of parsed.errors) {
    assert.equal(typeof e.code, 'string');
    assert.equal(typeof e.msg, 'string');
    assert.ok(!('input' in e) && !('path' in e) && !('file' in e), '错误对象不得附原始输入/路径字段');
  }
  // 不存在的槽目录：同样通用错误
  const missing = runCli(['check', '--slot', path.join(f.root, 'no-such-slot')]);
  assert.equal(missing.status, 2);
  assert.equal(JSON.parse(missing.stdout).ok, false);
});

test('纯函数：checkCapture 不修改传入参数/磁盘；重复照片 id 拒绝；最多 64 张', async () => {
  const f = await makeSlot();
  const capBefore = fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8');
  const r1 = checkCapture({ slotDir: f.slot });
  const r2 = checkCapture({ slotDir: f.slot });
  assert.deepEqual(r1, r2, '同一输入结果确定（字段确定性）');
  assert.equal(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'), capBefore);
  // 重复 id
  const dup = await makeSlot({ photoOver: (row, i) => (i === 1 ? { ...row, id: 'flat_0' } : row) });
  assert.ok(codes(checkCapture({ slotDir: dup.slot })).includes('photo-id-duplicate'));
  // 非法 id
  const badId = await makeSlot({ photoOver: (row, i) => (i === 1 ? { ...row, id: 'a/b' } : row) });
  const rb = checkCapture({ slotDir: badId.slot });
  assert.ok(codes(rb).includes('photo-id-invalid'));
  assert.ok(!JSON.stringify(rb).includes('a/b'), '非法 id 不回显');
  // 超过 64 张（构造 65 个 detail 追加证据照）
  const ids = [...BASE_IDS];
  for (let i = 0; i < 60; i += 1) ids.push(`detail_${String(i).padStart(2, '0')}`);
  const many = await makeSlot({ ids });
  const rm = checkCapture({ slotDir: many.slot });
  assert.equal(rm.ok, false);
  assert.ok(codes(rm).includes('photo-count-too-large'), JSON.stringify(codes(rm)));
});

// ── 文件名脱敏：photo-file-duplicate 不拼接/回显文件名（check 与 hashes 真实 CLI） ─────────

const DUP_SENTINEL = 'SentinelFile0';
const dupSensitiveBase = `${DUP_SENTINEL}.png`;

/**
 * 造一个「两行 file 指向同一安全文件名」的槽：把 flat_90 行的 file 改成与 flat_0 相同，
 * 并使两行都指向同一个带可识别哨兵的 basename。
 * mode: 'prefixed' 两行都是 photos/<哨兵>；'bare-normalized' flat_0 裸名、flat_90 带 photos/ 前缀（同归一）。
 */
async function makeDuplicateFileSlot(mode) {
  const f = await makeSlot({
    photoOver: (row, i) => {
      if (i === 0) return { ...row, file: mode === 'bare-normalized' ? dupSensitiveBase : `photos/${dupSensitiveBase}` };
      if (i === 1) return { ...row, file: `photos/${dupSensitiveBase}` };
      return row;
    },
  });
  // 物理文件：让 photos/<哨兵名> 存在（内容是 flat_0 的真实 PNG，保证「若被读到可解码」）。
  fs.writeFileSync(path.join(f.slot, 'photos', dupSensitiveBase), f.images[0].png);
  // 同时保留原 flat_0 的文件路径（已不存在，但按先元数据后读取：重复检查在读图前，不应触到 missing 文件错误）。
  return f;
}

test('photo-file-duplicate：check 真实 CLI exit 2，错误码准确，stdout/stderr 不含文件名/路径/哨兵，且重复检查在读图前', async () => {
  for (const mode of ['prefixed', 'bare-normalized']) {
    const f = await makeDuplicateFileSlot(mode);
    // 删掉除哨兵名之外的所有照片文件，若实现先读图就会出现 photo-file-missing；先元数据则只报重复。
    for (const name of fs.readdirSync(path.join(f.slot, 'photos'))) {
      if (name !== dupSensitiveBase) fs.rmSync(path.join(f.slot, 'photos', name));
    }
    const before = fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8');
    const r = runCli(['check', '--slot', f.slot]);
    assert.equal(r.status, 2, `${mode}: 重复 file 必须 exit 2`);
    const text = `${r.stdout}\n${r.stderr}`;
    // 准确错误码存在
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.manifest, null);
    const dup = parsed.errors.filter((e) => e.code === 'photo-file-duplicate');
    assert.ok(dup.length >= 1, `${mode}: 期望 photo-file-duplicate，实际 ${JSON.stringify([...new Set(parsed.errors.map((e) => e.code))])}`);
    // 诊断只给安全照片 id/行号（id 是已验证的 flat_90 / flat_0），不拼接文件名
    assert.ok(dup.every((e) => e.photoId === 'flat_90' || e.photoId === 'flat_0'), `${mode}: 诊断应指向安全照片 id`);
    // stdout/stderr 均无文件名、路径或哨兵
    for (const forbidden of [DUP_SENTINEL, dupSensitiveBase, 'photos/', 'photos\\', f.root, f.root.replace(/\\/g, '/')]) {
      assert.ok(!text.includes(forbidden), `${mode}: 输出不得包含 ${JSON.stringify(forbidden)}：${text.slice(0, 200)}`);
    }
    // 先元数据后读取：即使其余照片文件已被删，也不应出现文件级读取错误。
    assert.ok(!parsed.errors.some((e) => ['photo-file-missing', 'photo-sha-missing', 'photo-sha-mismatch'].includes(e.code)), `${mode}: 重复检查应在读图前，不得出现 ${JSON.stringify([...new Set(parsed.errors.map((e) => e.code))])}`);
    // 只读：不改记录
    assert.equal(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'), before);
    // 内部 API 同一错误码与消息脱敏一致
    const internal = checkCapture({ slotDir: f.slot });
    assert.equal(internal.ok, false);
    assert.ok(!JSON.stringify(internal).includes(DUP_SENTINEL) && !JSON.stringify(internal).includes('photos/'), `${mode}: 内部 API 同样脱敏`);
  }
});

test('photo-file-duplicate：hashes 真实 CLI exit 2，错误码准确，stdout/stderr 不含文件名/路径/哨兵，且重复检查在读图前', async () => {
  for (const mode of ['prefixed', 'bare-normalized']) {
    const f = await makeDuplicateFileSlot(mode);
    // 若先读图会出现 missing；删掉其它文件以证明先读元数据。
    for (const name of fs.readdirSync(path.join(f.slot, 'photos'))) {
      if (name !== dupSensitiveBase) fs.rmSync(path.join(f.slot, 'photos', name));
    }
    const before = fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8');
    const r = runCli(['hashes', '--slot', f.slot]);
    assert.equal(r.status, 2, `${mode}: hashes 遇 photo-file-duplicate 必须 exit 2`);
    const text = `${r.stdout}\n${r.stderr}`;
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, false);
    assert.ok(Array.isArray(parsed.errors) && parsed.errors.some((e) => e.code === 'photo-file-duplicate'), `${mode}: ${text.slice(0, 300)}`);
    // 重复检查在读图前：不应有 photo-file-missing / photo-sha-mismatch 等文件级错误。
    assert.deepEqual(parsed.hashes, [], `${mode}: 元数据重复未过时不得读图/产出 hashes`);
    assert.ok(!parsed.errors.some((e) => ['photo-file-missing', 'photo-sha-mismatch'].includes(e.code)), `${mode}: 重复检查应在读图前`);
    // stdout/stderr 均无文件名、路径或哨兵
    for (const forbidden of [DUP_SENTINEL, dupSensitiveBase, 'photos/', 'photos\\', f.root, f.root.replace(/\\/g, '/')]) {
      assert.ok(!text.includes(forbidden), `${mode}: hashes 输出不得包含 ${JSON.stringify(forbidden)}：${text.slice(0, 200)}`);
    }
    assert.equal(fs.readFileSync(path.join(f.slot, 'capture.json'), 'utf8'), before, 'hashes 只读不改记录');
    // 内部 hashPhotos 同样脱敏
    const internal = hashPhotos({ slotDir: f.slot });
    assert.equal(internal.ok, false);
    assert.ok(!JSON.stringify(internal).includes(DUP_SENTINEL) && !JSON.stringify(internal).includes('photos/'), `${mode}: 内部 API 同样脱敏`);
  }
  // 非重复但两个安全文件名正常：hashes 仍成功（不误伤常规路径）
  const normal = await makeSlot();
  const hn = runCli(['hashes', '--slot', normal.slot]);
  assert.equal(hn.status, 0, hn.stderr);
  assert.equal(JSON.parse(hn.stdout).ok, true);
});
