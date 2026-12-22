// Phase 49C：实物批次双人盲录核对与开发准入回归。
// 只用 os.tmpdir 下自造的合成采集包与自造可解码 PNG（sharp），不读现有实际照片、不依赖 .tmp/out/正式数据。
// 合成夹具只验证协议；不得把夹具当实物成果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { auditBatch, digestRecord } from '../tools/physical-batch.mjs';
import { checkCapture } from '../tools/physical-capture.mjs';
import { validatePlan } from '../tools/physical-kit.mjs';
import { computeEvidenceDigest, createIntakeTemplate, auditIntake } from '../tools/structure-intake.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools', 'physical-batch.mjs');
const CAPTURE_CLI = path.join(ROOT, 'tools', 'physical-capture.mjs');
const KIT_CLI = path.join(ROOT, 'tools', 'physical-kit.mjs');
const PLAN_FILE = path.join(ROOT, 'bench/fixtures/physical-plan.v1.json');
const require = createRequire(path.join(ROOT, 'package.json'));
const sharp = require('sharp');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const codes = (r) => [...new Set((r.errors || []).map((e) => e.code))];
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
const runNode = (cli, args) => spawnSync(process.execPath, [cli, ...args], { cwd: ROOT, encoding: 'utf8' });

/** 本地日历日 YYYY-MM-DD（与 49B/C 的本地日历基准一致；不用 UTC 偏移，避免夏令时 +/-24h 误差）。 */
function localCalendarDay(offsetDays = 0) {
  const now = new Date();
  // 以本地年月日构造日期，再用 setDate 相对偏移（本地日历日，避免固定毫秒加减跨越夏令时）
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

// 相对日历日基准（不冻结作者运行日期；与 49B 的本地日历“今天”同口径）。
const DAY = localCalendarDay(0);
const YESTERDAY = localCalendarDay(-1);
const DAY_BEFORE = localCalendarDay(-2);
const TOMORROW = localCalendarDay(1);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'orca49c-batch-'));
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 只清理自建目录 */ }
});

const plan = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8'));
const CAT = Object.fromEntries(plan.categories.map((c) => [c.id, c]));
const SLOTS = plan.slots.map((s) => ({ id: s.id, category: s.category }));
const slotOf = (id) => SLOTS.find((s) => s.id === id);

const POSE = {
  flat_0: [0, 0], flat_90: [90, 0], flat_180: [180, 0], flat_270: [270, 0],
  top: [0, 88], bottom: [0, -88], explode_01: [10, 20], spread: [0, 45], closed: [10, 10], open: [30, 20],
};
const BASE_PHOTO_IDS = ['flat_0', 'flat_90', 'flat_180', 'flat_270', 'top', 'bottom', 'explode_01', 'spread'];
const MECH_PHOTO_IDS = ['closed', 'open'];

const photoRow = (id, category) => {
  const kind = id === 'bottom' ? 'bottom' : (id === 'explode_01' || id === 'spread' || id === 'closed' || id === 'open') ? 'detail' : 'exterior';
  const role = (id === 'explode_01' || id === 'spread') ? 'exploded' : kind === 'detail' ? 'detail' : 'appearance';
  return {
    id, file: '', kind, role,
    azimuth: null, elevation: null, roll: null,
    poseSource: '', sha256: '', maskReviewed: false,
    review: { reviewer: '', date: '', subject: false, background: false, details: false, scale: false },
  };
};

/** 从 49A 的真实 init 生成空包（同时验证 A 的产物形状）。 */
function initEmptyPackage(name) {
  const dir = path.join(TMP, name);
  const r = runNode(KIT_CLI, ['init', '--out', dir]);
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

/** 自造全套合成采集包（每个槽不同像素色，避免同字节；family/object 唯一）。 */
async function makeFilledPackage(name) {
  const root = initEmptyPackage(name);
  const caps = {};
  let seed = 17;
  for (const slot of SLOTS) {
    const slotDir = path.join(root, 'dev', slot.id);
    const capPath = path.join(slotDir, 'capture.json');
    const cap = JSON.parse(fs.readFileSync(capPath, 'utf8'));
    const photoIds = slot.category === 'mechanism' ? [...BASE_PHOTO_IDS, ...MECH_PHOTO_IDS] : BASE_PHOTO_IDS;
    cap.photos = photoIds.map((id) => photoRow(id, slot.category));
    for (const p of cap.photos) {
      seed += 13;
      const c = [(seed * 7 + 3) % 251, (seed * 11 + 5) % 251, (seed * 17 + 9) % 251];
      const buf = await sharp({ create: { width: 20, height: 14, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } }).png().toBuffer();
      fs.writeFileSync(path.join(slotDir, 'photos', `${p.id}.png`), buf);
      const [az, el] = POSE[p.id];
      p.file = `photos/${p.id}.png`;
      p.azimuth = az; p.elevation = el; p.roll = 0; p.poseSource = 'measured';
      p.sha256 = sha256(buf);
      p.maskReviewed = true;
      p.review = { reviewer: 'reviewer-1', date: DAY, subject: true, background: true, details: true, scale: true };
    }
    cap.objectId = `obj-${slot.id.toLowerCase()}-01`;
    cap.familyId = `fam-${slot.id.toLowerCase()}-01`;
    cap.capturedAt = YESTERDAY;
    cap.expectedDims = { xStuds: 4, zStuds: 2, yPlates: 6 };
    cap.scaleReferenceNote = '1×2 标尺同框照';
    cap.bottomMissingReason = '';
    cap.truth = { level: 'part-bom', source: 'manual-count-from-physical-object' };
    fs.writeFileSync(capPath, JSON.stringify(cap, null, 2));
    caps[slot.id] = cap;
  }
  return { root, caps };
}

const ITEMS = [
  { partNo: '3004', color: 4, count: 2 },
  { partNo: '3005', color: 14, count: 1 },
  { partNo: '3035', color: 1, count: 1 },
];

/** 记录 ID 默认按实物/槽唯一（同一份 count 记录只能属于一个槽）；跨槽复用由显式 over 构造负例。 */
function uniqueRecordIds(cap) {
  const key = String(cap.objectId || 'obj').replace(/[^A-Za-z0-9_-]/g, '-');
  return { a: 'rec-' + key + '-a', b: 'rec-' + key + '-b' };
}

/** 两份完全合法且独立的盲录（各自含对方没有的 photoId / SHA-256）。 */
function makeRecords(cap, over = {}) {
  const photos = Object.fromEntries(cap.photos.map((p) => [p.id, p.sha256]));
  const ids = cap.photos.map((p) => p.id);
  const refsA = (over.refsA || ids.slice(0, 4)).map((id) => ({ photoId: id, sha256: photos[id] }));
  const refsB = (over.refsB || ids.slice(2, 6)).map((id) => ({ photoId: id, sha256: photos[id] }));
  const defaults = uniqueRecordIds(cap);
  const mk = (id, alias, refs) => ({
    schema: 'brickkit-structure-intake/1',
    recordId: id,
    counterAlias: alias,
    objectId: over.objectId ?? cap.objectId,
    batchId: over.batchId ?? cap.familyId,
    source: cap.truth.source,
    evidence: { refs, digest: computeEvidenceDigest({ objectId: over.objectId ?? cap.objectId, batchId: over.batchId ?? cap.familyId, refs }) },
    truth: { level: cap.truth.level, annotatedAt: DAY, poseVerified: false, poseEvidence: null, items: structuredClone(over.items ?? ITEMS) },
    layers: { connected: false },
  });
  const a = mk(over.recordIdA || defaults.a, 'counter-a', refsA);
  a.layers = { connection: false, physicalBuild: false };
  const b = mk(over.recordIdB || defaults.b, 'counter-b', refsB);
  b.layers = { connection: false, physicalBuild: false };
  if (over.editA) over.editA(a);
  if (over.editB) over.editB(b);
  return { a, b };
}

function writeCounts(root, slotId, a, b) {
  const dir = path.join(root, 'dev', slotId);
  fs.writeFileSync(path.join(dir, 'count-a.json'), JSON.stringify(a, null, 2));
  fs.writeFileSync(path.join(dir, 'count-b.json'), JSON.stringify(b, null, 2));
}

function fillSlotRecords(root, slotId, cap, over = {}) {
  const { a, b } = makeRecords(cap, over);
  writeCounts(root, slotId, a, b);
  return { a, b };
}

const slotReport = (report, id) => report.slots.find((s) => s.id === id);
const catReport = (report, id) => report.categories.find((c) => c.id === id);

function snapshotTree(root) {
  const out = {};
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = path.join(dir, entry.name);
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, key);
      else out[key] = sha256(fs.readFileSync(abs));
    }
  };
  walk(root, '');
  return out;
}

// ── 1. 计划 / 空包：固定 20 槽、pending、exit 4、只读、脱敏 ───────────────────

