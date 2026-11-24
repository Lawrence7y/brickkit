// 覆盖完整性与交付语义回归（最终独立复核 P0-1…P2-2）。
//
// 每条都对应复核给的具体反例：
//   P0-1  skipped 可把任意照片集抬成 complete（含 1 张会话、GT4）
//   P0-2  旧 check.json 无输入绑定，`complete:true` 永久放行
//   P0-3  机关照片要求被整条丢弃；且真实齐备清单反被 requiredPhotoIds 拦死
//   P1-1  manifestDigest 漏 subject/mechanism/skipped
//   P2-1  人工清单（无 sha256）被永久判证据缺失
//   P2-2  `-h` 不识别 / 死引用
//
// 全部纯函数 + 临时 root；不跑 diff、不启浏览器。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SKIPPABLE_SLOTS, checkPhotos, validatePhotoSkips, PHOTO_SLOTS } from '../src/core/core.js';
import { createSessionStore } from '../src/core/session-store.js';
import {
  collectPhotoEvidence, createLoopContext, currentBindings, manifestDigestOf, mechanismsDigestOf, writeJsonAtomic,
} from '../tools/photo-loop.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha256Of = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** 14 个标准机位都齐的照片集（不含 bottom，用 skipped 带 reason 代替）。 */
function fullExteriorSet({ skipBottom = true } = {}) {
  const photos = [];
  for (const az of [0, 45, 90, 135, 180, 225, 270, 315]) {
    photos.push({ id: `orbit-${az}`, file: `orbit-${az}.png`, kind: 'exterior', azimuth: az, elevation: 30, width: 3200, height: 3200 });
  }
  for (const az of [0, 90, 180, 270]) {
    photos.push({ id: `flat-${az}`, file: `flat-${az}.png`, kind: 'exterior', azimuth: az, elevation: 0, width: 3200, height: 3200 });
  }
  photos.push({ id: 'top', file: 'top.png', kind: 'exterior', azimuth: 0, elevation: 88, width: 3200, height: 3200 });
  return {
    format: 'brickbuild-photos', version: '0.2', capture: { reference: '8mm 方格纸' },
    photos,
    ...(skipBottom ? { skipped: [{ slot: 'bottom', reason: '固定在展示架上' }] } : {}),
  };
}

/** 建最小会话（模型 + photos 目录 + loop/）。 */
function makeSession(root, sessionId) {
  const store = createSessionStore({ root, sessionId, log: quietLog });
  store.writeModel(`${JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'fixture', front: '+z' },
    parts: [{ id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }],
    steps: [{ index: 1, parts: ['base'] }],
  }, null, 2)}\n`);
  fs.mkdirSync(store.paths.photosDir, { recursive: true });
  fs.mkdirSync(path.join(store.paths.sessionDir, 'loop'), { recursive: true });
  return {
    store,
    layout: {
      sessionDir: store.paths.sessionDir,
      photosDir: store.paths.photosDir,
      modelFile: store.paths.modelFile,
      manifestFile: path.join(store.paths.sessionDir, 'loop', 'photos.json'),
      checkFile: path.join(store.paths.sessionDir, 'loop', 'photos.check.json'),
    },
  };
}