test('空包 audit：恰好 20 个 pending、exit 4、固定分母 20、六类进度与隔离组不可见', () => {
  const root = initEmptyPackage('empty-audit');
  const before = snapshotTree(root);
  const r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 4);
  const report = JSON.parse(r.stdout);
  assert.equal(report.schema, 'brickkit-physical-batch-audit/1');
  assert.equal(report.ok, false);
  assert.deepEqual(report.errors, []);
  assert.equal(report.summary.devTotal, 20);
  assert.equal(report.summary.pending, 20);
  assert.equal(report.summary.invalid, 0);
  assert.equal(report.summary.admitted, 0);
  assert.equal(report.summary.remaining, 20);
  assert.equal(report.summary.status, 'dev-pending');
  assert.equal(report.summary.holdoutStatus, 'unknown');
  assert.equal(report.summary.realPhotoRestoration, null);
  assert.equal(report.slots.length, 20);
  assert.deepEqual(report.slots.map((s) => s.id), SLOTS.map((s) => s.id));
  for (const s of report.slots) {
    assert.equal(s.state, 'pending');
    assert.ok(s.gaps.includes('capture-empty'));
    assert.ok(s.gaps.includes('count-a-empty'));
    assert.ok(s.gaps.includes('count-b-empty'));
    assert.ok(s.nextStep);
    assert.equal(s.channels.admitted, false);
  }
  // 类别进度合计 20 且各为 pending
  const counts = Object.fromEntries(report.categories.map((c) => [c.id, c.progress.pending]));
  assert.deepEqual(counts, { stack: 4, building: 3, vehicle: 4, figure: 3, snot: 3, mechanism: 3 });
  for (const c of report.categories) {
    assert.equal(c.planned.dev, CAT[c.id].dev);
    assert.equal(c.planned.holdout, CAT[c.id].holdout);
    assert.equal(c.progress.invalid, 0);
    assert.equal(c.progress.admitted, 0);
  }
  // 隔离组只有配额与不可见：不给对象、不给分数
  assert.equal(report.isolation.holdoutQuota, 10);
  assert.equal(report.isolation.status, 'unknown');
  assert.equal(report.isolation.visible, false);
  assert.equal(JSON.stringify(report).includes('holdoutObject'), false);
  // 只读：树哈希不变
  assert.deepEqual(snapshotTree(root), before);
  // 不泄漏本地路径
  assert.equal(r.stdout.includes(root), false);
  assert.equal(r.stdout.includes(path.resolve(root)), false);
  assert.equal(r.stderr.includes(root), false);
});

test('固定计划：6 类 / 20+10 配额且槽按类别连续；只信仓库固定计划', () => {
  assert.equal(validatePlan(plan).ok, true);
  const dev = plan.categories.reduce((s, c) => s + c.dev, 0);
  const holdout = plan.categories.reduce((s, c) => s + c.holdout, 0);
  assert.equal(dev, 20);
  assert.equal(holdout, 10);
  assert.equal(plan.slots.length, 20);
  assert.equal(new Set(plan.slots.map((s) => s.id)).size, 20);
  assert.deepEqual(plan.slots.slice(0, 4).map((s) => s.category), ['stack', 'stack', 'stack', 'stack']);
  assert.equal(slotOf('D01').category, 'stack');
  assert.equal(slotOf('D18').category, 'mechanism');
});

test('包内 plan.json 篡改（改配额/加槽/改类别）被拒绝；不按包内分母', () => {
  const root = initEmptyPackage('plan-tamper');
  const original = fs.readFileSync(path.join(root, 'plan.json'), 'utf8');
  const tampered = JSON.parse(original);
  tampered.categories[0].dev = 5;
  tampered.categories[0].holdout = 1;
  fs.writeFileSync(path.join(root, 'plan.json'), JSON.stringify(tampered, null, 2));
  const r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 2);
  const report = JSON.parse(r.stdout);
  assert.ok(codes(report).includes('plan-tampered'));
  assert.equal(report.summary.devTotal, 20); // 分母仍来自固定计划，不是 21
  assert.equal(report.slots.length, 20);
  // 恢复后仍为空包 4
  fs.writeFileSync(path.join(root, 'plan.json'), original);
  const r2 = runCli(['audit', '--root', root]);
  assert.equal(r2.status, 4);
});

test('拒绝对隔离/留出目录或额外 D21 目录的扫描；不跟随链接', () => {
  const root = initEmptyPackage('no-scan');
  const holdout = path.join(root, 'holdout');
  fs.mkdirSync(holdout);
  const r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 2);
  assert.ok(codes(JSON.parse(r.stdout)).includes('root-unexpected-entry'));
  // 即使 holdout 内放了文件也不读取/不输出其名字
  fs.writeFileSync(path.join(holdout, 'secret.json'), JSON.stringify({ x: 'sentinel-holdout-secret' }));
  const r2 = runCli(['audit', '--root', root]);
  assert.equal(r2.stdout.includes('sentinel-holdout-secret'), false);
  assert.equal(r2.stdout.includes('holdout/secret.json'), false);
  fs.rmSync(holdout, { recursive: true, force: true });

  fs.mkdirSync(path.join(root, 'dev', 'D21'));
  fs.writeFileSync(path.join(root, 'dev', 'D21', 'capture.json'), '{"x":"sentinel-d21-secret"}');
  const r3 = runCli(['audit', '--root', root]);
  assert.equal(r3.status, 2);
  assert.ok(codes(JSON.parse(r3.stdout)).includes('dev-entry-unexpected'));
  assert.equal(r3.stdout.includes('sentinel-d21-secret'), false);
  fs.rmSync(path.join(root, 'dev', 'D21'), { recursive: true, force: true });

  // 根中的符号链接
  try {
    fs.symlinkSync(plan, path.join(root, 'plan-shortcut.json'));
    const r4 = runCli(['audit', '--root', root]);
    assert.equal(r4.status, 2);
    assert.ok(codes(JSON.parse(r4.stdout)).includes('root-link'));
    fs.unlinkSync(path.join(root, 'plan-shortcut.json'));
  } catch { /* 无链接权限时跳过链接子断言 */ }
});

test('根缺失 / 根为链接 / plan 缺失：exit 2 结构化 JSON，不回显路径', () => {
  const missing = path.join(TMP, 'does-not-exist');
  const r = runCli(['audit', '--root', missing]);
  assert.equal(r.status, 2);
  const report = JSON.parse(r.stdout);
  assert.ok(codes(report).includes('root-missing'));
  assert.equal(r.stdout.includes(missing), false);
  assert.equal(r.stderr.includes(missing), false);

  const root = initEmptyPackage('no-plan');
  fs.rmSync(path.join(root, 'plan.json'));
  const r2 = runCli(['audit', '--root', root]);
  assert.equal(r2.status, 2);
  assert.ok(codes(JSON.parse(r2.stdout)).includes('plan-missing'));
});

// ── 2. 正常正例链路：两阶段 capture + 真实 checkCapture + 47D auditIntake ──

test('真实链路：空包 -> B 预检(清点前 none) pending -> 手动声明 part-bom + 双录 -> D01 admitted', async () => {
  const root = initEmptyPackage('two-stage');
  const slotDir = path.join(root, 'dev', 'D01');
  const capPath = path.join(slotDir, 'capture.json');

  // 与 49B 的真实 checkCapture 联调：填好照片、实测值、掩膜四项、尺度，但 truth 仍是清点前 none
  const cap = JSON.parse(fs.readFileSync(capPath, 'utf8'));
  let seed = 300;
  for (const p of cap.photos) {
    seed += 11;
    const c = [(seed * 7 + 3) % 251, (seed * 11 + 5) % 251, (seed * 17 + 9) % 251];
    const buf = await sharp({ create: { width: 22, height: 14, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } }).png().toBuffer();
    fs.writeFileSync(path.join(slotDir, 'photos', `${p.id}.png`), buf);
    const [az, el] = POSE[p.id];
    p.file = `photos/${p.id}.png`;
    p.azimuth = az; p.elevation = el; p.roll = 0; p.poseSource = 'measured';
    p.sha256 = sha256(buf);
    p.maskReviewed = true;
    p.review = { reviewer: 'reviewer-1', date: DAY, subject: true, background: true, details: true, scale: true };
  }
  cap.objectId = 'obj-d01-01';
  cap.familyId = 'fam-d01-01';
  cap.capturedAt = YESTERDAY;
  cap.expectedDims = { xStuds: 4, zStuds: 2, yPlates: 6 };
  cap.scaleReferenceNote = '1×2 标尺同框照';
  cap.truth = { level: 'none', source: '' };
  fs.writeFileSync(capPath, JSON.stringify(cap, null, 2));

  // B 的真实 checkCapture（清点前阶段）应通过照片预检（若 B 上游仍在改则按当前输出断言）
  const chk = checkCapture({ slotDir });
  assert.equal(chk.ok, true, JSON.stringify(chk.errors));
  assert.equal(chk.manifest.objects.length, 1);
  assert.equal(chk.manifest.objects[0].truth.level, 'none');
  assert.ok(chk.manifest.objects[0].photos.every((p) => /^photos\/.+\.png$/.test(p.file)));

  // 清点前：audit 必须 pending（不得自动升级），且明确缺口提示
  let r = auditBatch({ root, checkCapture });
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('capture-truth-pending'));
  assert.equal(s.channels.admitted, false);
  assert.equal(r.summary.admitted, 0);

  // 两名清点者填完两份表，但不手动确认 capture truth -> 仍 pending
  const { a, b } = makeRecords(cap);
  writeCounts(root, 'D01', a, b);
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('capture-truth-pending'));

  // 保管人手动确认清点后 truth（level=part-bom, source=manual-count-from-physical-object）
  cap.truth = { level: 'part-bom', source: 'manual-count-from-physical-object' };
  fs.writeFileSync(capPath, JSON.stringify(cap, null, 2));
  const chk2 = checkCapture({ slotDir });
  assert.equal(chk2.ok, true, JSON.stringify(chk2.errors));
  const { a: a2, b: b2 } = makeRecords(cap);
  writeCounts(root, 'D01', a2, b2);

  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'admitted', JSON.stringify(s));
  assert.equal(s.channels.admitted, true);
  assert.equal(s.channels.captureStage, 'post');
  assert.equal(r.summary.admitted, 1);
  assert.equal(r.summary.pending, 19);
  assert.equal(r.summary.invalid, 0);
  assert.equal(r.summary.status, 'dev-pending');
  assert.equal(catReport(r, 'stack').progress.admitted, 1);
  assert.equal(catReport(r, 'stack').progress.pending, 3);

  // 同一 manifest 直接交给 47D 也得出 eligible（说明确实复用了 47D 而不是复制逻辑）
  const direct = auditIntake({ manifest: chk2.manifest, recordA: a2, recordB: b2, predictions: null, fixtureMode: false });
  assert.equal(direct.ok, true, JSON.stringify(direct.errors));
  assert.equal(direct.admission.eligible, true);

  // 输出脱敏：不含原始 BOM 件号/人员/真值/路径
  const out = JSON.stringify(r);
  assert.equal(out.includes('3004'), false);
  assert.equal(out.includes('counter-a'), false);
  assert.equal(out.includes('manual-count-from-physical-object'), false);
  assert.equal(out.includes('reviewer-1'), false);
  assert.equal(out.includes(root), false);
  assert.equal(out.includes('photos/'), false);
});

test('20 套全部准入 -> exit 0 dev-ready；仍不宣称隔离组或还原率', async () => {
  const { root, caps } = await makeFilledPackage('all-20');
  for (const slot of SLOTS) fillSlotRecords(root, slot.id, caps[slot.id]);
  const r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 0, r.stdout.slice(0, 500));
  const report = JSON.parse(r.stdout);
  assert.equal(report.summary.admitted, 20);
  assert.equal(report.summary.pending, 0);
  assert.equal(report.summary.invalid, 0);
  assert.equal(report.summary.status, 'dev-ready');
  assert.equal(report.summary.holdoutStatus, 'unknown');
  assert.equal(report.summary.realPhotoRestoration, null);
  assert.equal(report.isolation.status, 'unknown');
  assert.equal(report.isolation.visible, false);
  for (const c of report.categories) {
    assert.equal(c.progress.admitted, c.planned.dev);
    assert.equal(c.progress.pending, 0);
    assert.equal(c.progress.invalid, 0);
  }
  assert.equal(report.diagnostics.length, 0);
});

// ── 3. 半填/空表 -> pending 与具体缺口；矛盾/非法 -> invalid ────────────────

test('半填：B 少 items / A 少 digest -> pending 并列出具体缺口字段', async () => {
  const { root, caps } = await makeFilledPackage('half');
  const cap = caps.D01;
  // B 缺 items
  fillSlotRecords(root, 'D01', cap, { editB: (b) => { b.truth.items = []; } });
  let r = auditBatch({ root, checkCapture });
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('count-b-partial'));
  assert.ok(s.gaps.includes('count-b-missing:truth.items'));
  assert.equal(s.gaps.includes('count-a-partial'), false);

  // A 缺 digest 且缺 annotatedAt
  fillSlotRecords(root, 'D01', cap, { editA: (a) => { a.evidence.digest = ''; a.truth.annotatedAt = ''; } });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('count-a-partial'));
  assert.ok(s.gaps.includes('count-a-missing:evidence.digest'));
  assert.ok(s.gaps.includes('count-a-missing:truth.annotatedAt'));

  // 两份都是空模板 -> count-a-empty + count-b-empty（即使 capture 已填）
  fillSlotRecords(root, 'D01', cap);
  fs.writeFileSync(path.join(root, 'dev', 'D01', 'count-a.json'), JSON.stringify(createIntakeTemplate(), null, 2));
  fs.writeFileSync(path.join(root, 'dev', 'D01', 'count-b.json'), JSON.stringify(createIntakeTemplate(), null, 2));
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('count-a-empty'));
  assert.ok(s.gaps.includes('count-b-empty'));
});

test('矛盾/身份复用/证据不独立/篡改 -> invalid，且不会被 pending 掩盖', async () => {
  const { root, caps } = await makeFilledPackage('invalid-cases');
  const cap = caps.D01;
  const cases = [
    ['items-disagree', (b) => { b.truth.items = [...ITEMS.slice(0, 2), { partNo: '3005', color: 14, count: 5 }]; }],
    ['record-id-reuse', (b, a0) => { b.recordId = a0.recordId; }],
    ['counter-alias-reuse', (b) => { b.counterAlias = 'counter-a'; }],
    ['truth-level-mismatch', (b) => { b.truth.level = 'connection-graph'; }],
    ['annotated-at-invalid', (b) => { b.truth.annotatedAt = '2026-02-30'; }],
    ['record-schema-invalid', (b) => { b.schema = 'brickkit-structure-intake/0'; }],
    ['unsafe-record-metadata', (b) => { b.recordId = '../escape'; }],
    ['truth-source-mismatch', (b) => { b.source = 'manual-photo-set-without-part-bom'; }],
  ];
  for (const [expected, editB] of cases) {
    // 同槽复用：把 B 的 recordId 赋为同槽 A 表的实际 recordId（不依赖固定字符串）
    const { a: slotA } = makeRecords(cap);
    fillSlotRecords(root, 'D01', cap, { editA: (a0) => { a0.recordId = slotA.recordId; }, editB: (b0) => editB(b0, slotA) });
    const r = auditBatch({ root, checkCapture });
    const s = slotReport(r, 'D01');
    assert.equal(s.state, 'invalid', `case ${expected}: ${JSON.stringify(s.gaps)}`);
    assert.ok(s.gaps.includes(expected), `case ${expected} gaps=${JSON.stringify(s.gaps)}`);
    assert.equal(s.channels.admitted, false);
  }

  // 两份证据引用完全相同 -> 不独立
  fillSlotRecords(root, 'D01', cap, { refsA: ['flat_0', 'flat_90'], refsB: ['flat_0', 'flat_90'] });
  let r = auditBatch({ root, checkCapture });
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.some((g) => g === 'evidence-not-independent' || g === 'evidence-bytes-not-independent'));

  // evidence.digest 被篡改 -> invalid
  fillSlotRecords(root, 'D01', cap, { editA: (a) => { a.evidence.digest = 'f'.repeat(64); } });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('evidence-digest-mismatch'));
});

test('capture 篡改/串槽/绑定错 -> invalid（含 B 预检拒绝与 manifest 绑定校验）', async () => {
  const { root, caps } = await makeFilledPackage('capture-invalid');
  fillSlotRecords(root, 'D01', caps.D01);
  const capPath = path.join(root, 'dev', 'D01', 'capture.json');
  const good = JSON.parse(JSON.stringify(caps.D01));

  // 篡改一张照片的 sha256（照片内容未变）：B 拒绝 -> invalid
  const fakeSha = structuredClone(good);
  fakeSha.photos[0].sha256 = 'a'.repeat(64);
  fs.writeFileSync(capPath, JSON.stringify(fakeSha, null, 2));
  let r = auditBatch({ root, checkCapture });
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('photo-sha-mismatch') || s.gaps.includes('capture-invalid'));

  // 把 D01 的 capture 换成 D02 的 category/slot 串槽：结构绑定拒绝
  fs.writeFileSync(capPath, JSON.stringify(caps.D01, null, 2));
  const swapped = JSON.parse(JSON.stringify(good));
  swapped.slotId = 'D02';
  fs.writeFileSync(capPath, JSON.stringify(swapped, null, 2));
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('capture-slot-mismatch'));

  // 非法 sourceType / split：invalid
  for (const [field, value, expected] of [['sourceType', 'synthetic-render', 'capture-source-type'], ['split', 'holdout', 'capture-split-not-dev']]) {
    const bad = structuredClone(good);
    bad[field] = value;
    fs.writeFileSync(capPath, JSON.stringify(bad, null, 2));
    r = auditBatch({ root, checkCapture });
    s = slotReport(r, 'D01');
    assert.equal(s.state, 'invalid');
    assert.ok(s.gaps.includes(expected));
  }
  fs.writeFileSync(capPath, JSON.stringify(good, null, 2));
});