function writeCheckBound(layout, ctx, body) {
  const b = currentBindings(ctx);
  const model = JSON.parse(fs.readFileSync(layout.modelFile, 'utf8'));
  writeJsonAtomic(layout.checkFile, {
    ...body,
    _binding: {
      manifestDigest: b.manifestDigest, photoHash: b.photoHash, modelSha: b.modelSha,
      mechanismsDigest: mechanismsDigestOf(model), generatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
}

/* ---------------------------------------------------------------- P0-1 */

test('[P0-1] skipped 只允许白名单槽位（bottom）且 reason 必须非空', () => {
  assert.deepEqual([...SKIPPABLE_SLOTS], ['bottom'], '规范只允许底视写 skipped');

  // 13 个缺位都写进 skipped、且都没有 reason → 一条都不算覆盖
  const one = {
    format: 'brickbuild-photos', version: '0.2', capture: {},
    photos: [{ id: 'only', file: 'only.png', kind: 'exterior', azimuth: 0, elevation: 30, width: 3200, height: 3200 }],
    skipped: ['orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315', 'flat-0', 'flat-90', 'flat-180', 'flat-270', 'top'].map((slot) => ({ slot })),
  };
  const r = checkPhotos(one);
  assert.equal(r.complete, false, '1 张照片 + 13 个无 reason 的 skipped 不得 complete');
  assert.equal(r.warnings.filter((w) => w.code === 'skip-invalid').length, 12, '每条不可用 skip 都要有警告');
  assert.ok(r.missing.length >= 12, `缺位必须保留在 missing 里，实得 ${r.missing.length}`);

  // 即便补上 reason，非白名单槽位仍不算覆盖
  const withReasons = JSON.parse(JSON.stringify(one));
  withReasons.skipped = withReasons.skipped.map((s) => ({ ...s, reason: '懒得拍' }));
  const r2 = checkPhotos(withReasons);
  assert.equal(r2.complete, false, '非白名单槽位即使有 reason 也不得 complete');
  assert.equal(validatePhotoSkips(withReasons).invalid.length, 12);

  // bottom + reason 才算覆盖
  const okSet = fullExteriorSet({ skipBottom: true });
  assert.equal(checkPhotos(okSet).complete, true, '完整 13 张 + bottom skip（带 reason）应 complete');
  assert.equal(validatePhotoSkips(okSet).usable.get('bottom'), '固定在展示架上');

  // bottom 缺 reason → 不算覆盖
  const noReason = fullExteriorSet({ skipBottom: false });
  noReason.skipped = [{ slot: 'bottom' }];
  assert.equal(checkPhotos(noReason).complete, false, 'bottom 缺 reason 不得 complete');
});

test('[P0-1] GT4 形态：把缺位写进 skipped 也抬不成 complete', () => {
  // GT4 = 4 张真实照片；把其余 10 个标准槽位写进 skipped（有的带 reason、有的不带）
  const gt = readJson(path.join(ROOT, 'examples', 'lantern.photos.gt.json'));
  const set = JSON.parse(JSON.stringify(gt));
  const covered = new Set(['orbit-0', 'flat-90', 'top']);   // 粗略对应 4 张照片能覆盖的槽位
  const missingSlots = PHOTO_SLOTS.map((s) => s.id).filter((id) => !covered.has(id) && id !== 'bottom');
  set.skipped = [
    ...missingSlots.map((slot, i) => (i % 2 ? { slot, reason: '补拍不到' } : { slot })),
    { slot: 'bottom', reason: '固定在展示架上' },
  ];
  const r = checkPhotos(set);
  assert.equal(r.complete, false, 'GT4 靠 skipped 不能变 complete');
  assert.ok(r.missing.length > 0);
});

/* ---------------------------------------------------------------- P0-2 */

test('[P0-2] 无输入绑定的 check.json 不被采信（旧 complete:true 不再放行）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p02-'));
  try {
    const { layout } = makeSession(root, 'p02');
    const set = fullExteriorSet();
    writeJsonAtomic(layout.manifestFile, set);
    // 上一批留下的「14 机位齐备」结论，没有 _binding
    writeJsonAtomic(layout.checkFile, { complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [] });
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'p02', opts: {} });
    const ev = collectPhotoEvidence(ctx);
    assert.equal(ev.evidence.checkBinding, 'unbound');
    assert.equal(ev.evidence.complete, false, '无绑定结论不得被采信');
    assert.ok(ev.evidence.missing.some((m) => /机位覆盖证据不可用/.test(m)), JSON.stringify(ev.evidence.missing));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[P0-2] 绑定与当前清单/照片/模型不一致时结论作废；一致时采信', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p02b-'));
  try {
    const { layout } = makeSession(root, 'p02b');
    const set = fullExteriorSet();
    writeJsonAtomic(layout.manifestFile, set);
    for (const p of set.photos) fs.writeFileSync(path.join(layout.photosDir, p.file), `bytes-${p.id}`);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'p02b', opts: {} });

    writeCheckBound(layout, ctx, { complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [] });
    const ok = collectPhotoEvidence(ctx);
    assert.equal(ok.evidence.checkBinding, 'match');
    assert.equal(ok.evidence.complete, true, '绑定一致时应采信');

    // 改清单（增一条 photo）→ 绑定失效
    const edited = JSON.parse(JSON.stringify(set));
    edited.photos.push({ id: 'extra', file: 'extra.png', kind: 'exterior', azimuth: 200, elevation: 30, width: 3200, height: 3200 });
    fs.writeFileSync(path.join(layout.photosDir, 'extra.png'), 'bytes-extra');
    writeJsonAtomic(layout.manifestFile, edited);
    const stale = collectPhotoEvidence(ctx);
    assert.equal(stale.evidence.checkBinding, 'stale', `清单变了之后必须 stale，实得 ${stale.evidence.checkBinding}`);
    assert.equal(stale.evidence.complete, false);
    assert.ok(stale.evidence.missing.some((m) => /结论与当前清单\/照片不一致/.test(m)), JSON.stringify(stale.evidence.missing));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[P0-2] 只有模型变（清单/照片未变）→ model-stale：外观覆盖仍有效，不升级成证据缺失', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p02c-'));
  try {
    const { store, layout } = makeSession(root, 'p02c');
    const set = fullExteriorSet();
    writeJsonAtomic(layout.manifestFile, set);
    for (const p of set.photos) fs.writeFileSync(path.join(layout.photosDir, p.file), `bytes-${p.id}`);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'p02c', opts: {} });
    writeCheckBound(layout, ctx, { complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [] });
    assert.equal(collectPhotoEvidence(ctx).evidence.checkBinding, 'match');

    // 只换模型（内容变 → sha 变），清单与照片不动
    const model = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    model.meta = { ...(model.meta || {}), changed: 'after-check' };
    store.writeModel(JSON.stringify(model, null, 2));
    const after = collectPhotoEvidence(ctx);
    assert.equal(after.evidence.checkBinding, 'model-stale');
    assert.equal(after.evidence.complete, true, '外观机位结论仍有效（不得升级成证据缺失）');
    assert.deepEqual(after.evidence.missing, [], `模型变不应产生「机位覆盖证据不可用」：${JSON.stringify(after.evidence.missing)}`);
    assert.ok(after.evidence.notes.some((n) => /模型版本已变/.test(n)), '必须留一条「机关要求需重跑 inspect」的说明');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- P0-3 */