test('真实 B 未提供 / 抛出异常 / 返回畸形时：不是 pending，按 invalid/2 失败关闭', async () => {
  const { root, caps } = await makeFilledPackage('no-b');
  fillSlotRecords(root, 'D01', caps.D01);
  let r = auditBatch({ root, checkCapture: null });
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('capture-check-unavailable'));

  r = auditBatch({ root, checkCapture: () => { throw new Error('boom'); } });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('capture-check-failed'));

  r = auditBatch({ root, checkCapture: () => ({ ok: true, errors: [], manifest: null }) });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('capture-check-malformed'));

  // 假 B 声称通过但 manifest 与 capture 不一致：绑定校验拒绝
  const real = checkCapture({ slotDir: path.join(root, 'dev', 'D01') });
  assert.equal(real.ok, true);
  const wrongObj = structuredClone(real.manifest);
  wrongObj.objects[0].objectId = 'obj-other-99';
  r = auditBatch({ root, checkCapture: () => ({ ok: true, errors: [], manifest: wrongObj }) });
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('manifest-capture-object-mismatch'));
});

// ── 4. 跨槽去重：同 family 多次拍摄 / 跨槽 objectId / 相同照片字节 ──────────

test('同一 family 多次拍摄不得多计：两槽都排除并给出诊断', async () => {
  const { root, caps } = await makeFilledPackage('dup-family');
  fillSlotRecords(root, 'D01', caps.D01);
  // D02 使用自己的照片与实测值（各自独立），仅 familyId 与 D01 相同 -> 同族多次拍摄，都不得多计
  const cap2 = JSON.parse(fs.readFileSync(path.join(root, 'dev', 'D02', 'capture.json'), 'utf8'));
  cap2.objectId = 'obj-d02-01';
  cap2.familyId = caps.D01.familyId;
  // 生成该槽自己的独立照片字节与摘要（不复用 D01 的字节，避免与字节重复诊断混淆）
  let c2 = 900;
  for (const p of cap2.photos) {
    c2 += 23;
    const color = [(c2 * 7 + 3) % 251, (c2 * 11 + 5) % 251, (c2 * 17 + 9) % 251];
    const buf = await sharp({ create: { width: 20, height: 14, channels: 3, background: { r: color[0], g: color[1], b: color[2] } } }).png().toBuffer();
    fs.writeFileSync(path.join(root, 'dev', 'D02', 'photos', `${p.id}.png`), buf);
    p.file = `photos/${p.id}.png`;
    p.azimuth = POSE[p.id][0]; p.elevation = POSE[p.id][1]; p.roll = 0; p.poseSource = 'measured';
    p.sha256 = sha256(buf); p.maskReviewed = true;
    p.review = { reviewer: 'reviewer-1', date: DAY, subject: true, background: true, details: true, scale: true };
  }
  fs.writeFileSync(path.join(root, 'dev', 'D02', 'capture.json'), JSON.stringify(cap2, null, 2));
  const chk = checkCapture({ slotDir: path.join(root, 'dev', 'D02') });
  assert.equal(chk.ok, true, JSON.stringify(chk.errors));
  const { a, b } = makeRecords(cap2);
  writeCounts(root, 'D02', a, b);

  const r = auditBatch({ root, checkCapture });
  const s1 = slotReport(r, 'D01');
  const s2 = slotReport(r, 'D02');
  assert.equal(r.summary.admitted, 0);
  assert.equal(s1.state, 'invalid');
  assert.equal(s2.state, 'invalid');
  assert.ok(s1.gaps.includes('duplicate-family-multi-shot'));
  assert.ok(s2.gaps.includes('duplicate-family-multi-shot'));
  assert.ok(s1.gaps.includes('slot-excluded-conflict'));
  assert.ok(s2.gaps.includes('slot-excluded-conflict'));
  const famDiag = r.diagnostics.find((d) => d.code === 'duplicate-family-multi-shot');
  assert.ok(famDiag);
  assert.deepEqual([...famDiag.slots].sort(), ['D01', 'D02']);
  // 诊断只给槽号与错误码，不泄露 familyId 原值
  assert.ok(Object.keys(famDiag).every((k) => ['code', 'slots', 'detail'].includes(k)), Object.keys(famDiag).join(','));
  assert.equal(JSON.stringify(famDiag).includes(caps.D01.familyId), false);
  // 没有多计：admitted 0、剩余仍 20
  assert.equal(r.summary.remaining, 20);
});

test('跨槽相同照片字节：冲突双方都排除；跨槽不同名同字节也被抓到', async () => {
  const { root, caps } = await makeFilledPackage('dup-photo');
  // 把 D01 的 flat_0 字节复制到 D02 的 flat_0（B 校验每个槽内自洽即可通过；跨槽由 C 抓）
  const src = path.join(root, 'dev', 'D01', 'photos', 'flat_0.png');
  const dst = path.join(root, 'dev', 'D02', 'photos', 'flat_0.png');
  // 先正常生成 D02 照片，再覆盖一张为 D01 的字节（并同步 sha256）
  fs.copyFileSync(src, dst);
  const sha = sha256(fs.readFileSync(dst));
  const cap2 = JSON.parse(fs.readFileSync(path.join(root, 'dev', 'D02', 'capture.json'), 'utf8'));
  cap2.photos.find((p) => p.id === 'flat_0').sha256 = sha;
  fs.writeFileSync(path.join(root, 'dev', 'D02', 'capture.json'), JSON.stringify(cap2, null, 2));
  fillSlotRecords(root, 'D01', caps.D01);
  const chk2 = checkCapture({ slotDir: path.join(root, 'dev', 'D02') });
  assert.equal(chk2.ok, true, JSON.stringify(chk2.errors));
  fillSlotRecords(root, 'D02', cap2);

  const r = auditBatch({ root, checkCapture });
  const s1 = slotReport(r, 'D01');
  const s2 = slotReport(r, 'D02');
  assert.equal(s1.state, 'invalid');
  assert.equal(s2.state, 'invalid');
  assert.ok(s1.gaps.includes('cross-slot-photo-duplicate'));
  assert.ok(s2.gaps.includes('cross-slot-photo-duplicate'));
  assert.equal(r.summary.admitted, 0);
  const diag = r.diagnostics.find((d) => d.code === 'cross-slot-photo-duplicate');
  assert.deepEqual([...diag.slots].sort(), ['D01', 'D02']);
  // 诊断不含完整照片路径/字节（只前缀）
  assert.equal(JSON.stringify(r).includes('photos/flat_0.png'), false);
  assert.equal(JSON.stringify(diag).length < 500, true);
  assert.ok(typeof diag.photoSha256Prefix === 'string' && diag.photoSha256Prefix.length === 12);
});

test('跨槽重复 objectId：两槽都排除（身份复用）', async () => {
  const { root, caps } = await makeFilledPackage('dup-object');
  fillSlotRecords(root, 'D01', caps.D01);
  const cap2 = JSON.parse(fs.readFileSync(path.join(root, 'dev', 'D02', 'capture.json'), 'utf8'));
  cap2.objectId = caps.D01.objectId;
  fs.writeFileSync(path.join(root, 'dev', 'D02', 'capture.json'), JSON.stringify(cap2, null, 2));
  const { a, b } = makeRecords(cap2);
  writeCounts(root, 'D02', a, b);

  const r = auditBatch({ root, checkCapture });
  assert.equal(slotReport(r, 'D01').state, 'invalid');
  assert.equal(slotReport(r, 'D02').state, 'invalid');
  assert.ok(slotReport(r, 'D01').gaps.includes('cross-slot-objectId-duplicate'));
  assert.ok(slotReport(r, 'D02').gaps.includes('cross-slot-objectId-duplicate'));
  assert.equal(r.summary.admitted, 0);
});

// ── 5. 纯函数：digest 操作与非法值 ────────────────────────────────────────────

function recordForDigest(over = {}) {
  const refs = over.refs || [
    { photoId: 'flat_0', sha256: sha256(Buffer.from('p0')) },
    { photoId: 'flat_90', sha256: sha256(Buffer.from('p1')) },
  ];
  return {
    objectId: 'obj-digest-01',
    batchId: 'fam-digest-01',
    evidence: { refs, digest: '' },
    ...over,
  };
}

test('digest：只有合法 objectId/batchId/refs 才输出可回填摘要，且与 47D computeEvidenceDigest 一致', () => {
  const rec = recordForDigest();
  rec.evidence.digest = 'should-not-matter';
  const r = digestRecord(rec);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.schema, 'brickkit-physical-evidence-digest/1');
  assert.match(r.digest, /^[0-9a-f]{64}$/);
  assert.equal(r.digest, computeEvidenceDigest({ objectId: rec.objectId, batchId: rec.batchId, refs: rec.evidence.refs }));
  assert.equal(r.refCount, 2);
  assert.equal(JSON.stringify(r).includes('flat_0'), false);
  assert.equal(JSON.stringify(r).includes('obj-digest-01'), false);
  // 不修改输入
  assert.equal(rec.evidence.digest, 'should-not-matter');
  // 与 47D 对同一份记录实际校验用的摘要一致
  assert.equal(r.digest, computeEvidenceDigest({ objectId: 'obj-digest-01', batchId: 'fam-digest-01', refs: rec.evidence.refs }));
});

test('digest：非法值/缺字段/重复/同字节换名/不安全标识符全部拒绝', () => {
  const bad = [
    ['record-not-object', null],
    ['object-id-invalid', recordForDigest({ objectId: '../x' })],
    ['object-id-invalid', recordForDigest({ objectId: 'a/b' })],
    ['object-id-invalid', recordForDigest({ objectId: '' })],
    ['batch-id-invalid', recordForDigest({ batchId: 'C:\\x' })],
    ['evidence-refs-missing', recordForDigest({ refs: [] })],
    ['evidence-ref-missing', recordForDigest({ refs: [{ photoId: '', sha256: sha256(Buffer.from('x')) }] })],
    ['evidence-ref-invalid', recordForDigest({ refs: [{ photoId: '../flat_0', sha256: sha256(Buffer.from('x')) }] })],
    ['evidence-ref-sha-invalid', recordForDigest({ refs: [{ photoId: 'flat_0', sha256: 'abc' }] })],
    ['evidence-ref-sha-invalid', recordForDigest({ refs: [{ photoId: 'flat_0', sha256: 'A'.repeat(64) }] })],
    ['evidence-ref-duplicate', recordForDigest({ refs: [
      { photoId: 'flat_0', sha256: sha256(Buffer.from('a')) },
      { photoId: 'flat_0', sha256: sha256(Buffer.from('b')) },
    ] })],
    ['evidence-sha-duplicate', recordForDigest({ refs: [
      { photoId: 'flat_0', sha256: sha256(Buffer.from('same')) },
      { photoId: 'flat_90', sha256: sha256(Buffer.from('same')) },
    ] })],
    ['evidence-refs-missing', recordForDigest({ refs: 'not-array' })],
  ];
  for (const [code, rec] of bad) {
    const r = digestRecord(rec);
    assert.equal(r.ok, false, `expected fail for ${code}: ${JSON.stringify(r)}`);
    assert.ok(r.errors.some((e) => e.code === code), `${code} -> ${JSON.stringify(r.errors)}`);
    assert.equal(r.digest, null);
  }
  // 错误不泄露原始值
  const leak = JSON.stringify(digestRecord(recordForDigest({ objectId: 'secret/object' })));
  assert.equal(leak.includes('secret/object'), false);
  // 空 evidence 对象也不算合法
  const noEvidence = digestRecord({ objectId: 'obj-x', batchId: 'fam-x' });
  assert.equal(noEvidence.ok, false);
  assert.ok(noEvidence.errors.some((e) => e.code === 'evidence-refs-missing'));
});

test('digest：键顺序/引用顺序不影响结果，可回填即能过 47D 校验', () => {
  const refs = [
    { photoId: 'flat_0', sha256: sha256(Buffer.from('aa')) },
    { photoId: 'flat_90', sha256: sha256(Buffer.from('bb')) },
    { photoId: 'top', sha256: sha256(Buffer.from('cc')) },
  ];
  const r1 = digestRecord(recordForDigest({ refs }));
  const r2 = digestRecord(recordForDigest({ refs: [...refs].reverse() }));
  assert.equal(r1.ok, true);
  assert.equal(r1.digest, r2.digest);
});

test('CLI digest：合法文件 exit 0、非法文件 exit 2、参数错误脱敏且不回显路径/输入', () => {
  const dir = path.join(TMP, 'digest-cli');
  fs.mkdirSync(dir);
  const good = recordForDigest();
  const goodPath = path.join(dir, 'good.json');
  fs.writeFileSync(goodPath, JSON.stringify(good, null, 2));
  const before = sha256(fs.readFileSync(goodPath));
  const r = runCli(['digest', '--record', goodPath]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.match(out.digest, /^[0-9a-f]{64}$/);
  assert.equal(r.stdout.includes(goodPath), false);
  assert.equal(r.stdout.includes('flat_0'), false);
  // 不写回
  assert.equal(sha256(fs.readFileSync(goodPath)), before);

  const badPath = path.join(dir, 'bad-sentinel-123.json');
  const secretValue = 'secret-sentinel-bad-value';
  fs.writeFileSync(badPath, JSON.stringify({ objectId: secretValue, batchId: 'ok', evidence: { refs: [] } }));
  const r2 = runCli(['digest', '--record', badPath]);
  assert.equal(r2.status, 2);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.ok, false);
  assert.equal(out2.digest, null);
  assert.equal(r2.stdout.includes(secretValue), false);
  assert.equal(r2.stdout.includes(badPath), false);
  assert.equal(r2.stderr.includes(badPath), false);

  // 不存在文件：结构化 JSON、脱敏
  const missing = path.join(dir, 'missing-secret-name.json');
  const r3 = runCli(['digest', '--record', missing]);
  assert.equal(r3.status, 2);
  const out3 = JSON.parse(r3.stdout);
  assert.ok(codes(out3).includes('record-unreadable'));
  assert.equal(r3.stdout.includes(missing), false);
  assert.equal(r3.stderr.includes(missing), false);

  // 符号链接清点表拒绝
  try {
    const link = path.join(dir, 'link-record.json');
    fs.symlinkSync(goodPath, link);
    const r4 = runCli(['digest', '--record', link]);
    assert.equal(r4.status, 2);
    assert.equal(JSON.parse(r4.stdout).ok, false);
    fs.unlinkSync(link);
  } catch { /* 无权限时跳过 */ }
});

// ── 6. CLI 参数边界、help、错误脱敏 ──────────────────────────────────────────

test('--help 退出 0；用法错误 JSON + exit 2，且任何输入/路径哨兵都不回显（stdout/stderr）', () => {
  const sentinel = 'SENTINEL-7f3a-PATH-C:/Users/secret-value';
  for (const args of [['--help'], ['-h'], ['audit', '--help'], ['digest', '--help']]) {
    const r = runCli(args);
    assert.equal(r.status, 0, `${args.join(' ')}`);
    assert.match(r.stdout, /用法/);
    assert.equal(r.stderr, '');
  }
  const usageCases = [
    ['audit', '--root', sentinel, '--help'],
    ['audit', '--bogus', sentinel],
    ['digest', '--record', sentinel, '--record', sentinel],
    ['digest', '--record'],
    ['audit'],
    ['audit', '--root', sentinel, '--record', sentinel],
    ['unknown-command', sentinel],
    ['audit', '--root', sentinel, 'extra-positional'],
    ['digest', '--root', sentinel],
    ['--bogus'],
  ];
  for (const args of usageCases) {
    const r = runCli(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout.includes(sentinel), false, `stdout leak: ${args.join(' ')}`);
    assert.equal(r.stderr.includes(sentinel), false, `stderr leak: ${args.join(' ')}`);
    const text = (r.stderr || r.stdout).trim();
    const err = JSON.parse(text);
    assert.equal(err.ok, false);
    assert.ok(Array.isArray(err.errors) && err.errors.length > 0 && typeof err.errors[0].code === 'string');
  }
  // 单独 --help 与其它参数混用时也脱敏
  const mixed = runCli(['--help', sentinel]);
  assert.equal(mixed.status, 2);
  assert.equal(mixed.stderr.includes(sentinel), false);
  assert.equal(mixed.stdout.includes(sentinel), false);
});

test('audit 输出 JSON 不回显原始 BOM/人员/照片信息/真值/路径；输入树全程只读', async () => {
  const { root, caps } = await makeFilledPackage('redact');
  fillSlotRecords(root, 'D01', caps.D01, { items: [{ partNo: '3004', color: 4, count: 1 }] });
  const before = snapshotTree(root);
  const r = runCli(['audit', '--root', root]);
  assert.ok([2, 4].includes(r.status));
  const report = JSON.parse(r.stdout);
  const text = JSON.stringify(report);
  for (const needle of ['3004', 'counter-a', 'counter-b', 'rec-a', 'rec-b', 'manual-count-from-physical-object', 'reviewer-1', 'photos/', root, '1×2 标尺同框照']) {
    assert.equal(text.includes(needle), false, `leak: ${needle}`);
  }
  assert.equal(r.stderr.includes(root), false);
  // 必含脱敏字段
  assert.equal(report.summary.devTotal, 20);
  assert.ok(report.isolation);
  assert.ok(report.categories.every((c) => typeof c.progress.pending === 'number'));
  // 只读
  assert.deepEqual(snapshotTree(root), before);
});