test('[P0-3] 带模型时机关照片要求生效；不带模型时只看外观（这正是旧缺陷）', () => {
  const cottage = readJson(path.join(ROOT, 'examples', 'cottage.brick.json'));
  const set = fullExteriorSet();
  const withoutModel = checkPhotos(set, null);
  assert.equal(withoutModel.complete, true, '不传模型时只看 14 个外观机位（旧行为的根源）');
  const withModel = checkPhotos(set, cottage);
  assert.equal(withModel.complete, false, '传模型后机关照片缺失必须 complete=false');
  const mechSlots = withModel.missing.filter((m) => m.slot.startsWith('mech-')).map((m) => m.slot);
  assert.ok(mechSlots.length >= 3, `至少要报出机关 open/interior/module 缺位，实得 ${JSON.stringify(mechSlots)}`);
  assert.ok(mechSlots.some((s) => /-open$/.test(s)));
  assert.ok(mechSlots.some((s) => /-interior$/.test(s)));
});

test('[P0-3] requiredPhotoIds 只含会参与 diff 打分的照片（机关/内部/模块不塞进去）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p03-'));
  try {
    const { layout } = makeSession(root, 'p03');
    // 真实齐备清单：25 张，含 extentry/机关/open 状态
    const cottagePhotos = readJson(path.join(ROOT, 'examples', 'cottage.photos.json'));
    writeJsonAtomic(layout.manifestFile, cottagePhotos);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'p03', opts: {} });
    const ev = collectPhotoEvidence(ctx);
    assert.ok(ev.requiredPhotoIds.length > 0);
    assert.equal(ev.requiredPhotoIds.filter((id) => /mech/i.test(id)).length, 0, `机关照片不得进 requiredPhotoIds：${JSON.stringify(ev.requiredPhotoIds)}`);
    // 清单里 kind=interior/module 的条目也不应进入
    const interiorIds = (cottagePhotos.photos || []).filter((p) => p.kind === 'interior' || p.kind === 'module').map((p) => p.id);
    for (const id of interiorIds) assert.ok(!ev.requiredPhotoIds.includes(id), `${id}（${interiorIds.length} 条内部/模块）不得进 requiredPhotoIds`);
    // 张开的机关照（state=open）同样不进
    const openIds = (cottagePhotos.photos || []).filter((p) => p.state && p.state !== 'closed').map((p) => p.id);
    for (const id of openIds) assert.ok(!ev.requiredPhotoIds.includes(id), `${id}（state≠closed）不得进 requiredPhotoIds`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- P1-1 */

test('[P1-1] manifestDigest 覆盖 subject / mechanism / skipped / mechanisms', () => {
  const base = {
    photos: [
      { id: 'a', file: 'a.jpg', sha256: 'x', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed', subject: [0.1, 0.1, 0.8, 0.8] },
      { id: 'b', file: 'b.jpg', sha256: 'y', kind: 'exterior', azimuth: 90, elevation: 0, roll: 0, state: 'closed' },
    ],
    skipped: [{ slot: 'bottom', reason: '展示架' }],
    mechanisms: [{ id: 'door', type: 'hinge' }],
  };
  const d0 = manifestDigestOf(base);

  // subject 是掩膜输入（diff.js 把它传给 extractPhotoMask）
  const subjectEdited = JSON.parse(JSON.stringify(base));
  subjectEdited.photos[0].subject = [0.2, 0.2, 0.6, 0.6];
  assert.notEqual(manifestDigestOf(subjectEdited), d0, 'subject 变化必须改变摘要');

  // mechanism 决定照片归属哪个可开合件
  const mechEdited = JSON.parse(JSON.stringify(base));
  mechEdited.photos[1].mechanism = 'door';
  assert.notEqual(manifestDigestOf(mechEdited), d0, 'mechanism 变化必须改变摘要');

  // skipped 是覆盖度证据本身（P0-1 的绕过点）
  const skipEdited = JSON.parse(JSON.stringify(base));
  skipEdited.skipped.push({ slot: 'orbit-45', reason: '补拍不到' });
  assert.notEqual(manifestDigestOf(skipEdited), d0, 'skipped 变化必须改变摘要');

  // mechanisms 声明变化（决定要拍哪些机关照）
  const mechDecl = JSON.parse(JSON.stringify(base));
  mechDecl.mechanisms.push({ id: 'roof', type: 'removable' });
  assert.notEqual(manifestDigestOf(mechDecl), d0, 'mechanisms 声明变化必须改变摘要');

  // 顺序无关
  const reordered = { photos: [base.photos[1], base.photos[0]], skipped: base.skipped, mechanisms: base.mechanisms };
  assert.equal(manifestDigestOf(reordered), d0, '清单顺序不应影响摘要');
});

/* ---------------------------------------------------------------- P2-1 */

test('[P2-1] 人工清单没有 sha256：文件存在即计入 present，并留 note 说明未做漂移比对', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-p21-'));
  try {
    const { layout } = makeSession(root, 'p21');
    const photos = Array.from({ length: 6 }, (_, i) => ({
      id: `p${i}`, file: `p${i}.jpg`, kind: 'exterior', azimuth: i * 45, elevation: 30, width: 3200, height: 3200,
    }));
    writeJsonAtomic(layout.manifestFile, { format: 'brickbuild-photos', version: '0.2', capture: {}, photos });
    for (const [i, p] of photos.entries()) fs.writeFileSync(path.join(layout.photosDir, p.file), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, i]));
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'p21', opts: {} });
    const ev = collectPhotoEvidence(ctx);
    assert.equal(ev.evidence.photoCountExpected, 6);
    assert.equal(ev.evidence.photoCountPresent, 6, '文件都在盘上就必须计入 present');
    assert.deepEqual(ev.evidence.missing, [], `不应再报「照片缺失」：${JSON.stringify(ev.evidence.missing)}`);
    assert.ok(ev.evidence.notes.some((n) => /没有登记 sha256/.test(n)), '必须留一条「未做漂移比对」的说明');

    // 反过来：有 sha256 且不匹配 → 仍然要拦
    const withSha = JSON.parse(JSON.stringify({ photos }));
    for (const p of withSha.photos) p.sha256 = 'f'.repeat(64);
    writeJsonAtomic(layout.manifestFile, withSha);
    const drift = collectPhotoEvidence(ctx);
    assert.equal(drift.evidence.drift.length, 6);
    assert.ok(drift.evidence.missing.some((m) => /哈希漂移/.test(m)));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- P2-2 */

test('[P2-2] photo-loop-final-verify 识别 -h；photo-loop 无死引用', async () => {
  const { spawnSync } = await import('node:child_process');
  const script = path.join(ROOT, 'tools', 'photo-loop-final-verify.mjs');
  const r = spawnSync(process.execPath, [script, '-h'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, `-h 应以 0 退出（不得启动全量验收），实得 ${r.status}`);
  assert.match(r.stdout, /用法：node tools\/photo-loop-final-verify\.mjs/);

  const src = fs.readFileSync(path.join(ROOT, 'tools', 'photo-loop.mjs'), 'utf8');
  assert.doesNotMatch(src, /checkPhotos as checkPhotosCore/, '死引用应已删除');
  assert.doesNotMatch(src, /import \{[^}]*PHOTO_SLOTS[^}]*\} from '\.\.\/src\/core\/core\.js'/, 'PHOTO_SLOTS 未使用应已删除');
});