test('audit 不会创建/修改任何文件；空包上结果两次完全一致', () => {
  const root = initEmptyPackage('deterministic');
  const before = snapshotTree(root);
  const r1 = runCli(['audit', '--root', root]);
  const r2 = runCli(['audit', '--root', root]);
  assert.equal(r1.status, 4);
  assert.equal(r1.stdout, r2.stdout);
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(JSON.stringify(JSON.parse(r1.stdout)).includes(root), false);
});

// ── 6b. 日期先后：不早于拍摄、不晚于今天（当天允许） ─────────────────────

test('日期先后：未来同日 / 早于拍摄 invalid；当天与拍摄当天合法；采集日期未来 invalid', async () => {
  const { root, caps } = await makeFilledPackage('date-order');
  const cap = caps.D01;
  const capPath = path.join(root, 'dev', 'D01', 'capture.json');
  // 相对本地日历日（DAY/YESTERDAY/DAY_BEFORE/TOMORROW，由 setDate 相对偏移得到，不冻结作者运行日期）
  const setDates = (capturedAt, annotatedAt, reviewDateOverride) => {
    const c = structuredClone(cap);
    c.capturedAt = capturedAt;
    // 照片 review.date 默认取 DAY（合法：不晚于今天、不早于任何 <= 今天的 capturedAt）；显式覆盖用于当天拍摄场景
    const reviewDateStr = reviewDateOverride || DAY;
    for (const p of c.photos) p.review.date = reviewDateStr;
    fs.writeFileSync(capPath, JSON.stringify(c, null, 2));
    const { a, b } = makeRecords(c, { editA: (x) => { x.truth.annotatedAt = annotatedAt; }, editB: (x) => { x.truth.annotatedAt = annotatedAt; } });
    writeCounts(root, 'D01', a, b);
    return auditBatch({ root, checkCapture });
  };

  // 两份相同的未来日期：47D 只查格式，本工具按 invalid 拦下
  let r = setDates(YESTERDAY, TOMORROW);
  let s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('annotated-at-future'), JSON.stringify(s.gaps));
  assert.equal(s.channels.admitted, false);

  // 早于拍摄日期：invalid
  r = setDates(YESTERDAY, DAY_BEFORE);
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.includes('annotated-before-captured'), JSON.stringify(s.gaps));

  // 当天复核（annotatedAt == today）且不早于拍摄：合法 admitted
  r = setDates(YESTERDAY, DAY);
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'admitted', JSON.stringify(s.gaps));
  assert.equal(s.channels.admitted, true);

  // 当天拍摄、当天复核（capturedAt == annotatedAt == review.date == today）：合法
  r = setDates(DAY, DAY, DAY);
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'admitted', JSON.stringify(s.gaps));

  // capturedAt 未来：B 预检直接拒绝（capture-date-invalid）；本批次自己的 dateOrder 也按未来日拦截
  r = setDates(TOMORROW, DAY);
  s = slotReport(r, 'D01');
  assert.equal(s.state, 'invalid');
  assert.ok(s.gaps.some((g) => g === 'capture-date-future' || g === 'capture-date-invalid'), JSON.stringify(s.gaps));

  // 不输出日期原值（只输出状态/缺口码）
  r = setDates(YESTERDAY, DAY_BEFORE);
  const text = JSON.stringify(r);
  assert.equal(text.includes(DAY_BEFORE), false);
  assert.equal(text.includes(YESTERDAY), false);
});

// ── 6c. 边界：缺失槽 pending、损坏 JSON 脱敏 invalid、根为文件拒绝 ──────────────

test('边界：缺失 Dxx 槽按 pending 计；损坏 JSON 不泄漏哨兵且 invalid；root 为文件拒绝', () => {
  const root = initEmptyPackage('edge-cases');
  fs.rmSync(path.join(root, 'dev', 'D05'), { recursive: true, force: true });
  let r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 4);
  let report = JSON.parse(r.stdout);
  assert.equal(report.summary.pending, 20);
  assert.equal(report.summary.invalid, 0);
  const d05 = slotReport(report, 'D05');
  assert.equal(d05.state, 'pending');
  assert.ok(d05.gaps.includes('slot-missing'));

  const sentinel = 'SENSITIVE-JSON-SENTINEL-999';
  fs.writeFileSync(path.join(root, 'dev', 'D01', 'capture.json'), '{ not json ' + sentinel);
  r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 2);
  assert.equal((r.stdout + r.stderr).includes(sentinel), false);
  report = JSON.parse(r.stdout);
  const d01 = slotReport(report, 'D01');
  assert.equal(d01.state, 'invalid');
  assert.ok(d01.gaps.some((g) => g === 'slot-file-unreadable' || g === 'capture-invalid'));

  const fileRoot = path.join(TMP, 'root-is-file.json');
  fs.writeFileSync(fileRoot, '{}');
  const r2 = runCli(['audit', '--root', fileRoot]);
  assert.equal(r2.status, 2);
  assert.ok(codes(JSON.parse(r2.stdout)).includes('root-not-directory'));
  assert.equal(r2.stdout.includes(fileRoot), false);
});

// ── 6d. ok 语义与分组一致：dev-ready 且无错误才 ok:true；pending/invalid 仍 false ──────

function sumCategoryProgress(report) {
  const total = { pending: 0, invalid: 0, admitted: 0 };
  for (const c of report.categories) {
    total.pending += c.progress.pending;
    total.invalid += c.progress.invalid;
    total.admitted += c.progress.admitted;
  }
  return total;
}

test('ok 语义：空包/半填 pending 与 conflict invalid 都 ok:false；20 套全准入 ok:true 且分组之和等于 summary', async () => {
  // 空包：pending、exit 4、ok false
  const emptyRoot = initEmptyPackage('ok-empty');
  const rEmpty = runCli(['audit', '--root', emptyRoot]);
  assert.equal(rEmpty.status, 4);
  const emptyReport = JSON.parse(rEmpty.stdout);
  assert.equal(emptyReport.ok, false);

  // 满包：dev-ready、exit 0、ok true，且 CLI/API 一致、分组进度之和 == summary
  const { root, caps } = await makeFilledPackage('ok-ready');
  for (const slot of SLOTS) fillSlotRecords(root, slot.id, caps[slot.id]);
  const rReady = runCli(['audit', '--root', root]);
  assert.equal(rReady.status, 0, rReady.stdout.slice(0, 300));
  const readyReport = JSON.parse(rReady.stdout);
  assert.equal(readyReport.ok, true);
  assert.equal(readyReport.summary.status, 'dev-ready');
  assert.equal(readyReport.summary.admitted, 20);
  assert.deepEqual(readyReport.errors, []);
  assert.deepEqual(sumCategoryProgress(readyReport), { pending: 0, invalid: 0, admitted: 20 });
  assert.equal(sumCategoryProgress(readyReport).admitted, readyReport.summary.admitted);
  // 20 个槽全部 admitted 且 channels 齐
  for (const slot of readyReport.slots) {
    assert.equal(slot.state, 'admitted');
    assert.equal(slot.channels.captureReady, true);
    assert.equal(slot.channels.blindReady, true);
    assert.equal(slot.channels.admitted, true);
    assert.equal(slot.channels.captureStage, 'post');
  }
  // API 与 CLI 同口径
  const apiReady = auditBatch({ root, checkCapture });
  assert.equal(apiReady.ok, true);
  assert.equal(apiReady.summary.status, 'dev-ready');

  // 1 个 admitted + 19 pending：ok 仍 false、exit 4、分组之和 == summary
  for (const slot of SLOTS.slice(1)) {
    const dir = path.join(root, 'dev', slot.id);
    fs.writeFileSync(path.join(dir, 'count-a.json'), JSON.stringify(createIntakeTemplate(), null, 2));
    fs.writeFileSync(path.join(dir, 'count-b.json'), JSON.stringify(createIntakeTemplate(), null, 2));
  }
  const rMixed = runCli(['audit', '--root', root]);
  assert.equal(rMixed.status, 4);
  const mixedReport = JSON.parse(rMixed.stdout);
  assert.equal(mixedReport.ok, false);
  assert.equal(mixedReport.summary.admitted, 1);
  assert.equal(mixedReport.summary.pending, 19);
  assert.deepEqual(sumCategoryProgress(mixedReport), { pending: 19, invalid: 0, admitted: 1 });
  assert.equal(mixedReport.summary.devTotal, 20);

  // 冲突 invalid：ok false、exit 2、分组之和 == summary（invalid 计数一致）
  const { root: badRoot, caps: badCaps } = await makeFilledPackage('ok-invalid');
  fillSlotRecords(badRoot, 'D01', badCaps.D01, { editB: (b) => { b.truth.items = []; } });
  fillSlotRecords(badRoot, 'D02', badCaps.D02, { editB: (b) => { b.counterAlias = 'counter-a'; } });
  const rBad = runCli(['audit', '--root', badRoot]);
  assert.equal(rBad.status, 2);
  const badReport = JSON.parse(rBad.stdout);
  assert.equal(badReport.ok, false);
  assert.equal(badReport.summary.status, 'invalid');
  assert.equal(badReport.summary.invalid, 1);
  assert.equal(badReport.summary.pending, 19);
  assert.deepEqual(sumCategoryProgress(badReport), { pending: 19, invalid: 1, admitted: 0 });
  assert.equal(badReport.summary.devTotal, 20);
});

test('根/计划无效时口径统一：分组进度之和 === summary（全部 invalid，不为 pending）', () => {
  const root = initEmptyPackage('root-invalid-consistent');
  const planPath = path.join(root, 'plan.json');
  const original = fs.readFileSync(planPath, 'utf8');
  const tampered = JSON.parse(original);
  tampered.categories[0].dev = 5;
  fs.writeFileSync(planPath, JSON.stringify(tampered, null, 2));
  const r = runCli(['audit', '--root', root]);
  assert.equal(r.status, 2);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, false);
  assert.ok(codes(report).includes('plan-tampered'));
  assert.equal(report.summary.devTotal, 20);
  assert.equal(report.summary.invalid, 20);
  assert.equal(report.summary.pending, 0);
  assert.equal(report.summary.admitted, 0);
  assert.equal(report.slots.length, 20);
  assert.ok(report.slots.every((x) => x.state === 'invalid'));
  assert.deepEqual(sumCategoryProgress(report), { pending: 0, invalid: 20, admitted: 0 });
  assert.equal(report.categories.find((c) => c.id === 'stack').progress.invalid, 4);
  // 根缺失同理
  const rMissing = runCli(['audit', '--root', path.join(TMP, 'nope-root-999')]);
  assert.equal(rMissing.status, 2);
  const missingReport = JSON.parse(rMissing.stdout);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.summary.invalid, 20);
  assert.equal(missingReport.summary.pending, 0);
  assert.deepEqual(sumCategoryProgress(missingReport), { pending: 0, invalid: 20, admitted: 0 });
});

// ── 6e. 跨槽 recordId 复用（含 A/B 跨侧）；同槽复用仍由 47D 拒绝；不强制跨槽别名唯一 ───

test('合法夹具：各槽 recordId 唯一时 20 套全 admitted（不因跨槽 reuse 误伤）', async () => {
  const { root, caps } = await makeFilledPackage('unique-recordids');
  const ids = new Set();
  for (const slot of SLOTS) {
    const { a, b } = fillSlotRecords(root, slot.id, caps[slot.id]);
    ids.add(a.recordId); ids.add(b.recordId);
    assert.notEqual(a.recordId, b.recordId);
  }
  assert.equal(ids.size, 40, '20 槽 × 2 份记录的 recordId 应全局唯一');
  const r = auditBatch({ root, checkCapture });
  assert.equal(r.ok, true);
  assert.equal(r.summary.admitted, 20);
  assert.deepEqual(r.diagnostics, []);
  // 同一位清点者（counter-a/counter-b 别名）参与多个实物清点不构成冲突
  assert.equal(r.slots.every((x) => x.state === 'admitted'), true);
});

test('跨槽 recordId 复用：同侧与 A/B 跨侧都使双方 excluded（不进 admitted），诊断只给槽号与错误码', async () => {
  const { root, caps } = await makeFilledPackage('cross-recordid');
  const r1 = fillSlotRecords(root, 'D01', caps.D01);
  const r2 = fillSlotRecords(root, 'D02', caps.D02);
  assert.notEqual(r1.a.recordId, r2.a.recordId);

  // 复用模式：同侧（D02 的 A/B 抄 D01 的 A 或 B）与 A/B 跨侧（D02 的 A 抄 D01 的 B 等）。
  // 未显式覆盖的一侧保持唯一 ID，确保不是两侧都撞导致误判。
  const patterns = [
    ['same-side-A-on-A', { D01: { recordIdA: r1.a.recordId }, D02: { recordIdA: r1.a.recordId } }],
    ['same-side-B-on-B', { D01: { recordIdB: r1.b.recordId }, D02: { recordIdB: r1.b.recordId } }],
    ['cross-side-A-on-B', { D01: { recordIdA: r1.a.recordId }, D02: { recordIdB: r1.a.recordId } }],
    ['cross-side-B-on-A', { D01: { recordIdB: r1.b.recordId }, D02: { recordIdA: r1.b.recordId } }],
  ];
  for (const [label, conf] of patterns) {
    fillSlotRecords(root, 'D01', caps.D01, conf.D01);
    fillSlotRecords(root, 'D02', caps.D02, conf.D02);
    const d1 = conf.D01.recordIdA || conf.D01.recordIdB;
    const d2 = conf.D02.recordIdA || conf.D02.recordIdB;
    const r = auditBatch({ root, checkCapture });
    const s1 = slotReport(r, 'D01');
    const s2 = slotReport(r, 'D02');
    assert.equal(s1.state, 'invalid', label);
    assert.equal(s2.state, 'invalid', label);
    assert.ok(s1.gaps.includes('cross-slot-recordId-reuse'), label + ': ' + JSON.stringify(s1.gaps));
    assert.ok(s2.gaps.includes('cross-slot-recordId-reuse'), label + ': ' + JSON.stringify(s2.gaps));
    assert.ok(s1.gaps.includes('slot-excluded-conflict'), label);
    assert.ok(s2.gaps.includes('slot-excluded-conflict'), label);
    assert.equal(s1.channels.admitted, false, label);
    assert.equal(s2.channels.admitted, false, label);
    assert.equal(r.summary.admitted, 0, label);
    assert.equal(r.summary.invalid, 2, label);
    const diag = r.diagnostics.find((d) => d.code === 'cross-slot-recordId-reuse');
    assert.ok(diag, label);
    assert.deepEqual([...diag.slots].sort(), ['D01', 'D02'], label);
    // 诊断只给槽号与错误码：不泄露 recordId 值
    const text = JSON.stringify(r);
    assert.equal(text.includes(d1), false, label + ' d1 leaked');
    assert.equal(text.includes(d2), false, label + ' d2 leaked');
    assert.ok(Object.keys(diag).every((k) => ['code', 'slots', 'detail'].includes(k)), label + ' diag keys ' + Object.keys(diag));
  }

  // 同槽复用（D01 内 B 抄 A 的 recordId）仍为 47D record-id-reuse，不被跨槽逻辑掩盖或放宽
  fillSlotRecords(root, 'D01', caps.D01, { recordIdB: r1.a.recordId });
  fillSlotRecords(root, 'D02', caps.D02);
  let r = auditBatch({ root, checkCapture });
  assert.equal(slotReport(r, 'D01').state, 'invalid');
  assert.ok(slotReport(r, 'D01').gaps.includes('record-id-reuse'));
  assert.equal(r.diagnostics.some((d) => d.code === 'cross-slot-recordId-reuse'), false);
});

// ── 6f. countUncertain：不确定数量/缺 count 不计入精确 BOM 准入（最少临时槽，不重复 20 槽耗时） ──

/** 只造一个真实 49A 槽 + 满足 49B 的照片/实测值（用真实 init，但只对 1 槽做照片填写）。 */
async function makeOneSlotPackage(name) {
  const root = initEmptyPackage(name);
  const slot = SLOTS[0]; // D01 stack
  const slotDir = path.join(root, 'dev', slot.id);
  const capPath = path.join(slotDir, 'capture.json');
  const cap = JSON.parse(fs.readFileSync(capPath, 'utf8'));
  const photoIds = BASE_PHOTO_IDS;
  cap.photos = photoIds.map((id) => photoRow(id, slot.category));
  let seed = 500;
  for (const p of cap.photos) {
    seed += 17;
    const c = [(seed * 7 + 3) % 251, (seed * 11 + 5) % 251, (seed * 17 + 9) % 251];
    const buf = await sharp({ create: { width: 20, height: 14, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } }).png().toBuffer();
    fs.writeFileSync(path.join(slotDir, 'photos', `${p.id}.png`), buf);
    const [az, el] = POSE[p.id];
    p.file = `photos/${p.id}.png`;
    p.azimuth = az; p.elevation = el; p.roll = 0; p.poseSource = 'measured';
    p.sha256 = sha256(buf); p.maskReviewed = true;
    p.review = { reviewer: 'reviewer-1', date: DAY, subject: true, background: true, details: true, scale: true };
  }
  cap.objectId = `obj-${slot.id.toLowerCase()}-u1`;
  cap.familyId = `fam-${slot.id.toLowerCase()}-u1`;
  cap.capturedAt = YESTERDAY;
  cap.expectedDims = { xStuds: 4, zStuds: 2, yPlates: 6 };
  cap.scaleReferenceNote = '1×2 标尺同框照';
  cap.truth = { level: 'part-bom', source: 'manual-count-from-physical-object' };
  fs.writeFileSync(capPath, JSON.stringify(cap, null, 2));
  return { root, slot, cap };
}

test('countUncertain：单边/双边标下限、漏 count、非法标记、一致明确与其它槽不受影响', async () => {
  const { root, slot, cap } = await makeOneSlotPackage('uncertain');
  fillSlotRecords(root, slot.id, cap);

  // 基准：一致且明确（无 countUncertain 或 false）+ 合法 count → admitted
  let r = auditBatch({ root, checkCapture });
  assert.equal(slotReport(r, slot.id).state, 'admitted', JSON.stringify(slotReport(r, slot.id).gaps));

  // countUncertain:false + 明确 count 合法 → 不妨碍准入
  fillSlotRecords(root, slot.id, cap, { items: ITEMS.map((x) => ({ ...x, countUncertain: false })) });
  r = auditBatch({ root, checkCapture });
  assert.equal(slotReport(r, slot.id).state, 'admitted', JSON.stringify(slotReport(r, slot.id).gaps));

  // 单边标下限（A）：pending，不入准入；脱敏码不含 partNo/数量
  const uncertainItems = [{ ...ITEMS[0], countUncertain: true }, ...ITEMS.slice(1)];
  fillSlotRecords(root, slot.id, cap, {
    editA: (a) => { a.truth.items = structuredClone(uncertainItems); },
    editB: (b) => { b.truth.items = structuredClone(structuredClone(ITEMS)); },
  });
  r = auditBatch({ root, checkCapture });
  let s = slotReport(r, slot.id);
  assert.equal(s.state, 'pending', JSON.stringify(s.gaps));
  assert.ok(s.gaps.includes('count-a-uncertain-lower-bound'));
  assert.ok(s.gaps.includes('count-uncertain-recount'));
  assert.equal(r.summary.admitted, 0);
  assert.equal(JSON.stringify(s).includes('3004'), false);
  assert.equal(JSON.stringify(s).includes('uncertain'), true);

  // 双边标下限且一致 → pending（仍不计入）
  fillSlotRecords(root, slot.id, cap, { items: ITEMS.map((x, i) => (i === 0 ? { ...x, countUncertain: true } : x)) });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, slot.id);
  assert.equal(s.state, 'pending');
  assert.ok(s.gaps.includes('count-a-uncertain-lower-bound'));
  assert.ok(s.gaps.includes('count-b-uncertain-lower-bound'));

  // 漏 count：两侧同一行都缺 count（47D 会把缺省 count 默认为 1 而配平 → 必须由批次判 pending，不得当作精确 1）
  fillSlotRecords(root, slot.id, cap, {
    editA: (a) => { const { count, ...rest } = a.truth.items[0]; a.truth.items[0] = rest; },
    editB: (b) => { const { count, ...rest } = b.truth.items[0]; b.truth.items[0] = rest; },
  });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, slot.id);
  assert.equal(s.state, 'pending', JSON.stringify(s.gaps));
  assert.ok(s.gaps.includes('count-a-missing-count'));
  assert.ok(s.gaps.includes('count-uncertain-recount'));

  // 非法标记（伪布尔字符串/数字/null）：invalid
  for (const [label, badVal] of [['string', 'true'], ['number', 1], ['null', null]]) {
    fillSlotRecords(root, slot.id, cap, { items: ITEMS.map((x, i) => (i === 0 ? { ...x, countUncertain: badVal } : x)) });
    r = auditBatch({ root, checkCapture });
    s = slotReport(r, slot.id);
    assert.equal(s.state, 'invalid', label + ': ' + JSON.stringify(s.gaps));
    assert.ok(s.gaps.some((g) => g === 'count-a-uncertain-flag-invalid' || g === 'count-b-uncertain-flag-invalid'), label + ': ' + JSON.stringify(s.gaps));
  }

  // 下限与明确冲突并存：维持 invalid（不得按 pending 掩盖）
  fillSlotRecords(root, slot.id, cap, {
    editA: (a) => { a.truth.items[0] = { ...a.truth.items[0], count: 2, countUncertain: true }; },
    editB: (b) => { b.truth.items[0] = { ...b.truth.items[0], count: 3 }; },
  });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, slot.id);
  assert.equal(s.state, 'invalid', JSON.stringify(s.gaps));
  assert.ok(s.gaps.includes('items-disagree'));
  assert.ok(s.gaps.includes('count-a-uncertain-lower-bound'));

  // 恢复明确一致后可 admitted；另一槽（D02）独立通过不受 D01 不确定影响（只用独立夹具造 D02）
  fillSlotRecords(root, slot.id, cap, { items: ITEMS });
  r = auditBatch({ root, checkCapture });
  s = slotReport(r, slot.id);
  assert.equal(s.state, 'admitted', JSON.stringify(s.gaps));

  // 另一个槽用相同结构但独立 objectId/familyId/照片：仅该槽标 countUncertain → D01 admitted 不变，D02 pending
  const slot2 = SLOTS[1]; // D02 stack
  const dir2 = path.join(root, 'dev', slot2.id);
  const cap2 = JSON.parse(fs.readFileSync(path.join(dir2, 'capture.json'), 'utf8'));
  cap2.photos = BASE_PHOTO_IDS.map((id) => photoRow(id, slot2.category));
  let seed2 = 1700;
  for (const p of cap2.photos) {
    seed2 += 23;
    const c = [(seed2 * 13 + 7) % 251, (seed2 * 19 + 11) % 251, (seed2 * 29 + 5) % 251];
    const buf = await sharp({ create: { width: 20, height: 14, channels: 3, background: { r: c[0], g: c[1], b: c[2] } } }).png().toBuffer();
    fs.writeFileSync(path.join(dir2, 'photos', p.id + '.png'), buf);
    const [az, el] = POSE[p.id];
    p.file = 'photos/' + p.id + '.png';
    p.azimuth = az; p.elevation = el; p.roll = 0; p.poseSource = 'measured';
    p.sha256 = sha256(buf); p.maskReviewed = true;
    p.review = { reviewer: 'reviewer-1', date: DAY, subject: true, background: true, details: true, scale: true };
  }
  cap2.objectId = 'obj-d02-u2';
  cap2.familyId = 'fam-d02-u2';
  cap2.capturedAt = YESTERDAY;
  cap2.expectedDims = { xStuds: 4, zStuds: 2, yPlates: 6 };
  cap2.scaleReferenceNote = '1×2 标尺同框照';
  cap2.truth = { level: 'part-bom', source: 'manual-count-from-physical-object' };
  fs.writeFileSync(path.join(dir2, 'capture.json'), JSON.stringify(cap2, null, 2));
  fillSlotRecords(root, slot2.id, cap2, { items: ITEMS.map((x, i) => (i === 0 ? { ...x, countUncertain: true } : x)) });
  r = auditBatch({ root, checkCapture });
  assert.equal(slotReport(r, slot.id).state, 'admitted', JSON.stringify(slotReport(r, slot.id).gaps));
  assert.equal(slotReport(r, slot2.id).state, 'pending', JSON.stringify(slotReport(r, slot2.id).gaps));
  assert.ok(slotReport(r, slot2.id).gaps.includes('count-a-uncertain-lower-bound'));
  assert.equal(r.summary.admitted, 1);
});

// ── 7. 真实 B 联调前置检查（B 未就绪时明确失败，不静默跳过） ────────────────

test('真实 49B checkCapture 可用且返回单对象 manifest（联调前提）', async () => {
  const { root, caps } = await makeFilledPackage('b-ready');
  const chk = checkCapture({ slotDir: path.join(root, 'dev', 'D01') });
  assert.equal(chk.ok, true, JSON.stringify(chk.errors));
  assert.equal(chk.manifest.schema, 'brickkit-eval-dataset/1');
  assert.equal(chk.manifest.objects.length, 1);
  const obj = chk.manifest.objects[0];
  assert.equal(obj.slotId, 'D01');
  assert.equal(obj.category, 'stack');
  assert.equal(obj.objectId, caps.D01.objectId);
  assert.equal(obj.familyId, caps.D01.familyId);
  assert.ok(obj.photos.every((p) => typeof p.file === 'string' && p.file.startsWith('photos/')));
  // B CLI check 亦可用（不靠子进程解析，仅确认上游 CLI 可运行）
  const r = runNode(CAPTURE_CLI, ['check', '--slot', path.join(root, 'dev', 'D01')]);
  assert.equal(r.status, 0, r.stderr.slice(0, 200));
});
